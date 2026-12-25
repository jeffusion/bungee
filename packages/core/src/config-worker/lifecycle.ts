import { createWebSocketBridge, webSocketMessageLimits, isWebSocketUpgradeRequest, type WebSocketBridge, type WebSocketBridgeData } from '../websocket';
import { gatewayHooks, runGatewayWebSocket } from '../gateway/runtime';
import { hasRequestLogCollector } from '../gateway/request-log';
import type { AppConfig } from '@jeffusion/bungee-types';
import type { Server } from 'bun';
import { dirname, join } from 'node:path';
import type { RuntimeStateStore } from '../worker/state/runtime-state';
import { observeTransportResponse, isBodySettlementClaimed, type BodySettlementOutcome } from '../gateway/body-observation-stream';
import {
  ServingVersionSlotRegistry,
  ServingVersionSlotError,
  type ServingVersionSlotEntry,
  type ServingVersionSlotSnapshot,
  type ServingVersionSlotTarget,
} from './serving-version-slots';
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
import { getTrustedDataIdentity, getTrustedServingTarget, parseWorkerTransportSecret, restoreWorkerTransportRequest } from './private-transport';
import { isLowercaseUuid } from '../config-storage/validation';
import { getWorkerPluginStorageFactory } from './runtime-dependencies';
import type { PluginServiceHost } from '../plugin-services';
import { logger } from '../logger';

/** Storage reports this when its worker thread exit is unconfirmed; it must never read as released. */
function isUnreleasedResource(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'resourceUnreleased' in error
    && (error as { resourceUnreleased?: unknown }).resourceUnreleased === true;
}

type RuntimeStateTarget = {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
  /** Present when the caller addresses one concrete ingress admission. */
  readonly admission_sequence?: number;
};
export type WorkerRuntimeStateResolver = (target: RuntimeStateTarget) => RuntimeStateStore | null;

type LifecycleServer = Pick<Server<unknown>, 'port' | 'stop'>;

export type ConfigWorkerServingHandle = {
  readonly server: LifecycleServer;
  readonly runtimeState: RuntimeStateStore;
  readonly websocket?: WebSocketBridge;
  readonly sessions?: Set<Promise<void>>;
  closeTimer?: ReturnType<typeof setTimeout>;
  readonly cleanup: (observationEnded?: boolean) => Promise<void>;
  drainPromise: Promise<void> | null;
  drainComplete: boolean;
  stopped: boolean;
  forceStopped: boolean;
  stopPromise: Promise<void> | null;
  readonly versionSlots: ServingVersionSlotRegistry;
  /** Creates a candidate version without serving it and without starting its health probes. */
  prepareVersion(target: ServingVersionSlotTarget & { readonly config: AppConfig }): ServingVersionSlotEntry;
  /** Promotes a prepared version; the previous active version keeps serving its accepted requests. */
  promoteVersion(target: ServingVersionSlotTarget): ServingVersionSlotEntry;
  /** Seals a handed-off version and returns its real reclamation outcome. */
  sealVersion(target: ServingVersionSlotTarget): 'draining' | 'reclaimed' | 'reclaim_blocked';
  abortPreparedVersion(target: ServingVersionSlotTarget): void;
  versionSlotSnapshots(): readonly ServingVersionSlotSnapshot[];
};

type LifecycleFetch = (request: Request) => Response | Promise<Response>;
type WebSocketFetch = (request:Request,server?:Bun.Server<WebSocketBridgeData>) => Response|undefined|Promise<Response|undefined>;

export type ServingRequestContext = {
  readonly runtimeState?: RuntimeStateStore;
  readonly servingRevision: number;
  readonly accessId?: string;
  readonly logging?: RequestLoggerDependencies;
  readonly onBodySettled?: (outcome: BodySettlementOutcome) => void;
  readonly trackAuxiliary?: (settlement: Promise<BodySettlementOutcome>) => void;
};

