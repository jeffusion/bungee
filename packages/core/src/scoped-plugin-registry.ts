import type { PluginCandidateFilterInput, PluginConditionDemandInput, PluginConditionInput, PluginConditionOutcome } from './plugin.types';
import { declaredDispatchTargets } from './gateway/dispatch-targets';
import { bindingRedactionRecorder } from './worker/request/context';
import { redactionRuleName } from './logger/body-log-redaction';
import { registerGatewayBuiltins, validateGatewayProviders } from './gateway/runtime';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PluginBodyRequirements, PluginBodyRequirementContext } from './plugin.types';
import type { WorkerAdmissionPlugin } from './data-admission/worker';
import type { PluginDependencyGraph } from './plugin-dependencies';
/**
 * Scoped Plugin Registry
 *
 * 作用域插件注册表 - 新架构的核心组件
 *
 * 核心概念：
 * 1. PluginClass - 插件类定义（行为模板，单例）
 * 2. PluginHandler - 配置实例（按 scope + config 创建，长生命周期）
 * 3. PrecompiledHooks - 预编译的 Hooks（启动时创建，请求时直接使用）
 * 4. RequestContext - 请求上下文（轻量级，每请求创建）
 *
 * 生命周期：
 * - 应用启动：加载 PluginClass，创建 PluginHandler，预编译 Hooks
 * - 请求处理：O(1) 查找预编译的 Hooks，直接执行
 * - 配置热更新：原子替换预编译的 Hooks
 * - 应用关闭：销毁所有 handlers
 *
 * 性能优化：
 * - 启动时预编译所有 route+upstream 组合的 Hooks
 * - 请求时 O(1) 查找，无创建开销
 * - 无 acquire/release，无 reset 调用
 */

import { isAutomaticGlobalProvider } from './plugin-runtime-config';
import { logger } from './logger';
import { PluginServiceCleanupError, PluginServiceHost } from './plugin-services';
import type {
  PluginHooks,
  PluginInitContext,
  PluginScopeInfo,
} from './hooks';
import { createPluginHooks } from './hooks';
import { SyncBailHook } from './hooks/impl';
import type { Endpoint, EndpointProviderRef, PluginConfig, RedactionCatalog, Service, ServiceReference } from '@jeffusion/bungee-types';
import type { PluginStorage, PluginMetadata, PluginConfigField, PluginTranslations } from './plugin.types';
import { getPluginContextManager, isPluginContextManagerInitialized } from './plugin-context-manager';
import { validatePluginConfig, applyDefaults } from './utils/config-validator';
import { normalizePluginConfig, collectPluginTranslations, sortByPriority } from './utils/plugin-helpers';
import { classifyPluginValidationFailure, createPluginRuntimeStateSnapshot } from './plugin-runtime-state-machine';
import type { PluginRuntimeStateSnapshot } from './plugin-runtime-state-machine';
import * as path from 'path';
import { PluginPathResolver } from './plugin-path-resolver';
import { resolveReachableServices, resolveReachableEndpoints } from './utils/endpoint-resolver';

/**
 * A plugin instance was created (or partially created) and its own cleanup did
 * not complete. It is never a retryable initialization failure: retrying could
 * create a fresh instance and hide that the previous one stayed unreleased.
 */
export class PluginInstanceCleanupError extends Error {
  constructor(readonly initError: unknown, readonly cleanupErrors: readonly unknown[]) {
    super('plugin instance initialization cleanup failed', { cause: initError });
    this.name = 'PluginInstanceCleanupError';
  }
}

/**
 * Waits before an initialization retry, ending immediately when the host
 * cancels the attempt. A rejected reason is the abort reason, never a plugin
 * error, so cancellation is not recorded as a transient failure.
 */
function cancellableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return new Promise(resolve => setTimeout(resolve, delayMs));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, delayMs);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

// ============ 配置常量 ============

/**
 * 默认配置常量
 * 集中管理所有魔法数字，提高可维护性
 */
const DEFAULT_CONFIG = {
  /** 插件初始化重试次数 */
  INIT_RETRY_COUNT: 2,
  /** 重试间隔（毫秒） */
  INIT_RETRY_DELAY_MS: 500,
  /** 热更新后销毁旧实例的延迟（毫秒） */
  HOT_RELOAD_DESTROY_DELAY_MS: 5000,
  /** 销毁操作超时时间（毫秒） */
  DESTROY_TIMEOUT_MS: 5000,
} as const;

// ============ 类型定义 ============

/**
 * 插件作用域
 */
export type PluginScope =
  | { type: 'global' }
  | { type: 'route'; routeId: string }
  | { type: 'service'; routeId: string; serviceName: string }
  | { type: 'upstream'; routeId: string; upstreamId: string };

export interface AttemptObservationOwner {
  readonly pluginName: string;
  readonly scopeKey: string;
  readonly hooks: PluginHooks['onAttemptObservation'];
  readonly observe?: PluginBodyRequirements['observe'];
}

/**
 * 类型守卫：检查是否为全局作用域
 */
export function isGlobalScope(scope: PluginScope): scope is { type: 'global' } {
  return scope.type === 'global';
}

/**
 * 类型守卫：检查是否为路由作用域
 */
export function isRouteScope(scope: PluginScope): scope is { type: 'route'; routeId: string } {
  return scope.type === 'route';
}

/**
 * 类型守卫：检查是否为上游作用域
 */
export function isUpstreamScope(scope: PluginScope): scope is { type: 'upstream'; routeId: string; upstreamId: string } {
  return scope.type === 'upstream';
}

export function isServiceScope(scope: PluginScope): scope is { type: 'service'; routeId: string; serviceName: string } {
  return scope.type === 'service';
}

/**
 * 获取作用域的唯一标识字符串
 */
export function getScopeKey(scope: PluginScope): string {
  switch (scope.type) {
    case 'global':
      return 'global';
    case 'route':
      return `route:${scope.routeId}`;
    case 'service':
      return `service:${scope.routeId}:${scope.serviceName}`;
    case 'upstream':
      return `upstream:${scope.routeId}#${scope.upstreamId}`;
  }
}

function toPluginScopeInfo(scope: PluginScope): PluginScopeInfo {
  switch (scope.type) {
    case 'global':
      return { type: 'global', phase: 'route' };
    case 'route':
      return { type: 'route', phase: 'route', routeId: scope.routeId, id: scope.routeId };
    case 'service':
      return { type: 'service', phase: 'service', routeId: scope.routeId, serviceName: scope.serviceName, id: scope.serviceName };
    case 'upstream':
      return { type: 'upstream', phase: 'upstream', routeId: scope.routeId, upstreamId: scope.upstreamId, id: scope.upstreamId };
  }
}

/**
 * 插件处理器接口
 * 由 PluginClass.createHandler() 创建，长生命周期
 */
export interface PluginHandler extends WorkerAdmissionPlugin {
  bodyRequirements(ctx: PluginBodyRequirementContext): PluginBodyRequirements;
  evaluateCondition?: import('./plugin.types').Plugin['evaluateCondition'];
  evaluateConditionOutcome?: import('./plugin.types').Plugin['evaluateConditionOutcome'];
  getBoundConditionKeys?: import('./plugin.types').Plugin['getBoundConditionKeys'];
  shouldIncludeCandidate?: import('./plugin.types').Plugin['shouldIncludeCandidate'];
  conditionBodyDemand?: import('./plugin.types').Plugin['conditionBodyDemand'];
  /** 插件名称 */
  readonly pluginName: string;

  /** 此处理器的配置 */
  readonly config: Record<string, any>;

  /** 执行优先级（可选） */
  readonly priority?: number;

  /**
   * 注册 Hooks 回调
   * 在创建时调用一次，将回调注册到 hooks 系统
   */
  register(hooks: PluginHooks): void;

  /**
   * 销毁处理器（可选）
   * 释放资源，如数据库连接、定时器等
   */
  destroy?(): Promise<void>;
}

/** Empty scopes have no demands; initialized plugins must declare them explicitly. */
export function collectPluginBodyRequirements(phases: Array<PrecompiledHooks | null | undefined>, ctx: PluginBodyRequirementContext): PluginBodyRequirements {
  const result: {request: PluginBodyRequirements['request'];response: ('json'|'sse-json')[];replay:boolean;observe:{request:boolean;response:boolean;sse:boolean}} = {
    request:'none',response:[],replay:false,observe:{request:false,response:false,sse:false},
  };
  const seen = new Set<PluginHandler>();
  for (const phase of phases) for (const handler of phase?.handlers ?? []) {
    if (seen.has(handler)) continue; seen.add(handler);
    assertBodyContract(handler);
    const demand = handler.bodyRequirements(ctx);
    if (!demand || !['none','json-read','json-write'].includes(demand.request)
      || (demand.response !== undefined && (!Array.isArray(demand.response) || demand.response.some(item=>!['json','sse-json'].includes(item))))
      || (demand.replay !== undefined && typeof demand.replay !== 'boolean')
      || (demand.observe !== undefined && (typeof demand.observe !== 'object' || demand.observe === null || Object.values(demand.observe).some(value=>typeof value !== 'boolean')))) {
      throw new Error('invalid_plugin_body_requirements');
    }
    if (demand.request === 'json-write' || (demand.request === 'json-read' && result.request === 'none')) result.request = demand.request;
    result.response = [...new Set([...result.response,...(demand.response ?? [])])]; result.replay ||= demand.replay === true;
    for (const key of ['request','response','sse'] as const) result.observe[key] ||= demand.observe?.[key] === true;
  }
  return result;
}
function assertBodyContract(handler: {bodyRequirements?: unknown}): void {
  if (typeof handler.bodyRequirements !== 'function') throw new Error('plugin_body_requirements_missing');
}

/**
 * 插件类接口（工厂模式）
 * 插件类是无状态的，通过 createHandler 创建配置实例
 */
export interface PluginClass {
  readonly admissionRpcContract?: import('./plugin-services/wire-contract').RpcServiceContract;
  readonly controlRpcContract?: import('./plugin-services/wire-contract').RpcServiceContract;
  /** 插件唯一标识符 */
  readonly name: string;

  /** 插件版本 */
  readonly version: string;

  /** 插件元数据（可选） */
  readonly metadata?: PluginMetadata;

  /** 配置 Schema（可选） */
  readonly configSchema?: PluginConfigField[];

  /** 翻译内容（可选） */
  readonly translations?: PluginTranslations;

  /**
   * 根据配置创建处理器
   * 每个 (scope + config) 组合调用一次
   *
   * @param config 插件配置
   * @param initContext 初始化上下文（包含 storage, logger 等）
   * @returns 处理器实例
   */
  createHandler(config: Record<string, any>, initContext: PluginInitContext): PluginHandler | Promise<PluginHandler>;
}

/**
 * 预编译的 Hooks 集合
 * 应用启动时创建，请求时直接使用（零创建开销）
 */
export interface PrecompiledHooks {
  /** 关联的处理器列表 */
  readonly handlers: PluginHandler[];

  /** 预编译的 hooks（所有回调已注册） */
  readonly hooks: PluginHooks;

  /** 是否有流式处理回调 */
  readonly hasStreamCallbacks: boolean;

  /** 是否有响应处理回调 */
  readonly hasResponseCallbacks: boolean;

  /** 是否有严格原始响应回调 */
  readonly hasRawResponseCallbacks?: boolean;

  /** 是否有请求拦截回调 */
  readonly hasInterceptCallbacks: boolean;

  /** 元数据（调试用） */
  readonly metadata: {
    createdAt: number;
    pluginCount: number;
    pluginNames: string[];
    scope: string;
  };
}

export interface InboundChain {
  onProtocolFrame?: InboundChain['onStreamChunk'];
  onResponse: (res: Response, ctx: any) => Promise<Response>;
  onRawResponse?: (result: import('./plugin-control/contracts').RawResponseResult, ctx: any) => Promise<import('./plugin-control/contracts').RawResponseResult>;
  onStreamChunk: (chunk: any, ctx: any) => Promise<any[]>;
  onFlushStream: (chunks: any[], ctx: any) => Promise<any[]>;
  onError: (ctx: any) => Promise<void>;
}

export interface PhaseAwareHooks {
  dispatchAdapter?: PrecompiledHooks;
  routePhase: PrecompiledHooks;
  servicePhase: PrecompiledHooks | null;
  servicePhases?: PrecompiledHooks[];
  upstreamPhase: PrecompiledHooks;
  inbound: InboundChain;
  globalPrecompiled: PrecompiledHooks | null;
  routePrecompiled: PrecompiledHooks | null;
}

/**
 * 作用域插件实例
 * 存储处理器和其元数据
 */
interface ScopedPluginInstance {
  /** 作用域 */
  scope: PluginScope;

  /** 处理器实例 */
  handler: PluginHandler;

  /** 执行优先级（数字越小优先级越高） */
  priority: number;

  /** 插件配置（用于调试） */
  config: PluginConfig;

  /** Endpoint provider 实例绑定的端点引用（仅 provider 实例有值） */
  provider?: EndpointProviderRef;
}

// ============ ScopedPluginRegistry 实现 ============

