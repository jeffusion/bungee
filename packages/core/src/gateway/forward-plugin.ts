import { redactHeaderRecord } from '../logger/sensitive-headers';
import { messageForLog, urlForLog } from '../logger/log-url';
import {auxiliaryCredentialIdentity} from './auxiliary-request';
import type {DataPrincipal} from '../plugin-extensions';
import { createBodySource } from './body-factory';
import { readControlledBody } from './controlled-views';
import { ResponseViews } from './response-views';
import { observeBodyStream } from './body-observation-stream';
import { RequestRetryAction } from './retry-action';
import { RequestLogSession, type RequestLogApplicationFactory } from './request-log';
import type { GatewayRequestOverride } from './contracts';
import { gatewayHooks, requireGatewayResult } from './runtime';
import { DataAdmissionError } from '../data-admission/host';
import { normalizeAdmissionError } from '../data-admission/errors';
import { upstreamHeaders } from '../websocket/headers';
/**
 * Request proxy module
 * Core logic for proxying requests to upstream servers
 */

import { logger } from '../logger';
import type { AppConfig, PluginConfigOptions, ResponseModificationRules } from '@jeffusion/bungee-types';
import type { PluginManifest } from '../plugin.types';
import { requestLogNow, type RequestLogger } from '../logger/request-logger';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import type { EffectiveRouteConfig, RuntimeUpstream, RequestSnapshot } from '../worker/types';
import type { PhaseAwareHooks } from '../scoped-plugin-registry';
import type { AttemptObservationEvent, RawResponseContext, ResponseContext } from '../hooks/plugin-hooks';
import { readSnapshotJson } from '../worker/request/snapshot';
import { BodySource, bodySourceFor, bindBodySource, cancelBodyReader, BodyBufferLease, BodyProcessingError, isJsonMediaType, isObjectBody, reconcileEntityHeaders } from '../worker/request/body-source';
import { analyzeExpressionDependencies, hasBodyModification } from '../utils/expression-dependencies';
import { collectPluginBodyRequirements } from '../scoped-plugin-registry';
import { buildRequestContextFromSnapshot } from '../worker/request/context-builder';
import type { MutableRequestContext as HookMutableRequestContext } from '../hooks';
import { cloneMutableRequestContext, outboundRedactionEvidence, withRedactionScope, rebaseToUpstream, type MutableRequestContext } from '../worker/request/context';
import { deepMergeRules, applyBodyRules } from '../worker/rules/modifier';
import { prepareResponse, type StreamCompletionState } from '../worker/response/processor';
import { isStreamingResponse } from '../worker/response/streaming-response';
import type { RawResponseCompletion, RawResponseResult } from '../plugin-control/contracts';
import { createAttemptResponseObserver } from '../worker/response/attempt-observation';
import { getBoundControlClient } from '../config-worker/runtime-dependencies';
import { getPluginRegistry } from '../worker/state/plugin-manager';
import {
  assertCredentialTarget,
  applyOutboundHeaderProfile,
  credentialPolicyFromProvider,
  HOP_HEADERS,
  sanitizeError,
  sanitizeMessage,
  stripCredentialHeaders,
  validateCredentialLease,
} from '../worker/request/credential';

type ExtendedRequestInit = RequestInit & { verbose?: boolean; timeout?: number | boolean; decompress?: boolean; duplex?: string };
type NetworkError = { message?: unknown; code?: unknown };

export interface ProxyRequestResult {
  responseOrigin: 'upstream' | 'gateway';
  repairRetry?: {readonly action:RequestRetryAction;readonly request:GatewayRequestOverride};
  repairFallback?:boolean;
  attemptLogger?:RequestLogger;
  response: Response;
  upstreamConnected?:boolean;
  completion: Promise<RawResponseCompletion>;
  protocolCompletion?: Promise<RawResponseCompletion>;
  observationCompletion?: Promise<void>;
  outboundRequestJson?: unknown;
  observationEndedAtMonotonicMs?: () => number | undefined;
  drainRetryObservation?: () => Promise<void>;
  cleanup?: () => Promise<void>;
  cleanupSettlement?: () => Promise<void> | undefined;
  streamCompletionState?: StreamCompletionState;
  upstreamId: string;
  credentialLeaseVersion?: number;
  rejectAccess?: (signal: AbortSignal) => Promise<void>;
  shortCircuitedByPlugin?: boolean;
  /** Deadline evidence only; never derived from an application completion result. */
  transportFailureCode?: () => string | undefined;
}

export interface ProxyAttemptOptions {
  readonly requestLogApplicationFactory?: RequestLogApplicationFactory;
  readonly nativeWebSocket?: boolean;
  readonly websocketBridge?: import('../websocket').WebSocketBridge;
  readonly nativeResponses?: import('../websocket/transport').NativeResponsesTurn;
  readonly nativeResponsesScope?: string;
  readonly onNativeControl?: (send: ((payload: Record<string, unknown>) => boolean) | undefined) => void;
  readonly onNativeLateControl?: (event: Record<string, unknown>) => void;
  readonly requestOverride?:GatewayRequestOverride;
  readonly servingRevision?: number;
  readonly attemptId: string;
  readonly requestDeadlineMonotonicMs?: number;
  readonly trackBackgroundSettlement?: (work: Promise<unknown>) => void;
  readonly beforeReuse?:(resolveIdentity:(authorizedPrincipal?:DataPrincipal)=>import('./contracts').GatewayAuxiliaryIdentity,target:{url:string;model:string|null;body:unknown})=>Promise<boolean>;
  readonly inboundCredentialHeaderNames?: readonly string[];
  readonly inboundCredentialSecrets?: readonly string[];
  readonly beforeSend?: (target: { url: string; model: string | null; body: unknown }) => Promise<void>;
  readonly onBeforeDispatch?: () => void;
  readonly onRequestDispatch?: () => void;
  readonly onUpstreamExecution?: () => void;
  readonly onTransfer?: (txBytes: number, rxBytes: number) => void;
  readonly takePhysicalBudget?: () => void;
  /** The request orchestrator owns Service/root failure and finally hooks. */
  readonly managesRequestLifecycle?:boolean;
  readonly onErrorNotified?:()=>void;
  readonly observeRequest?: (event: AttemptObservationEvent) => Promise<void>;
  readonly shouldObserveResponse?: (protocol: 'json'|'sse') => boolean;
  readonly observeResponse?: (event: AttemptObservationEvent) => Promise<void>;
  readonly observeIncomplete?: (reason: 'raw-response-incomplete', detail?: Pick<AttemptObservationEvent,'direction'|'representation'|'view'>) => Promise<void>;
  /** Optional deadline driver. Production leaves it undefined and uses the host clock. */
  readonly clock?: GatewayClock;
}

/**
 * Deadline driver of one upstream attempt. `now()` is a monotonic millisecond
 * source; `setTimeout`/`clearTimeout` schedule attempt deadlines.
 */
export interface GatewayClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export class AttemptCleanupError extends Error {
  constructor(message = 'upstream attempt cleanup failed', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AttemptCleanupError';
  }
}

export class UpstreamResponseValidationError extends Error {}

export class UpstreamPhaseFailoverSignal extends Error {
  readonly reason?: string;

  constructor(reason?: string) {
    super(reason ? `Upstream phase requested failover: ${reason}` : 'Upstream phase requested failover');
    this.name = 'UpstreamPhaseFailoverSignal';
    this.reason = reason;
  }
}

export class ManagedUpstreamAccessError extends Error {
  readonly code = 'managed_upstream_access_unavailable';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManagedUpstreamAccessError';
  }
}

export class UpstreamTimeoutError extends Error {
  readonly code = 'upstream_timeout';

  constructor(timeoutType: 'first_response_timeout' | 'request_timeout') {
    super(timeoutType === 'first_response_timeout'
      ? 'Upstream first response deadline exceeded'
      : 'Upstream request deadline exceeded');
    this.name = 'UpstreamTimeoutError';
  }
}

export class UpstreamNetworkError extends Error {
  readonly code = 'upstream_network_error';

  constructor(message: string) {
    super(message);
    this.name = 'UpstreamNetworkError';
  }
}

export function isUpstreamTimeoutError(error: unknown): error is UpstreamTimeoutError {
  return error instanceof UpstreamTimeoutError
    || (error instanceof Error && (error as Error & { code?: unknown }).code === 'upstream_timeout');
}

export function isUpstreamNetworkError(error: unknown): error is UpstreamNetworkError {
  return error instanceof UpstreamNetworkError
    || (error instanceof Error && (error as Error & { code?: unknown }).code === 'upstream_network_error');
}

export function isManagedUpstreamAccessError(error: unknown): error is ManagedUpstreamAccessError {
  return error instanceof ManagedUpstreamAccessError
    || (error instanceof Error && (error as Error & { code?: unknown }).code === 'managed_upstream_access_unavailable');
}

export function isUpstreamPhaseFailoverSignal(error: unknown): error is UpstreamPhaseFailoverSignal {
  return error instanceof UpstreamPhaseFailoverSignal;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function headersForLog(headers: Headers, credentialHeaderNames: readonly string[] = []): Record<string, string> {
  return redactHeaderRecord(headersToRecord(headers), credentialHeaderNames);
}

function outboundDiagnosticValues(headers: Headers, url: URL): string[] {
  const values = [...url.searchParams.values()];
  headers.forEach((value, name) => {
    if ((name === 'accept' || name === 'content-type') && /^(?:application\/json|text\/event-stream)(?:;\s*charset=utf-8)?$/i.test(value)) return;
    values.push(value);
    if (name.endsWith('authorization')) values.push(...value.split(/\s+/).slice(1));
    if (name === 'cookie') {
      for (const pair of value.split(';')) {
        const separator = pair.indexOf('=');
        if (separator >= 0) values.push(pair.slice(separator + 1).trim().replace(/^"|"$/g, ''));
      }
    }
  });
  return values.filter(Boolean);
}

function normalizePercentEscapes(value: string): string {
  return value.replace(/%[\da-f]{2}/gi, escape => escape.toUpperCase());
}

type EndpointProvider = { plugin: string; provider: string; profile: string; ref: string };

function isEndpointProvider(value: unknown): value is EndpointProvider {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.plugin === 'string' && item.plugin.length > 0
    && typeof item.provider === 'string' && item.provider.length > 0
    && typeof item.profile === 'string' && item.profile.length > 0
    && typeof item.ref === 'string' && item.ref.length > 0;
}

function stripHopHeaders(headers: Headers): void {
  for (const name of HOP_HEADERS) headers.delete(name);
}

function createCompletion(): {
  promise: Promise<RawResponseCompletion>;
  settle: (completion: RawResponseCompletion) => void;
} {
  let settled = false;
  let resolve!: (completion: RawResponseCompletion) => void;
  const promise = new Promise<RawResponseCompletion>((nextResolve) => { resolve = nextResolve; });
  return {
    promise,
    settle(completion) {
      if (settled) return;
      settled = true;
      resolve(completion);
    },
  };
}

function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  lateBody?: (value: T) => ReadableStream<Uint8Array> | null | undefined,
  trackBackgroundSettlement?: ProxyAttemptOptions['trackBackgroundSettlement'],
): Promise<T> {
  if (!signal) return promise;
  const registerLateValue = (): void => {
    // Reserve the work at abort, before request finalization can seal the set.
    const discard = promise.then(async value => {
      const body = lateBody ? lateBody(value) : value instanceof Response ? value.body : undefined;
      await body?.cancel('request aborted');
    }, () => undefined);
    void discard.catch(() => undefined);
    if (lateBody) trackBackgroundSettlement?.(discard);
  };
  if (signal.aborted) {
    registerLateValue();
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: (value: any) => void, value: any): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => {
      registerLateValue();
      finish(reject, signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function bounded<T>(promise: Promise<T>, timeoutMs: number, message: string, clock?: GatewayClock): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = clock ? clock.setTimeout(() => reject(new Error(message)), timeoutMs) : setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clock ? clock.clearTimeout(timer) : clearTimeout(timer);
  });
}

function combineCompletions(
  rawCompletion: Promise<RawResponseCompletion>,
  transportCompletion: Promise<RawResponseCompletion>,
): Promise<RawResponseCompletion> {
  return Promise.all([rawCompletion, transportCompletion]).then(([raw, transport]) =>
    raw.status === 'completed' ? transport : raw,
  );
}

function immutableSnapshot<T>(value: T): T {
  let cloned: T;
  try {
    cloned = structuredClone(value);
  } catch {
    return null as T;
  }
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return;
    Object.freeze(item);
    for (const child of Object.values(item as Record<string, unknown>)) freeze(child);
  };
  freeze(cloned);
  return cloned;
}