export type ProductionResources = {
  configureBodyStorage(config: AppConfig, revision: number): void;
  createRuntimeState(config: AppConfig, options?: { readonly startHealthChecks?: boolean }): RuntimeStateStore;
  cleanupRuntimeState(state: RuntimeStateStore): void;
  readonly requestLogging?: RequestLoggerDependencies;
  /**
   * Opens the access-log storage, which also carries topology history. History keeps no client
   * address unless the request-log collector is active (`requestLogging`).
   */
  initializeRequestLogging?(signal?: AbortSignal, requestLogging?: boolean): Promise<void>;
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
  /** This process's own boot nonce; every accepted request must be addressed to it. */
  readonly bootNonce: string;
  /** Ingress boot nonce this worker's rate-limit session was issued for; mismatches are refused. */
  readonly expectedIngressBootNonce?: string;
  readonly onRuntimeStateResolver?: (resolver: WorkerRuntimeStateResolver) => void;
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

async function cleanupAll(resources: ProductionResources, observationEnded: boolean, cleanupState: () => void): Promise<void> {
  const errors: unknown[] = [];
  const operations = [
    () => resources.cleanupPluginRuntime(),
    () => resources.cleanupPluginContexts(),
    () => Promise.resolve().then(cleanupState),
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
  if (!isLowercaseUuid(options.bootNonce)) throw new Error('config worker boot nonce must be a lowercase UUID');
  const bootNonce = options.bootNonce;
  const expectedIngressBootNonce = options.expectedIngressBootNonce;
  if (expectedIngressBootNonce !== undefined && !isLowercaseUuid(expectedIngressBootNonce)) {
    throw new Error('expected ingress boot nonce must be a lowercase UUID');
  }
  const loadResources = options.loadResources ?? (() => {
    if (!options.ownerId) throw new Error('worker_request_log_owner_missing');
    return loadProductionResources(options.ownerId);
  });
  return {
    async start(config: AppConfig, command: StartWorkerCommand, signal?: AbortSignal) {
      const shutdownSignal = signal ?? new AbortController().signal;
      if (!isLowercaseUuid(command.master_generation) || !isLowercaseUuid(command.worker_instance_id)) {
        throw new Error('config worker start identity must be lowercase UUIDs');
      }
      const resources = await loadResources();
      let cleanupPromise: Promise<void> | null = null;
      let server: LifecycleServer | null = null;
      const websocket = createWebSocketBridge(webSocketMessageLimits(config.websocket_max_message_bytes));
      const sessions = new Set<Promise<void>>();
      // The started version is installed below; candidate versions arrive through prepareVersion.
      const versionSlots = new ServingVersionSlotRegistry({ cleanupRuntimeState: state => resources.cleanupRuntimeState(state) });
      const cleanup = (observationEnded = false) => cleanupPromise ??= cleanupAll(resources, observationEnded, () => {
        versionSlots.cleanupAll();
      });
      try {
        shutdownSignal.throwIfAborted();
        resources.configureBodyStorage(config, command.revision);
        const runtimeState = resources.createRuntimeState(config);
        try {
          versionSlots.installActive({ target: command, config, runtimeState });
        } catch (error) {
          // The registry never owned this store, so release it exactly once here.
          resources.cleanupRuntimeState(runtimeState);
          throw error;
        }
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
        // Topology history needs this storage even without request logging, where an ordinary
        // storage failure only degrades history. A cancelled start or an unreleased storage
        // thread still fails it.
        try { await resources.initializeRequestLogging?.(shutdownSignal, loggingEnabled); }
        catch (error) {
          if (loggingEnabled || shutdownSignal.aborted || isUnreleasedResource(error)) throw error;
          // The raw error can carry storage paths, so only the fact is reported.
          logger.warn('Topology history storage unavailable');
        }
        shutdownSignal.throwIfAborted();
        const requestLogging = loggingEnabled ? resources.requestLogging : undefined;
        const fetchHandler: WebSocketFetch = async (request, nativeServer) => {
          const isUpgrade = isWebSocketUpgradeRequest(request);
          const closeUnconsumedEarlyResponse = (source: Request, response: Response): Response => {
            const method = source.method.toUpperCase();
            if (isUpgrade || method === 'GET' || method === 'HEAD' || source.body === null) return response;
            const headers = new Headers(response.headers);
            headers.set('connection', 'close');
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
          };
          const restored = restoreWorkerTransportRequest(request, transportSecret);
          if (!restored.ok) return closeUnconsumedEarlyResponse(request, new Response(null, { status: restored.status }));
          const servingTarget = getTrustedServingTarget(restored.request);
          if (servingTarget === null
            || servingTarget.master_generation !== command.master_generation
            || servingTarget.worker_instance_id !== command.worker_instance_id
            || servingTarget.boot_nonce !== bootNonce
            || servingTarget.worker_slot !== command.worker_slot
            || (expectedIngressBootNonce !== undefined
              && servingTarget.ingress_boot_nonce !== expectedIngressBootNonce)) {
            return closeUnconsumedEarlyResponse(request, new Response(null, { status: 403 }));
          }
          // Process identity matched; the version itself is resolved by the slot registry.
          const lease = versionSlots.acquire(servingTarget, isUpgrade ? 'websocket' : 'request');
          if (lease === null) {
            // This process does not serve that version: refuse, never fall back.
            return closeUnconsumedEarlyResponse(request, request.method.toUpperCase() === 'HEAD'
              ? new Response(null, { status: 503 })
              : Response.json({ error: 'serving_target_unavailable' }, { status: 503 }));
          }
          if (isUpgrade) {
            if (!nativeServer) {
              // No native server means no upgrade: the lease settles with this body.
              return observeTransportResponse(Response.json({ error: 'websocket_unavailable' }, { status: 503 }),
                restored.request.signal, () => {}, () => undefined, outcome => lease.settle(outcome));
            }
            const sessionGate = Promise.withResolvers<BodySettlementOutcome>();
            const responseBodyGate = Promise.withResolvers<BodySettlementOutcome>();
            void Promise.all([sessionGate.promise, responseBodyGate.promise])
              .then(([session, body]) => lease.settle(session.clean ? body : session));
            let result: Awaited<ReturnType<typeof runGatewayWebSocket>>;
            try {
              result = await runGatewayWebSocket({
                request: restored.request, nativeRequest: request, server: nativeServer, bridge: websocket,
                config: lease.slot.config, runtimeState: lease.slot.runtimeState, servingRevision: lease.slot.revision,
                logging: requestLogging, onSessionSettled: outcome => sessionGate.resolve(outcome),
                trackAuxiliary: lease.slot.trackAuxiliary,
                retain: completion => { sessions.add(completion); void completion.finally(() => sessions.delete(completion)); },
              });
            } catch (error) {
              sessionGate.resolve({ clean: false, error });
              responseBodyGate.resolve({ clean: true });
              throw error;
            }
            if (result.response === undefined) {
              // A committed upgrade settles through the session gate only.
              responseBodyGate.resolve({ clean: true });
              return undefined;
            }
            return observeTransportResponse(result.response, restored.request.signal, () => {}, () => undefined,
              outcome => responseBodyGate.resolve(outcome));
          }
          let settled = false;
          const settle = (outcome: BodySettlementOutcome) => {
            if (settled) return;
            settled = true;
            lease.settle(outcome);
          };
          try {
            const response = await resources.handleRequest(restored.request, lease.slot.config, {
              accessId: getTrustedDataIdentity(restored.request)?.requestId,
              servingRevision: lease.slot.revision,
              runtimeState: lease.slot.runtimeState,
              logging: requestLogging,
              onBodySettled: settle,
              trackAuxiliary: lease.slot.trackAuxiliary,
            });
            // The real request pipeline owns its settlement; only a handler that
            // never took it (a bare injected handler) needs this wrapper.
            if (settled || isBodySettlementClaimed(settle)) return response;
            return observeTransportResponse(response, restored.request.signal, () => {}, () => undefined, settle);
          } catch (error) {
            if (!isBodySettlementClaimed(settle)) settle({ clean: true });
            throw error;
          }
        };
        shutdownSignal.throwIfAborted();
        server = resources.serveWebSocket
          ? resources.serveWebSocket(fetchHandler,websocket.websocket)
          : resources.serve(request=>fetchHandler(request) as Promise<Response>);
        const boundPort = server.port;
        if (!Number.isSafeInteger(boundPort) || boundPort === undefined || boundPort <= 0) {
          throw new Error('Bun server did not bind a positive port');
        }
        options.onRuntimeStateResolver?.((target) => versionSlots.resolveRuntimeState(target));
        let handle!: ConfigWorkerServingHandle;
        handle = {
          server,
          runtimeState,
          websocket,
          sessions,
          cleanup,
          drainPromise: null,
          drainComplete: false,
          stopped: false,
          forceStopped: false,
          stopPromise: null,
          versionSlots,
          prepareVersion(target) {
            if (handle.drainPromise !== null || handle.stopped || handle.forceStopped) {
              throw new ServingVersionSlotError('slot_closed', 'worker is draining or stopped');
            }
            return versionSlots.prepare({
              target: { revision: target.revision, content_hash: target.content_hash,
                plugin_catalog_hash: target.plugin_catalog_hash },
              config: target.config,
              ...(target.admission_sequence === undefined ? {} : { admission_sequence: target.admission_sequence }),
              // Created only after every slot check passed, so a refusal never leaks a store.
              createRuntimeState: () => resources.createRuntimeState(target.config, { startHealthChecks: false }),
            });
          },
          promoteVersion: target => versionSlots.promote(target),
          sealVersion: target => versionSlots.seal(target),
          abortPreparedVersion: target => versionSlots.abortPrepared(target),
          versionSlotSnapshots: () => versionSlots.listSnapshots(),
        };
        return {
          handle,
          private_port: boundPort,
          plugin_runtime_generation: pluginRuntime.generation,
          plugin_status: pluginRuntime.status,
        };
      } catch (error) {
        let cleanupFailed = error instanceof PluginRuntimeInitializationCleanupError || isUnreleasedResource(error);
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
      handle.versionSlots.stopAccepting();
      handle.websocket?.stopAccepting();
      if (drainTimeoutMs !== undefined && handle.websocket) {
        // Reserve close confirmation and bounded observer cleanup inside the existing drain window.
        handle.closeTimer = setTimeout(()=>{void handle.websocket!.stop().catch(()=>undefined);},
          Math.max(0,drainTimeoutMs-handle.websocket.limits.closeTimeoutMs-1500));
      }
      handle.drainPromise = handle.server.stop(false).then(async () => {
        await Promise.all(handle.sessions ?? []);
        // Auxiliary bodies owned by any version must settle before drain completes.
        await handle.versionSlots.waitForAuxiliaries();
        clearTimeout(handle.closeTimer);
        handle.drainComplete = true;
      });
    },
    async drain(handle) {
      await handle.drainPromise;
    },
    async forceStop(handle) {
      if (!handle.stopped && !handle.drainComplete && !handle.forceStopped) {
        handle.versionSlots.stopAccepting();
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
            handle.versionSlots.stopAccepting();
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
  const { createRuntimeStateStore } = await import('../worker/state/runtime-state');
  const pluginContexts = await import('../plugin-context-manager');
  const pluginRuntime = await import('../worker/state/plugin-manager');
  const requestHandler = await import('../worker/request/handler');
  let accessLog: Awaited<ReturnType<typeof createAsyncAccessLog>> | undefined;
  let openingLog: Promise<void> | undefined;
  let requestLoggingEnabled = false;
  const accessLogPath = process.env.BUNGEE_ACCESS_DB_PATH ?? join(process.cwd(), 'logs', 'access.db');
  const logDirectory = dirname(accessLogPath);
  const bodyStorage = new BodyStorageManager({}, process.env.BUNGEE_BODY_LOG_DIR ?? join(logDirectory, 'bodies'));
  const headerStorage = new HeaderStorageManager({}, process.env.BUNGEE_HEADER_LOG_DIR ?? join(logDirectory, 'headers'));
  return {
    initializeRequestLogging(signal?: AbortSignal, requestLogging = false) {
      return openingLog ??= (async () => {
        // The live collector, not the plugin registry, decides what request logging may store.
        requestLoggingEnabled = requestLogging;
        // Topology history needs only the database; the file sink belongs to request logging.
        accessLog = await createAsyncAccessLog(accessLogPath, process.env.BUNGEE_FILE_LOG_DIR ?? logDirectory,
          { role: 'worker', optionalStorage: true, signal, fileStorage: requestLogging });
      })();
    },
    get requestLogging() {
      if (!requestLoggingEnabled || !accessLog || (!accessLog.databaseAvailable && !accessLog.fileAvailable)) return undefined;
      return { ownerId, accessLogWriter: accessLog.databaseAvailable ? accessLog : undefined,
        fileLogWriter: accessLog.fileAvailable ? { write: accessLog.writeFinalAttempt } : undefined,
        bodyStorage, headerStorage };
    },
    configureBodyStorage(config, revision) {
      const body = config.logging?.body;
      const current = bodyStorage.getConfig();
      bodyStorage.updateConfig({
        revision,
        redaction: config.logging?.redaction,
        enabled: body?.enabled ?? false,
        maxSize: body?.max_size ?? current.maxSize,
        retentionDays: body?.retention_days ?? current.retentionDays,
      });
    },
    // Every production version, including prepared hot updates, reports topology history through this sink.
    createRuntimeState(config, options) {
      const state = createRuntimeStateStore(config, options);
      // Without the collector, history proves only that a route was reached: the client address
      // never crosses into the observability worker, while per-route counts stay.
      state.setTopologyWriter(entries => accessLog?.recordTopologyEdges?.(requestLoggingEnabled ? entries
        : entries.map(entry => entry.edgeKind === 'client_route' ? { ...entry, fromId: 'client:unknown' } : entry)));
      return state;
    },
    cleanupRuntimeState: state => state.cleanup(),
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