/**
 * 作用域插件注册表
 *
 * 管理所有插件实例的生命周期，支持三级作用域：
 * - Global: 所有请求都会执行
 * - Route: 匹配特定路由的请求执行
 * - Upstream: 匹配特定上游的请求执行
 *
 * 性能优化：
 * - 预编译 Hooks：启动时创建，请求时 O(1) 查找
 * - 组合缓存：route+upstream 组合的 Hooks 被缓存
 * - 无 acquire/release：长生命周期实例，无请求级开销
 */
export class ScopedPluginRegistry {
  private redactionCatalog?: RedactionCatalog;
  /**
   * Canonical worker-process service host. A runtime that has peer
   * communications injects its configured host so worker plugins reach the
   * same canonical owner/lifecycle/lease registry as every other consumer.
   */
  readonly serviceHost: PluginServiceHost;
  private readonly rpcContexts = new Map<string, import('./plugin-services').PluginServices>();
  private readonly requestLeases = new AsyncLocalStorage<ReadonlyMap<string, () => void>>();
  private readonly dispatchInvocations = new WeakMap<() => void, {callee: unknown; signal: AbortSignal}>();

  /** Host request entry: async credential work reuses the original owner lease. */
  runWithRequestLeases<T>(leases: ReadonlyMap<string, () => void>, run: () => T): T {
    return this.requestLeases.run(leases, run);
  }

  getBoundControlOwners(routeId: string, upstreamId: string): ReadonlyArray<{pluginName: string; scopeKey: string}> {
    return (this.upstreamInstances.get(`${routeId}#${upstreamId}`) ?? [])
      .filter(instance => this.pluginClasses.get(instance.handler.pluginName)?.controlRpcContract)
      .map(instance => ({pluginName: instance.handler.pluginName, scopeKey: getScopeKey(instance.scope)}));
  }


  /** Execute async admission work under the original retained request lease. */
  invokeAdmissionRpc(plugin: string, method: string, payload: unknown, target: import('./plugin-extensions').AdmissionTarget, lease: () => void, proof?: import('./data-admission/rpc').ObservationProof,
    admissionProof?: import('./data-admission/rpc').InternalAnonymousProof): Promise<unknown> {
    return this.invokeBusinessRpc(plugin, 'global', 'admissionRpcContract', method, payload, {kind: 'admission', target, ...(proof && {proof}), ...(admissionProof && {admissionProof})}, lease);
  }

  /** Binding caller identity remains separate from the global control provider. */
  async invokeBoundControl(binding: import('./plugin-control/contracts').ControlBindingIdentity, attempt: import('./config-worker/runtime-dependencies').BoundControlAttemptIdentity, method: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const requestLeases = this.requestLeases.getStore();
    // A shared service endpoint has one owner per route. Only the exact owner
    // retained by this host request may supply its caller scope; never guess a
    // route or acquire a different owner when a request lease is missing.
    const matches = [...this.upstreamInstances.values()].flat().filter(instance => instance.handler.pluginName === binding.plugin
      && instance.provider?.provider === binding.provider && instance.provider?.profile === binding.profile && instance.provider?.ref === binding.ref
      && instance.scope.type === 'upstream' && instance.scope.upstreamId === attempt.endpointId
      && (requestLeases === undefined || requestLeases.has(`${binding.plugin}\0${getScopeKey(instance.scope)}`)));
    if (matches.length !== 1) throw new Error('bound control caller is unavailable');
    const scope = getScopeKey(matches[0]!.scope);
    const retained = requestLeases?.get(`${binding.plugin}\0${scope}`);
    const lease = retained ?? this.serviceHost.acquireLease(binding.plugin, scope);
    try { return await this.invokeBusinessRpc(binding.plugin, scope, 'controlRpcContract', method, payload, {kind: 'bound', ...attempt}, lease, signal); }
    finally { if (!retained) lease(); }
  }

  private invokeBusinessRpc(plugin: string, scope: string, field: 'admissionRpcContract' | 'controlRpcContract', method: string, payload: unknown, callee: unknown, lease: () => void, signal?: AbortSignal): Promise<unknown> {
    const context = this.rpcContexts.get(`${plugin}\0${scope}`);
    const contract = (this.pluginClasses.get(plugin) as any)?.[field];
    if (!context?.rpc || !contract?.methods?.[method]) return Promise.reject(new Error('business RPC unavailable'));
    return this.serviceHost.runInInvocation(context, {purpose: 'attempt', callee, lease, signal}, () => {
      const client = context.rpc!.consume(plugin, contract) as any;
      const operationId = contract.methods[method].kind === 'command' ? crypto.randomUUID() : undefined;
      return client[method](payload, {signal, operationId});
    });
  }
  private serviceDependencies = new Map<string, Readonly<Record<string, string>>>();

  /** Supply catalog-validated manifest dependencies before handler initialization. */
  setServiceDependencies(dependencies: ReadonlyMap<string, Readonly<Record<string, string>>>): void {
    this.serviceDependencies = new Map(dependencies);
  }

  /**
   * Host hook awaited once per `initializeFromConfig`, AFTER the dependency graph
   * and service declarations are updated and BEFORE any plugin instance is
   * created. The worker runtime uses it to await the real publication directory,
   * so a bootstrap consumption never races the peer transport.
   */
  private beforeBootstrapHook: ((signal: AbortSignal) => Promise<void>) | null = null;

  /** Install (or clear) the one-shot before-bootstrap gate; never a plugin API. */
  setBeforeBootstrapHook(hook: ((signal: AbortSignal) => Promise<void>) | null): void {
    this.beforeBootstrapHook = hook;
  }
  // ========== 核心数据结构 ==========

  /** 全局插件实例 */
  private dependencies?: PluginDependencyGraph;

  private globalInstances: ScopedPluginInstance[] = [];

  /** 路由级插件实例：routeId → instances */
  private routeInstances: Map<string, ScopedPluginInstance[]> = new Map();

  /** 服务级插件实例：`${routeId}#${serviceName}` → instances */
  private serviceInstances: Map<string, ScopedPluginInstance[]> = new Map();

  /** 上游级插件实例：`${routeId}#${upstreamId}` → instances */
  private upstreamInstances: Map<string, ScopedPluginInstance[]> = new Map();

  // ========== 预编译 Hooks 缓存 ==========

  /** 全局预编译 Hooks */
  private globalPrecompiled: PrecompiledHooks | null = null;

  /** 路由级预编译 Hooks：routeId → PrecompiledHooks */
  private routePrecompiled: Map<string, PrecompiledHooks> = new Map();

  /** 服务级预编译 Hooks：`${routeId}#${serviceName}` → PrecompiledHooks */
  private servicePrecompiled: Map<string, PrecompiledHooks> = new Map();

  /** 上游级预编译 Hooks：upstreamId → PrecompiledHooks */
  private upstreamPrecompiled: Map<string, PrecompiledHooks> = new Map();

  /** 组合 Hooks 缓存：`route:${routeId}|upstream:${upstreamId}` → PrecompiledHooks */
  private combinedHooksCache: Map<string, PrecompiledHooks> = new Map();

  /** Phase-aware Hooks 缓存：`phase-aware:${routeId}#${upstreamId}#${serviceName}` → PhaseAwareHooks */
  private phaseAwareCache: Map<string, PhaseAwareHooks> = new Map();
  private routeRequestPhases=new Map<string,PrecompiledHooks>();
  private dispatchRequestHooks=new WeakMap<ScopedPluginInstance,PluginHooks['onDispatchRequest']>();
  private websocketHandshakeHooks = new WeakMap<ScopedPluginInstance, PluginHooks['onWebSocketHandshake']>();
  private websocketObservationHooks = new WeakMap<ScopedPluginInstance, PluginHooks['onWebSocketObservation']>();
  private attemptObservationHooks = new WeakMap<ScopedPluginInstance, PluginHooks['onAttemptObservation']>();

  // ========== 其他字段 ==========

  /** 已加载的插件类：pluginName → PluginClass */
  private pluginClasses: Map<string, PluginClass> = new Map();

  /** 插件翻译内容缓存 */
  private pluginTranslations: Map<string, PluginTranslations> = new Map();

  /** 配置基础路径 */
  private configBasePath: string;

  private pathResolver: PluginPathResolver;

  /** 是否已销毁 */
  private destroyed: boolean = false;
  private destroyTask: Promise<void> | null = null;
  /** Uninstalled partial instance whose cleanup failed; teardown must keep it. */
  private initializationCleanupFailure: unknown;

  /** 是否已完成预编译 */
  private precompiled: boolean = false;

  // ========== 可观测性指标 ==========

  /** 初始化开始时间 */
  private initStartTime: number = 0;

  /** 初始化完成时间 */
  private initEndTime: number = 0;

  /** 最后预编译时间 */
  private lastPrecompileTime: number = 0;

  /** 预编译耗时（毫秒） */
  private lastPrecompileDuration: number = 0;

  /** 插件初始化失败计数 */
  private initFailures: Map<string, { count: number; lastError: string; lastTime: number }> = new Map();

  private runtimeFailures: Map<string, {
    loadState: 'degraded' | 'quarantined';
    failureReason: string;
    failureCode: 'runtime-load-failure';
    lastTime: number;
  }> = new Map();

  // ========== 重试配置 ==========

  /** 重试次数 */
  private initRetryCount: number = DEFAULT_CONFIG.INIT_RETRY_COUNT;

  /** 重试延迟（毫秒） */
  private initRetryDelayMs: number = DEFAULT_CONFIG.INIT_RETRY_DELAY_MS;

  /** 热更新后销毁旧实例的延迟（毫秒） */
  private hotReloadDestroyDelayMs: number = DEFAULT_CONFIG.HOT_RELOAD_DESTROY_DELAY_MS;

  // ========== 互斥锁（防止热更新竞态条件） ==========

  /** 热更新锁：routeId/upstreamId → Promise */
  private hotReloadLocks: Map<string, Promise<void>> = new Map();

  constructor(configBasePath: string = process.cwd(), services?: PluginServiceHost) {
    this.configBasePath = configBasePath;
    this.serviceHost = services ?? new PluginServiceHost();
    this.pathResolver = new PluginPathResolver(import.meta.dir, configBasePath);
  }

  /**
   * 配置重试选项
   */
  setRetryOptions(options: { retryCount?: number; retryDelayMs?: number }): void {
    if (options.retryCount !== undefined) {
      this.initRetryCount = Math.max(0, options.retryCount);
    }
    if (options.retryDelayMs !== undefined) {
      this.initRetryDelayMs = Math.max(0, options.retryDelayMs);
    }
  }

  setHotReloadDestroyDelayMs(delayMs: number): void {
    this.hotReloadDestroyDelayMs = Math.max(0, delayMs);
  }

  getHotReloadDestroyDelayMs(): number {
    return this.hotReloadDestroyDelayMs;
  }

  private recordRuntimeFailure(pluginName: string, error: unknown): void {
    const loadState = classifyPluginValidationFailure(error) === 'quarantined' ? 'quarantined' : 'degraded';
    const failureReason = error instanceof Error ? error.message : String(error ?? 'Unknown runtime failure');

    this.runtimeFailures.set(pluginName, {
      loadState,
      failureReason,
      failureCode: 'runtime-load-failure',
      lastTime: Date.now(),
    });
  }

  private clearRuntimeFailure(pluginName: string): void {
    this.runtimeFailures.delete(pluginName);
  }

