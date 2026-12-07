import { createWebSocketBridge, webSocketMessageLimits, isWebSocketUpgradeRequest, type WebSocketBridge, type WebSocketBridgeData } from '../websocket';
import { gatewayHooks, runGatewayWebSocket } from '../gateway/runtime';
import { hasRequestLogCollector } from '../gateway/request-log';
import type { AppConfig } from '@jeffusion/bungee-types';
import type { Server } from 'bun';
import { dirname, join } from 'node:path';
import {
  ConfigWorkerLifecycleCleanupError,
  ConfigWorkerLifecycleReadinessError,
  type ConfigWorkerLifecycle,
} from '../config-publication/worker-runtime-contract';
import { PluginRuntimeInitializationCleanupError } from '../plugin-runtime-orchestrator';
import { derivePluginReadiness, requiredPluginNames } from '../config-publication/worker-runtime-plugins';
import type { StartWorkerCommand } from '../config-publication/types';
import type { PluginRuntimeOrchestratorStatusReport } from '../plugin-runtime-orchestrator';
import type { RequestLoggerDependencies } from '../logger/request-logger';
import { getTrustedDataIdentity, parseWorkerTransportSecret, restoreWorkerTransportRequest } from './private-transport';
import { getWorkerPluginStorageFactory } from './runtime-dependencies';
import type { PluginServiceHost } from '../plugin-services';

type LifecycleServer = Pick<Server<unknown>, 'port' | 'stop'>;

export type ConfigWorkerServingHandle = {
  readonly server: LifecycleServer;
  readonly websocket?: WebSocketBridge;
  readonly sessions?: Set<Promise<void>>;
  closeTimer?: ReturnType<typeof setTimeout>;
  readonly cleanup: (observationEnded?: boolean) => Promise<void>;
  drainPromise: Promise<void> | null;
  drainComplete: boolean;
  stopped: boolean;
  forceStopped: boolean;
  stopPromise: Promise<void> | null;
};

type LifecycleFetch = (request: Request) => Response | Promise<Response>;
type WebSocketFetch = (request:Request,server?:Bun.Server<WebSocketBridgeData>) => Response|undefined|Promise<Response|undefined>;

export type ServingRequestContext = {
  readonly servingRevision: number;
  readonly accessId?: string;
  readonly logging?: RequestLoggerDependencies;
};