function isSafeUpstreamHttpError(
  originalResponse: Response,
  originalStatus: number,
  rawResponse: RawResponseResult,
  finalResponse: Response,
  completion: RawResponseCompletion,
  originalConsumed:boolean, representationChanged:boolean,
): boolean {
  // The trusted raw hook generates the safe replacement; core only validates
  // the status and body-consumption invariants around that replacement.
  return (originalStatus < 200 || originalStatus >= 300)
    && representationChanged && rawResponse.response !== originalResponse
    && rawResponse.response.status === originalStatus
    && finalResponse.status === originalStatus
    && originalConsumed
    && completion.status === 'failed'
    && completion.code === 'upstream_http_error';
}

function isSafeAdaptedErrorResponse(
  originalResponse: Response,
  rawResponse: RawResponseResult,
  finalResponse: Response,
  completion: RawResponseCompletion,
  originalConsumed:boolean, representationChanged:boolean,
): boolean {
  // A trusted adapter may turn a failed HTTP-200 protocol response into a
  // redacted JSON error. Keep that response and its failure diagnostic rather
  // than throwing a generic exception that discards both.
  return completion.status === 'failed' && completion.error !== undefined
    && representationChanged && rawResponse.response !== originalResponse
    && originalConsumed
    && rawResponse.response.status >= 400 && rawResponse.response.status < 600
    && finalResponse.status === rawResponse.response.status
    && rawResponse.response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

type ManagedCredentialContext = {
  readonly provider: EndpointProvider;
  readonly control: NonNullable<PluginManifest['control']>;
  readonly policy: ReturnType<typeof credentialPolicyFromProvider>;
  readonly source: URL;
  readonly endpointId: string;
};

function inspectManagedCredential(upstream: RuntimeUpstream): ManagedCredentialContext {
  const endpoint = upstream as unknown as {
    provider?: unknown;
  };
  if (!isEndpointProvider(endpoint.provider)) throw new Error('managed upstream marker is invalid');
  const provider = endpoint.provider;
  const pluginSnapshot = getPluginRegistry()?.getPluginStateSnapshot(provider.plugin);
  const control = pluginSnapshot?.manifest?.control;
  if (pluginSnapshot?.persistedEnabled === 'disabled' || control === undefined || pluginSnapshot?.manifest === undefined) {
    throw new Error('managed upstream control is unavailable');
  }
  if (typeof upstream.id !== 'string' || upstream.id.length === 0) {
    throw new Error('managed upstream endpoint identity is unavailable');
  }
  return {
    provider,
    control,
    policy: credentialPolicyFromProvider(pluginSnapshot.manifest, provider.provider, provider.profile),
    source: new URL(upstream.target),
    endpointId: upstream.id,
  };
}

async function acquireManagedCredential(
  _upstream: RuntimeUpstream,
  managed: ManagedCredentialContext,
  target: URL,
  expectedPath: string,
  method: string,
  requestSignal: AbortSignal | undefined,
  attemptOptions: ProxyAttemptOptions | undefined,
): Promise<{ headers: Record<string, string>; version: number; rejectAccess: (signal: AbortSignal) => Promise<void> }> {
  if (attemptOptions?.servingRevision === undefined || !Number.isSafeInteger(attemptOptions.servingRevision)
    || attemptOptions.servingRevision < 1 || typeof attemptOptions.attemptId !== 'string' || attemptOptions.attemptId.length === 0) {
    throw new Error('managed upstream attempt identity is unavailable');
  }
  assertCredentialTarget(target, managed.source, managed.policy, method, expectedPath);

  const credentialMethod = managed.control.rpc.find((entry) => entry.name === 'getCredential');
  if (!credentialMethod) throw new Error('managed upstream credential method is not declared');
  const client = getBoundControlClient({
    plugin: managed.provider.plugin,
    provider: managed.provider.provider,
    profile: managed.provider.profile,
    ref: managed.provider.ref,
  }, {
    revision: attemptOptions.servingRevision,
    endpointId: managed.endpointId,
    attemptId: attemptOptions.attemptId,
  });
  const targetHref = target.href;
  const lease = validateCredentialLease(await abortable(
    client.call(credentialMethod.name, {}, requestSignal ?? new AbortController().signal),
    requestSignal,
  ));
  if (target.href !== targetHref) throw new Error('managed upstream target changed while acquiring credentials');
  assertCredentialTarget(target, managed.source, managed.policy, method, expectedPath);
  const allowed = new Set(managed.policy.allowedHeaderNames.map((name) => name.toLowerCase()));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(lease.headers)) {
    const normalized = name.toLowerCase();
    if (HOP_HEADERS.has(normalized) || !allowed.has(normalized)) continue;
    headers[normalized] = value;
  }
  if (Object.keys(headers).length === 0) throw new Error('credential lease has no allowed headers');

  const rejectMethod = managed.control.rpc.find((entry) => entry.name === 'rejectAccess');
  return {
    headers,
    version: lease.version,
    rejectAccess: rejectMethod === undefined
      ? async () => undefined
      : async (signal) => {
        await client.call(rejectMethod.name, { version: lease.version }, signal);
      },
  };
}

function createExpressionContext(ctx: MutableRequestContext) {
  return {
    headers: ctx.headers,
    body: ctx.body,
    request: {headers:ctx.headers,body:ctx.body},
    url: {
      pathname: ctx.url.pathname,
      search: ctx.url.search,
      host: ctx.url.hostname,
      protocol: ctx.url.protocol,
    },
    method: ctx.method,
    env: process.env as Record<string, string>,
  };
}

/**
 * Proxies a request to an upstream server
 *
 * This is the core request handling function that:
 * 1. Loads and deduplicates plugins
 * 2. Applies path rewriting
 * 3. Executes plugin hooks (onion model)
 * 4. Applies body/header modification rules
 * 5. Sends request to upstream
 * 6. Processes response
 * 7. Handles errors
 *
 * **Plugin execution order** (onion model):
 * - Request: onRequestInit → onBeforeRequest → onInterceptRequest
 * - Response: onResponse (reverse order)
 * - Error: onError (reverse order)
 *
 * @param requestSnapshot - Request snapshot (for failover isolation)
 * @param route - Route configuration
 * @param upstream - Target upstream server
 * @param requestLog - Request log for debugging
 * @param config - Application configuration
 * @param routeId - Route ID for precompiled hooks lookup
 * @param reqLogger - Request logger for recording
 * @returns Response from upstream (or plugin)
 *
 * @example
 * ```typescript
 * const response = await proxyRequest(
 *   snapshot,
 *   route,
 *   selectedUpstream,
 *   requestLog,
 *   config,
 *   route.path,
 *   reqLogger
 * );
 * ```
 */