  /**
   * 带重试的插件实例创建
   *
   * @param scope 作用域
   * @param pluginConfig 插件配置
   * @param retryCount 当前可重试次数
   * @returns 创建结果
   */
  private async createInstanceWithRetry(
    scope: PluginScope,
    pluginConfig: PluginConfig,
    retryCount: number = this.initRetryCount,
    signal?: AbortSignal,
    provider?: EndpointProviderRef,
  ): Promise<{ success: boolean; instance?: ScopedPluginInstance; error?: Error }> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= retryCount; attempt++) {
      try {
        const instance = await this.createInstance(scope, pluginConfig, signal, provider);
        return { success: true, instance };
      } catch (error) {
        lastError = error as Error;
        // A partial instance that could not be released must never be replaced
        // by a retry that succeeds; keep it for the subsequent teardown.
        if (error instanceof PluginInstanceCleanupError) {
          this.initializationCleanupFailure ??= error;
          throw error;
        }
        // Cancellation is not a transient initialization failure.
        if (signal?.aborted) throw error;

        if (attempt < retryCount) {
          logger.warn(
            {
              pluginName: pluginConfig.name,
              attempt: attempt + 1,
              maxAttempts: retryCount + 1,
              error: lastError.message,
              retryDelayMs: this.initRetryDelayMs
            },
            'Plugin initialization failed, retrying'
          );

          // 等待后重试；取消时立即结束，不留在无界等待里
          await cancellableDelay(this.initRetryDelayMs, signal);
        }
      }
    }

    return { success: false, error: lastError };
  }

  // ============ 插件类加载 ============

  /**
   * 加载插件类（不创建实例）
   *
   * @param pluginPath 插件文件路径
   * @returns 插件类
   */
  async loadPluginClass(pluginPath: string, logicalPluginName?: string): Promise<PluginClass> {
    const absolutePath = path.isAbsolute(pluginPath)
      ? pluginPath
      : path.resolve(this.configBasePath, pluginPath);

    logger.debug({ pluginPath: absolutePath }, 'Loading plugin class');

    const pluginModule = await import(absolutePath);
    const PluginClassDef = pluginModule.default || pluginModule.Plugin;

    if (!PluginClassDef) {
      throw new Error(`Plugin at ${absolutePath} must export a default class or named export 'Plugin'`);
    }

    // 验证必需的静态属性
    if (!PluginClassDef.name) {
      throw new Error(`Plugin at ${absolutePath} must have a static 'name' property`);
    }
    if (!PluginClassDef.version) {
      throw new Error(`Plugin at ${absolutePath} must have a static 'version' property`);
    }

    // 检查是否已经是新架构的插件类（有 createHandler 静态方法）
    // 或者是旧架构的插件（需要适配）
    const pluginClass = this.adaptPluginClass(PluginClassDef);

    const effectivePluginName = logicalPluginName || pluginClass.name;

    this.pluginClasses.set(effectivePluginName, pluginClass);

    // 收集翻译内容
    const translations = collectPluginTranslations(null, PluginClassDef);
    if (translations) {
      this.pluginTranslations.set(effectivePluginName, translations);
    }

    logger.info(
      {
        pluginName: effectivePluginName,
        pluginClassName: pluginClass.name,
        version: pluginClass.version,
        hasCreateHandler: typeof PluginClassDef.createHandler === 'function'
      },
      'Plugin class loaded'
    );

    return pluginClass;
  }

  /**
   * 适配旧架构插件为新架构
   *
   * 该方法为向后兼容层，将旧架构插件包装为新架构 PluginClass。
   *
   * 架构对比：
   * - 旧架构：`class Plugin { constructor(config) {...} register(hooks) {...} }`
   *   - 需要实例化后调用 register()
   *   - 状态存储在实例中
   *
   * - 新架构：`class PluginClass { static createHandler(config, ctx) {...} }`
   *   - 工厂模式，静态方法创建 handler
   *   - 支持更好的生命周期管理
   *
   * 适配逻辑：
   * 1. 检查是否已有 createHandler 静态方法（新架构），有则直接返回
   * 2. 否则创建适配器，在 createHandler 中实例化旧插件
   * 3. 代理实例方法到 handler 上（支持 API 处理等场景）
   *
   * @param PluginClassDef 插件类定义（可能是新架构或旧架构）
   * @returns 符合新架构的 PluginClass
   */
  private adaptPluginClass(PluginClassDef: any): PluginClass {
    // 如果已经有 createHandler 静态方法，直接返回
    if (typeof PluginClassDef.createHandler === 'function') {
      return PluginClassDef as PluginClass;
    }

    // 适配旧架构插件
    const adaptedClass: PluginClass = {
      name: PluginClassDef.name,
      version: PluginClassDef.version,
      metadata: PluginClassDef.metadata,
      configSchema: PluginClassDef.configSchema,
      translations: PluginClassDef.translations,
      admissionRpcContract: PluginClassDef.admissionRpcContract,
      controlRpcContract: PluginClassDef.controlRpcContract,

      async createHandler(config: Record<string, any>, initContext: PluginInitContext): Promise<PluginHandler> {
        // 创建旧架构插件实例
        const instance = new PluginClassDef(config);
        assertBodyContract(instance);

        // 调用插件的 init 方法（如果存在）。初始化失败时实例已存在，
        // 必须给它一次 onDestroy 收尾机会；收尾失败保留初始化错误。
        if (instance.init) {
          try {
            await instance.init(initContext);
          } catch (error) {
            if (!instance.onDestroy) throw error;
            try { await instance.onDestroy(); }
            catch (cleanupError) { throw new PluginInstanceCleanupError(error, [cleanupError]); }
            throw error;
          }
        }

        // 创建基础 handler
        const handler: PluginHandler = {
          pluginName: PluginClassDef.name,
          config,
          bodyRequirements: instance.bodyRequirements.bind(instance),

          register(hooks: PluginHooks): void {
            // 调用旧架构插件的 register 方法
            if (instance.register) {
              instance.register(hooks);
            }
          },

          async destroy(): Promise<void> {
            if (instance.onDestroy) {
              await instance.onDestroy();
            }
          }
        };

        // 将插件实例的所有方法代理到 handler 上（用于 API 处理）
        // 获取实例的所有方法（包括原型链上的）
        const proto = Object.getPrototypeOf(instance);
        const methodNames = Object.getOwnPropertyNames(proto)
          .filter(name => name !== 'constructor' && typeof instance[name] === 'function');

        for (const methodName of methodNames) {
          if (!(methodName in handler)) {
            (handler as any)[methodName] = instance[methodName].bind(instance);
          }
        }

        // 也代理实例自身的方法（非原型链）
        for (const key of Object.keys(instance)) {
          if (typeof instance[key] === 'function' && !(key in handler)) {
            (handler as any)[key] = instance[key].bind(instance);
          }
        }

        return handler;
      }
    };

    return adaptedClass;
  }

  /**
   * 通过名称获取已加载的插件类
   */
  getPluginClass(name: string): PluginClass | undefined {
    return this.pluginClasses.get(name);
  }

  /**
   * 确保插件类已加载
   */
  async ensurePluginClassLoaded(pluginConfig: PluginConfig | string): Promise<PluginClass> {
    const config = typeof pluginConfig === 'string' ? { name: pluginConfig } : pluginConfig;
    const logicalPluginName = config.name;

    // 检查是否已加载
    let pluginClass = logicalPluginName ? this.pluginClasses.get(logicalPluginName) : undefined;
    if (pluginClass) {
      return pluginClass;
    }

    // 需要加载
    if (config.path) {
      pluginClass = await this.loadPluginClass(config.path, logicalPluginName);
    } else {
      // 尝试从默认路径加载
      const searchPaths = this.getSearchPaths(config.name);
      for (const searchPath of searchPaths) {
        try {
          const exists = await Bun.file(searchPath).exists();
          if (exists) {
            pluginClass = await this.loadPluginClass(searchPath, logicalPluginName);
            break;
          }
        } catch {
          continue;
        }
      }
    }

    if (!pluginClass) {
      throw new Error(`Plugin "${config.name}" not found`);
    }

    return pluginClass;
  }

  /**
   * 获取插件搜索路径
   */
  private getSearchPaths(pluginName: string): string[] {
    return this.pathResolver.getSearchPaths(pluginName, { includeServerEntry: true });
  }

  // ============ 实例创建 ============

  private validatedPluginOptions(pluginClass: PluginClass, pluginConfig: PluginConfig, scope: PluginScope): Record<string, any> {
    // 获取配置（应用默认值）
    let config = pluginConfig.options || {};
    if (pluginClass.configSchema && pluginClass.configSchema.length > 0) {
      // 应用默认值
      config = applyDefaults(config, pluginClass.configSchema);

      // 验证配置
      const validation = validatePluginConfig(config, pluginClass.configSchema, pluginConfig.name, {
        skipRequired: scope.type === 'global' && isAutomaticGlobalProvider(pluginConfig),
      });
      if (!validation.valid) {
        const errorMessages = validation.errors.map(e => `  - ${e.field}: ${e.message}`).join('\n');
        throw new Error(
          `Invalid config for plugin "${pluginConfig.name}":\n${errorMessages}`
        );
      }
    }

    return config;
  }

  /**
   * 创建插件处理器实例
   *
   * @param scope 作用域
   * @param pluginConfig 插件配置
   * @returns 创建的实例
   */
  async createInstance(scope: PluginScope, pluginConfig: PluginConfig, signal?: AbortSignal, provider?: EndpointProviderRef): Promise<ScopedPluginInstance> {
    signal?.throwIfAborted();
    if (this.dependencies) {
      for (const providerName of this.dependencies.localDependenciesOf(pluginConfig.name, 'worker')) {
        if (!this.serviceHost.isReady(providerName, 'global')) {
          throw new Error(`Required global provider is not ready: ${pluginConfig.name} -> ${providerName}`);
        }
      }
    }
    // 确保插件类已加载
    const pluginClass = await this.ensurePluginClassLoaded(pluginConfig);
    const effectivePluginName = pluginConfig.name || pluginClass.name;

    const config = provider === undefined ? this.validatedPluginOptions(pluginClass, pluginConfig, scope) : {};

    // 创建初始化上下文（包含 scope 信息）
    let createdHandler: PluginHandler | undefined;
    // Only a context this attempt actually created may be released on failure.
    // A duplicate (plugin, scope) leaves the live instance's context untouched.
    let createdServices: import('./plugin-services').PluginServices | undefined;
    try {
      const endpointProvider = provider === undefined
        ? undefined
        : Object.freeze({ provider: provider.provider, profile: provider.profile, ref: provider.ref });
      const initContext = await this.createInitContext(effectivePluginName, config, scope, signal, endpointProvider);
      createdServices = initContext.services;
      Object.defineProperty(initContext, 'initializationKind', {
        value: scope.type === 'global' && isAutomaticGlobalProvider(pluginConfig) ? 'automatic-provider' : 'configured',
        enumerable: true,
      });
      // The real handler initialization runs inside a host-minted bootstrap
      // frame: a starting instance may only use explicitly bootstrap-allowed
      // methods, and any nested local/RPC consumption carries that purpose.
      const servicesContext = initContext.services;
      const bootstrapFrame = signal === undefined ? { purpose: 'bootstrap' as const } : { purpose: 'bootstrap' as const, signal };
      createdHandler = this.serviceHost.rpc === undefined || servicesContext === undefined
        ? await pluginClass.createHandler(config, initContext)
        : await this.serviceHost.runInInvocation(servicesContext, bootstrapFrame, () => pluginClass.createHandler(config, initContext));
      assertBodyContract(createdHandler);
      this.serviceHost.markReady(effectivePluginName, getScopeKey(scope));
    } catch (error) {
      // Failed initialization must not retain publications. A handler that was
      // already created is not installed in the registry yet, so this is the
      // only place that can release it together with its service context.
      const cleanupErrors: unknown[] = [];
      if (createdServices !== undefined) {
        try { await this.serviceHost.dispose(effectivePluginName, getScopeKey(scope), createdServices); }
        catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      if (createdHandler !== undefined) {
        try { await createdHandler.destroy?.(); }
        catch (cleanupError) { cleanupErrors.push(cleanupError); }
      }
      if (cleanupErrors.length > 0) throw new PluginInstanceCleanupError(error, cleanupErrors);
      throw error;
    }
    const handler = createdHandler!.pluginName === effectivePluginName
      ? createdHandler
      : {
        ...createdHandler,
        pluginName: effectivePluginName,
      };

    const instance: ScopedPluginInstance = {
      scope,
      handler,
      priority: (config.priority as number | undefined) ?? handler.priority ?? 0,
      config: pluginConfig,
      ...(provider === undefined ? {} : { provider }),
    };

    // 存储到对应作用域
    this.addInstance(instance);

    // 标记需要重新预编译
    this.precompiled = false;

    logger.info(
      {
        pluginName: handler.pluginName,
        scope,
        priority: instance.priority
      },
      'Plugin handler created'
    );

    return instance;
  }

  /**
   * 添加实例到对应作用域
   */
  private addInstance(instance: ScopedPluginInstance): void {
    switch (instance.scope.type) {
      case 'global':
        this.globalInstances.push(instance);
        sortByPriority(this.globalInstances);
        break;

      case 'route': {
        const routeList = this.routeInstances.get(instance.scope.routeId) || [];
        routeList.push(instance);
        sortByPriority(routeList);
        this.routeInstances.set(instance.scope.routeId, routeList);
        break;
      }

      case 'service': {
        const serviceKey = `${instance.scope.routeId}#${instance.scope.serviceName}`;
        const serviceList = this.serviceInstances.get(serviceKey) || [];
        serviceList.push(instance);
        sortByPriority(serviceList);
        this.serviceInstances.set(serviceKey, serviceList);
        break;
      }

      case 'upstream': {
        // 使用 routeId#upstreamId 作为复合 key
        const upstreamKey = `${instance.scope.routeId}#${instance.scope.upstreamId}`;
        const upstreamList = this.upstreamInstances.get(upstreamKey) || [];
        upstreamList.push(instance);
        sortByPriority(upstreamList);
        this.upstreamInstances.set(upstreamKey, upstreamList);
        break;
      }
    }
  }

  /**
   * 创建插件初始化上下文
   *
   * 为插件提供运行时依赖（storage、logger 等），支持两种模式：
   *
   * 1. 完整模式（PluginContextManager 已初始化）：
   *    - 复用全局 context 或创建新的
   *    - 提供完整的 storage、logger 功能
   *
   * 2. 降级模式（PluginContextManager 未初始化）：
   *    - 创建内存存储（DummyStorage）
   *    - 创建简单日志器
   *    - 适用于测试或独立运行场景
   *
   * @param pluginName 插件名称
   * @param config 插件配置
   * @param scope 作用域信息（可选）
   * @returns 初始化上下文
   */
  private async createInitContext(
    pluginName: string,
    config: Record<string, any>,
    scope?: PluginScope,
    signal?: AbortSignal,
    endpointProvider?: Readonly<{ provider: string; profile: string; ref: string }>,
  ): Promise<PluginInitContext> {
    const scopeInfo = scope ? toPluginScopeInfo(scope) : undefined;
    // The signal belongs to this attempt, never to the plugin-name-cached context.
    const bindingContext: Pick<PluginInitContext, 'signal' | 'redactionCatalog' | 'recordRedaction' | 'endpointProvider'> = {
      ...(signal === undefined ? {} : { signal }),
      ...(endpointProvider === undefined ? {} : { endpointProvider }),
      ...(this.dependencies?.hasCapability(pluginName, 'bodyRedaction') && this.redactionCatalog && Array.isArray(config.actions) ? (() => {
        const referenced = new Set<string>();
        for (const action of config.actions) {
          if (action !== null && typeof action === 'object' && typeof action.ruleId === 'string') referenced.add(action.ruleId);
        }
        // Every bound action authorizes recording; its name comes from this catalog, bound when the handler is
        // created, never from a plugin or a later configuration, and stays absent when the name is unusable.
        const bound = this.redactionCatalog.rules.filter(rule => referenced.has(rule.id));
        const names = new Map<string, string | undefined>();
        for (const rule of bound) names.set(rule.id, redactionRuleName(rule.name));
        return {
          recordRedaction: bindingRedactionRecorder(names),
          redactionCatalog: {
            rules: bound.map(rule => ({ ...rule })),
            logRuleIds: [],
          },
        };
      })() : {}),
    };
    const dispatchTargets = scope?.type === 'route' ? declaredDispatchTargets(config,this.pluginClasses.get(pluginName)?.configSchema ?? []) : [];
    const services = this.serviceHost.createContext(pluginName, scope ? getScopeKey(scope) : 'global', this.serviceDependencies.get(pluginName) ?? {});
    this.rpcContexts.set(`${pluginName}\0${scope ? getScopeKey(scope) : 'global'}`, services);

    // 尝试获取全局 context（如果 PluginContextManager 已初始化）
    if (isPluginContextManagerInitialized()) {
      const contextManager = getPluginContextManager();
      const existingContext = contextManager.getContext(pluginName);
      if (existingContext) {
        return {
          ...existingContext,
          config,
          scope: scopeInfo,
          services, dispatchTargets, ...bindingContext,
        };
      }

      // 创建新的 context
      const newContext = contextManager.getOrCreateContext(pluginName, '', config);
      return { ...newContext, scope: scopeInfo, services, dispatchTargets, ...bindingContext };
    }

    // 降级：创建简单的 context
    return {
      config,
      storage: this.createDummyStorage(),
      logger: this.createPluginLogger(pluginName),
      scope: scopeInfo,
      services, dispatchTargets, ...bindingContext,
    };
  }

  /**
   * 创建插件日志器
   */
  private createPluginLogger(pluginName: string) {
    return {
      debug: (msg: string, data?: object) => logger.debug({ plugin: pluginName, ...data }, msg),
      info: (msg: string, data?: object) => logger.info({ plugin: pluginName, ...data }, msg),
      warn: (msg: string, data?: object) => logger.warn({ plugin: pluginName, ...data }, msg),
      error: (msg: string, data?: object) => logger.error({ plugin: pluginName, ...data }, msg),
    };
  }

  /**
   * 创建空的 storage（降级用）
   */
  private createDummyStorage(): PluginStorage {
    const store = new Map<string, any>();
    return {
      async get<T>(key: string): Promise<T | null> {
        return store.get(key) ?? null;
      },
      async readStrict<T = unknown>(key: string) {
        return store.has(key) ? { found: true as const, value: JSON.parse(JSON.stringify(store.get(key))) as T } : { found: false as const };
      },
      async set(key: string, value: any): Promise<void> {
        store.set(key, value);
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
      async keys(prefix?: string): Promise<string[]> {
        const allKeys = Array.from(store.keys());
        return prefix ? allKeys.filter(k => k.startsWith(prefix)) : allKeys;
      },
      async clear(): Promise<void> {
        store.clear();
      },
      async increment(key: string, field: string, delta: number = 1): Promise<number> {
        const obj = store.get(key) || {};
        obj[field] = (obj[field] || 0) + delta;
        store.set(key, obj);
        return obj[field];
      },
      async compareAndSet(key: string, field: string, expected: any, newValue: any): Promise<boolean> {
        const obj = store.get(key) || {};
        if (obj[field] === expected) {
          obj[field] = newValue;
          store.set(key, obj);
          return true;
        }
        return false;
      }
    };
  }

  // ============ 请求处理 ============

  /**
   * 获取请求的预编译 Hooks（O(1) 操作）
   *
   * 这是请求处理的核心方法，性能至关重要。
   * 如果尚未预编译，会自动触发预编译。
   *
   * 缓存策略：
   * - 首次请求时构建并缓存
   * - 后续请求直接从缓存返回（O(1)）
   * - 配置热更新时自动失效相关缓存
   *
   * @param routeId 路由 ID
   * @param upstreamId 上游 ID（可选）
   * @returns 预编译的 Hooks，如果没有任何插件则返回 null
   *
   * @example
   * ```typescript
   * // 在请求处理中获取 hooks
   * const hooks = registry.getPrecompiledHooks('/api/v1', 'upstream-1');
   * if (hooks) {
   *   await hooks.hooks.onBeforeRequest.promise(context);
   * }
   * ```
   */
  getPrecompiledHooks(routeId: string, upstreamId?: string, serviceName?: string | readonly string[], adapter?: import('./plugin.types').Plugin): PhaseAwareHooks {
    // 确保已预编译
    if (!this.precompiled) {
      this.precompileAllHooks();
    }

    const serviceNames = typeof serviceName === 'string' ? [serviceName] : serviceName ?? [];
    const cacheKey = JSON.stringify(['phase-aware',routeId,upstreamId ?? '',serviceNames]);
    const cacheable=!adapter && !Array.isArray(serviceName);
    const cached = cacheable ? this.phaseAwareCache.get(cacheKey) : undefined;
    if (cached) {
      return cached;
    }

    const routePhase = this.routeRequestPhases.get(routeId) ?? this.globalPrecompiled ?? this.buildEmptyPrecompiledHooks();
    const servicePhases = serviceNames.map(name => this.servicePrecompiled.get(`${routeId}#${name}`) ?? null).filter((phase): phase is PrecompiledHooks => phase !== null);
    const servicePhase = servicePhases.at(-1) ?? null;
    const upstreamPhase = upstreamId ? this.upstreamPrecompiled.get(`${routeId}#${upstreamId}`) ?? this.buildEmptyPrecompiledHooks() : this.buildEmptyPrecompiledHooks();
    const dispatchAdapter = adapter ? this.buildPrecompiledHooks([{scope:{type:'route',routeId},config:{name:'gateway-dispatch-adapter'},priority:0,
      handler:{pluginName:'gateway-dispatch-adapter',config:{},bodyRequirements:adapter.bodyRequirements.bind(adapter),register:adapter.register.bind(adapter)}}], 'dispatch-adapter') : undefined;
    const inbound = this.buildInboundChain(routeId, upstreamId || '', serviceName, dispatchAdapter);
    if (adapter?.handlesNonJsonSSE && dispatchAdapter) {
      inbound.onProtocolFrame = (frame, context) => dispatchAdapter.hooks.onStreamChunk.promise(frame, context);
    }
    const result: PhaseAwareHooks = { dispatchAdapter, routePhase, servicePhase, servicePhases, upstreamPhase, inbound, globalPrecompiled: this.globalPrecompiled, routePrecompiled: this.routePrecompiled.get(routeId) ?? null };

    if (cacheable) this.phaseAwareCache.set(cacheKey, result);
    return result;
  }

  getServicePluginOwners(routeId:string, serviceId:string):Array<{pluginName:string;scopeKey:string}> {
    return (this.serviceInstances.get(`${routeId}#${serviceId}`) ?? []).map(instance => ({pluginName:instance.handler.pluginName,scopeKey:getScopeKey(instance.scope)}));
  }

  /** Retain every instance actually executed by handshake phases; observer precedence is different. */
  getWebSocketHandshakeOwners(routeId:string,upstreamId:string,serviceName?:string | readonly string[]):Array<{pluginName:string;scopeKey:string}> {
    if (!this.precompiled) this.precompileAllHooks();
    const routeInstances=this.routeInstances.get(routeId) ?? [];
    const routeNames=new Set(routeInstances.map(instance=>instance.handler.pluginName));
    const instances=[
      ...this.globalInstances.filter(instance=>!routeNames.has(instance.handler.pluginName)),
      ...routeInstances,
      ...(typeof serviceName === 'string' ? [serviceName] : serviceName ?? []).flatMap(name => this.serviceInstances.get(`${routeId}#${name}`) ?? []),
      ...(this.upstreamInstances.get(`${routeId}#${upstreamId}`) ?? []),
    ];
    return instances.filter(instance=>this.websocketHandshakeHooks.get(instance)?.hasCallbacks())
      .map(instance=>({pluginName:instance.handler.pluginName,scopeKey:getScopeKey(instance.scope)}));
  }

  getWebSocketOwners(routeId: string, upstreamId?: string, serviceName?: string | readonly string[]): Array<{pluginName:string;scopeKey:string;hooks:PluginHooks['onWebSocketObservation']}> {
    if (!this.precompiled) this.precompileAllHooks();
    const candidates = [
      ...(upstreamId ? this.upstreamInstances.get(`${routeId}#${upstreamId}`) ?? [] : []),
      ...[...(typeof serviceName === 'string' ? [serviceName] : serviceName ?? [])].reverse().flatMap(name => this.serviceInstances.get(`${routeId}#${name}`) ?? []),
      ...(this.routeInstances.get(routeId) ?? []),
      ...this.globalInstances,
    ];
    const seen = new Set<string>();
    const owners: Array<{pluginName:string;scopeKey:string;hooks:PluginHooks['onWebSocketObservation']}> = [];
    for (const instance of candidates) {
      const name = instance.handler.pluginName;
      if (seen.has(name)) continue;
      seen.add(name);
      const hooks = this.websocketObservationHooks.get(instance);
      if (!hooks?.hasCallbacks()) continue;
      owners.push({ pluginName: name, scopeKey: getScopeKey(instance.scope), hooks });
    }
    return owners;
  }

  getAttemptObservationOwners(routeId: string, upstreamId?: string, serviceName?: string | readonly string[], context?: PluginBodyRequirementContext): AttemptObservationOwner[] {
    if (!this.precompiled) this.precompileAllHooks();
    const candidates = [
      ...(upstreamId ? this.upstreamInstances.get(`${routeId}#${upstreamId}`) ?? [] : []),
      ...[...(typeof serviceName === 'string' ? [serviceName] : serviceName ?? [])].reverse().flatMap(name => this.serviceInstances.get(`${routeId}#${name}`) ?? []),
      ...(this.routeInstances.get(routeId) ?? []),
      ...this.globalInstances,
    ];
    const seen = new Set<string>();
    const owners: AttemptObservationOwner[] = [];
    for (const instance of candidates) {
      const name = instance.handler.pluginName;
      if (seen.has(name)) continue;
      seen.add(name);
      const hooks = this.attemptObservationHooks.get(instance);
      if (!hooks?.hasCallbacks()) continue;
      const observe = context ? collectPluginBodyRequirements([{handlers:[instance.handler]} as PrecompiledHooks],context).observe : undefined;
      owners.push({ pluginName: name, scopeKey: getScopeKey(instance.scope), hooks, observe });
    }
    return owners;
  }

  /**
   * 获取路由级预编译 Hooks（不含上游插件）
   *
   * @param routeId 路由 ID
   * @returns 预编译的 Hooks
   */
  getRoutePrecompiledHooks(routeId: string): PrecompiledHooks | null {
    // 确保已预编译
    if (!this.precompiled) {
      this.precompileAllHooks();
    }

    const routePhase = this.getPrecompiledHooks(routeId, undefined).routePhase;
    return routePhase.handlers.length > 0 ? routePhase : null;
  }

  /** Request-log extensions belong to the entry route binding only. */
  getRequestLogHooks(routeId: string): PluginHooks | undefined {
    if (!this.precompiled) this.precompileAllHooks();
    return this.routePrecompiled.get(routeId)?.hooks;
  }

  /**
   * 预编译所有 Hooks
   *
   * 在应用启动时或配置变更后调用。
   * 为每个 scope 创建预编译的 Hooks。
   */
  precompileAllHooks(): void {
    if (this.precompiled) {
      return;
    }

    const startTime = performance.now();
    logger.info('Precompiling all hooks');

    // 1. 预编译全局 Hooks
    this.globalPrecompiled = this.buildPrecompiledHooks(this.globalInstances, 'global');

    // 2. 预编译路由级 Hooks
    for (const [routeId, instances] of this.routeInstances) {
      if (instances.length > 0) {
        this.routePrecompiled.set(
          routeId,
          this.buildPrecompiledHooks(instances, `route:${routeId}`)
        );
      }
    }

    for (const [key, instances] of this.serviceInstances) {
      if (instances.length > 0) {
        this.servicePrecompiled.set(
          key,
          this.buildPrecompiledHooks(instances, `service-phase:${key}`,true)
        );
      }
    }

    // 3. 预编译上游级 Hooks
    for (const [upstreamId, instances] of this.upstreamInstances) {
      if (instances.length > 0) {
        this.upstreamPrecompiled.set(
          upstreamId,
          this.buildPrecompiledHooks(instances, `upstream-phase:${upstreamId}`,true)
        );
      }
    }

    for (const instance of [
      ...this.globalInstances,
      ...Array.from(this.routeInstances.values()).flat(),
      ...Array.from(this.serviceInstances.values()).flat(),
      ...Array.from(this.upstreamInstances.values()).flat(),
    ]) {
      const isolatedHooks = createPluginHooks();
      instance.handler.register(isolatedHooks);
      this.dispatchRequestHooks.set(instance,isolatedHooks.onDispatchRequest);
      this.attemptObservationHooks.set(instance, isolatedHooks.onAttemptObservation);
      this.websocketObservationHooks.set(instance, isolatedHooks.onWebSocketObservation);
      this.websocketHandshakeHooks.set(instance, isolatedHooks.onWebSocketHandshake);
    }

    this.routeRequestPhases.clear();
    for(const routeId of this.routeInstances.keys())this.routeRequestPhases.set(routeId,this.buildRoutePhaseHooks(routeId));

    // 4. 清空组合缓存（下次请求时按需创建）
    this.combinedHooksCache.clear();
    this.phaseAwareCache.clear();

    this.precompiled = true;

    // 记录预编译时间指标
    this.lastPrecompileTime = Date.now();
    this.lastPrecompileDuration = performance.now() - startTime;

    logger.info({
      elapsed: `${this.lastPrecompileDuration.toFixed(2)}ms`,
      globalPlugins: this.globalPrecompiled?.handlers.length || 0,
      routeScopes: this.routePrecompiled.size,
      serviceScopes: this.servicePrecompiled.size,
      upstreamScopes: this.upstreamPrecompiled.size
    }, 'Hooks precompiled');
  }

  /**
   * 构建单个 scope 的预编译 Hooks
   */
  private buildPrecompiledHooks(
    instances: ScopedPluginInstance[],
    scope: string,
    deduplicateByName: boolean = false
  ): PrecompiledHooks {
    const startTime = performance.now();
    const hooks = createPluginHooks();
    const handlers: PluginHandler[] = [];
    if (scope === 'global') registerGatewayBuiltins(hooks);
    const registeredNames = new Set<string>();
    const unusedCollector = new SyncBailHook<[], true>('onRequestLog');

    for (const instance of instances) {
      if (deduplicateByName && registeredNames.has(instance.handler.pluginName)) {
        continue;
      }
      registeredNames.add(instance.handler.pluginName);
      const ownerKey = `${instance.handler.pluginName}\0${getScopeKey(instance.scope)}`;
      const registered = {...hooks};
      const collector = scope === 'global' && this.dependencies?.hasCapability(instance.handler.pluginName, 'requestLogging');
      if (!collector) registered.onRequestLog = unusedCollector;
      // Response RPCs reuse the host-authenticated dispatch scope and the
      // existing request lease; a scoped owner cannot issue background peer RPC.
      for (const name of ['onResponse', 'onRawResponse'] as const) {
        const hook = hooks[name];
        (registered as any)[name] = new Proxy(hook, {get: (object, key) => {
          if (key === 'tap' || key === 'tapPromise') return (label: string, callback: (...args: any[]) => any) =>
            (object[key] as any).call(object, label, (...args: any[]) => {
              const lease = this.requestLeases.getStore()?.get(ownerKey);
              const invocation = lease ? this.dispatchInvocations.get(lease) : undefined;
              const context = this.rpcContexts.get(ownerKey);
              return context && invocation && this.serviceHost.rpc
                ? this.serviceHost.runInInvocation(context, {...invocation, purpose: 'request', lease}, () => callback(...args))
                : callback(...args);
            });
          const value = Reflect.get(object, key); return typeof value === 'function' ? value.bind(object) : value;
        }});
      }
      instance.handler.register(registered);
      if (collector && (hooks.onRequestLog.getStats().tapCount !== 1 || hooks.onRequestLog.call() !== true)) {
        throw new Error('Exactly one active request logging provider must register onRequestLog');
      }
      handlers.push(instance.handler);
    }

    if (scope === 'global') validateGatewayProviders(hooks);
    const elapsed = performance.now() - startTime;
    logger.debug({
      scope,
      pluginCount: handlers.length,
      elapsed: `${elapsed.toFixed(2)}ms`
    }, 'Built precompiled hooks for scope');

    return {
      handlers,
      hooks,
        hasStreamCallbacks: hooks.onStreamChunk.hasCallbacks() || hooks.onFlushStream.hasCallbacks(),
      hasResponseCallbacks: hooks.onResponse.hasCallbacks(),
      hasRawResponseCallbacks: hooks.onRawResponse.hasCallbacks(),
      hasInterceptCallbacks: hooks.onInterceptRequest.hasCallbacks(),
      metadata: {
        createdAt: Date.now(),
        pluginCount: handlers.length,
        pluginNames: handlers.map(h => h.pluginName),
        scope
      }
    };
  }

  private buildEmptyPrecompiledHooks(): PrecompiledHooks {
    const hooks = createPluginHooks();

    return {
      handlers: [],
      hooks,
      hasStreamCallbacks: false,
      hasResponseCallbacks: false,
      hasRawResponseCallbacks: false,
      hasInterceptCallbacks: false,
      metadata: {
        createdAt: Date.now(),
        pluginCount: 0,
        pluginNames: [],
        scope: 'empty'
      }
    };
  }

  buildRoutePhaseHooks(routeId: string): PrecompiledHooks {
    const combinedHooks = createPluginHooks();
    const allHandlers: PluginHandler[] = [];
    const routeHandlers = (this.routeInstances.get(routeId) || []).map(i => i.handler);
    const routeNames = new Set(routeHandlers.map(handler => handler.pluginName));
    const globalHandlers = this.globalInstances
      .map(i => i.handler)
      .filter(handler => !routeNames.has(handler.pluginName));

    for (const handler of [...globalHandlers, ...routeHandlers]) {
      handler.register(combinedHooks);
      allHandlers.push(handler);
    }

    return {
      handlers: allHandlers,
      hooks: combinedHooks,
      hasStreamCallbacks: combinedHooks.onStreamChunk.hasCallbacks() || combinedHooks.onFlushStream.hasCallbacks(),
      hasResponseCallbacks: combinedHooks.onResponse.hasCallbacks(),
      hasRawResponseCallbacks: combinedHooks.onRawResponse.hasCallbacks(),
      hasInterceptCallbacks: combinedHooks.onInterceptRequest.hasCallbacks(),
      metadata: {
        createdAt: Date.now(),
        pluginCount: allHandlers.length,
        pluginNames: allHandlers.map(h => h.pluginName),
        scope: `route-phase:${routeId}`
      }
    };
  }

  buildServicePhaseHooks(routeId: string, serviceName: string): PrecompiledHooks | null {
    const key = `${routeId}#${serviceName}`;
    const instances = this.serviceInstances.get(key) || [];
    if (instances.length === 0) {
      return null;
    }

    return this.buildPrecompiledHooks(instances, `service-phase:${key}`, true);
  }

  buildUpstreamPhaseHooks(routeId: string, upstreamId: string): PrecompiledHooks {
    const key = `${routeId}#${upstreamId}`;
    const instances = this.upstreamInstances.get(key) || [];
    if (instances.length === 0) {
      return this.buildEmptyPrecompiledHooks();
    }

    return this.buildPrecompiledHooks(instances, `upstream-phase:${key}`, true);
  }

  buildInboundChain(routeId: string, upstreamId: string, serviceName?: string | readonly string[], adapter?: PrecompiledHooks): InboundChain {
    const upstreamHooks = this.upstreamPrecompiled.get(`${routeId}#${upstreamId}`);
    const serviceHooks = [...(typeof serviceName === 'string' ? [serviceName] : serviceName ?? [])].reverse().map(name => this.servicePrecompiled.get(`${routeId}#${name}`)).filter((phase): phase is PrecompiledHooks => !!phase);
    const routeHooks = this.routePrecompiled.get(routeId);
    const globalHooks = this.globalPrecompiled;

    return {
      onResponse: async (res: Response, ctx: any) => {
        let response = res;
        if (upstreamHooks) response = await upstreamHooks.hooks.onResponse.promise(response, ctx);
        for (const phase of serviceHooks) response = await phase.hooks.onResponse.promise(response, ctx);
        if (routeHooks) response = await routeHooks.hooks.onResponse.promise(response, ctx);
        if (globalHooks) response = await globalHooks.hooks.onResponse.promise(response, ctx);
        if (adapter) response = await adapter.hooks.onResponse.promise(response, ctx);
        return response;
      },
      onRawResponse: async (result, ctx) => {
        let current = result;
        if (upstreamHooks) current = await upstreamHooks.hooks.onRawResponse.promise(current, ctx);
        for (const phase of serviceHooks) current = await phase.hooks.onRawResponse.promise(current, ctx);
        if (routeHooks) current = await routeHooks.hooks.onRawResponse.promise(current, ctx);
        if (globalHooks) current = await globalHooks.hooks.onRawResponse.promise(current, ctx);
        if (adapter) current = await adapter.hooks.onRawResponse.promise(current, ctx);
        return current;
      },
      onStreamChunk: async (chunk: any, ctx: any) => {
        let chunks: any[] = [chunk];
        const phaseHooks = [upstreamHooks, ...serviceHooks, routeHooks, globalHooks, adapter];
        for (const precompiledHooks of phaseHooks) {
          if (!precompiledHooks) continue;

          const expanded: any[] = [];
          for (const currentChunk of chunks) {
            const result = await precompiledHooks.hooks.onStreamChunk.promise(currentChunk, ctx);
            expanded.push(...result);
          }
          chunks = expanded;
        }
        return chunks;
      },
      onFlushStream: async (chunks: any[], ctx: any) => {
        let result = chunks;
        if (upstreamHooks) result = await upstreamHooks.hooks.onFlushStream.promise(result, ctx);
        for (const phase of serviceHooks) result = await phase.hooks.onFlushStream.promise(result, ctx);
        if (routeHooks) result = await routeHooks.hooks.onFlushStream.promise(result, ctx);
        if (globalHooks) result = await globalHooks.hooks.onFlushStream.promise(result, ctx);
        if (adapter) result = await adapter.hooks.onFlushStream.promise(result, ctx);
        return result;
      },
      onError: async (ctx: any) => {
        if (upstreamHooks) await upstreamHooks.hooks.onError.promise(ctx);
        for (const phase of serviceHooks) await phase.hooks.onError.promise(ctx);
        if (routeHooks) await routeHooks.hooks.onError.promise(ctx);
        if (globalHooks) await globalHooks.hooks.onError.promise(ctx);
        if (adapter) await adapter.hooks.onError.promise(ctx);
      }
    };
  }

  /**
   * 清除指定 scope 的预编译缓存
   */
  private invalidatePrecompiledCache(routeId?: string, upstreamId?: string): void {
    // 清除组合缓存
    for (const key of this.combinedHooksCache.keys()) {
      if (routeId && key.includes(`route:${routeId}`)) {
        this.combinedHooksCache.delete(key);
      }
      if (upstreamId && key.includes(`upstream:${upstreamId}`)) {
        this.combinedHooksCache.delete(key);
      }
    }

    // 清除 scope 级别的预编译
    if (routeId) {
      this.routePrecompiled.delete(routeId);
      for (const key of this.servicePrecompiled.keys()) {
        if (key.startsWith(`${routeId}#`)) {
          this.servicePrecompiled.delete(key);
        }
      }
    }
    if (upstreamId) {
      for (const key of this.upstreamPrecompiled.keys()) {
        if (key === upstreamId || key.endsWith(`#${upstreamId}`)) {
          this.upstreamPrecompiled.delete(key);
        }
      }
    }
    this.phaseAwareCache.clear();
  }

  private warnForSameNameCrossScopePlugins(): void {
    const scopeMap = new Map<string, string[]>();
    const addScope = (pluginName: string, scopeDescription: string) => {
      const scopes = scopeMap.get(pluginName) || [];
      scopes.push(scopeDescription);
      scopeMap.set(pluginName, scopes);
    };

    for (const instance of this.globalInstances) {
      addScope(instance.handler.pluginName, 'global(phase:route)');
    }
    for (const [routeId, instances] of this.routeInstances) {
      for (const instance of instances) {
        addScope(instance.handler.pluginName, `route:${routeId}(phase:route)`);
      }
    }
    for (const [key, instances] of this.serviceInstances) {
      for (const instance of instances) {
        addScope(instance.handler.pluginName, `service:${key}(phase:service)`);
      }
    }
    for (const [key, instances] of this.upstreamInstances) {
      for (const instance of instances) {
        addScope(instance.handler.pluginName, `upstream:${key}(phase:upstream)`);
      }
    }

    for (const [pluginName, scopes] of scopeMap) {
      if (scopes.length > 1) {
        logger.warn({ pluginName, scopes }, 'Same-name plugin configured in multiple scopes - will execute independently per phase');
      }
    }
  }

  /** Captured by the host once for the complete logical request and all attempts. */
  getGatewayHooks(): PluginHooks {
    if (!this.precompiled) this.precompileAllHooks();
    return this.globalPrecompiled!.hooks;
  }

  getGlobalAdmissionHandlers(): readonly PluginHandler[] { return this.globalInstances.map(instance => instance.handler); }

  private routingConditionHandlers(): readonly PluginHandler[] {
    return this.globalInstances
      .map(instance => instance.handler)
      .filter(handler => this.dependencies?.hasCapability(handler.pluginName, 'routingConditions')
        || typeof handler.evaluateCondition === 'function'
        || typeof handler.evaluateConditionOutcome === 'function'
        || typeof handler.shouldIncludeCandidate === 'function'
        || typeof handler.conditionBodyDemand === 'function');
  }

  evaluateRoutingConditionOutcome(pluginName: string, input: PluginConditionInput): PluginConditionOutcome {
    const unavailable = { allowed: false, status: 503, error: `${pluginName}.unavailable` } as const;
    const handler = this.globalInstances.find(instance => instance.handler.pluginName === pluginName)?.handler;
    try {
      if (handler?.evaluateConditionOutcome) return handler.evaluateConditionOutcome(input);
      if (handler?.evaluateCondition) return handler.evaluateCondition(input) ? { allowed: true } : { allowed: false };
    } catch { return unavailable; }
    return unavailable;
  }

  evaluateRoutingCondition(pluginName: string, input: PluginConditionInput): boolean {
    return this.evaluateRoutingConditionOutcome(pluginName, input).allowed;
  }

  private evaluateBoundConditions(instances: readonly ScopedPluginInstance[], input: PluginCandidateFilterInput): PluginConditionOutcome {
    for (const { handler } of instances) {
      for (const key of handler.getBoundConditionKeys?.() ?? []) {
        const outcome = this.evaluateRoutingConditionOutcome(handler.pluginName, { ...input, key });
        if (!outcome.allowed) return outcome;
      }
    }
    return { allowed: true };
  }

  evaluateRouteConditions(routeScopeKey: string, input: PluginCandidateFilterInput, includeGlobal = true): PluginConditionOutcome {
    return this.evaluateBoundConditions([...(includeGlobal ? this.globalInstances : []), ...(this.routeInstances.get(routeScopeKey) ?? [])], input);
  }

  shouldIncludeRoutingCandidate(routeScopeKey: string, input: PluginCandidateFilterInput): boolean {
    const scoped = input.candidateKind === 'service' ? this.serviceInstances : this.upstreamInstances;
    if (!this.evaluateBoundConditions(scoped.get(`${routeScopeKey}#${input.candidateId}`) ?? [], input).allowed) return false;
    for (const handler of this.routingConditionHandlers()) {
      if (typeof handler.shouldIncludeCandidate !== 'function') continue;
      try {
        if (!handler.shouldIncludeCandidate(input)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  collectRoutingConditionBodyDemand(routeScopeKey: string, input: PluginConditionDemandInput & {
    readonly candidateServiceIds?: readonly string[];
    readonly candidateEndpointIds?: readonly string[];
  }): 'none' | 'json-read' {
    const instances = [
      ...(input.serviceIds.length === 0 ? [...this.globalInstances, ...(this.routeInstances.get(routeScopeKey) ?? [])] : []),
      ...[...input.serviceIds, ...input.candidateServiceIds ?? []]
        .flatMap(id => this.serviceInstances.get(`${routeScopeKey}#${id}`) ?? []),
      ...(input.candidateEndpointIds ?? []).flatMap(id => this.upstreamInstances.get(`${routeScopeKey}#${id}`) ?? []),
    ];
    const keys = new Map<string, Set<string>>();
    for (const { handler } of instances) {
      if (!handler.getBoundConditionKeys) continue;
      const set = keys.get(handler.pluginName) ?? new Set<string>();
      for (const key of handler.getBoundConditionKeys()) set.add(key);
      keys.set(handler.pluginName, set);
    }
    for (const handler of this.routingConditionHandlers()) {
      if (typeof handler.conditionBodyDemand !== 'function') continue;
      try {
        if (handler.conditionBodyDemand({ ...input, boundKeys: [...keys.get(handler.pluginName) ?? []] }) === 'json-read') return 'json-read';
      } catch {
        return 'json-read';
      }
    }
    return 'none';
  }

  /** Entry plugins retained across dispatch/session work even when the final route differs. */
  getRoutePluginOwners(routeId:string,dispatchOnly=false):Array<{pluginName:string;scopeKey:string}> {
    if(!this.precompiled)this.precompileAllHooks();
    return (this.routeInstances.get(routeId) ?? []).filter(instance=>{
      if(!dispatchOnly)return true;
      return this.dispatchRequestHooks.get(instance)?.hasCallbacks();
    }).map(instance=>({pluginName:instance.handler.pluginName,scopeKey:getScopeKey(instance.scope)}));
  }

  /** Dispatch and deferred response callbacks share the retained entry owner's RPC authority. */
  async dispatchRequest(routeId:string,input:import('./gateway/contracts').DispatchRequestInput,callee:unknown):Promise<import('./gateway/contracts').DispatchRequestDecision|undefined> {
    if(!this.precompiled)this.precompileAllHooks();
    for(const instance of this.routeInstances.get(routeId) ?? []){
      const hooks=this.dispatchRequestHooks.get(instance);
      if(!hooks?.hasCallbacks())continue;
      const context=this.rpcContexts.get(`${instance.handler.pluginName}\0${getScopeKey(instance.scope)}`);
      const lease=this.requestLeases.getStore()?.get(`${instance.handler.pluginName}\0${getScopeKey(instance.scope)}`);
      if (lease) this.dispatchInvocations.set(lease, {callee, signal: input.signal});
      const invoke=<T>(run:()=>T):T=>context && this.serviceHost.rpc ? this.serviceHost.runInInvocation(context,{purpose:'request',callee,signal:input.signal,lease},run):run();
      const result=await invoke(()=>hooks.promise(input));
      if(!result)continue;
      const wrapAdapter=(adapter:import('./plugin.types').Plugin):import('./plugin.types').Plugin=>({handlesNonJsonSSE:adapter.handlesNonJsonSSE,bodyRequirements:adapter.bodyRequirements.bind(adapter),register(target){
        const wrapped={...target};
        for(const name of ['onResponse','onStreamChunk','onFlushStream','onRawResponse','onError'] as const){
          const hook=target[name];
          (wrapped as any)[name]=new Proxy(hook,{get(object,key){
            if(key==='tap' || key==='tapPromise')return (label:string,callback:(...args:any[])=>any)=>(object[key] as any).call(object,label,(...args:any[])=>invoke(()=>callback(...args)));
            const value=Reflect.get(object,key);return typeof value==='function'?value.bind(object):value;
          }});
        }
        adapter.register(wrapped);
      }});
      return {...result,pluginName:instance.handler.pluginName,adapter:result.adapter?wrapAdapter(result.adapter):undefined,
        prepareRequest:result.prepareRequest?async preparation=>{
          const prepared=await invoke(()=>result.prepareRequest!(preparation));
          return {...prepared,adapter:prepared.adapter?wrapAdapter(prepared.adapter):undefined};
        }:undefined};
    }
  }

  getDeclaredDispatchTargets(routeId: string): import('./gateway/contracts').GatewayDispatchTarget[] {
    return (this.routeInstances.get(routeId) ?? []).flatMap(instance => declaredDispatchTargets(instance.config.options ?? {}, this.pluginClasses.get(instance.handler.pluginName)?.configSchema ?? []));
  }

  // ============ 生命周期管理 ============

  /**
   * 从配置初始化所有插件实例
   *
   * @param config 应用配置
   */
  async initializeFromConfig(config: {
    logging?: { redaction?: RedactionCatalog };
    plugins?: Array<PluginConfig | string>;
    routes?: Array<{
      id?: string;
      path: string;
      plugins?: Array<PluginConfig | string>;
      endpoints?: Endpoint[];
      service_references?: ServiceReference[];
      upstreams?: Array<{
        id?: string;
        target: string;
        plugins?: Array<PluginConfig | string>;
        [key: string]: any; // 允许额外字段
      }>;
      [key: string]: any; // 允许额外字段
    }>;
    services?: Service[];
    [key: string]: any; // 允许额外字段
  }, dependencies?: PluginDependencyGraph, signal?: AbortSignal): Promise<{ success: number; failed: number }> {
    signal?.throwIfAborted();
    this.dependencies = dependencies;
    this.redactionCatalog = config.logging?.redaction;
    if (dependencies) {
      this.setServiceDependencies(dependencies.declarations());
      this.serviceHost.setDeclarations(dependencies.serviceDeclarations());
    }
    this.initStartTime = Date.now();
    const startTime = performance.now();
    logger.info('Initializing scoped plugin registry from config');

    // 早期返回：空配置
    const hasPlugins = (config.plugins?.length ?? 0) > 0;
    const hasRoutes = (config.routes?.length ?? 0) > 0;
    if (!hasPlugins && !hasRoutes) {
      logger.info('No user plugins configured, assembling gateway providers');
      this.initEndTime = Date.now();
      this.precompileAllHooks();
      return { success: 0, failed: 0 };
    }

    // Real, bounded await of the host's startup gate: the graph is updated and
    // declarations are installed, but no plugin handler exists yet, so nothing
    // can consume a remote service before the directory is actually loaded.
    if (this.beforeBootstrapHook !== null) {
      const hook = this.beforeBootstrapHook;
      const controller = new AbortController();
      try {
        await hook(controller.signal);
      } finally {
        controller.abort('before-bootstrap gate completed');
      }
    }
    signal?.throwIfAborted();

    // 辅助函数：记录失败
    const recordFailure = (pluginName: string, error: Error) => {
      const existing = this.initFailures.get(pluginName) || { count: 0, lastError: '', lastTime: 0 };
      this.initFailures.set(pluginName, {
        count: existing.count + 1,
        lastError: error.message,
        lastTime: Date.now()
      });
      this.recordRuntimeFailure(pluginName, error);
    };

    let successCount = 0;
    let failedCount = 0;

    // Initialize providers before consumers; Hook priority remains unchanged.
    const orderBindings = (bindings: readonly (PluginConfig | string)[]): (PluginConfig | string)[] => {
      const ordered = [...bindings];
      if (dependencies) {
        const order = new Map(dependencies.initializationOrder(ordered.map(binding => typeof binding === 'string' ? binding : binding.name), 'worker').map((name, index) => [name, index]));
        ordered.sort((left, right) => order.get(typeof left === 'string' ? left : left.name)! - order.get(typeof right === 'string' ? right : right.name)!);
      }
      return ordered;
    };
    const globalPlugins = orderBindings(config.plugins || []);
    // 1. 加载全局插件
    for (const pluginConfig of globalPlugins) {
      const normalized = normalizePluginConfig(pluginConfig);
      const result = await this.createInstanceWithRetry({ type: 'global' }, normalized, this.initRetryCount, signal);
      if (result.success) {
        successCount++;
        this.clearRuntimeFailure(normalized.name);
      } else {
        failedCount++;
        recordFailure(normalized.name, result.error!);
        logger.error({ error: result.error, pluginConfig }, 'Failed to create global plugin instance after retries');
      }
    }

    // 2. 加载路由级插件
    for (const route of config.routes || []) {
      const routeId = route.path;

      for (const pluginConfig of orderBindings(route.plugins || [])) {
        const normalized = normalizePluginConfig(pluginConfig);
        const result = await this.createInstanceWithRetry({ type: 'route', routeId }, normalized, this.initRetryCount, signal);
        if (result.success) {
          successCount++;
          this.clearRuntimeFailure(normalized.name);
        } else {
          failedCount++;
          recordFailure(normalized.name, result.error!);
          logger.error({ error: result.error, pluginConfig, routeId }, 'Failed to create route plugin instance after retries');
        }
      }

      const dispatchServices = this.getDeclaredDispatchTargets(routeId).filter(target => target.type === 'service').map(target => config.services?.find(service => service.id === target.id)).filter((service): service is Service => !!service);
      const roots = {...route, service_references:[...(route.service_references ?? []),...dispatchServices.map(service => ({id:`dispatch:${service.id}`,service_id:service.id!,position:0,weight:100,priority:1,is_disabled:false}))]};
      const relatedServices = resolveReachableServices(roots,config.services);
      for (const service of relatedServices) {
        if (service?.plugins?.length) {
          const serviceName = service.id;

          for (const pluginConfig of orderBindings(service.plugins)) {
            const normalized = normalizePluginConfig(pluginConfig);
            const result = await this.createInstanceWithRetry({ type: 'service', routeId, serviceName }, normalized, this.initRetryCount, signal);
            if (result.success) {
              successCount++;
              this.clearRuntimeFailure(normalized.name);
            } else {
              failedCount++;
              recordFailure(normalized.name, result.error!);
              logger.error({ error: result.error, pluginConfig, routeId, serviceName }, 'Failed to create service plugin instance after retries');
            }
          }
        }
      }

      // Compile endpoint scopes across the reachable DAG once, without changing selection layers.
      const endpoints = resolveReachableEndpoints(roots, config.services);

      for (const [upstreamIndex, upstream] of endpoints.entries()) {
        const upstreamId = upstream.id || String(upstreamIndex); // Use config id or fallback to index

        if (upstream.provider !== undefined) {
          const providerConfig: PluginConfig = { name: upstream.provider.plugin, enabled: true };
          const providerResult = await this.createInstanceWithRetry(
            { type: 'upstream', routeId, upstreamId },
            providerConfig,
            this.initRetryCount,
            signal,
            upstream.provider,
          );
          if (providerResult.success) {
            successCount++;
            this.clearRuntimeFailure(providerConfig.name);
          } else {
            failedCount++;
            recordFailure(providerConfig.name, providerResult.error!);
            logger.error({
              error: providerResult.error,
              pluginConfig: providerConfig,
              routeId,
              upstreamId,
              upstreamIndex,
              upstreamTarget: upstream.target,
              provider: upstream.provider,
            }, 'Failed to create endpoint provider instance after retries');
          }
        }

        for (const pluginConfig of orderBindings(upstream.plugins || [])) {
          const normalized = normalizePluginConfig(pluginConfig);
          // 🔧 upstream scope 现在包含 routeId，确保插件隔离到 route+upstream 组合
          const result = await this.createInstanceWithRetry({ type: 'upstream', routeId, upstreamId }, normalized, this.initRetryCount, signal);
          if (result.success) {
            successCount++;
            this.clearRuntimeFailure(normalized.name);
          } else {
            failedCount++;
            recordFailure(normalized.name, result.error!);
            logger.error({
              error: result.error,
              pluginConfig,
              routeId,
              upstreamId,
              upstreamIndex,
              upstreamTarget: upstream.target
            }, 'Failed to create upstream plugin instance after retries');
          }
        }
      }
    }

    signal?.throwIfAborted();
    this.warnForSameNameCrossScopePlugins();

    // 4. 预编译所有 Hooks
    this.precompileAllHooks();

    this.initEndTime = Date.now();
    const elapsed = performance.now() - startTime;
    logger.info(
      {
        elapsed: `${elapsed.toFixed(2)}ms`,
        success: successCount,
        failed: failedCount,
        global: this.globalInstances.length,
        routes: this.routeInstances.size,
        services: this.serviceInstances.size,
        upstreams: this.upstreamInstances.size,
        totalHandlers: this.getTotalHandlerCount(),
        cachedCombinations: this.combinedHooksCache.size
      },
      'Scoped plugin registry initialized'
    );

    return { success: successCount, failed: failedCount };
  }

  // ============ 配置热更新 ============

  /**
   * 获取热更新锁
   * 使用 Promise 链实现简单的互斥锁
   */
  private async acquireHotReloadLock(lockKey: string): Promise<() => void> {
    // 等待当前锁释放
    const currentLock = this.hotReloadLocks.get(lockKey);
    if (currentLock) {
      await currentLock;
    }

    // 创建新的锁
    let releaseLock: () => void;
    const newLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.hotReloadLocks.set(lockKey, newLock);

    // 返回释放函数
    return () => {
      this.hotReloadLocks.delete(lockKey);
      releaseLock!();
    };
  }

  /**
   * 延迟销毁旧的 handler 实例
   * 等待正在处理的请求完成后再销毁
   *
   * @param instances 要销毁的实例列表
   * @param context 日志上下文信息
   * @param delayMs 延迟时间（毫秒），默认 DEFAULT_CONFIG.HOT_RELOAD_DESTROY_DELAY_MS
   */
  private scheduleHandlerDestruction(
    instances: ScopedPluginInstance[],
    context: { routeId?: string; upstreamId?: string },
    delayMs: number = this.hotReloadDestroyDelayMs
  ): void {
    if (instances.length === 0) return;

    setTimeout(async () => {
      for (const instance of instances) {
        try {
          await this.serviceHost.dispose(instance.handler.pluginName, getScopeKey(instance.scope));
          if (instance.handler.destroy) {
            await instance.handler.destroy();
          }
        } catch (error) {
          logger.error(
            { error, pluginName: instance.handler.pluginName },
            'Error destroying old handler during hot reload'
          );
        }
      }
      logger.debug({ ...context, destroyedCount: instances.length }, 'Old handlers destroyed');
    }, delayMs);
  }

  /**
   * 热更新路由的插件配置
   *
   * @param routeId 路由 ID
   * @param newPluginConfigs 新的插件配置
   */
  async hotReloadRoutePlugins(routeId: string, newPluginConfigs: PluginConfig[]): Promise<void> {
    const scope: PluginScope = { type: 'route', routeId };
    const lockKey = getScopeKey(scope);
    const releaseLock = await this.acquireHotReloadLock(lockKey);

    try {
      logger.info({ routeId }, 'Hot reloading route plugins');

      // 1. 获取旧的实例
      const oldInstances = this.routeInstances.get(routeId) || [];

      // 2. 创建新的实例列表
      const newInstances: ScopedPluginInstance[] = [];
      let hasCreationFailure = false;

      for (const pluginConfig of newPluginConfigs) {
        try {
          const pluginClass = pluginConfig.path
            ? await this.loadPluginClass(pluginConfig.path)
            : await this.ensurePluginClassLoaded(pluginConfig);
          const scope: PluginScope = { type: 'route', routeId };
          const config = this.validatedPluginOptions(pluginClass, pluginConfig, scope);
          const initContext = await this.createInitContext(pluginClass.name, config, scope);
          Object.defineProperty(initContext, 'initializationKind', { value: 'configured', enumerable: true });
          const handler = await pluginClass.createHandler(config, initContext);
          assertBodyContract(handler);
          this.serviceHost.markReady(pluginClass.name, getScopeKey(scope));

          newInstances.push({
            scope,
            handler,
            priority: (pluginConfig.options?.priority as number | undefined) ?? handler.priority ?? 0,
            config: pluginConfig
          });
          this.clearRuntimeFailure(pluginClass.name);
        } catch (error) {
          hasCreationFailure = true;
          this.recordRuntimeFailure(pluginConfig.name, error);
          logger.error({ error, pluginConfig, routeId }, 'Failed to create route plugin during hot reload');
        }
      }

      if (hasCreationFailure && newInstances.length === 0 && oldInstances.length > 0) {
        logger.warn({ routeId, failedPlugins: newPluginConfigs.map(pluginConfig => pluginConfig.name) }, 'Route hot reload kept existing serving generation because replacement creation failed');
        return;
      }

      // 3. 按优先级排序
      sortByPriority(newInstances);

      // 4. 原子替换
      this.routeInstances.set(routeId, newInstances);

      // 5. 清除相关缓存
      this.invalidatePrecompiledCache(routeId);
      this.precompiled = false;

      // 6. 重新预编译
      this.precompileAllHooks();

      // 7. 延迟销毁旧实例（等待正在处理的请求完成）
      this.scheduleHandlerDestruction(oldInstances, { routeId });

      logger.info({
        routeId,
        oldCount: oldInstances.length,
        newCount: newInstances.length
      }, 'Route plugins hot reloaded');
    } finally {
      releaseLock();
    }
  }

  /**
   * 热更新上游的插件配置
   *
   * @param routeId 路由 ID
   * @param upstreamId 上游 ID
   * @param newPluginConfigs 新的插件配置
   */
  async hotReloadUpstreamPlugins(routeId: string, upstreamId: string, newPluginConfigs: PluginConfig[]): Promise<void> {
    const scope: PluginScope = { type: 'upstream', routeId, upstreamId };
    const lockKey = getScopeKey(scope);
    const releaseLock = await this.acquireHotReloadLock(lockKey);

    try {
      logger.info({ routeId, upstreamId }, 'Hot reloading upstream plugins');

      // 1. 获取旧的实例（使用复合 key）
      const upstreamKey = `${routeId}#${upstreamId}`;
      const oldInstances = this.upstreamInstances.get(upstreamKey) || [];

      // 2. 创建新的实例列表
      const newInstances: ScopedPluginInstance[] = [];
      let hasCreationFailure = false;

      for (const pluginConfig of newPluginConfigs) {
        try {
          const pluginClass = pluginConfig.path
            ? await this.loadPluginClass(pluginConfig.path)
            : await this.ensurePluginClassLoaded(pluginConfig);
          const scope: PluginScope = { type: 'upstream', routeId, upstreamId };
          const config = this.validatedPluginOptions(pluginClass, pluginConfig, scope);
          const initContext = await this.createInitContext(pluginClass.name, config, scope);
          Object.defineProperty(initContext, 'initializationKind', { value: 'configured', enumerable: true });
          const handler = await pluginClass.createHandler(config, initContext);
          assertBodyContract(handler);
          this.serviceHost.markReady(pluginClass.name, getScopeKey(scope));

          newInstances.push({
            scope,
            handler,
            priority: (pluginConfig.options?.priority as number | undefined) ?? handler.priority ?? 0,
            config: pluginConfig
          });
          this.clearRuntimeFailure(pluginClass.name);
        } catch (error) {
          hasCreationFailure = true;
          this.recordRuntimeFailure(pluginConfig.name, error);
          logger.error({ error, pluginConfig, routeId, upstreamId }, 'Failed to create upstream plugin during hot reload');
        }
      }

      if (hasCreationFailure && newInstances.length === 0 && oldInstances.length > 0) {
        logger.warn({ routeId, upstreamId, failedPlugins: newPluginConfigs.map(pluginConfig => pluginConfig.name) }, 'Upstream hot reload kept existing serving generation because replacement creation failed');
        return;
      }

      // 3. 按优先级排序
      sortByPriority(newInstances);

      // 4. 原子替换（使用复合 key）
      this.upstreamInstances.set(upstreamKey, newInstances);

      // 5. 清除相关缓存
      this.invalidatePrecompiledCache(routeId, upstreamId);
      this.precompiled = false;

      // 6. 重新预编译
      this.precompileAllHooks();

      // 7. 延迟销毁旧实例
      this.scheduleHandlerDestruction(oldInstances, { routeId, upstreamId });

      logger.info({
        routeId,
        upstreamId,
        oldCount: oldInstances.length,
        newCount: newInstances.length
      }, 'Upstream plugins hot reloaded');
    } finally {
      releaseLock();
    }
  }

  /**
   * 为路由动态创建插件实例
   * 用于兼容现有的按需加载逻辑
   */
  async ensureRoutePluginsLoaded(routeId: string, pluginConfigs: PluginConfig[]): Promise<void> {
    // 检查是否已经加载
    const existingInstances = this.routeInstances.get(routeId) || [];
    const existingNames = new Set(existingInstances.map(i => i.handler.pluginName));

    for (const pluginConfig of pluginConfigs) {
      const pluginName = typeof pluginConfig === 'string' ? pluginConfig : pluginConfig.name;

      if (!existingNames.has(pluginName)) {
        try {
          const config = typeof pluginConfig === 'string' ? { name: pluginConfig } : pluginConfig;
          await this.createInstance({ type: 'route', routeId }, config);
        } catch (error) {
          logger.error({ error, pluginConfig, routeId }, 'Failed to create route plugin instance');
        }
      }
    }
  }

  /**
   * 获取总处理器数量
   */
  private getTotalHandlerCount(): number {
    let count = this.globalInstances.length;
    for (const instances of this.routeInstances.values()) {
      count += instances.length;
    }
    for (const instances of this.serviceInstances.values()) {
      count += instances.length;
    }
    for (const instances of this.upstreamInstances.values()) {
      count += instances.length;
    }
    return count;
  }

  /**
   * 销毁所有实例
   *
   * @param timeoutMs 单个插件销毁超时时间（默认 DEFAULT_CONFIG.DESTROY_TIMEOUT_MS）
   */
  destroy(timeoutMs: number = DEFAULT_CONFIG.DESTROY_TIMEOUT_MS): Promise<void> {
    // One shared attempt: a failed teardown keeps its rejection instead of a
    // later call reporting success after `destroyed` was already set.
    if (this.destroyTask === null) this.destroyTask = this.destroyInstances(timeoutMs);
    return this.destroyTask;
  }

  private async destroyInstances(timeoutMs: number): Promise<void> {
    this.destroyed = true;

    logger.info('Destroying scoped plugin registry');

    const allInstances = [
      ...this.globalInstances,
      ...Array.from(this.routeInstances.values()).flat(),
      ...Array.from(this.serviceInstances.values()).flat(),
      ...Array.from(this.upstreamInstances.values()).flat()
    ];

    // 带超时的销毁函数
    const destroyWithTimeout = async (instance: ScopedPluginInstance): Promise<void> => {
      let cleanupFailure: PluginServiceCleanupError | undefined;
      try { await this.serviceHost.dispose(instance.handler.pluginName, getScopeKey(instance.scope)); }
      catch (error) {
        // Referenced/draining contexts remain live; only a completed revoke permits teardown.
        if (!(error instanceof PluginServiceCleanupError)) throw error;
        cleanupFailure = error;
      }
      if (!instance.handler.destroy) { if (cleanupFailure) throw cleanupFailure; return; }

      try {
        const destroyPromise = instance.handler.destroy();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeoutPromise = new Promise<void>((_, reject) => {
            timeout = setTimeout(() => reject(new Error(`Destroy timeout after ${timeoutMs}ms`)), timeoutMs);
          });
          await Promise.race([destroyPromise, timeoutPromise]);
        } finally {
          clearTimeout(timeout);
        }
      } catch (error) {
        // Destroy failure is cleanup evidence: propagate, never report a clean
        // registry after a handler or its timeout did not settle.
        logger.error(
          { error, pluginName: instance.handler.pluginName },
          'Error destroying plugin handler'
        );
        throw error;
      }
      if (cleanupFailure) throw cleanupFailure;
    };

    // Consumer handlers must release their references before providers are destroyed.
    const order = new Map(this.serviceHost.disposalOrder().map((owner, index) => [`${owner.plugin}\0${owner.scope}`, index]));
    allInstances.sort((left, right) => (order.get(`${left.handler.pluginName}\0${getScopeKey(left.scope)}`) ?? Number.MAX_SAFE_INTEGER) - (order.get(`${right.handler.pluginName}\0${getScopeKey(right.scope)}`) ?? Number.MAX_SAFE_INTEGER));
    const failures: unknown[] = [];
    for (const instance of allInstances) { try { await destroyWithTimeout(instance); } catch (error) { failures.push(error); } }

    // 清理所有数据结构
    this.globalInstances = [];
    this.routeInstances.clear();
    this.serviceInstances.clear();
    this.upstreamInstances.clear();
    this.pluginClasses.clear();
    this.pluginTranslations.clear();

    // 清理预编译缓存
    this.globalPrecompiled = null;
    this.routePrecompiled.clear();
    this.servicePrecompiled.clear();
    this.upstreamPrecompiled.clear();
    this.combinedHooksCache.clear();
    this.phaseAwareCache.clear();
    this.precompiled = false;

    // 清理热更新锁
    this.hotReloadLocks.clear();

    // 重置可观测性指标
    this.initStartTime = 0;
    this.initEndTime = 0;
    this.lastPrecompileTime = 0;
    this.lastPrecompileDuration = 0;
    this.initFailures.clear();
    this.runtimeFailures.clear();

    // A partial instance that was never installed still belongs to this
    // registry's cleanup: teardown must not report success after it failed.
    if (this.initializationCleanupFailure !== undefined) failures.push(this.initializationCleanupFailure);

    logger.info({ destroyedCount: allInstances.length }, 'Scoped plugin registry destroyed');
    if (failures.length) throw new AggregateError(failures, 'Scoped plugin registry cleanup failed');
  }

  // ============ 查询接口 ============

  /**
   * 获取所有已加载的插件类元数据
   */
  getAllPluginsMetadata(): Array<{
    name: string;
    version: string;
    description?: string;
    metadata?: PluginMetadata;
    instances: {
      global: number;
      route: number;
      service: number;
      upstream: number;
    };
  }> {
    const result = [];

    for (const [name, pluginClass] of this.pluginClasses) {
      const globalCount = this.globalInstances.filter(i => i.handler.pluginName === name).length;
      const routeCount = Array.from(this.routeInstances.values())
        .flat()
        .filter(i => i.handler.pluginName === name).length;
      const serviceCount = Array.from(this.serviceInstances.values())
        .flat()
        .filter(i => i.handler.pluginName === name).length;
      const upstreamCount = Array.from(this.upstreamInstances.values())
        .flat()
        .filter(i => i.handler.pluginName === name).length;

      result.push({
        name,
        version: pluginClass.version,
        description: pluginClass.metadata?.description,
        metadata: pluginClass.metadata,
        instances: {
          global: globalCount,
          route: routeCount,
          service: serviceCount,
          upstream: upstreamCount
        }
      });
    }

    return result;
  }

  /**
   * 获取所有插件的翻译内容
   */
  getAllPluginTranslations(): Record<string, any> {
    const result: Record<string, any> = {};

    for (const [pluginName, translations] of this.pluginTranslations) {
      for (const [locale, messages] of Object.entries(translations)) {
        if (!result[locale]) {
          result[locale] = { plugins: {} };
        }
        if (!result[locale].plugins) {
          result[locale].plugins = {};
        }
        result[locale].plugins[pluginName] = messages;
      }
    }

    return result;
  }

  /**
   * 获取插件系统的运行时统计信息
   *
   * 返回的统计信息用于监控、调试和 API 端点。
   *
   * 包含的信息：
   * - 插件类数量和实例分布（global/route/upstream）
   * - 预编译缓存状态
   * - 可观测性指标（初始化时间、预编译耗时、失败统计）
   *
   * @returns 统计信息对象，可直接序列化为 JSON
   *
   * @example
   * ```typescript
   * const stats = registry.getStats();
   * console.log(stats.totalHandlers);  // 总 handler 数量
   * console.log(stats.observability.initializationTime);  // 初始化耗时（ms）
   * ```
   */
  getStats() {
    // 计算每个插件的实例分布（优化：单次遍历，O(n) 复杂度）
    const pluginInstanceCounts: Record<string, { global: number; route: number; service: number; upstream: number }> = {};

    // 初始化计数器
    for (const [name] of this.pluginClasses) {
      pluginInstanceCounts[name] = { global: 0, route: 0, service: 0, upstream: 0 };
    }

    // 遍历 global 实例
    for (const instance of this.globalInstances) {
      const name = instance.handler.pluginName;
      if (pluginInstanceCounts[name]) {
        pluginInstanceCounts[name].global++;
      }
    }

    // 遍历 route 实例
    for (const instances of this.routeInstances.values()) {
      for (const instance of instances) {
        const name = instance.handler.pluginName;
        if (pluginInstanceCounts[name]) {
          pluginInstanceCounts[name].route++;
        }
      }
    }

    for (const instances of this.serviceInstances.values()) {
      for (const instance of instances) {
        const name = instance.handler.pluginName;
        if (pluginInstanceCounts[name]) {
          pluginInstanceCounts[name].service++;
        }
      }
    }

    // 遍历 upstream 实例
    for (const instances of this.upstreamInstances.values()) {
      for (const instance of instances) {
        const name = instance.handler.pluginName;
        if (pluginInstanceCounts[name]) {
          pluginInstanceCounts[name].upstream++;
        }
      }
    }

    // 转换 initFailures 为普通对象
    const initFailuresObj: Record<string, { count: number; lastError: string; lastTime: number }> = {};
    for (const [name, failure] of this.initFailures) {
      initFailuresObj[name] = failure;
    }

    const runtimeFailuresObj: Record<string, {
      loadState: 'degraded' | 'quarantined';
      failureReason: string;
      failureCode: 'runtime-load-failure';
      lastTime: number;
    }> = {};
    for (const [name, failure] of this.runtimeFailures) {
      runtimeFailuresObj[name] = failure;
    }

    return {
      pluginClasses: this.pluginClasses.size,
      globalInstances: this.globalInstances.length,
      routeInstances: this.routeInstances.size,
      serviceInstances: this.serviceInstances.size,
      upstreamInstances: this.upstreamInstances.size,
      totalHandlers: this.getTotalHandlerCount(),
      precompiled: this.precompiled,
      precompiledCache: {
        global: this.globalPrecompiled ? 1 : 0,
        route: this.routePrecompiled.size,
        service: this.servicePrecompiled.size,
        upstream: this.upstreamPrecompiled.size,
        combined: this.combinedHooksCache.size,
        phaseAware: this.phaseAwareCache.size
      },
      destroyed: this.destroyed,

      // 可观测性指标
      observability: {
        // 初始化时间
        initializationTime: this.initEndTime > 0 ? this.initEndTime - this.initStartTime : null,
        initStartTime: this.initStartTime > 0 ? new Date(this.initStartTime).toISOString() : null,
        initEndTime: this.initEndTime > 0 ? new Date(this.initEndTime).toISOString() : null,

        // 预编译时间
        lastPrecompileTime: this.lastPrecompileTime > 0 ? new Date(this.lastPrecompileTime).toISOString() : null,
        lastPrecompileDurationMs: this.lastPrecompileDuration > 0 ? Math.round(this.lastPrecompileDuration * 100) / 100 : null,

        // 失败统计
        initFailures: initFailuresObj,
        totalInitFailures: this.initFailures.size,
        runtimeFailures: runtimeFailuresObj,
        totalRuntimeFailures: this.runtimeFailures.size,

        // 每个插件的实例分布
        pluginInstanceCounts
      }
    };
  }

  /**
   * 获取全局作用域的插件实例列表
   * 用于 API 委派：只有 global scope 的插件才能处理 API 请求
   */
  getGlobalInstances(): ScopedPluginInstance[] {
    return this.globalInstances;
  }

  getPluginRuntimeStateSnapshot(pluginName: string): PluginRuntimeStateSnapshot {
    const servingScopes: PluginScope[] = [];

    if (this.globalInstances.some((instance) => instance.handler.pluginName === pluginName)) {
      servingScopes.push({ type: 'global' });
    }

    for (const [routeId, instances] of this.routeInstances.entries()) {
      if (instances.some((instance) => instance.handler.pluginName === pluginName)) {
        servingScopes.push({ type: 'route', routeId });
      }
    }

    for (const [compositeKey, instances] of this.serviceInstances.entries()) {
      if (!instances.some((instance) => instance.handler.pluginName === pluginName)) {
        continue;
      }

      const [routeId, serviceName] = compositeKey.split('#');
      if (routeId && serviceName) {
        servingScopes.push({ type: 'service', routeId, serviceName });
      }
    }

    for (const [compositeKey, instances] of this.upstreamInstances.entries()) {
      if (!instances.some((instance) => instance.handler.pluginName === pluginName)) {
        continue;
      }

      const [routeId, upstreamId] = compositeKey.split('#');
      if (routeId && upstreamId) {
        servingScopes.push({ type: 'upstream', routeId, upstreamId });
      }
    }

    const runtimeFailure = this.runtimeFailures.get(pluginName);
    if (servingScopes.length === 0 && runtimeFailure) {
        return createPluginRuntimeStateSnapshot({
          pluginName,
          loadState: runtimeFailure.loadState,
          servingScopes,
          failureReason: runtimeFailure.failureReason,
          failureCode: runtimeFailure.failureCode,
        });
      }

    return createPluginRuntimeStateSnapshot({
      pluginName,
      loadState: this.pluginClasses.has(pluginName) ? 'loaded' : 'not-loaded',
      servingScopes,
    });
  }

  getAllPluginRuntimeStateSnapshots(): Map<string, PluginRuntimeStateSnapshot> {
    const pluginNames = new Set<string>([
      ...this.pluginClasses.keys(),
      ...this.runtimeFailures.keys(),
      ...this.globalInstances.map((instance) => instance.handler.pluginName),
      ...Array.from(this.routeInstances.values()).flat().map((instance) => instance.handler.pluginName),
      ...Array.from(this.serviceInstances.values()).flat().map((instance) => instance.handler.pluginName),
      ...Array.from(this.upstreamInstances.values()).flat().map((instance) => instance.handler.pluginName),
    ]);

    return new Map(
      Array.from(pluginNames)
        .sort((left, right) => left.localeCompare(right))
        .map((pluginName) => [pluginName, this.getPluginRuntimeStateSnapshot(pluginName)]),
    );
  }

}

// ============ 单例管理 ============

let scopedPluginRegistry: ScopedPluginRegistry | null = null;

/**
 * 获取全局 ScopedPluginRegistry 实例
 */
export function getScopedPluginRegistry(): ScopedPluginRegistry | null {
  return scopedPluginRegistry;
}

/**
 * 初始化全局 ScopedPluginRegistry 实例
 */
export function initScopedPluginRegistry(configBasePath?: string): ScopedPluginRegistry {
  if (scopedPluginRegistry) {
    logger.warn('ScopedPluginRegistry already initialized, returning existing instance');
    return scopedPluginRegistry;
  }

  scopedPluginRegistry = new ScopedPluginRegistry(configBasePath);
  logger.info('Global ScopedPluginRegistry initialized');
  return scopedPluginRegistry;
}

export function setScopedPluginRegistry(registry: ScopedPluginRegistry | null): void {
  scopedPluginRegistry = registry;
}

/**
 * 销毁全局 ScopedPluginRegistry 实例
 */
export async function destroyScopedPluginRegistry(): Promise<void> {
  if (scopedPluginRegistry) {
    await scopedPluginRegistry.destroy();
    scopedPluginRegistry = null;
    logger.info('Global ScopedPluginRegistry destroyed');
  }
}