export type ProductionResources = {
  configureBodyStorage(config: AppConfig): void;
  initializeRuntimeState(config: AppConfig): void;
  cleanupRuntimeState(): void;
  readonly requestLogging?: RequestLoggerDependencies;
  initializeRequestLogging?(signal?: AbortSignal): Promise<void>;
  initializePluginContext(): void;
  cleanupPluginContexts(): Promise<void>;
  initializePluginRuntime(config: AppConfig, activatedPluginNames: readonly string[], services?: PluginServiceHost, beforeBootstrap?: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<{
    generation: number;
    status: PluginRuntimeOrchestratorStatusReport;
  }>;
  cleanupPluginRuntime(): Promise<void>;
  handleRequest(request: Request, config: AppConfig, context: ServingRequestContext): Promise<Response>;
  serve(fetch: LifecycleFetch): LifecycleServer;
  serveWebSocket?(fetch: WebSocketFetch, websocket: Bun.WebSocketHandler<WebSocketBridgeData>): LifecycleServer;
  closeAccessLog(observationEnded?: boolean): Promise<void>;
};

export type ConfigWorkerLifecycleOptions = {
  readonly transportSecret: string;
  /** Exact worker process UUID:boot_nonce, supplied by the supervised process entry. */
  readonly ownerId?: string;
  readonly loadResources?: () => Promise<ProductionResources>;
  /**
   * Canonical worker-process service host (peer-communication enabled) shared
   * with the plugin runtime, so worker plugins reach control services through
   * the same owner/lifecycle/lease registry as every other consumer.
   */
  readonly services?: PluginServiceHost;
  /**
   * Observed before plugin initialization, so a peer/routing layer can pin the
   * exact applied start target (catalog hash) before any plugin runs.
   */
  readonly onStartTarget?: (command: StartWorkerCommand) => void;
  /**
   * Real, bounded startup gate awaited BEFORE plugin initialization: the peer
   * transport must be authenticated and attached, instead of relying on a scan
   * delay that happened to be enough.
   */
  readonly awaitPeerReady?: (signal: AbortSignal) => Promise<void>;
  /**
   * Host gate awaited by the plugin registry itself: after the dependency graph
   * is updated and before any plugin handler is created. The worker runtime
   * wires it to the real publication-directory load.
   */
  readonly beforeBootstrap?: (signal: AbortSignal) => Promise<void>;
  /**
   * Wired to the real drain admission point: no new peer/bootstrap/background
   * work is admitted from here on, while every already-accepted lease and
   * terminal keeps draining.
   */
  readonly onDrainStart?: () => void;
};

async function cleanupAll(resources: ProductionResources, observationEnded: boolean): Promise<void> {
  const errors: unknown[] = [];
  const operations = [
    () => resources.cleanupPluginRuntime(),
    () => resources.cleanupPluginContexts(),
    () => Promise.resolve().then(() => resources.cleanupRuntimeState()),
    () => resources.closeAccessLog(observationEnded),
  ];
  for (const operation of operations) {
    try { await operation(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'config worker cleanup failed');
}

export function createConfigWorkerLifecycle(
  options: ConfigWorkerLifecycleOptions,
): ConfigWorkerLifecycle<ConfigWorkerServingHandle> {
  const transportSecret = parseWorkerTransportSecret(options.transportSecret);
  const loadResources = options.loadResources ?? (() => {
    if (!options.ownerId) throw new Error('worker_request_log_owner_missing');
    return loadProductionResources(options.ownerId);
  });
  return {
    async start(config: AppConfig, command: StartWorkerCommand, signal?: AbortSignal) {
      const shutdownSignal = signal ?? new AbortController().signal;
      const resources = await loadResources();
      let cleanupPromise: Promise<void> | null = null;
      const cleanup = (observationEnded = false) => cleanupPromise ??= cleanupAll(resources, observationEnded);
      let server: LifecycleServer | null = null;
      const websocket = createWebSocketBridge(webSocketMessageLimits(config.websocket_max_message_bytes));
      const sessions = new Set<Promise<void>>();
      try {
        shutdownSignal.throwIfAborted();
        resources.configureBodyStorage(config);
        resources.initializeRuntimeState(config);
        resources.initializePluginContext();
        options.onStartTarget?.(command);
        // Real gate, bounded and cancelable: the authenticated peer transport
        // must be attached before any plugin can consume a remote service. The
        // shutdown signal is combined so a cancelled start stops waiting here.
        if (options.awaitPeerReady !== undefined) {
          const startup = new AbortController();
          const gateSignal = AbortSignal.any([startup.signal, shutdownSignal]);
          try { await options.awaitPeerReady(gateSignal); }
          finally { startup.abort('config worker plugin initialization finished'); }
        }
        shutdownSignal.throwIfAborted();
        const beforeBootstrap = options.beforeBootstrap === undefined ? undefined
          : (gateSignal: AbortSignal) => options.beforeBootstrap!(AbortSignal.any([gateSignal, shutdownSignal]));
        const pluginRuntime = await resources.initializePluginRuntime(
          config, command.activated_plugin_names, options.services, beforeBootstrap, shutdownSignal,
        );
        shutdownSignal.throwIfAborted();
        const readiness = derivePluginReadiness(
          requiredPluginNames(config),
          pluginRuntime.generation,
          pluginRuntime.status,
        );
        if (readiness.failed.length > 0) {
          throw new ConfigWorkerLifecycleReadinessError(readiness.failed);
        }
        const loggingEnabled = hasRequestLogCollector(gatewayHooks());
        if (loggingEnabled) await resources.initializeRequestLogging?.(shutdownSignal);
        shutdownSignal.throwIfAborted();
        const requestLogging = loggingEnabled ? resources.requestLogging : undefined;
        const fetchHandler: WebSocketFetch = async (request, nativeServer) => {
          const restored = restoreWorkerTransportRequest(request, transportSecret);
          if (!restored.ok) return new Response(null, { status: restored.status });
          if (isWebSocketUpgradeRequest(request)) {
            if (!nativeServer) return Response.json({error:'websocket_unavailable'},{status:503});
            const result = await runGatewayWebSocket({request:restored.request,nativeRequest:request,server:nativeServer,bridge:websocket,
              config,servingRevision:command.revision,logging:requestLogging,retain:completion=>{sessions.add(completion);void completion.finally(()=>sessions.delete(completion));}});
            return result.response;
          }
          return resources.handleRequest(restored.request, config, {
            accessId: getTrustedDataIdentity(restored.request)?.requestId,
            servingRevision: command.revision,
            logging: requestLogging,
          });
        };
        shutdownSignal.throwIfAborted();
        server = resources.serveWebSocket
          ? resources.serveWebSocket(fetchHandler,websocket.websocket)
          : resources.serve(request=>fetchHandler(request) as Promise<Response>);
        const boundPort = server.port;
        if (!Number.isSafeInteger(boundPort) || boundPort === undefined || boundPort <= 0) {
          throw new Error('Bun server did not bind a positive port');
        }
        return {
          handle: {
            server,
            websocket,
            sessions,
            cleanup,
            drainPromise: null,
            drainComplete: false,
            stopped: false,
            forceStopped: false,
            stopPromise: null,
          },
          private_port: boundPort,
          plugin_runtime_generation: pluginRuntime.generation,
          plugin_status: pluginRuntime.status,
        };
      } catch (error) {
        let cleanupFailed = error instanceof PluginRuntimeInitializationCleanupError;
        const failures: unknown[] = [error];
        let observationEnded = server === null;
        if (server !== null) {
          try { await server.stop(true); await Promise.all(sessions); observationEnded = true; }
          catch (stopError) { failures.push(stopError); cleanupFailed = true; }
        }
        try {
          await cleanup(observationEnded);
        } catch (cleanupError) {
          cleanupFailed = true;
          if (cleanupError instanceof AggregateError) failures.push(...cleanupError.errors);
          else failures.push(cleanupError);
        }
        if (cleanupFailed) {
          throw new ConfigWorkerLifecycleCleanupError('start',
            failures.length === 1 ? error : new AggregateError(failures, 'config worker start failed'));
        }
        if (failures.length > 1) throw new AggregateError(failures, 'config worker start failed');
        throw error;
      }
    },
    async stopAccepting(handle, drainTimeoutMs) {
      if (handle.drainPromise !== null || handle.stopped) return;
      // Real drain admission point: retire peer admission and every host owner
      // synchronously, BEFORE the HTTP drain window starts, so no new
      // background/bootstrap work can be admitted while old leases drain.
      try { options.onDrainStart?.(); } catch { /* retirement is best-effort; the drain still proceeds */ }
      handle.websocket?.stopAccepting();
      if (drainTimeoutMs !== undefined && handle.websocket) {
        // Reserve close confirmation and bounded observer cleanup inside the existing drain window.
        handle.closeTimer = setTimeout(()=>{void handle.websocket!.stop().catch(()=>undefined);},
          Math.max(0,drainTimeoutMs-handle.websocket.limits.closeTimeoutMs-1500));
      }
      handle.drainPromise = handle.server.stop(false).then(async () => {
        await Promise.all(handle.sessions ?? []);
        clearTimeout(handle.closeTimer);
        handle.drainComplete = true;
      });
    },
    async drain(handle) {
      await handle.drainPromise;
    },
    async forceStop(handle) {
      if (!handle.stopped && !handle.drainComplete && !handle.forceStopped) {
        await handle.websocket?.stop();
        await handle.server.stop(true);
        await Promise.all(handle.sessions ?? []);
        clearTimeout(handle.closeTimer);
        handle.forceStopped = true;
      }
    },
    async stop(handle) {
      if (handle.stopped) return;
      if (handle.stopPromise !== null) return handle.stopPromise;
      handle.stopPromise = (async () => {
        let stopError: unknown;
        if (!handle.drainComplete && !handle.forceStopped) {
          try {
            await handle.websocket?.stop();
            await handle.server.stop(true);
            await Promise.all(handle.sessions ?? []);
            clearTimeout(handle.closeTimer);
            handle.forceStopped = true;
          } catch (error) { stopError = error; }
        }
        try {
          await handle.cleanup(stopError === undefined && (handle.drainComplete || handle.forceStopped));
        } catch (cleanupError) {
          if (stopError !== undefined) throw new AggregateError([stopError, cleanupError], 'config worker stop failed');
          throw cleanupError;
        }
        if (stopError !== undefined) throw stopError;
        handle.stopped = true;
      })();
      return handle.stopPromise;
    },
  };
}

export async function loadProductionResources(ownerId: string): Promise<ProductionResources> {
  const { BodyStorageManager } = await import('../logger/body-storage');
  const { HeaderStorageManager } = await import('../logger/header-storage');
  const { createAsyncAccessLog } = await import('../master-runtime/observability-client');
  const runtimeState = await import('../worker/state/runtime-state');
  const pluginContexts = await import('../plugin-context-manager');
  const pluginRuntime = await import('../worker/state/plugin-manager');
  const requestHandler = await import('../worker/request/handler');
  let accessLog: Awaited<ReturnType<typeof createAsyncAccessLog>> | undefined;
  let openingLog: Promise<void> | undefined;
  const accessLogPath = process.env.BUNGEE_ACCESS_DB_PATH ?? join(process.cwd(), 'logs', 'access.db');
  const logDirectory = dirname(accessLogPath);
  const bodyStorage = new BodyStorageManager({}, process.env.BUNGEE_BODY_LOG_DIR ?? join(logDirectory, 'bodies'));
  const headerStorage = new HeaderStorageManager({}, process.env.BUNGEE_HEADER_LOG_DIR ?? join(logDirectory, 'headers'));
  return {
    initializeRequestLogging(signal?: AbortSignal) {
      return openingLog ??= (async () => {
        const plugins = pluginRuntime.getPluginRegistry()?.getAllPluginStateSnapshots();
        if (!plugins || ![...plugins.values()].some(plugin => plugin.persistedEnabled === 'enabled'
          && plugin.manifest?.capabilities?.includes('requestLogging'))) return;
        accessLog = await createAsyncAccessLog(accessLogPath, process.env.BUNGEE_FILE_LOG_DIR ?? logDirectory,
          { role: 'worker', optionalStorage: true, signal });
      })();
    },
    get requestLogging() {
      if (!accessLog || (!accessLog.databaseAvailable && !accessLog.fileAvailable)) return undefined;
      return { ownerId, accessLogWriter: accessLog.databaseAvailable ? accessLog : undefined,
        fileLogWriter: accessLog.fileAvailable ? { write: accessLog.writeFinalAttempt } : undefined,
        bodyStorage, headerStorage };
    },
    configureBodyStorage(config) {
      const body = config.logging?.body;
      const current = bodyStorage.getConfig();
      bodyStorage.updateConfig({
        enabled: body?.enabled ?? false,
        maxSize: body?.max_size ?? current.maxSize,
        retentionDays: body?.retention_days ?? current.retentionDays,
      });
    },
    initializeRuntimeState: runtimeState.initializeRuntimeState,
    cleanupRuntimeState: runtimeState.cleanupRuntimeState,
    initializePluginContext() {
      pluginContexts.initializePluginContextManager(getWorkerPluginStorageFactory());
    },
    async cleanupPluginContexts() {
      if (pluginContexts.isPluginContextManagerInitialized()) {
        await pluginContexts.getPluginContextManager().destroyAll();
      }
    },
    async initializePluginRuntime(config, activatedPluginNames, services, beforeBootstrap, signal) {
      const result = await pluginRuntime.initializePluginRuntime(config, {
        basePath: process.cwd(),
        activatedPluginNames,
        ...(services === undefined ? {} : { services }),
        ...(beforeBootstrap === undefined ? {} : { beforeBootstrap }),
        ...(signal === undefined ? {} : { signal }),
      });
      return { generation: result.generation, status: result.status };
    },
    cleanupPluginRuntime: pluginRuntime.cleanupPluginRegistry,
    handleRequest(request, config, context) {
      return (requestHandler.handleRequest as unknown as (
        request: Request, config: AppConfig, context: ServingRequestContext,
      ) => Promise<Response>)(request, config, context);
    },
    serveWebSocket(fetch, websocket) {
      return Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        reusePort: false,
        idleTimeout: 0,
        // Enforce the serving config in handleRequest so 413 responses and their
        // reasons pass through normal request logging, including chunked bodies.
        maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        fetch,
        websocket,
      });
    },
    serve(fetch) {
      return Bun.serve({hostname:'127.0.0.1',port:0,reusePort:false,idleTimeout:0,maxRequestBodySize:Number.MAX_SAFE_INTEGER,fetch});
    },
    closeAccessLog: async observationEnded => {
      const { flushBodyCaptures } = await import('../logger/body-capture');
      const errors: unknown[] = [];
      try { await flushBodyCaptures(); } catch (error) { errors.push(error); }
      // Drain accepted facts before reserving the exact owner's terminal fact.
      try { await accessLog?.flush(); } catch (error) { errors.push(error); }
      try {
        if (observationEnded && accessLog?.databaseAvailable) {
          accessLog.endOwner({ownerId, endedAt: Date.now(), reason:'observation_ended'});
          await accessLog.flush();
        }
      } catch (error) { errors.push(error); }
      try { await accessLog?.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'Worker access log close failed');
    },
  };
}