export async function executeForward(
  requestSnapshot: RequestSnapshot,
  route: EffectiveRouteConfig,
  upstream: RuntimeUpstream,
  requestLog: any,
  config: AppConfig,
  routeId: string,
  reqLogger?: RequestLogger,
  phaseAwareHooks?: PhaseAwareHooks | null,
  phase1and2Context?: MutableRequestContext,
  requestSignal?: AbortSignal,
  attemptOptions?: ProxyAttemptOptions,
): Promise<ProxyRequestResult> {
  reqLogger?.configureExecutionTransport(attemptOptions?.nativeWebSocket ? 'websocket' : 'http');
  if (!attemptOptions?.nativeWebSocket) reqLogger?.useAttemptProtocolObservation();
  // Record start time for latency calculation
  const requestStartTime = Date.now();
  const requestOverride=attemptOptions?.requestOverride;
  let repairRetry:ProxyRequestResult['repairRetry'];
  let finalResponseVersion=0;
  const completion = createCompletion();
  const transportCompletion = createCompletion();
  let credentialLeaseVersion: number | undefined;
  let rejectAccess: ((signal: AbortSignal) => Promise<void>) | undefined;
  const credentialSecrets: string[] = [];
  const inboundCredentialSecrets = attemptOptions?.inboundCredentialSecrets ?? [];
  const diagnosticCredentialSecrets = () => [...inboundCredentialSecrets, ...credentialSecrets];
  const responseBodyOwners: Array<{dispose():void}> = [];

  // Log snapshot usage for debugging
  const bodySize = requestSnapshot.body
    ? (requestSnapshot.is_json_body
      ? JSON.stringify(requestSnapshot.body).length
      : requestSnapshot.body.byteLength)
    : 0;

  logger.debug(
    {
      request: requestLog,
      upstream: urlForLog(upstream.target),
      snapshot: {
        method: requestSnapshot.method,
        hasBody: !!requestSnapshot.body,
        bodyType: requestSnapshot.is_json_body ? 'json' : 'binary',
        bodySize,
        isRetry: upstream.status === 'UNHEALTHY'
      }
    },
    'Using request snapshot for upstream attempt'
  );

  const upstream_id = upstream.upstream_id; // Use the unique upstream_id
  const managedEndpoint = (upstream as unknown as { provider?: unknown }).provider !== undefined;
  let managedCredential: ManagedCredentialContext | undefined;
  if (managedEndpoint) {
    try {
      managedCredential = inspectManagedCredential(upstream);
    } catch (error) {
      throw new ManagedUpstreamAccessError('managed upstream access is unavailable', { cause: error });
    }
  }
  const upstreamPhase = phaseAwareHooks?.upstreamPhase ?? null;

  // Extract request metadata for plugin hooks
  const clientIP = requestSnapshot.headers['x-forwarded-for'] ||
                   requestSnapshot.headers['x-real-ip'] ||
                   'unknown';
  const requestId = phase1and2Context?.requestId || requestLog?.requestId || reqLogger?.getRequestInfo().requestId || crypto.randomUUID();
  const originalUrl = new URL(requestSnapshot.url);

  if (upstreamPhase) {
    logger.debug(
      {
        request: requestLog,
        pluginCount: upstreamPhase.metadata.pluginCount,
        plugins: upstreamPhase.metadata.pluginNames,
        scope: upstreamPhase.metadata.scope
      },
      'Using upstream phase hooks for request'
    );
  }

  // ===== 1. Prepare route-relative URL and apply route-level path_rewrite =====
  new URL(upstream.target); // Validate the configured target before rewriting the request.
  const routeRelativeUrl = new URL(phase1and2Context?.url.toString() ?? requestSnapshot.url);

  if (route.path_rewrite && !requestOverride && !phase1and2Context) {
    const originalPathname = routeRelativeUrl.pathname;
    for (const [pattern, replacement] of Object.entries(route.path_rewrite)) {
      try {
        const regex = new RegExp(pattern);
        if (regex.test(routeRelativeUrl.pathname)) {
          routeRelativeUrl.pathname = routeRelativeUrl.pathname.replace(regex, replacement);
          logger.debug(
            {
              request: requestLog,
              path: { from: originalPathname, to: routeRelativeUrl.pathname },
              rule: { pattern, replacement }
            },
            `Applied route path_rewrite`
          );
          break;
        }
      } catch (error) {
        logger.error({ request: requestLog, pattern, error }, 'Invalid regex in path_rewrite rule');
      }
    }
  }

  // 记录 path_rewrite 转换后的路径（不包含 base path）
  if (reqLogger && routeRelativeUrl.pathname !== new URL(requestSnapshot.url).pathname) {
    reqLogger.setTransformedPath(routeRelativeUrl.pathname);
    logger.debug({ request: requestLog, transformedPath: routeRelativeUrl.pathname }, 'Path after path_rewrite');
  }

  const selectedDemandUrl = new URL(routeRelativeUrl);
  rebaseToUpstream({url:selectedDemandUrl} as MutableRequestContext,upstream);
  const selectedDemand = collectPluginBodyRequirements([phaseAwareHooks?.upstreamPhase], {
    requestId,method:requestSnapshot.method,url:selectedDemandUrl,routeId,serviceId:phase1and2Context?.serviceId,upstreamId:upstream_id,stage:'selected',
  });
  const requestRules = deepMergeRules(route.request ?? {}, upstream.request ?? {});
  const requestBodyMatches = !['GET','HEAD'].includes(requestSnapshot.method)
    && (isJsonMediaType(requestSnapshot.content_type) || requestSnapshot.bodySource?.mode === 'empty');
  if (!requestBodyMatches && hasBodyModification(requestRules.body)) {
    reqLogger?.addStep('request_body_rules_skipped',{reason:'media_type_not_selected',content_type:requestSnapshot.content_type});
    delete requestRules.body;
  }
  const responseRules: ResponseModificationRules = deepMergeRules(upstream.response ?? {}, route.response ?? {});
  if (route.response?.body_formats !== undefined) responseRules.body_formats = route.response.body_formats;
  const readDependency = analyzeExpressionDependencies(requestRules,'request').requestBody
    || analyzeExpressionDependencies(responseRules,'response').requestBody;
  const requestWrite = Boolean(requestOverride) || !['GET','HEAD'].includes(requestSnapshot.method) && (hasBodyModification(requestRules.body) || selectedDemand.request === 'json-write' || phase1and2Context?.bodyWrite === true);
  if (!requestOverride && selectedDemand.replay) await requestSnapshot.bodySource?.buffer('plugin-replay');
  if (!requestOverride && !requestSnapshot.is_json_body && (requestWrite || readDependency || selectedDemand.request !== 'none')) {
    await readSnapshotJson(requestSnapshot,'selected-body-demand',requestWrite || requestSnapshot.bodySource?.mode === 'empty');
  }
  // ===== 2. Build initial context from snapshot =====
  const { parsedBody } = buildRequestContextFromSnapshot(
    requestSnapshot,
    { pathname: routeRelativeUrl.pathname, search: routeRelativeUrl.search },
    requestLog
  );

  const attemptContext: MutableRequestContext = phase1and2Context
    ? cloneMutableRequestContext(phase1and2Context)
    : {
      method: requestSnapshot.method,
      originalUrl,
      url: routeRelativeUrl,
      headers: { ...requestSnapshot.headers },
      body: parsedBody,
      clientIP,
      requestId,
      routeId,
      serviceName: undefined,
    };
  if (requestOverride) attemptContext.annotations = requestOverride.annotations !== undefined ? structuredClone(requestOverride.annotations) : undefined;
  if (attemptContext.body === undefined && requestSnapshot.is_json_body) attemptContext.body = structuredClone(requestSnapshot.body);
  attemptContext.url = routeRelativeUrl;
  rebaseToUpstream(attemptContext, upstream);
  attemptContext.upstreamId = upstream_id;
  const targetUrlForRequest = attemptContext.url;

  // ===== 3. Apply route and upstream modification rules =====
  // Layer 1 (Outer): Route and Upstream rules
  const routeAndUpstreamRequestRules = requestRules;
  let intermediateContext = createExpressionContext(attemptContext);
  let intermediateBody = requestOverride ? structuredClone(requestOverride.body) : attemptContext.body;

  if (!requestOverride && hasBodyModification(routeAndUpstreamRequestRules.body) && !['GET','HEAD'].includes(requestSnapshot.method)) {
    if (!isObjectBody(intermediateBody)) throw new BodyProcessingError(400, 'request_body_must_be_object');
    logger.debug({ request: requestLog }, "Applying Route + Upstream body rules (Layer 1)");
    intermediateBody = await applyBodyRules(
      intermediateBody,
      routeAndUpstreamRequestRules.body,
      intermediateContext,
      requestLog
    );
    intermediateContext.body = intermediateBody;
    intermediateContext.request!.body = intermediateBody;
  }

  // Rebuild context with the final body
  attemptContext.body = intermediateBody;
  const finalContext = { ...intermediateContext, body: intermediateBody };
  let finalBody = intermediateBody;

  // ===== 4. Prepare final headers from phase context =====
  const finalRequestRules = routeAndUpstreamRequestRules;
  // Shallow copy is sufficient for headers (all values are strings)
  const hookHeaders = new Headers(requestOverride ? {...requestOverride.headers} : { ...attemptContext.headers });
  if(requestOverride)targetUrlForRequest.href=requestOverride.url;
  hookHeaders.delete('host');

  // A managed lease is the only authority for upstream credentials. Strip
  // inbound credential-looking headers before any upstream hook can observe
  // or preserve them; the lease is injected only after all mutable hooks.
  if (managedCredential) stripCredentialHeaders(hookHeaders, managedCredential.policy, attemptOptions?.inboundCredentialHeaderNames);

  if(!requestOverride)requireGatewayResult(await gatewayHooks().onGatewayHeaderRules.promise(hookHeaders,finalRequestRules.headers,finalContext), 'onGatewayHeaderRules');
  // 5.3. Apply query parameter modification rules
  if (!requestOverride && finalRequestRules.query) {
    logger.debug({ request: requestLog }, "Applying query parameter rules");
    const modifiedSearchParams = requireGatewayResult(await gatewayHooks().onGatewayQueryRules.promise(
      new URLSearchParams(targetUrlForRequest.search),
      finalRequestRules.query,
      finalContext,
      requestLog
    ), 'onGatewayQueryRules');
    targetUrlForRequest.search = modifiedSearchParams.toString();
  }

  // ===== 5. Prepare final body from snapshot =====
  let body: BodyInit | null = null;


  // 6.1. Record request headers before plugin transformation
  // Note: Headers and body will be recorded again after plugin transformation
  if (reqLogger) {
    reqLogger.setRequestHeaders(headersForLog(hookHeaders, attemptOptions?.inboundCredentialHeaderNames));
  }

  // ===== 6. Plugin onBeforeRequest (upstream phase) =====
  if (upstreamPhase && !requestOverride) {
    const headersObj = headersToRecord(hookHeaders);

    const ctx: HookMutableRequestContext = {
      method: requestSnapshot.method,
      originalUrl,
      url: new URL(targetUrlForRequest.href),
      headers: headersObj,
      body: finalBody,
      annotations: attemptContext.annotations,
      bodyHandle:requestWrite ? undefined:requestSnapshot.bodySource?.handle({requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'request',stage:'outbound-request',version:0,contentType:requestSnapshot.content_type,contentEncoding:requestSnapshot.headers['content-encoding'] ?? ''}),
      clientIP,
      requestId,
      routeId,
      upstreamId: upstream_id,
    };

    const beforeRequestPhase = upstreamPhase.metadata.pluginCount > 0 ? reqLogger?.startPhase('plugin_before_request') : undefined;
    let result: HookMutableRequestContext;
    let beforeRequestEndedAt: number;
    try {
      result = await withRedactionScope(attemptContext, () => upstreamPhase.hooks.onBeforeRequest.promise(ctx));
    } finally {
      beforeRequestEndedAt = requestLogNow();
      if (beforeRequestPhase) reqLogger?.endPhase(beforeRequestPhase, beforeRequestEndedAt, {
        count: upstreamPhase.metadata.pluginCount,
        plugins: upstreamPhase.metadata.pluginNames,
      });
    }
    if (beforeRequestPhase) reqLogger?.startPhase('forward_preparation', beforeRequestEndedAt);

    // Apply modifications from plugins
    targetUrlForRequest.href = result.url.href;
    hookHeaders.forEach((_, key) => {
      hookHeaders.delete(key);
    });
    for (const [key, value] of Object.entries(result.headers)) {
      hookHeaders.set(key, value);
    }
    if (managedCredential) stripCredentialHeaders(hookHeaders, managedCredential.policy, attemptOptions?.inboundCredentialHeaderNames);
    stripHopHeaders(hookHeaders);
    finalBody = result.body;
    attemptContext.url = targetUrlForRequest;
    attemptContext.headers = { ...result.headers };
    attemptContext.body = finalBody;
    attemptContext.annotations = result.annotations;
  }

  // 记录插件转换后的最终路径（仍不包含 base path）
  if (reqLogger) {
    reqLogger.setTransformedPath(targetUrlForRequest.pathname);
    logger.debug({ request: requestLog, finalTransformedPath: targetUrlForRequest.pathname }, 'Path after plugins');
  }


  reqLogger?.setRequestHeaders(headersForLog(hookHeaders, attemptOptions?.inboundCredentialHeaderNames));

  // ===== 7. Plugin onInterceptRequest (upstream phase, may short-circuit or failover) =====
  if (!requestOverride && upstreamPhase && upstreamPhase.hasInterceptCallbacks) {
    const headersObj = headersToRecord(hookHeaders);

    const ctx: HookMutableRequestContext = {
      method: requestSnapshot.method,
      originalUrl,
      url: new URL(targetUrlForRequest.href),
      headers: headersObj,
      body: finalBody,
      annotations: attemptContext.annotations,
      bodyHandle:requestWrite ? undefined:requestSnapshot.bodySource?.handle({requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'request',stage:'outbound-request',version:0,contentType:requestSnapshot.content_type,contentEncoding:requestSnapshot.headers['content-encoding'] ?? ''}),
      clientIP,
      requestId,
      routeId,
      upstreamId: upstream_id,
    };

    const interceptStartTime = requestLogNow();
    const interceptResult = await upstreamPhase.hooks.onInterceptRequest.promise(ctx);
    const interceptEndedAt = requestLogNow();
    attemptContext.annotations = ctx.annotations;

    if (interceptResult?.action === 'respond') {
      reqLogger?.endPhase(undefined, interceptStartTime);
      // 记录 plugin 拦截（带耗时）
      if (reqLogger) {
        reqLogger.addStepWithDuration('plugin_intercepted', interceptStartTime, interceptEndedAt, {
          message: 'Request intercepted by plugin'
        });
      }
      completion.settle({ status: 'completed' });
      return {
        response: interceptResult.response,
        responseOrigin: 'gateway',
        completion: completion.promise,
        upstreamId: upstream_id,
        shortCircuitedByPlugin: true,
      };
    }

    if (interceptResult?.action === 'failover') {
      throw new UpstreamPhaseFailoverSignal(interceptResult.reason);
    }
    finalBody = ctx.body;
    targetUrlForRequest.href = ctx.url.href;
    hookHeaders.forEach((_,key)=>hookHeaders.delete(key));
    for (const [key,value] of Object.entries(ctx.headers)) hookHeaders.set(key,value);
  }

  // Strict plugin validation observes a frozen final representation before acquiring
  // an upstream credential or opening a connection, including repair/failover attempts.
  const validation = Object.freeze({method:requestSnapshot.method, originalUrl,
    clientIP, requestId, routeId, upstreamId:upstream_id, url:targetUrlForRequest.href,
    model:isObjectBody(finalBody) && typeof finalBody.model==='string' ? finalBody.model : null,
    body:immutableSnapshot(finalBody), annotations:immutableSnapshot(attemptContext.annotations), attemptId:attemptOptions?.attemptId??requestId, signal:requestSignal});
  for(const phase of [phaseAwareHooks?.routePhase,...(phaseAwareHooks?.servicePhases ?? [phaseAwareHooks?.servicePhase]),phaseAwareHooks?.upstreamPhase,phaseAwareHooks?.dispatchAdapter]) {
    await phase?.hooks.onValidateOutbound.promise(validation);
  }

  // Hooks receive mutable URL objects; fetch and credential checks use this private copy.
  if (managedCredential) stripCredentialHeaders(hookHeaders, managedCredential.policy, attemptOptions?.inboundCredentialHeaderNames);
  stripHopHeaders(hookHeaders);
  const finalTargetUrl = new URL(targetUrlForRequest.href);
  // Inbound credential stripping has already run; apply the managed upstream
  // policy to the remaining outbound headers.
  const credentialExpectedPath = finalTargetUrl.pathname;
  let credentialRequest: ReturnType<typeof assertCredentialTarget> | undefined;
  if (managedCredential) {
    try {
      credentialRequest = assertCredentialTarget(
        finalTargetUrl,
        managedCredential.source,
        managedCredential.policy,
        attemptOptions?.nativeWebSocket ? 'GET' : requestSnapshot.method,
        credentialExpectedPath,
      );
    } catch (error) {
      throw new ManagedUpstreamAccessError('managed upstream access is unavailable', { cause: error });
    }
  }
  let fetchHeaders = credentialRequest?.outboundHeaders === undefined
    ? new Headers(hookHeaders)
    : applyOutboundHeaderProfile(hookHeaders, credentialRequest.outboundHeaders);

  const failoverEnabled = route.failover?.enabled === true;
  const isRecoveryAttempt = failoverEnabled &&
    (upstream.status === 'UNHEALTHY' || upstream.status === 'HALF_OPEN');
  const recoveryTimeoutMs = route.failover?.recovery?.probe_timeout_ms || 3000;
  const configuredRequestTimeoutMs = route.timeouts?.request_ms || 30000;
  const timeoutMs = isRecoveryAttempt ? recoveryTimeoutMs : configuredRequestTimeoutMs;
  const firstResponseTimeoutMs = (route.timeouts as (typeof route.timeouts & { first_response_ms?: number }) | undefined)
    ?.first_response_ms;
  let requestTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let firstResponseTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let upstreamResponse: Response | undefined;
  let rawResponse: RawResponseResult | undefined;
  let observedRawBodyCompleted = false;
  const observationCompletions: Promise<void>[] = [];
  let attemptLogObservation: ReturnType<typeof RequestLogSession.observeAttempt> | undefined;
  let attemptLogOwner: BodySource | undefined;
  let attemptLogEOF = false;
  let acceptsUpstreamProtocol = true;
  let releaseProtocolFileLog: (() => void) | undefined;
  let attemptLogResponse: Response | undefined;
  let observationEndedAtMonotonicMs:(() => number | undefined) | undefined;
  const wireTeardowns: Promise<void>[] = [];
  const ownedWireStreams: ReadableStream<Uint8Array>[] = [];
  const isAbortedSignalReason = (error: unknown): boolean =>
    (attemptSignal.aborted && error === attemptSignal.reason)
    || (requestSignal?.aborted === true && error === requestSignal.reason)
    || (attemptController.signal.aborted && error === attemptController.signal.reason)
    || (deadlineController.signal.aborted && error === deadlineController.signal.reason);
  const trackResponseWire = (source: ReadableStream<Uint8Array>,onRead?:()=>void, onChunk?: (bytes: number) => void): ReadableStream<Uint8Array> => {
    const wireReader = source.getReader();
    let finishWire!: () => void; let failWire!: (error:unknown) => void;
    const wireTeardown = new Promise<void>((resolve,reject) => {finishWire=resolve;failWire=reject;});
    void wireTeardown.catch(() => undefined); wireTeardowns.push(wireTeardown);
    let wireCancelling = false;
    let released = false;
    let releaseFailure: { error: unknown } | undefined;
    const releaseWireReader = () => {
      if (!released) {
        released = true;
        try { wireReader.releaseLock(); } catch (error) { releaseFailure = { error }; }
      }
      return releaseFailure;
    };
    const wireStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          onRead?.();
          const part = await wireReader.read();
          if (wireCancelling) return;
          if (part.done) {
            const failure = releaseWireReader();
            if (failure) failWire(failure.error);
            else finishWire();
            controller.close();
          } else {
            controller.enqueue(part.value);
            if (part.value.byteLength) onChunk?.(part.value.byteLength);
          }
        } catch (error) {
          if (wireCancelling) return;
          const lockFailure = releaseWireReader();
          if (lockFailure) failWire(lockFailure.error);
          else if (isAbortedSignalReason(error)) finishWire();
          else failWire(error);
          controller.error(error);
        }
      },
      async cancel(reason) {
        wireCancelling = true;
        let failure: { error: unknown } | undefined;
        try { await cancelBodyReader(wireReader, reason); }
        catch (error) { if (!isAbortedSignalReason(error)) failure = { error }; }
        const lockFailure = releaseWireReader();
        failure ??= lockFailure;
        if (failure) { failWire(failure.error); throw failure.error; }
        finishWire();
      },
    }, { highWaterMark: 0 });
    ownedWireStreams.push(wireStream);return wireStream;
  };
  let instrumentedRawResponse: Response | undefined;
  let preparedResponseBody: ReadableStream<Uint8Array> | undefined;
  let streamCompletionState: StreamCompletionState | undefined;
  const attemptController = new AbortController();
  const deadlineController = new AbortController();
  type TimeoutReason = 'first_response_timeout' | 'request_timeout';
  type AbortSource = TimeoutReason | 'client_cancelled';
  let abortSource: AbortSource | null = null;
  let upstreamTransportCompleted = false;
  void transportCompletion.promise.then((outcome) => {
    if (outcome.status === 'completed') { upstreamTransportCompleted = true; return; }
    const timedOut = abortSource === 'first_response_timeout' || abortSource === 'request_timeout';
    const status = timedOut ? 'failed' : outcome.status;
    reqLogger?.updateUpstreamTransportOutcome?.(status === 'incomplete' ? 'unknown' : status,
      timedOut ? abortSource! : 'code' in outcome ? outcome.code : undefined);
  }).catch(() => undefined);
  let responseHeadersReceived = false;
  let deadlineStartedAt = 0;
  const clock = attemptOptions?.clock;
  const monotonicNow = (): number => clock ? clock.now() : performance.now();
  const scheduleTimeout = (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> =>
    clock ? clock.setTimeout(callback, delayMs) : setTimeout(callback, delayMs);
  const cancelTimeout = (handle: ReturnType<typeof setTimeout>): void =>
    clock ? clock.clearTimeout(handle) : clearTimeout(handle);
  const elapsedDeadlineReason = (): TimeoutReason | undefined => {
    if (deadlineStartedAt === 0) return undefined;
    const elapsed = monotonicNow() - deadlineStartedAt;
    if (!responseHeadersReceived && firstResponseTimeoutMs !== undefined && firstResponseTimeoutMs > 0
      && firstResponseTimeoutMs <= timeoutMs && elapsed >= firstResponseTimeoutMs) {
      return 'first_response_timeout';
    }
    if (elapsed >= timeoutMs) return 'request_timeout';
    return undefined;
  };
  const abortWithReason = (_triggeredBy: TimeoutReason) => {
    if (abortSource) return;
    // Request timeout is the global cap. Before response headers, an earlier
    // first-response deadline wins; at equal deadlines it wins deterministically.
    abortSource = !responseHeadersReceived
      && firstResponseTimeoutMs !== undefined
      && firstResponseTimeoutMs > 0
      && firstResponseTimeoutMs <= timeoutMs
      ? 'first_response_timeout'
      : 'request_timeout';
    reqLogger?.recordExecutionCause({ kind: 'timeout', code: abortSource });
    deadlineController.abort(abortSource);
  };
  const captureClientAbort = () => {
    if (abortSource) return;
    const elapsedTimeout = elapsedDeadlineReason();
    if (elapsedTimeout) abortWithReason(elapsedTimeout);
    else if(requestSignal?.reason instanceof DOMException && requestSignal.reason.name==='TimeoutError') {
      reqLogger?.recordExecutionCause({ kind: 'timeout', code: 'request_timeout' });
      abortWithReason('request_timeout');
    }
    else {
      abortSource = 'client_cancelled';
      reqLogger?.recordExecutionCause({ kind: 'cancelled', source: 'unknown', code: 'request_aborted' });
    }
  };
  let cleanupPromise: Promise<void> | null = null;
  let cleanupSettlementPromise: Promise<void> | undefined;
  const clearRequestTimeout = () => {
    if (requestTimeoutId) {
      cancelTimeout(requestTimeoutId);
      requestTimeoutId = null;
    }
  };
  const clearFirstResponseTimeout = () => {
    if (firstResponseTimeoutId) {
      cancelTimeout(firstResponseTimeoutId);
      firstResponseTimeoutId = null;
    }
  };
  const cleanup = async (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    const cleanupPhase = reqLogger?.startPhase('attempt_cleanup');
    cleanupPromise = (async () => {
      clearRequestTimeout();
      clearFirstResponseTimeout();
      attemptLogObservation?.finish();
      const ownerStops=responseBodyOwners.splice(0).map(owner=>owner instanceof BodySource
        ? owner === attemptLogOwner && attemptLogEOF
          ? attemptLogObservation!.completion.then(()=>owner.dispose())
          : owner.cancelReading('attempt cleanup').finally(()=>owner.dispose()) : Promise.resolve().then(()=>owner.dispose()));
      requestSignal?.removeEventListener('abort', captureClientAbort);
      const bodies = [upstreamResponse, rawResponse?.response]
        .filter((response): response is Response => response !== undefined && !response.bodyUsed)
        .map((response) => response.body)
        .filter(body => body !== null && !body.locked && !bodySourceFor(body)) as ReadableStream<Uint8Array>[];
      const streamTeardown = streamCompletionState?.teardown;
      const requestTeardown = streamCompletionState?.teardownNow?.('attempt cleanup');
      const secondaryWireCancellation = (work: Promise<void>) => work.catch(error => {
        // The physical owner is awaited separately; a disposed derived view can
        // report its synthetic read error even when that cancellation succeeds.
        if ((error instanceof BodyProcessingError && error.code === 'body_stream_cancelled') || isAbortedSignalReason(error)) return;
        throw error;
      });
      const rawCancelPreparedBody = preparedResponseBody && !preparedResponseBody.locked
        ? secondaryWireCancellation(preparedResponseBody.cancel('attempt cleanup')) : undefined;
      const cancelPreparedBody = rawCancelPreparedBody?.catch(() => undefined);
      const waitsForStreamTeardown = Boolean(streamTeardown && preparedResponseBody);
      if (!waitsForStreamTeardown) attemptController.abort('attempt cleanup');
      const bodyCancellations = bodies.map(async body => {
        try { await body.cancel(); } catch (error) { if (!isAbortedSignalReason(error)) throw error; }
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = scheduleTimeout(() => {
          if (waitsForStreamTeardown) attemptController.abort('attempt cleanup timeout');
          reject(new AttemptCleanupError('upstream attempt cleanup timed out'));
        }, 250);
      });
      const cleanupWork = [
        ...bodyCancellations,
        requestTeardown ? secondaryWireCancellation(requestTeardown) : undefined,
        ...ownedWireStreams.filter(stream => !stream.locked).map(stream => secondaryWireCancellation(stream.cancel('attempt cleanup'))),
        ...wireTeardowns.map(secondaryWireCancellation),
        ...ownerStops,
        attemptLogObservation?.completion,
        streamTeardown ? secondaryWireCancellation(streamTeardown) : undefined,
      ];
      cleanupSettlementPromise = Promise.allSettled([...cleanupWork, rawCancelPreparedBody]).then(results => {
        for (const entry of results) if (entry.status === 'rejected') throw entry.reason;
      });
      void cleanupSettlementPromise.catch(() => undefined);
      attemptOptions?.trackBackgroundSettlement?.(cleanupSettlementPromise);
      try {
        await Promise.race([Promise.all([...cleanupWork, cancelPreparedBody]), deadline]);
        if (waitsForStreamTeardown) attemptController.abort('attempt cleanup');
      } catch (error) {
        if (error instanceof AttemptCleanupError) throw error;
        const cause = attemptOptions?.websocketBridge ? undefined : sanitizeError(error,diagnosticCredentialSecrets());
        logger.warn({requestId,...(cause && {error:messageForLog(cause.message)})},'Attempt resource cancellation failed');
        throw new AttemptCleanupError('upstream attempt cleanup failed', cause && {cause});
      } finally {
        acceptsUpstreamProtocol = false;
        releaseProtocolFileLog?.();
        if (timer) cancelTimeout(timer);
      }
    })().finally(() => { if (cleanupPhase) reqLogger?.endPhase(cleanupPhase); });
    return cleanupPromise;
  };

  deadlineStartedAt = monotonicNow();
  if (requestSignal?.aborted) captureClientAbort();
  else requestSignal?.addEventListener('abort', captureClientAbort, { once: true });
  if (firstResponseTimeoutMs !== undefined && firstResponseTimeoutMs > 0) {
    firstResponseTimeoutId = scheduleTimeout(() => abortWithReason('first_response_timeout'), firstResponseTimeoutMs);
  }
  requestTimeoutId = scheduleTimeout(() => abortWithReason('request_timeout'), timeoutMs);
  const attemptSignal = AbortSignal.any([requestSignal, attemptController.signal, deadlineController.signal]
    .filter(Boolean) as AbortSignal[]);
  const throwIfAttemptCannotDispatch = (): void => {
    if (!abortSource) {
      const elapsedTimeout = elapsedDeadlineReason();
      if (elapsedTimeout) abortWithReason(elapsedTimeout);
    }
    if (abortSource === 'first_response_timeout' || abortSource === 'request_timeout') {
      throw new UpstreamTimeoutError(abortSource);
    }
    if (abortSource === 'client_cancelled' || attemptSignal.aborted) throw new Error('Request cancelled');
  };
  const fetchOptions: ExtendedRequestInit = {
    method: requestSnapshot.method,
    headers: fetchHeaders,
    body,
    redirect: 'manual',
    keepalive: true,
    verbose: false,
    // Route deadlines own cancellation; Bun's default idle timeout can cut off quiet LLM streams early.
    timeout: false,
    signal: attemptSignal,
    decompress: false,
    duplex: 'half',
  };

  try {
    // ===== 8. Managed credential acquisition (after all mutable hooks) =====
    if (managedCredential) {
      let credential: Awaited<ReturnType<typeof acquireManagedCredential>>;
      try {
        credential = await acquireManagedCredential(
          upstream,
          managedCredential,
          finalTargetUrl,
          credentialExpectedPath,
          attemptOptions?.nativeWebSocket ? 'GET' : requestSnapshot.method,
          attemptSignal,
          attemptOptions,
        );
      } catch {
        if (abortSource === 'first_response_timeout' || abortSource === 'request_timeout') {
          throw new UpstreamTimeoutError(abortSource);
        }
        if (abortSource === 'client_cancelled') throw new Error('Request cancelled');
        throw new ManagedUpstreamAccessError('managed upstream access is unavailable');
      }
      credentialLeaseVersion = credential.version;
      rejectAccess = credential.rejectAccess;
      credentialSecrets.push(...Object.values(credential.headers));
      for (const [name, value] of Object.entries(credential.headers)) fetchHeaders.set(name, value);
    }

    // Entity metadata is reconciled after profiles, hooks and credentials.
    // ===== 9. Execute the request =====
    stripHopHeaders(fetchHeaders);
    logger.debug({ request: { requestId } }, `\n=== Proxying to target ===`);
    logger.debug({ request: { requestId } }, 'Final path with base path');

    let headerCount = 0;
    fetchHeaders.forEach(() => {
      headerCount += 1;
    });
    logger.debug(
      {
        request: { requestId },
        fetchOptions: {
          method: fetchOptions.method,
          redirect: fetchOptions.redirect,
          keepalive: fetchOptions.keepalive,
          verbose: fetchOptions.verbose,
          timeout: fetchOptions.timeout,
          hasBody: Boolean(fetchOptions.body),
          headerCount
        },
        timeouts: {
          firstResponseTimeoutMs,
          requestTimeoutMs: timeoutMs
        }
      },
      'Configured fetch options for upstream request'
    );

    logger.debug(
      {
        request: { requestId },
        timeout: timeoutMs,
        firstResponseTimeout: firstResponseTimeoutMs,
        upstreamStatus: upstream.status,
        isRecoveryAttempt,
      },
      `Request with ${isRecoveryAttempt ? 'recovery' : 'normal'} timeout`
    );

    let proxyRes: Response;
    let responsePhase: ReturnType<RequestLogger['startPhase']> | undefined;
    try {
      throwIfAttemptCannotDispatch();
      if(attemptOptions?.beforeReuse){
        const model=isObjectBody(finalBody)&&typeof finalBody.model==='string'?finalBody.model:'';
        const resolveIdentity=(authorizedPrincipal?:DataPrincipal)=>auxiliaryCredentialIdentity(fetchHeaders,model,upstream_id,managedCredential ? credentialSecrets : undefined,authorizedPrincipal);
        const reused=await attemptOptions.beforeReuse(resolveIdentity,{url:finalTargetUrl.href,model,body:immutableSnapshot(finalBody)});
        throwIfAttemptCannotDispatch();
        if(reused){
          await cleanup();completion.settle({status:'completed'});transportCompletion.settle({status:'completed'});
          return {response:new Response(null,{status:204}),responseOrigin:'gateway',completion:completion.promise,upstreamId:upstream_id,shortCircuitedByPlugin:true};
        }
      }
      await attemptOptions?.beforeSend?.({ url: finalTargetUrl.href,
        model: null,
        body: immutableSnapshot(finalBody) });
      if (!requestWrite && !['GET','HEAD'].includes(requestSnapshot.method)) {
        fetchOptions.body = requestSnapshot.bodySource?.take(bytes => attemptOptions?.onTransfer?.(bytes, 0)) ?? requestSnapshot.body ?? null;
      }
      if (requestWrite && !['GET','HEAD'].includes(requestSnapshot.method)) {
        fetchOptions.body = JSON.stringify(finalBody);
        if(requestOverride)fetchHeaders.set('content-type','application/json');
        if(requestOverride && (typeof fetchOptions.body!=='string' || Buffer.byteLength(fetchOptions.body)> (requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024)))
          throw new BodyProcessingError(413,'request_body_too_large');
        const outputLease=new BodyBufferLease();responseBodyOwners.push(outputLease);outputLease.add(Buffer.byteLength(fetchOptions.body as string));
      }
      const payload = fetchOptions.body;
      const bufferedBytes = typeof payload === 'string' ? Buffer.byteLength(payload)
        : ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer ? payload.byteLength
        : payload instanceof Blob ? payload.size : 0;
      reconcileEntityHeaders(fetchHeaders,fetchOptions.body ?? null,requestWrite);
      attemptContext.headers = headersToRecord(fetchHeaders);
      attemptContext.body = finalBody;
      attemptContext.url = finalTargetUrl;
      if (reqLogger) {
        // A repair retry supplies a different body and skips request hooks.
        const evidence = requestOverride ? undefined : outboundRedactionEvidence(attemptContext);
        if (evidence) reqLogger.addStep('outbound_redaction', { ...evidence, revision: attemptOptions?.servingRevision });
        reqLogger.setRequestHeaders(headersForLog(fetchHeaders, [...(managedCredential?.policy.allowedHeaderNames ?? []), ...(attemptOptions?.inboundCredentialHeaderNames ?? [])]));
        fetchOptions.body = reqLogger.observeBody(fetchOptions.body ?? null, 'request', fetchHeaders, config.logging?.body, attemptSignal,undefined,
          {bodyHandle:requestWrite ? undefined:requestSnapshot.bodySource?.handle(),identity:{requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'request',stage:'outbound-request',version:requestWrite ? 1:0,contentType:fetchHeaders.get('content-type') ?? '',contentEncoding:fetchHeaders.get('content-encoding') ?? ''},maxBodyBytes:requestSnapshot.bodySource?.maxBytes});
      }
      reqLogger?.addStep('request_body_dispatch',{mode:requestWrite ? 'json-write' : requestSnapshot.bodySource?.mode ?? 'empty',reasons:requestSnapshot.bodySource?.reasons ?? [],source:'wire',replay:requestSnapshot.bodySource?.replayable ?? false,observer_incomplete:false});
      throwIfAttemptCannotDispatch();
      if (finalBody !== undefined && attemptOptions?.observeRequest) observationCompletions.push(attemptOptions.observeRequest(Object.freeze({
        requestId,
        routeId,
          attemptId: attemptOptions.attemptId,
          upstreamId: upstream_id,
          phase: 'request' as const,
          observedAtMonotonicMs: monotonicNow(),
          direction:'request' as const,representation:'json' as const,
          view:{requestId,attemptId:attemptOptions.attemptId,direction:'request' as const,stage:'outbound-request' as const,version:requestWrite ? 1:0,contentType:fetchHeaders.get('content-type') ?? '',contentEncoding:fetchHeaders.get('content-encoding') ?? ''},
          isActive: () => true,
          // Query strings may contain provider API keys. Path preserves model context without credentials.
          url: finalTargetUrl.pathname,
          upstreamHost: finalTargetUrl.host,
          body: immutableSnapshot(finalBody),
      })));
      if (finalBody === undefined && attemptOptions?.observeRequest && fetchOptions.body !== null && fetchOptions.body !== undefined) {
        const observer = createAttemptResponseObserver('json',{requestId,routeId,attemptId:attemptOptions.attemptId,upstreamId:upstream_id,status:0},
          event=>attemptOptions.observeRequest!(Object.freeze({...event,...(event.phase === 'request' ? {upstreamHost:finalTargetUrl.host}:{}),direction:'request',representation:'json',view:{requestId,attemptId:attemptOptions.attemptId,direction:'request',stage:'outbound-request',version:requestWrite ? 1:0,contentType:fetchHeaders.get('content-type') ?? '',contentEncoding:fetchHeaders.get('content-encoding') ?? ''}})),undefined,fetchHeaders.get('content-encoding') ?? '', 'request',finalTargetUrl.pathname,attemptSignal,{maxBytes:requestSnapshot.bodySource?.maxBytes,bodyHandle:requestWrite ? undefined:requestSnapshot.bodySource?.handle()});
        const observerSource = fetchOptions.body instanceof ReadableStream ? fetchOptions.body : new Response(fetchOptions.body).body!;
        fetchOptions.body = observeBodyStream(observerSource,observer); observationCompletions.push(observer.completion);
        void transportCompletion.promise.then(() => observer.finish());
      }
      attemptOptions?.onBeforeDispatch?.();
      throwIfAttemptCannotDispatch();
      let persistentNative = false;
      const nativeTurn = attemptOptions?.nativeWebSocket ? attemptOptions.nativeResponses : undefined;
      if (nativeTurn) {
        // Unknown injected handshake headers are not assumed credential-free.
        const canonical = (headers: Headers) => JSON.stringify(Object.entries(upstreamHeaders(headers, []))
          .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
        persistentNative = !managedCredential && canonical(fetchHeaders) === canonical(nativeTurn.inboundHeaders);
        if (!persistentNative) {
          if (nativeTurn.reference) throw new DataAdmissionError(422,'codex_router_unrestorable_history_start_new_conversation');
          await nativeTurn.connection.reset();
          throwIfAttemptCannotDispatch();
        }
      }
      if (!persistentNative) {
        attemptOptions?.takePhysicalBudget?.();
        attemptOptions?.onRequestDispatch?.();
      }
      if (attemptOptions?.nativeWebSocket) {
        if (!attemptOptions.websocketBridge || !isObjectBody(finalBody)) throw new DataAdmissionError(422,'websocket_generation_body_required');
        for (const name of ['content-length','content-encoding','transfer-encoding','sec-websocket-key','sec-websocket-version','sec-websocket-protocol']) fetchHeaders.delete(name);
        let upstreamWaitPhase: ReturnType<RequestLogger['startPhase']> | undefined;
        const nativeOptions = {url:finalTargetUrl,headers:fetchHeaders,body:finalBody,signal:attemptSignal,
          onTransfer: attemptOptions.onTransfer,
          onExecution: () => {
            attemptOptions.onUpstreamExecution?.();
            reqLogger?.beginExecution('websocket');
          },
          onDispatch: () => {
            if (persistentNative) {
              throwIfAttemptCannotDispatch();
              attemptOptions.takePhysicalBudget?.();
              attemptOptions.onRequestDispatch?.();
            }
            upstreamWaitPhase = reqLogger?.startPhase('upstream_response_wait');
          },
          onMessage: (direction: 'client' | 'upstream', message: import('./websocket-contracts').WebSocketMessageView, protocolOutcome?: RawResponseCompletion['status'], protocolCode?: string) => {
            if (direction === 'upstream' && !responsePhase) responsePhase = reqLogger?.transitionPhase(upstreamWaitPhase, 'response_processing');
            if (protocolOutcome) reqLogger?.recordWebSocketProtocol(protocolOutcome, protocolCode);
            if (config.logging?.body?.enabled) reqLogger?.observeWebSocketMessage(direction, message, config.logging.body.max_size ?? DEFAULT_BODY_LOG_MAX_BYTES);
          },
          onHandshakeRejected: (status: number) => {
            reqLogger?.recordUpstreamResponse(status);
            reqLogger?.recordWebSocketProtocol('failed', String(status));
          },
          onControl: attemptOptions.onNativeControl, onLateControl: attemptOptions.onNativeLateControl,
        };
        proxyRes = await abortable(persistentNative
          ? nativeTurn!.connection.request(nativeOptions, attemptOptions.nativeResponsesScope!, nativeTurn!)
          : attemptOptions.websocketBridge.requestResponses(nativeOptions), attemptSignal, late => late.body, attemptOptions.trackBackgroundSettlement);
        if (!proxyRes.ok && proxyRes.status !== 499) reqLogger?.recordWebSocketProtocol('failed', String(proxyRes.status));
      } else {
        reqLogger?.startPhase('upstream_response_wait');
        reqLogger?.beginExecution('http');
        attemptOptions?.onUpstreamExecution?.();
        proxyRes = await abortable(fetch(finalTargetUrl.href, fetchOptions).then(response => {
          reqLogger?.recordUpstreamResponse(response.status);
          return response;
        }), attemptSignal, late => late.body, attemptOptions?.trackBackgroundSettlement);
        // A rejected fetch is not evidence that a buffered body left the gateway.
        attemptOptions?.onTransfer?.(bufferedBytes, 0);
      }
      if (!attemptOptions?.nativeWebSocket) responsePhase = reqLogger?.startPhase('response_processing');
      upstreamResponse = proxyRes;
      if (!abortSource) {
        const elapsedTimeout = elapsedDeadlineReason();
        if (elapsedTimeout) abortWithReason(elapsedTimeout);
      }
      if (abortSource === 'first_response_timeout' || abortSource === 'request_timeout') {
        throw new UpstreamTimeoutError(abortSource);
      }
      responseHeadersReceived = true;
      clearFirstResponseTimeout();
    } catch (error) {
      reqLogger?.endPhase();
      clearFirstResponseTimeout();
      clearRequestTimeout();
      if (abortSource === 'first_response_timeout' || abortSource === 'request_timeout') {
        const timeoutReason = abortSource;
        const exceededMs = timeoutReason === 'first_response_timeout' ? firstResponseTimeoutMs : timeoutMs;
        const timeoutMessage = timeoutReason === 'first_response_timeout'
          ? 'Upstream first response deadline exceeded'
          : 'Upstream request deadline exceeded';
        logger.warn(
          {
            request: { requestId },
            timeout: exceededMs,
            timeoutType: timeoutReason,
            upstreamStatus: upstream.status,
            isRecoveryAttempt
          },
          timeoutMessage
        );
        throw new UpstreamTimeoutError(timeoutReason);
      }
      if (abortSource === 'client_cancelled') throw new Error('Request cancelled');
      if (error instanceof DataAdmissionError || error instanceof BodyProcessingError) throw error;
      if (requestSnapshot.bodySource?.lastError) throw requestSnapshot.bodySource.lastError;
      const networkError = error !== null && typeof error === 'object' ? error as NetworkError : undefined;
      const code = typeof networkError?.code === 'string' ? networkError.code : undefined;
      const errorMessage = typeof networkError?.message === 'string' ? networkError.message : '';
      const rawMessage = sanitizeMessage(errorMessage, diagnosticCredentialSecrets());
      const normalizedMessage = rawMessage.toLowerCase();
      let category: 'connection' | 'socket' | 'dns' | 'network' = 'network';
      let friendlyMessage = 'Upstream network error';

      const connectionErrorCodes = new Set([
        'ECONNREFUSED',
        'ECONNRESET',
        'ECONNABORTED',
        'EHOSTUNREACH',
        'EPIPE',
        'ETIMEDOUT'
      ]);
      const dnsErrorCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ESERVFAIL']);

      if (code && connectionErrorCodes.has(code)) {
        category = 'connection';
        friendlyMessage = `Upstream connection error (${code})`;
      } else if (code && dnsErrorCodes.has(code)) {
        category = 'dns';
        friendlyMessage = `Upstream DNS lookup failed (${code})`;
      } else if (normalizedMessage.includes('socket')) {
        category = 'socket';
        friendlyMessage = 'Upstream socket error';
      }

      logger.error(
        {
          request: { requestId },
          category,
          upstreamStatus: upstream.status,
          isRecoveryAttempt,
          timeouts: {
            firstResponseTimeoutMs,
            requestTimeoutMs: timeoutMs
          }
        },
        `Proxy request failed (${category})`
      );
      throw new UpstreamNetworkError(friendlyMessage);
    }

    logger.debug(
      { request: { requestId }, status: proxyRes.status },
      `\n=== Received Response from target ===`
    );

    const originalResponse = proxyRes;
    const originalStatus = proxyRes.status;
    let originalConsumed=proxyRes.body===null;
    let rawRepresentationChanged=false;
    if(proxyRes.body){
      // Native WebSocket payloads were already metered before conversion to SSE.
      const onChunk = attemptOptions?.nativeWebSocket ? undefined : (bytes: number) => attemptOptions?.onTransfer?.(0, bytes);
      const tracked=new Response(trackResponseWire(proxyRes.body,()=>{originalConsumed=true;},onChunk),{status:proxyRes.status,statusText:proxyRes.statusText,headers:proxyRes.headers});
      for(const key of ['url','redirected','type'] as const)Object.defineProperty(tracked,key,{value:proxyRes[key]});
      proxyRes=tracked;
    }

    const applicationContentType = proxyRes.headers.get('content-type') ?? '';
    const outboundRequestJson = attemptOptions?.requestLogApplicationFactory && /^text\/event-stream(?:\s*;|$)/i.test(applicationContentType.trim())
      ? requestWrite ? validation.body : requestSnapshot.bodySource?.parsedJson ?? (requestSnapshot.is_json_body ? requestSnapshot.body : undefined)
      : undefined;
    if (!attemptOptions?.nativeWebSocket && attemptOptions?.requestLogApplicationFactory && reqLogger && proxyRes.body
      && (/^text\/event-stream(?:\s*;|$)/i.test(applicationContentType.trim()) || isJsonMediaType(applicationContentType))) {
      let applicationObserver;
      try { applicationObserver = attemptOptions.requestLogApplicationFactory(Object.freeze({
        method: requestSnapshot.method, path: finalTargetUrl.pathname, transportType: 'http',
      })); } catch { /* optional application selection cannot own traffic */ }
      if (applicationObserver) {
        const view = { requestId, attemptId: attemptOptions.attemptId, direction: 'response' as const, stage: 'upstream-response' as const,
          version: 0, contentType: proxyRes.headers.get('content-type') ?? '', contentEncoding: proxyRes.headers.get('content-encoding') ?? '' };
        const existingOwner = bodySourceFor(proxyRes.body);
        const owner = existingOwner ?? createBodySource(proxyRes.body, requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024, view.contentEncoding, attemptSignal, view);
        if (!existingOwner) {
          responseBodyOwners.push(owner);
          const owned = new Response(owner.take(), { status: proxyRes.status, statusText: proxyRes.statusText, headers: proxyRes.headers });
          for (const key of ['url', 'redirected', 'type'] as const) Object.defineProperty(owned, key, { value: proxyRes[key] });
          proxyRes = owned;
        }
        attemptLogOwner = owner;
        void owner.completion.then(() => { attemptLogEOF = true; }, () => {});
        attemptLogObservation = RequestLogSession.observeAttempt(proxyRes, applicationObserver, reqLogger,
          requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024, outboundRequestJson);
        const releaseFileLog = reqLogger.deferFileLog();
        void attemptLogObservation.completion.then(releaseFileLog, releaseFileLog);
        observationCompletions.push(attemptLogObservation.completion);
        attemptLogResponse = proxyRes;
      }
    }

    if (attemptOptions?.observeResponse && proxyRes.body && ![204, 205, 304].includes(proxyRes.status)) {
      const contentType = proxyRes.headers.get('content-type')?.toLowerCase() ?? '';
      // Some upstreams omit Content-Type or use binary media for explicitly requested SSE.
      const requestedSse = fetchHeaders.get('accept')?.toLowerCase().includes('text/event-stream');
      const protocol = contentType.includes('text/event-stream') || (requestedSse && (!contentType || contentType.includes('application/octet-stream')))
        ? 'sse'
        : /(?:application\/json|\+json)(?:\s*;|$)/i.test(contentType) ? 'json' : undefined;
      if (!protocol) observationCompletions.push(attemptOptions.observeIncomplete?.('raw-response-incomplete', {
        direction:'response',representation:'wire',view:{requestId,attemptId:attemptOptions.attemptId,direction:'response',stage:'upstream-response',version:0,
          contentType:proxyRes.headers.get('content-type') ?? '',contentEncoding:proxyRes.headers.get('content-encoding') ?? ''},
      }) ?? Promise.resolve());
      if (protocol && (attemptOptions.shouldObserveResponse?.(protocol) ?? true)) {
        try {
          // Preflight metadata reconstruction before locking the transport body in pipeThrough.
          const preflight = new Response(null, {
            status: proxyRes.status,
            statusText: proxyRes.statusText,
            headers: proxyRes.headers,
          });
          Object.defineProperty(preflight, 'url', { value: proxyRes.url });
          Object.defineProperty(preflight, 'redirected', { value: proxyRes.redirected });
          Object.defineProperty(preflight, 'type', { value: proxyRes.type });

          const sourceResponse = proxyRes;
          const view={requestId,attemptId:attemptOptions.attemptId,direction:'response' as const,stage:'upstream-response' as const,version:0,contentType:sourceResponse.headers.get('content-type') ?? '',contentEncoding:sourceResponse.headers.get('content-encoding') ?? ''};
          const existingOwner=bodySourceFor(sourceResponse.body!);
          const wireOwner=existingOwner ?? createBodySource(trackResponseWire(sourceResponse.body!),requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024,view.contentEncoding,attemptSignal,view);
          if (!existingOwner) responseBodyOwners.push(wireOwner);
          const handle=wireOwner.handle(view);
          const wireSource=(existingOwner ? sourceResponse.body : wireOwner.take()) as ReadableStream<Uint8Array>;
          const observer = createAttemptResponseObserver(protocol,{requestId,routeId,attemptId:attemptOptions.attemptId,upstreamId:upstream_id,status:proxyRes.status},
            event=>attemptOptions.observeResponse!(Object.freeze({...event,direction:'response',representation:protocol === 'sse' ? 'sse':'json',view:{requestId,attemptId:attemptOptions.attemptId,direction:'response',stage:'upstream-response',version:0,contentType:sourceResponse.headers.get('content-type') ?? '',contentEncoding:sourceResponse.headers.get('content-encoding') ?? ''}})),()=>{observedRawBodyCompleted=true;},proxyRes.headers.get('content-encoding') ?? '', 'response','',attemptSignal,{maxBytes:requestSnapshot.bodySource?.maxBytes,bodyHandle:handle});
          observationEndedAtMonotonicMs=()=>observer.endedAtMonotonicMs;
          observationCompletions.push(observer.completion);
          const observedBody=observeBodyStream(wireSource,observer);
          bindBodySource(observedBody,wireOwner);
          const observedResponse = new Response(observedBody, {
            status: sourceResponse.status,
            statusText: sourceResponse.statusText,
            headers: sourceResponse.headers,
          });
          Object.defineProperty(observedResponse, 'url', { value: sourceResponse.url });
          Object.defineProperty(observedResponse, 'redirected', { value: sourceResponse.redirected });
          Object.defineProperty(observedResponse, 'type', { value: sourceResponse.type });
          proxyRes = observedResponse;
          instrumentedRawResponse = observedResponse;
          upstreamResponse = observedResponse;
        } catch (error) {
          logger.error({ error: messageForLog(sanitizeMessage(error, diagnosticCredentialSecrets())), request: requestLog,
            target: urlForLog(finalTargetUrl.href) }, 'Could not safely install attempt response observer');
          // Do not fabricate a response observation if metadata-preserving setup fails.
          throw error;
        }
      }
    }

    if (proxyRes.status === 401 && rejectAccess) {
      try {
        await abortable(rejectAccess(attemptSignal), attemptSignal);
      } catch (error) {
        if (abortSource === 'first_response_timeout' || abortSource === 'request_timeout') {
          throw new UpstreamTimeoutError(abortSource);
        }
        if (abortSource === 'client_cancelled') throw new Error('Request cancelled');
        logger.warn(
          { request: requestLog, error: messageForLog(sanitizeMessage(error, diagnosticCredentialSecrets())) },
          'Failed to reject managed upstream lease',
        );
        throw new ManagedUpstreamAccessError('managed upstream access is unavailable', { cause: error });
      }
    }

    const responseDemand = collectPluginBodyRequirements([phaseAwareHooks?.upstreamPhase,...(phaseAwareHooks?.servicePhases ?? [phaseAwareHooks?.servicePhase]),phaseAwareHooks?.routePhase,phaseAwareHooks?.dispatchAdapter], {
      requestId,method:requestSnapshot.method,url:finalTargetUrl,routeId,serviceId:phase1and2Context?.serviceId,upstreamId:upstream_id,stage:'selected',
    });
    // Strict raw response hooks run before all legacy response processing.
    let responseOrigin: 'upstream' | 'gateway' = 'upstream';
    rawResponse = { response: proxyRes, completion: transportCompletion.promise };
    const hasRawResponseCallbacks = Boolean(phaseAwareHooks && (
      phaseAwareHooks.upstreamPhase.hasRawResponseCallbacks
      || (phaseAwareHooks.servicePhases ?? [phaseAwareHooks.servicePhase]).some(phase => phase?.hasRawResponseCallbacks)
      || phaseAwareHooks.routePhase.hasRawResponseCallbacks
      || phaseAwareHooks.globalPrecompiled?.hasRawResponseCallbacks
      || phaseAwareHooks.dispatchAdapter?.hasRawResponseCallbacks
    ));
    if (hasRawResponseCallbacks && phaseAwareHooks) {
      // A declared decoded consumer must fail before exposing a lazy response.
      // This metadata check reserves no reader and leaves opaque forwarding alone.
      const needsDecodedResponse=Boolean(responseDemand.response?.length || selectedDemand.response?.length || phase1and2Context?.bodyRequirements?.response?.length);
      const responseCoding=(proxyRes.headers.get('content-encoding') ?? '').trim().toLowerCase();
      if(needsDecodedResponse && responseCoding && !['identity','gzip','zstd','br'].includes(responseCoding))
        throw new BodyProcessingError(502,'invalid_response_body');
      const rawView={requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'response' as const,stage:'upstream-response' as const,version:0,
        contentType:proxyRes.headers.get('content-type') ?? '',contentEncoding:proxyRes.headers.get('content-encoding') ?? ''};
      let rawBodyOwner=proxyRes.body ? bodySourceFor(proxyRes.body) : undefined;
      if(!rawBodyOwner && proxyRes.body && (responseDemand.response?.length || selectedDemand.response?.length || phase1and2Context?.bodyRequirements?.response?.length)){
        rawBodyOwner=createBodySource(trackResponseWire(proxyRes.body),requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024,rawView.contentEncoding,attemptSignal,rawView);
        responseBodyOwners.push(rawBodyOwner);
        const ownedResponse=new Response(rawBodyOwner.take(),{status:proxyRes.status,statusText:proxyRes.statusText,headers:proxyRes.headers});
        for(const key of ['url','redirected','type'] as const)Object.defineProperty(ownedResponse,key,{value:proxyRes[key]});
        proxyRes=ownedResponse;rawResponse={...rawResponse,response:ownedResponse};
      }
      const rawViews=new ResponseViews(proxyRes,rawView,requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024,attemptSignal,responseBodyOwners,true,rawBodyOwner);
      if (!attemptOptions?.nativeWebSocket) releaseProtocolFileLog = reqLogger?.deferFileLog();
      let diagnosticSecrets: string[] | undefined;
      const redactDiagnostic = (message: string) => {
        diagnosticSecrets ??= [...diagnosticCredentialSecrets(), ...outboundDiagnosticValues(fetchHeaders, finalTargetUrl)]
          .flatMap(value => [value, JSON.stringify(value).slice(1, -1), new URLSearchParams([['', value]]).toString().slice(1), encodeURIComponent(value)])
          .map(normalizePercentEscapes);
        const text = normalizePercentEscapes(message);
        if (diagnosticSecrets.some(value => value.length > 0 && value.length < 4 && text.includes(value))) return '[REDACTED]';
        return sanitizeMessage(text, diagnosticSecrets);
      };
      const rawContext:RawResponseContext=rawViews.context({responseOrigin,method:requestSnapshot.method,originalUrl,upstreamUrl:finalTargetUrl.href,clientIP,requestId,routeId,upstreamId:upstream_id,
        attemptId:attemptOptions?.attemptId ?? requestId,signal:attemptSignal,
        deadlineMonotonicMs:Math.min(deadlineStartedAt+timeoutMs,attemptOptions?.requestDeadlineMonotonicMs ?? Infinity),redactDiagnostic});
      const reportUpstreamProtocol: NonNullable<RawResponseContext['reportUpstreamProtocol']> = proof => {
        try {
          if (!proof || !acceptsUpstreamProtocol || attemptOptions?.nativeWebSocket) return;
          const { kind, outcome, code } = proof;
          if (!['terminal', 'protocol_error', 'http_error'].includes(kind)
            || !['completed', 'failed', 'incomplete', 'cancelled'].includes(outcome)
            || (kind !== 'terminal' && outcome !== 'failed')
            || (code !== undefined && (typeof code !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(code)))) return;
          reqLogger?.recordAttemptProtocol(outcome, code, kind);
        } catch { /* optional protocol diagnostics cannot affect execution */ }
      };
      Object.defineProperty(rawContext, 'reportUpstreamProtocol', {
        get: () => acceptsUpstreamProtocol && !attemptOptions?.nativeWebSocket
          && rawContext.responseOrigin === 'upstream' && rawViews.versionNumber() === rawView.version
          && rawContext.bodyHandle?.identity.stage === 'upstream-response'
          && rawContext.bodyHandle.identity.version === rawView.version ? reportUpstreamProtocol : undefined,
      });
      rawResponse = await abortable(phaseAwareHooks.inbound.onRawResponse!({...rawResponse,response:rawViews.input()},rawContext),attemptSignal,
        lateResult => lateResult.response.body, attemptOptions?.trackBackgroundSettlement);
      if (!(rawResponse.response instanceof Response) || typeof rawResponse.completion?.then !== 'function')
        throw new Error('strict raw response hook returned an invalid result');
      try{proxyRes=rawViews.materialize(rawViews.accept(rawResponse.response));}
      catch(error){if(error instanceof TypeError)throw new UpstreamResponseValidationError('upstream_response_body_unavailable');throw error;}
      rawRepresentationChanged=rawViews.changed;
      responseOrigin=rawContext.responseOrigin;
      finalResponseVersion=rawViews.versionNumber();
      rawResponse={...rawResponse,response:proxyRes};
    }

    const observedRawResponse = instrumentedRawResponse ?? attemptLogResponse;
    const rawBodyWasLeftUnconsumed = observedRawResponse
      && rawRepresentationChanged
      && rawResponse.response !== observedRawResponse
      && !observedRawResponse.bodyUsed;
    const rawObservationCompletion = rawBodyWasLeftUnconsumed
      ? transportCompletion.promise.then(async () => {
        if (observedRawBodyCompleted) return;
        await attemptOptions?.observeIncomplete?.('raw-response-incomplete', {
          direction:'response',representation:'wire',view:{requestId,attemptId:attemptOptions.attemptId,direction:'response',stage:'upstream-response',version:0,
            contentType:observedRawResponse?.headers.get('content-type') ?? '',contentEncoding:observedRawResponse?.headers.get('content-encoding') ?? ''},
        });
        const bodyToCancel = observedRawResponse?.body;
        if (!bodyToCancel) return;
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            bodyToCancel.cancel('raw response replacement left the observed source incomplete').catch(() => undefined),
            new Promise<void>((resolve) => { cancelTimer = scheduleTimeout(resolve, 100); }),
          ]);
        } catch {
          // A downstream adapter may still own the reader; its completion path handles cancellation.
        } finally {
          if (cancelTimer) cancelTimeout(cancelTimer);
        }
      })
      : Promise.resolve();
    const rawResponseOrigin = responseOrigin;
    const recordRawCompletionFailure = (outcome: RawResponseCompletion): void => {
      if ('error' in outcome && outcome.error?.source === 'transport') {
        reqLogger?.recordExecutionCause({kind:'transport_error',code:outcome.error.code ?? 'upstream_stream_failed'});
      } else if (rawResponseOrigin === 'gateway' && outcome.status === 'failed' && outcome.error?.source !== 'upstream') {
        reqLogger?.recordExecutionCause({kind:'rejected',code:outcome.code ?? 'response_processing_failed'});
      }
    };
    const strictCompletion = abortable(
      Promise.all([
        combineCompletions(rawResponse.completion, transportCompletion.promise),
      ]).then(([completion]) => completion),
      attemptSignal,
    ).then(
      (outcome) => outcome.status === 'cancelled'
        && abortSource !== 'client_cancelled'
        && (abortSource === 'first_response_timeout' || abortSource === 'request_timeout')
        ? { status: 'failed' as const, code: abortSource }
        : outcome,
      () => abortSource === 'client_cancelled'
        ? { status: 'cancelled' as const }
        : { status: 'failed' as const, code: abortSource ?? 'attempt_aborted' },
    );

    if (attemptLogObservation && attemptLogOwner) {
      const observation = attemptLogObservation;
      const owner = attemptLogOwner;
      const finishLogObservation = () => {
        observation.finish();
        if (!attemptLogEOF && !owner.hasMandatoryConsumers) {
          void owner.cancelReading('response settled before raw observation EOF').catch(() => undefined);
        }
      };
      void strictCompletion.then(finishLogObservation, finishLogObservation);
    }

    void strictCompletion.then(clearRequestTimeout,clearRequestTimeout);
    void strictCompletion.then(outcome => {
      recordRawCompletionFailure(outcome);
      if (upstreamTransportCompleted) reqLogger?.updateUpstreamTransportOutcome('completed');
    }).catch(() => undefined);

    let pluginBodyOwner:BodySource|undefined;
    let restoredPluginWire=false;
    let pluginRepresentationChanged=false;
    if(!isStreamingResponse(proxyRes) && phaseAwareHooks){
      const pluginView={requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'response' as const,stage:'upstream-response' as const,version:finalResponseVersion,
        contentType:proxyRes.headers.get('content-type') ?? '',contentEncoding:proxyRes.headers.get('content-encoding') ?? ''};
      if((responseDemand.response?.includes('json') || selectedDemand.response?.includes('json') || phase1and2Context?.bodyRequirements?.response?.includes('json')) && isJsonMediaType(pluginView.contentType) && proxyRes.body){
        pluginBodyOwner=bodySourceFor(proxyRes.body)??createBodySource(proxyRes.body,requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024,pluginView.contentEncoding,attemptSignal,pluginView);
        if(!responseBodyOwners.includes(pluginBodyOwner))responseBodyOwners.push(pluginBodyOwner);
        try {
          await readControlledBody(pluginBodyOwner,proxyRes.body,()=>pluginBodyOwner!.handle().json({id:'plugin-response-demand',mandatory:true}),attemptSignal);
        } catch(error) {
          if(attemptSignal.aborted || (error instanceof BodyProcessingError && error.status===503))throw error;
          throw new BodyProcessingError(502,'invalid_response_body');
        }
      }
      const views=new ResponseViews(proxyRes,pluginView,requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024,attemptSignal,responseBodyOwners,false,pluginBodyOwner);
      const ctx:ResponseContext=views.context({responseOrigin,response:views.input(),method:requestSnapshot.method,originalUrl,latencyMs:Date.now()-requestStartTime,clientIP,requestId,routeId,upstreamId:upstream_id});
      const pluginMetadata = upstreamPhase?.metadata;
      const pluginResponsePhase = pluginMetadata && pluginMetadata.pluginCount > 0 ? reqLogger?.startPhase('plugin_response') : undefined;
      let transformed: Response;
      let responseEndedAt: number;
      try {
        transformed=await abortable(Promise.resolve().then(()=>phaseAwareHooks.inbound.onResponse(views.input(),ctx)),attemptSignal,
          lateResponse => lateResponse.body, attemptOptions?.trackBackgroundSettlement);
      } catch(error) {
        if(!(error instanceof RequestRetryAction))throw error;
        throwIfAttemptCannotDispatch();
        const headers=headersToRecord(fetchHeaders);
        if(managedCredential)for(const name of managedCredential.policy.allowedHeaderNames)delete headers[name.toLowerCase()];
        repairRetry={action:error,request:{url:finalTargetUrl.href,headers,body:error.body,annotations:validation.annotations !== undefined ? structuredClone(validation.annotations) : undefined}};
        transformed=views.input();
      } finally {
        responseEndedAt = requestLogNow();
        if (pluginResponsePhase && pluginMetadata) reqLogger?.endPhase(pluginResponsePhase, responseEndedAt, {
          count: pluginMetadata.pluginCount,
          plugins: pluginMetadata.pluginNames,
        });
      }
      if (pluginResponsePhase && !attemptOptions?.nativeWebSocket) responsePhase = reqLogger?.startPhase('response_processing', responseEndedAt);
      proxyRes=views.materialize(views.accept(transformed));pluginBodyOwner=views.source();restoredPluginWire=true;pluginRepresentationChanged=views.changed;
      finalResponseVersion=views.versionNumber();
      responseOrigin=ctx.responseOrigin;
    }
    // ===== 10. Prepare the response =====
    const finalResponseRules = responseRules;

    // Build stream request context for stream processing
    const streamRequestContext = {
      method: requestSnapshot.method,
      originalUrl,
      clientIP,
      requestId,
      routeId,
      upstreamId: upstream_id,
      attemptId:attemptOptions?.attemptId ?? requestId,
      bodyVersion:finalResponseVersion,
    };

    // Safe raw HTTP error replacements are intentionally non-stream only.
    if (hasRawResponseCallbacks
      && (rawRepresentationChanged || rawResponse.completion !== transportCompletion.promise || rawResponse.response.status !== originalStatus)
      && (rawResponse.response.status < 200 || rawResponse.response.status >= 300)
      && isStreamingResponse(proxyRes)) {
      throw new UpstreamResponseValidationError('streaming raw HTTP error replacement requires strict failure');
    }

    // A finite raw error or gateway replacement must prove its origin before any headers
    // escape. Stream ownership does not weaken the adapter's error contract.
    if (hasRawResponseCallbacks && !isStreamingResponse(proxyRes)
      && rawResponse.completion !== transportCompletion.promise
      && (rawResponseOrigin === 'gateway' || rawResponse.response.status >= 400 || proxyRes.status >= 400)) {
      // Error replacements are deliberately finite. Consume only this bounded
      // representation to settle the transport half of joined raw proofs.
      const errorBody = createBodySource(proxyRes.body, requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024, '', attemptSignal,{requestId,attemptId:attemptOptions?.attemptId ?? requestId,direction:'response',stage:'client-response',version:1,contentType:proxyRes.headers.get('content-type') ?? '',contentEncoding:''});
      responseBodyOwners.push(errorBody);
      const errorBytes = await errorBody.buffer('raw-error-proof');
      proxyRes = new Response(errorBytes as BodyInit, {status:proxyRes.status,statusText:proxyRes.statusText,headers:proxyRes.headers});
      transportCompletion.settle({status:'completed'});
      const outcome = await abortable(rawResponse.completion, attemptSignal);
      if (outcome.status !== 'completed' && !isSafeUpstreamHttpError(originalResponse, originalStatus, rawResponse, proxyRes, outcome,originalConsumed,rawRepresentationChanged)
        && !isSafeAdaptedErrorResponse(originalResponse, rawResponse, proxyRes, outcome,originalConsumed,rawRepresentationChanged)) {
        logger.warn({requestId,originalStatus,rawStatus:rawResponse.response.status,finalStatus:proxyRes.status,
          completionStatus:outcome.status,completionCode:'code' in outcome?outcome.code:undefined,hasError:'error' in outcome&&outcome.error!==undefined,
          originalBodyUsed:originalResponse.bodyUsed,originalConsumed,representationChanged:rawRepresentationChanged,
           sameResponse:rawResponse.response===originalResponse,contentType:rawResponse.response.headers.get('content-type')},'Raw response error proof rejected');
        recordRawCompletionFailure(outcome);
        throw new UpstreamResponseValidationError('raw response error replacement failed validation');
      }
    }

    streamCompletionState = proxyRes.body ? { interrupted: false, cancelled: false, complete: outcome=>{transportCompletion.settle(outcome);} } : undefined;

    const preparedResponse = await abortable(
      prepareResponse(
        proxyRes,
        finalResponseRules,
        createExpressionContext(attemptContext),
        requestLog,
        reqLogger,
        config,
        undefined,
        streamRequestContext,
        streamCompletionState,
        phaseAwareHooks?.inbound,
        Boolean(phaseAwareHooks && (selectedDemand.response?.includes('sse-json') || phase1and2Context?.bodyRequirements?.response?.includes('sse-json')) && (
          phaseAwareHooks.globalPrecompiled?.hasStreamCallbacks ||
          phaseAwareHooks.upstreamPhase.hasStreamCallbacks ||
          (phaseAwareHooks.servicePhases ?? [phaseAwareHooks.servicePhase]).some(phase => phase?.hasStreamCallbacks) ||
          phaseAwareHooks.routePhase.hasStreamCallbacks || phaseAwareHooks.dispatchAdapter?.hasStreamCallbacks
        )),
        hasRawResponseCallbacks,
        attemptSignal,
        responseBodyOwners,
        restoredPluginWire ? pluginBodyOwner : undefined,
        pluginRepresentationChanged,
      ),
      attemptSignal,
      late => late.body instanceof ReadableStream ? late.body : undefined,
      attemptOptions?.trackBackgroundSettlement,
    );
    const { headers: responseHeaders, body: responseBody } = preparedResponse;
    if (streamCompletionState && responseBody instanceof ReadableStream) {
      preparedResponseBody = responseBody;
    }

    if (streamCompletionState) {
      streamCompletionState.completion = strictCompletion;
      streamCompletionState.complete = outcome=>{transportCompletion.settle(outcome);};
    } else {
      transportCompletion.settle({ status: 'completed' });
      const outcome = await abortable(strictCompletion, attemptSignal);
      logger.info({ request: requestLog, httpStatus: proxyRes.status, protocolOutcome: outcome.status }, 'Upstream response protocol completed');
      if (outcome.status !== 'completed' && !isSafeUpstreamHttpError(
        originalResponse,
        originalStatus,
        rawResponse,
        proxyRes,
        outcome,originalConsumed,rawRepresentationChanged,
      ) && !isSafeAdaptedErrorResponse(originalResponse, rawResponse, proxyRes, outcome,originalConsumed,rawRepresentationChanged)) {
        recordRawCompletionFailure(outcome);
        throw new UpstreamResponseValidationError(`raw response completed with ${outcome.status}:${'code' in outcome ? outcome.code : ''}`);
      }
    }
    const result: ProxyRequestResult = {
      responseOrigin,
      repairRetry,
      outboundRequestJson,
      upstreamConnected:attemptOptions?.nativeWebSocket === true && upstreamResponse?.ok === true,
      response: new Response(responseBody, {
        status: proxyRes.status,
        statusText: proxyRes.statusText,
        headers: responseHeaders,
      }),
      completion: strictCompletion,
      observationEndedAtMonotonicMs,
      observationCompletion: rawBodyWasLeftUnconsumed || observationCompletions.length > 0
        ? Promise.all([rawObservationCompletion, ...observationCompletions]).then(() => undefined) : undefined,
      drainRetryObservation: instrumentedRawResponse && isJsonMediaType(instrumentedRawResponse.headers.get('content-type') ?? '') ? async () => {
        // Capture finite error usage only when an optional consumer exists. Never
        // retain an unbounded retry body or wait beyond the attempt deadline.
        const body = preparedResponseBody;
        if (!body || body.locked) return;
        const reader = body.getReader(); let size = 0;
        const limit = requestSnapshot.bodySource?.maxBytes ?? 50*1024*1024;
        try { while (size <= limit) { const part = await abortable(reader.read(), attemptSignal); if (part.done) return; size += part.value.byteLength; } }
        finally { await reader.cancel('bounded retry observation finished').catch(() => undefined); reader.releaseLock(); }
      } : undefined,
      protocolCompletion: hasRawResponseCallbacks ? rawResponse.completion : undefined,
      cleanup,
      cleanupSettlement: () => cleanupSettlementPromise,
      streamCompletionState,
      upstreamId: upstream_id,
      credentialLeaseVersion,
      rejectAccess,
      transportFailureCode: () => abortSource === 'first_response_timeout' || abortSource === 'request_timeout' ? abortSource : undefined,
    };
    const nativeTurn = attemptOptions?.nativeResponses;
    if (nativeTurn && (responseOrigin !== 'upstream' || rawRepresentationChanged || pluginRepresentationChanged
      || hasBodyModification(finalResponseRules?.body)
      || Boolean(phaseAwareHooks && (
        phaseAwareHooks.globalPrecompiled?.hasStreamCallbacks || phaseAwareHooks.upstreamPhase.hasStreamCallbacks
        || (phaseAwareHooks.servicePhases ?? [phaseAwareHooks.servicePhase]).some(phase => phase?.hasStreamCallbacks)
        || phaseAwareHooks.routePhase.hasStreamCallbacks || phaseAwareHooks.dispatchAdapter?.hasStreamCallbacks
      )))) nativeTurn.connection.disqualify(nativeTurn.turnId);
    const completionState = streamCompletionState;
    if (completionState) {
      Object.defineProperty(result, 'completion', {
        enumerable: true,
        get: () => completionState.finalCompletion ?? strictCompletion,
      });
    }
    const finishResponsePhase = () => { if (responsePhase) reqLogger?.endPhase(responsePhase); };
    void Promise.allSettled([result.completion, result.observationCompletion]).then(finishResponsePhase);
    return result;
  } catch (error) {
    reqLogger?.endPhase();
    if (!(error instanceof UpstreamPhaseFailoverSignal)) {
      const rejection = normalizeAdmissionError(error);
      if (rejection) reqLogger?.recordExecutionCause({ kind: 'rejected', code: rejection.code });
      else if (!abortSource && error instanceof BodyProcessingError) reqLogger?.recordExecutionCause({ kind: 'rejected', code: error.code });
      else if (!abortSource) reqLogger?.recordExecutionCause({
        kind: 'transport_error',
        code: error instanceof UpstreamNetworkError ? error.code : 'attempt_failed',
      });
    }
    if(attemptOptions?.nativeWebSocket && upstreamResponse?.ok && error instanceof UpstreamResponseValidationError)error=new DataAdmissionError(502,'upstream_websocket_response_failed');
    if (normalizeAdmissionError(error)) error = sanitizeError(error, diagnosticCredentialSecrets());
    const timeoutReason = abortSource === 'first_response_timeout' || abortSource === 'request_timeout'
      ? abortSource
      : null;
    const deadlineError = timeoutReason ? new UpstreamTimeoutError(timeoutReason) : undefined;
    const clientCancelled = abortSource === 'client_cancelled';
    const safeError = deadlineError
      ?? (clientCancelled ? new Error('Request cancelled')
        : error instanceof UpstreamResponseValidationError || error instanceof UpstreamNetworkError || error instanceof DataAdmissionError || error instanceof BodyProcessingError ? error : sanitizeError(error, diagnosticCredentialSecrets()));
    const completionFailure = deadlineError
      ? { status: 'failed' as const, code: timeoutReason! }
      : clientCancelled
        ? { status: 'cancelled' as const }
        : { status: 'failed' as const, code: error instanceof BodyProcessingError ? error.code : 'attempt_failed' };
    completion.settle(completionFailure);
    transportCompletion.settle(completionFailure);
    let cleanupError: unknown;
    try {
      await cleanup();
    } catch (errorDuringCleanup) {
      cleanupError = errorDuringCleanup;
      reqLogger?.addStep('attempt_cleanup_error', { message: 'upstream attempt cleanup failed' });
    }
    const cleanupFailure = cleanupError && deadlineError
      ? new AttemptCleanupError('upstream attempt cleanup failed after request deadline', {
        cause: { cleanupError, deadlineError },
      })
      : cleanupError;
    if (error instanceof UpstreamPhaseFailoverSignal) {
      if (cleanupFailure) throw cleanupFailure;
      throw safeError;
    }

    attemptOptions?.onErrorNotified?.();
    // ===== 11. Plugin onError (inbound chain) =====
    let hookError: Error | undefined;
    if (phaseAwareHooks) {
      const headersObj = headersToRecord(hookHeaders);

      const ctx = {
        method: requestSnapshot.method,
        originalUrl,
        error: safeError,
        headers: headersObj,
        body: finalBody,
        clientIP,
        requestId,
        routeId,
        upstreamId: upstream_id,
      };
      const errorStartTime = requestLogNow();
      try {
        await bounded(
          Promise.resolve().then(() => attemptOptions?.managesRequestLifecycle ? phaseAwareHooks.upstreamPhase.hooks.onError.promise(ctx) : phaseAwareHooks.inbound.onError(ctx)),
          100,
          'plugin onError timed out',
          clock,
        );
      } catch (hookThrown) {
        if (!(hookThrown instanceof Error && hookThrown.message === 'plugin onError timed out')) {
          hookError = sanitizeError(hookThrown, diagnosticCredentialSecrets());
        }
      }
      const errorEndedAt = requestLogNow();

      // 记录 plugin onError 执行（带耗时）
      if (reqLogger && upstreamPhase && upstreamPhase.metadata.pluginCount > 0) {
        reqLogger.addStepWithDuration('plugin_error', errorStartTime, errorEndedAt, {
          count: upstreamPhase.metadata.pluginCount,
          plugins: upstreamPhase.metadata.pluginNames,
          error: messageForLog(safeError.message)
        });
      }
    }

    if (cleanupFailure) throw cleanupFailure;
    if (deadlineError) throw deadlineError;
    if (clientCancelled) throw safeError;
    if (error instanceof UpstreamNetworkError) throw safeError;
    if (error instanceof DataAdmissionError || error instanceof BodyProcessingError) throw error;
    throw hookError ?? safeError;
  }
  // 注：预编译 hooks 无需 acquire/release，长生命周期实例
}

import type { Plugin, PluginHooks } from '@jeffusion/bungee-core/plugin';
export class ForwardPlugin implements Plugin {
  bodyRequirements() { return {request:'none' as const}; }
  register(hooks: PluginHooks): void {
    hooks.onGatewayForward.tapPromise('builtin.onGatewayForward', executeForward);
  }
}
