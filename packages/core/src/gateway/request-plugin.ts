import { authenticationHeaderNames, credentialCarrierKey, stripInboundCredentials } from '../data-admission/authentication';
import type { CredentialCarrier } from '../plugin-extensions';
import { redactHeaderRecord } from '../logger/sensitive-headers';
import { sanitizeError } from '../worker/request/credential';
import { messageForLog, urlForLog } from '../logger/log-url';
import { PhysicalRequestBudget, serviceById, serviceLayer, layerEndpoints, layerReferences } from '../worker/upstream/service-execution';
import { resolveReachableEndpoints, resolveReachableServices } from '../utils/endpoint-resolver';
import {executeAuxiliaryRequest} from './auxiliary-request';
import {resolveDispatchTarget} from './dispatch-plugin';
import {resolveEffectiveRoute} from './routing-plugin';
import {normalizeAdmissionError} from '../data-admission/errors';
import { hasWorkerAdmissionSession, type WorkerRequestAdmission, type PreparedAdmissionAttempt } from '../data-admission/worker';
import { DataAdmissionError } from '../data-admission/host';
/**
 * Request handler module
 * Main request processing logic including routing, authentication, and failover
 */

import { logger } from '../logger';
import { RequestLogger, requestLogNow, type RequestLoggerDependencies, type RequestLogCompletionOptions } from '../logger/request-logger';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import { trackBodyLogTask } from '../logger/body-capture';
import type { AppConfig, RouteConfig, Service } from '@jeffusion/bungee-types';
import type { ExpressionContext } from '../expression-engine';
import { isServiceReference, type EffectiveRouteConfig, type RuntimeCandidate, type RuntimeUpstream } from '../worker/types';
import { ANONYMOUS_PRINCIPAL } from '../plugin-extensions';
import { selectUpstream } from '../worker/upstream/selector';
import type { RuntimeStateStore } from '../worker/state/runtime-state';
import type { TopologyEdgeObservation } from '../logger/access-log-writer';
import { getScopedPluginRegistry, type AttemptObservationOwner, type PrecompiledHooks } from '../scoped-plugin-registry';
import { createRequestSnapshot, deriveRequestSnapshot, hasJsonBody, readSnapshotJson, RequestBodyTooLargeError } from '../worker/request/snapshot';
import {
  AttemptCleanupError, UpstreamResponseValidationError,
  isUpstreamNetworkError,
  isUpstreamTimeoutError,
  isUpstreamPhaseFailoverSignal,
  isManagedUpstreamAccessError,
  proxyRequest,
  type GatewayClock,
  type ProxyRequestResult,
} from '../worker/request/proxy';
import { activateSlowStart, deactivateSlowStart } from '../worker/utils/slow-start';
import { createStatusCodeMatcher } from '../worker/utils/status-code-matcher';
import { checkResponseForFailover } from '../worker/request/response-detector';
import { gatewayHooks, requireGatewayResult } from './runtime';
import {
  buildRequestLevelFinallyContext,
  cloneMutableRequestContext,
  withRedactionScope,
  rebaseToUpstream,
  type MutableRequestContext,
} from '../worker/request/context';
import type { MutableRequestContext as HookMutableRequestContext } from '../hooks';
import type { AttemptObservationEvent, AttemptObservationOutcome } from '../hooks/plugin-hooks';
import { getTrustedDataIdentity, getTrustedWorkerPeer } from '../config-worker/private-transport';
import { BodyProcessingError, isJsonMediaType, type BodySource } from '../worker/request/body-source';
import { analyzeExpressionDependencies } from '../utils/expression-dependencies';
import { collectPluginBodyRequirements } from '../scoped-plugin-registry';
// Every HTTP body participates in completion/drain; SSE terminal inference is separate.
function isStreamingResponse(response: Response): boolean { return response.body !== null; }

import type { RawResponseCompletion } from '../plugin-control/contracts';
import { observeTransportResponse, claimBodySettlementOwnership, type BodySettlementOutcome } from './body-observation-stream';
export type { BodySettlementOutcome } from './body-observation-stream';
import { createRequestLog, selectRequestLogApplicationFactory, hasRequestLogCollector, observeRequestLogHttp, type RequestLogApplicationFactory, type RequestLogSession, type RequestLogExecutionMetadata } from './request-log';
import { parseBodyParserLimit } from '../config-storage/global-scalars';
import { buildAttemptEdges, normalizeTopologyClientId, trackActiveEdges, type AttemptEdgeRef } from './topology-edges';

function recordHistoryRejection(requestId: string, branch: 'cross_model_dispatch' | 'cross_model_preparation' | 'required_upstream' | 'ws_connection_history',
  reason: 'session_context_invalid' | 'dispatch_target_missing' | 'dispatch_protocol_mismatch' | 'dispatch_preparation_missing' | 'history_reference_mismatch' | 'canonical_input_missing' | 'history_reference_retained' | 'upstream_mismatch' | 'identity_anonymous'): void {
  try {
    console.error(JSON.stringify({
      event: 'codex_router_history_rejected', code: 'codex_router_unrestorable_history_start_new_conversation',
      ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId) ? {requestId} : {}),
      branch, reason,
    }));
  } catch { /* Diagnostics must not change admission. */ }
}

export interface InboundRateLimitSnapshot {
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
  readonly strippedCarriers: readonly CredentialCarrier[];
}

export interface HandleRequestRuntimeContext {
  runtimeState?: RuntimeStateStore;
  accessId?: string;
  servingRevision?: number;
  parentRequestId?:string;
  webSocketConnection?:{readonly id:string;readonly signal:AbortSignal};
  /** Core-only locked handoff: no dispatch hook or recursive preparation. */
  auxiliary?:{target:import('./contracts').GatewayDispatchTarget;pluginName?:string;parentRequestId?:string;onIdentity:(identity:import('./contracts').GatewayAuxiliaryIdentity)=>Promise<boolean>};
  onCompletion?:(completion:Promise<RawResponseCompletion>)=>void;
  onBodySettled?: (outcome: BodySettlementOutcome) => void;
  trackAuxiliary?: (settlement: Promise<BodySettlementOutcome>) => void;
  /** Host-only session context, never accepted from client fields. */
  transport?: 'websocket';
  webSocketRequestId?: string;
  websocketBridge?: import('../websocket').WebSocketBridge;
  nativeResponses?: import('../websocket/transport').NativeResponsesTurn;
  onNativeExecutionMetadata?: (metadata: RequestLogExecutionMetadata) => void;
  /** The running native generation's control-frame sender; undefined once the generation ends. */
  onNativeControl?: (send: ((payload: Record<string, unknown>) => boolean) | undefined) => void;
  onBeforeDispatch?: () => void;
  onNativeLateControl?: (event: Record<string, unknown>) => void;
  crossModelHistory?: import('./contracts').DispatchRequestPreparationInput['crossModelHistory'];
  /** Host-only WebSocket previous_response_id lookup deferred until target route admission resolves identity. */
  webSocketHistoryLookup?: 'connection' | 'shared';
  /** Host-only pre-strip inbound snapshot for hosted WebSocket target rate-limit evaluation; never forwarded. */
  inboundRateLimit?: InboundRateLimitSnapshot;
  skipEntryRate?: boolean;
  /** Host session receives the codec's logical history without re-reading the request body. */
  onCanonicalInput?: (input: readonly unknown[]) => void;
  logging?: RequestLoggerDependencies;
  operationLog?: {
    operationId: string;
    connectionId: string;
    message?: import('./websocket-contracts').WebSocketMessageView;
    logging: RequestLoggerDependencies;
    onExecutionMetadata(metadata: {
      settled: boolean;
      responseOrigin: 'upstream' | 'gateway';
      executionCause?: import('./request-log-contracts').LogExecutionCause;
      finalUpstreamResponse?: { attemptId: string; httpStatus: number };
    }): void;
  };
  /** Optional deadline driver for tests. Production leaves it undefined and uses the host clock. */
  readonly clock?: GatewayClock;
}

type UpstreamSelector = (
  upstreams: RuntimeUpstream[],
  route?: EffectiveRouteConfig,
  context?: ExpressionContext,
  runtimeState?: RuntimeStateStore,
) => RuntimeUpstream | undefined;

type SettlementFailure = { readonly error: unknown };
type TrackSettlement = (work: Promise<unknown> | undefined) => void;

type RequestTransportContext = {
  readonly backgroundSettlements: Set<Promise<unknown>>;
  streamFinalization?: Promise<void>;
  finalizationFailure?: SettlementFailure;
  requestLogApplication?: RequestLogSession;
  httpExecutionMetadata?: ReturnType<RequestLogSession['createExecutionMetadataReceiver']>;
  responseOrigin?: 'upstream' | 'gateway';
  finalUpstreamResponse?: ReturnType<RequestLogger['getUpstreamResponse']>;
  executionCause?: () => ReturnType<RequestLogger['getExecutionCause']>;
  executionSettled?: boolean;
  publishExecutionMetadata?: () => void;
  logger?: RequestLogger;
  rootLogger?: RequestLogger;
  loggers?: RequestLogger[];
  routePath?: string;
  upstream?: string;
  failureCode?: () => string | undefined;
};

async function cleanupAttempt(result: ProxyRequestResult, signal: AbortSignal, cancelResponse = true,
  trackBackground?: TrackSettlement, clock?: GatewayClock): Promise<void> {
  const cleanupPromise = result.cleanup
    ? result.cleanup()
    : cancelResponse ? result.response.body?.cancel(signal.reason) : undefined;
  trackBackground?.(result.cleanupSettlement?.() ?? cleanupPromise);
  if (!cleanupPromise) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cleanupPromise,
      new Promise<never>((_, reject) => {
        timer = clock ? clock.setTimeout(() => reject(new Error('attempt cleanup deadline exceeded')), 1_000)
          : setTimeout(() => reject(new Error('attempt cleanup deadline exceeded')), 1_000);
      }),
    ]);
  } catch (error) {
    throw new AttemptCleanupError('upstream attempt cleanup failed; retry stopped', { cause: error });
  } finally {
    if (timer) clock ? clock.clearTimeout(timer) : clearTimeout(timer);
  }
}

type ProtocolOutcome = RawResponseCompletion;

function isNeutralClientError(
  status: number,
  outcome: ProtocolOutcome,
  isRetryableStatus: boolean,
): boolean {
  return !isRetryableStatus
    && [400, 404, 422].includes(status)
    && outcome.status === 'failed'
    && outcome.code === 'upstream_http_error';
}

function isDeadlineFailure(error: unknown): boolean {
  if (isUpstreamTimeoutError(error)) return true;
  if (!(error instanceof AttemptCleanupError)) return false;
  const cause = error.cause;
  if (cause instanceof AttemptCleanupError) return isDeadlineFailure(cause);
  return cause !== null && typeof cause === 'object'
    && isUpstreamTimeoutError((cause as { deadlineError?: unknown }).deadlineError);
}

async function awaitProtocolCompletion(
  completion: Promise<ProtocolOutcome>,
  signal: AbortSignal,
): Promise<ProtocolOutcome> {
  if (signal.aborted) return { status: 'cancelled' };

  return new Promise<ProtocolOutcome>((resolve) => {
    let settled = false;
    const onAbort = () => finish({ status: 'cancelled' });
    const finish = (outcome: ProtocolOutcome) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    completion.then(
      finish,
      (error) => finish({ status: 'failed', code: error instanceof Error ? error.name : 'raw_completion_failed' }),
    );
  });
}

async function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof reader.read>>> {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  return new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(resolve, reject).finally(cleanup);
  });
}

function cloneResponseWithBody(response: Response, body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function createPhaseContext(
  requestSnapshot: Awaited<ReturnType<typeof createRequestSnapshot>>,
  requestId: string,
  routeId: string,
  routeServiceName: string | undefined,
): MutableRequestContext & import('../hooks').MutableRequestContext {
  const originalUrl = new URL(requestSnapshot.url);
  return {
    method: requestSnapshot.method,
    originalUrl,
    url: new URL(requestSnapshot.url),
    headers: { ...requestSnapshot.headers },
    body: requestSnapshot.is_json_body ? structuredClone(requestSnapshot.body) : undefined,
    bodyHandle:requestSnapshot.bodySource?.handle({requestId,attemptId:requestId,direction:'request',stage:'original-request',version:0,
      contentType:requestSnapshot.content_type,contentEncoding:requestSnapshot.headers['content-encoding'] ?? ''}),
    clientIP: requestSnapshot.headers['x-forwarded-for'] || requestSnapshot.headers['x-real-ip'] || 'unknown',
    requestId,
    routeId,
    serviceName: routeServiceName,
  };
}

function applyRoutePathRewriteToContext(ctx: MutableRequestContext, route: RouteConfig, requestLog: ReturnType<RequestLogger['getRequestInfo']>): void {
  if (!route.path_rewrite) {
    return;
  }

  const originalPathname = ctx.url.pathname;
  for (const [pattern, replacement] of Object.entries(route.path_rewrite)) {
    try {
      const regex = new RegExp(pattern);
      if (regex.test(ctx.url.pathname)) {
        ctx.url.pathname = ctx.url.pathname.replace(regex, replacement);
        logger.debug(
          {
            request: requestLog,
            path: { from: originalPathname, to: ctx.url.pathname },
            rule: { pattern, replacement },
          },
          'Applied route path_rewrite before plugin route phase'
        );
        break;
      }
    } catch (error) {
      logger.error({ request: requestLog, pattern, error }, 'Invalid regex in path_rewrite rule');
    }
  }
}

async function executePreFailoverPhase(
  phase: PrecompiledHooks | null | undefined,
  ctx: MutableRequestContext,
  options: {
    phaseName: 'route' | 'service';
    requestLog: ReturnType<RequestLogger['getRequestInfo']>;
    requestId: string;
    routeId: string;
    serviceName?: string;
    authorizeResponse?: (context: MutableRequestContext) => Promise<void>;
  }
): Promise<Response | undefined> {
  if (!phase) {
    return undefined;
  }

  if (options.phaseName === 'route' && phase.hooks.onRequestInit.hasCallbacks()) {
    await phase.hooks.onRequestInit.promise({
      method: ctx.method,
      originalUrl: ctx.originalUrl,
      clientIP: ctx.clientIP,
      requestId: options.requestId,
      routeId: options.routeId,
    });
  }

  if (phase.hooks.onBeforeRequest.hasCallbacks()) {
    const result = await withRedactionScope(ctx, () => phase.hooks.onBeforeRequest.promise(ctx as HookMutableRequestContext));
    ctx.url = result.url;
    ctx.headers = { ...result.headers };
    ctx.body = result.body;
    ctx.annotations = result.annotations;
  }

  if (!phase.hasInterceptCallbacks) {
    return undefined;
  }

  const interceptResult = await phase.hooks.onInterceptRequest.promise(ctx as HookMutableRequestContext);
  if (interceptResult?.action === 'respond') {
    if (interceptResult.response.ok) {
      try { await options.authorizeResponse?.(ctx); }
      catch (error) { await interceptResult.response.body?.cancel().catch(() => undefined); throw error; }
    }
    return interceptResult.response;
  }
  if (interceptResult?.action === 'failover') {
    logger.warn(
      {
        request: options.requestLog,
        routeId: options.routeId,
        serviceName: options.serviceName,
        phase: options.phaseName,
        reason: interceptResult.reason,
      },
      options.phaseName === 'route'
        ? 'Phase 1 onInterceptRequest returned failover action - ignored (failover not available before upstream selection)'
        : 'Phase 2 onInterceptRequest returned failover action - ignored (failover not available before upstream selection)'
    );
  }
  return undefined;
}

/**
 * Handles incoming HTTP requests
 *
 * This is the main entry point for request processing. It orchestrates:
 * 1. **Request logging**: Starts the normal request log
 * 2. **Route matching**: Finds matching route configuration
 * 3. **Request snapshot**: Creates immutable copy for failover isolation
 * 4. **Plugin loading**: Loads route-level plugins
 * 5. **Authentication**: Validates request credentials (if enabled)
 * 6. **Upstream selection**: Chooses target upstream server
 * 7. **Failover/Retry**: Attempts multiple upstreams on failure
 * 8. **Recovery mechanism**: Allows UNHEALTHY upstreams to recover
 * 9. **Stats collection**: Records request metrics
 * 10. **Request logging**: Persists request details to database
 *
 * **Failover behavior**:
 * - Healthy upstreams are tried first (by priority/weight)
 * - Recovery candidates (UNHEALTHY but past recovery interval) are tried next
 * - Each attempt uses a clean snapshot to prevent plugin state pollution
 * - Upstreams are marked UNHEALTHY on failure, HEALTHY on success
 *
 * **Access control**:
 * - Optional admission plugins enforce policies using the trusted ingress identity
 * - Protected routes reject missing credentials or denied scopes
 * - Authorization follows configured header rules and plugin transformations
 *
 * @param req - Incoming HTTP request
 * @param config - Application configuration
 * @param upstreamSelector - Upstream selection strategy (defaults to selectUpstream)
 * @returns Response from upstream or error response
 *
 * @example
 * ```typescript
 * // Standard usage
 * const response = await handleRequest(req, config);
 *
 * // Custom upstream selector
 * const response = await handleRequest(req, config, customSelector);
 * ```
 */
export async function executeHttpRequest(
  req: Request,
  config: AppConfig,
  runtimeContextOrSelector: HandleRequestRuntimeContext | UpstreamSelector = {},
  selectorOverride?: UpstreamSelector,
): Promise<Response> {
  const transport: RequestTransportContext = { backgroundSettlements: new Set() };
  const runtimeContext = typeof runtimeContextOrSelector === 'function' ? undefined : runtimeContextOrSelector;
  let settlementScheduled = false;
  const scheduleFinalSettlement = (outer: BodySettlementOutcome) => {
    if (!runtimeContext?.onBodySettled || settlementScheduled) return;
    settlementScheduled = true;
    const notify = (failure?: SettlementFailure) => {
      const outcome: BodySettlementOutcome = failure ? { clean: false, error: failure.error } : { clean: true };
      try { runtimeContext.onBodySettled?.(outcome); } catch { /* Independent from forwarding. */ }
    };
    const initialFailure = outer.clean ? transport.finalizationFailure : { error: outer.error };
    if (!transport.streamFinalization && !transport.backgroundSettlements.size) {
      notify(initialFailure);
      return;
    }
    void (async () => {
      let failure = initialFailure;
      try { await transport.streamFinalization; } catch (error) { failure ??= { error }; }
      let index = 0;
      while (index < transport.backgroundSettlements.size) {
        const batch = [...transport.backgroundSettlements].slice(index);
        index += batch.length;
        for (const entry of await Promise.allSettled(batch)) {
          if (entry.status === 'rejected') failure ??= { error: entry.reason };
        }
      }
      notify(failure ?? transport.finalizationFailure);
    })();
  };
  const publishExecutionMetadata = () => {
    if (runtimeContext?.auxiliary) return;
    try {
      const metadata: RequestLogExecutionMetadata = {
        settled: transport.executionSettled === true,
        responseOrigin: transport.responseOrigin ?? 'gateway',
        executionCause: transport.executionCause?.(),
        finalUpstreamResponse: transport.finalUpstreamResponse,
      };
      runtimeContext?.onNativeExecutionMetadata?.(metadata);
      if (runtimeContext?.operationLog) runtimeContext.operationLog.onExecutionMetadata(metadata);
      else transport.httpExecutionMetadata?.(metadata);
    } catch { /* diagnostic metadata cannot own forwarding */ }
  };
  let response: Response;
  // From here on this request pipeline owns the settlement callback: every exit
  // path below, including a thrown error, must report exactly once.
  claimBodySettlementOwnership(runtimeContext?.onBodySettled);
  try { response = await executeHttpRequestInternal(req, config, runtimeContextOrSelector, selectorOverride, transport); }
  catch (error) {
    if (!transport.finalizationFailure) transport.executionSettled = true;
    publishExecutionMetadata();
    transport.rootLogger?.finishUnreturnedBodyLogging();
    transport.requestLogApplication?.close('lost', {
      executionCause: transport.executionCause?.(),
      finalUpstreamResponse: transport.finalUpstreamResponse,
    });
    for (const requestLogger of transport.loggers ?? []) {
      try { requestLogger.releaseUnreturnedTransportFileLog(); } catch { /* diagnostic sink failure */ }
    }
    scheduleFinalSettlement({ clean: true });
    throw error;
  }
  transport.publishExecutionMetadata = publishExecutionMetadata;
  try {
    publishExecutionMetadata();
    // A repair can fall back to an earlier response. Release other attempts only
    // once the selected client response is known, so their immutable logs stay final.
    for (const requestLogger of transport.loggers ?? []) {
      if (requestLogger !== transport.logger) requestLogger.releaseUnreturnedTransportFileLog();
    }
    // A HEAD response never carries a body over the wire. Cancel explicitly here
    // so the upstream stream settles inside this request's settlement barrier
    // instead of being pulled and cancelled later by the HTTP server.
    if (req.method.toUpperCase() === 'HEAD' && response.body !== null) {
      try { await response.body.cancel(); }
      catch (error) { transport.finalizationFailure ??= { error }; }
      response = new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    const requestLogger = transport.logger;
    if (!requestLogger) return runtimeContext?.onBodySettled
      ? observeTransportResponse(response, req.signal, () => {}, () => transport.failureCode?.(), scheduleFinalSettlement)
      : response;
    const recordTransport = (write: () => void) => {
      try { write(); } catch { /* A diagnostic sink failure must not prevent forwarding. */ }
    };
    const status = response.status;
    recordTransport(() => requestLogger.beginTransport(status, { routePath: transport.routePath, upstream: transport.upstream }));
    if (transport.requestLogApplication) {
      const accessId = typeof runtimeContextOrSelector === 'function' ? undefined : runtimeContextOrSelector.accessId;
      response = observeRequestLogHttp(response, transport.requestLogApplication, accessId ?? transport.logger!.getRequestId(),
        req.signal, parseBodyParserLimit(config.body_parser_limit), {
          responseOrigin: transport.responseOrigin ?? 'gateway',
          executionCause: transport.executionCause,
          finalUpstreamResponse: transport.finalUpstreamResponse,
        });
    }
    return observeTransportResponse(response, req.signal,
      (outcome, code) => recordTransport(() => requestLogger.updateTransportOutcome(outcome, code)),
      () => transport.failureCode?.(), scheduleFinalSettlement);
  } catch (error) {
    // The ownership claim above makes an unreported settlement a real leak.
    scheduleFinalSettlement({ clean: false, error });
    throw error;
  }
}

async function executeHttpRequestInternal(
  req: Request,
  config: AppConfig,
  runtimeContextOrSelector: HandleRequestRuntimeContext | UpstreamSelector,
  selectorOverride: UpstreamSelector | undefined,
  transport: RequestTransportContext,
): Promise<Response> {
  const runtimeContext = typeof runtimeContextOrSelector === 'function' ? undefined : runtimeContextOrSelector;
  const clock = runtimeContext?.clock;
  const trackBackgroundSettlement: TrackSettlement = work => {
    if (!work || !runtimeContext?.onBodySettled || transport.backgroundSettlements.has(work)) return;
    void work.catch(() => undefined); // Preserve the rejection for the settlement barrier.
    transport.backgroundSettlements.add(work);
  };
  const trackAuxiliaryOutcome = (work: Promise<BodySettlementOutcome>) => {
    trackBackgroundSettlement(work.then(outcome => { if (!outcome.clean) throw outcome.error; }));
  };
  const runtimeState = runtimeContext?.runtimeState;
  const upstreamSelector = typeof runtimeContextOrSelector === 'function'
    ? runtimeContextOrSelector
    : selectorOverride ?? selectUpstream;
  const hooks = gatewayHooks();
  const suppliedLogging = runtimeContext?.transport || runtimeContext?.auxiliary ? undefined : runtimeContext?.logging;
  const logging = runtimeContext?.operationLog?.logging ?? (suppliedLogging && hasRequestLogCollector(hooks) ? suppliedLogging : undefined);
  const trustedLogIdentity = getTrustedDataIdentity(req)?.requestLog;
  if (!runtimeContext?.operationLog && logging && trustedLogIdentity && trustedLogIdentity.observationOwnerId === logging.ownerId) {
    transport.requestLogApplication = createRequestLog(undefined, hooks, req, '', 'http',
      getTrustedDataIdentity(req)!.requestId, logging);
    transport.httpExecutionMetadata = transport.requestLogApplication?.createExecutionMetadataReceiver(getTrustedDataIdentity(req)!.requestId);
  }
  const requestRegistry = getScopedPluginRegistry();
  let entryLogHooks: PluginHooks | undefined;
  const bodyParser: RequestLoggerDependencies['bodyParser'] = context => {
    const matched = entryLogHooks?.onRequestLogBody.call(context);
    return matched === undefined ? hooks.onRequestLogBody.call(context) : matched;
  };
  const dependencies = logging ? { ...logging, bodyParser: logging.bodyParser ?? bodyParser } : null;
  const requestLoggers: RequestLogger[] = [];
  if (logging) transport.loggers = requestLoggers;
  const fileLogReleases: Array<() => void> = [];
  let rootLogger: RequestLogger | undefined;
  let requestPreparation: ReturnType<RequestLogger['startRequestPreparation']> | undefined;
  const createRequestLogger = (request: Request, options?: ConstructorParameters<typeof RequestLogger>[1]): RequestLogger => {
    if (requestPreparation) rootLogger?.endPhase(requestPreparation);
    const logOptions = {...options, accessId: runtimeContext?.accessId,
      ...(runtimeContext?.operationLog ? { accessId: runtimeContext.operationLog.connectionId,
        operationId: runtimeContext.operationLog.operationId, executionRequired: true } : {}),
      ...(runtimeContext?.auxiliary ? {parentRequestId:options?.parentRequestId ?? runtimeContext.auxiliary.parentRequestId} : {})};
    const requestLogger = new RequestLogger(request, logOptions, dependencies);
    if (logging) {
      requestLogger.deferFileLogUntilTransportObserved();
      transport.logger = requestLogger;
      requestLoggers.push(requestLogger);
      if (config.logging?.body?.enabled) fileLogReleases.push(requestLogger.deferFileLog());
    }
    return requestLogger;
  };
  const url = new URL(req.url);
  const reqLogger = createRequestLogger(req,runtimeContext?.auxiliary ? {parentRequestId:runtimeContext.auxiliary.parentRequestId} : undefined);
  transport.executionCause = () => {
    reqLogger.recordRequestAbort(req.signal);
    return reqLogger.getExecutionCause();
  };
  rootLogger = reqLogger;
  if (logging && !runtimeContext?.operationLog && !runtimeContext?.auxiliary && !runtimeContext?.transport) transport.rootLogger = reqLogger;
  requestPreparation = reqLogger.startRequestPreparation();
  if (runtimeContext?.operationLog?.message && config.logging?.body?.enabled) {
    try { reqLogger.captureOriginalWebSocket(runtimeContext.operationLog.message, config.logging.body.max_size ?? DEFAULT_BODY_LOG_MAX_BYTES); }
    catch { /* logging cannot own generation admission */ }
  }
  const requestLog = reqLogger.getRequestInfo();
  if (runtimeContext?.webSocketRequestId) requestLog.requestId = runtimeContext.webSocketRequestId;

  const startTime = Date.now();
  const trustedIdentity = getTrustedDataIdentity(req);
  const requestId = trustedIdentity?.requestId ?? requestLog.requestId;
  let effectivePrincipal = trustedIdentity?.principal;
  let keyId: string | null = null;
  const sensitiveInboundHeaders = authenticationHeaderNames(trustedIdentity?.authentication);
  const strippedSecrets = new Set<string>();
  const appliedStripCarriers = new Map<string, CredentialCarrier>();
  const leaseReleases: Array<() => void> = [];
  const leasedOwners = new Set<string>();
  const ownerLeases = new Map<string, () => void>();
  const retainOwner = (plugin: string, scope = 'global'): void => {
    const key = `${plugin}\0${scope}`;
    if (leasedOwners.has(key)) return;
    if (requestRegistry?.serviceHost) { const lease = requestRegistry.serviceHost.acquireLease(plugin, scope); leaseReleases.push(lease); ownerLeases.set(key, lease); }
    leasedOwners.add(key);
  };
  const admissionHandlers = requestRegistry?.getGlobalAdmissionHandlers?.() ?? [];
  let dataAdmission: WorkerRequestAdmission | null = null;
  const createInboundAdmission = async (routeId: string, entryRouteId?: string,
    internalDispatch?: import('../plugin-extensions').AdmissionTarget['internalDispatch']): Promise<WorkerRequestAdmission> => {
    for (const handler of admissionHandlers) retainOwner(handler.pluginName);
    return requireGatewayResult(await gatewayHooks().onGatewayAdmissionSession.promise({ handlers: admissionHandlers, identity: {
      requestId, principal: trustedIdentity!.principal, authentication: trustedIdentity!.authentication, routeId,
      ...(entryRouteId ? { entryRouteId } : {}), ...(internalDispatch ? { internalDispatch } : {}), serviceId: null,
    }, invoke: (plugin, method, payload, target, proof, admissionProof) => requestRegistry!.invokeAdmissionRpc(plugin, method, payload, target,
      ownerLeases.get(`${plugin}\0global`)!, proof, admissionProof)}), 'onGatewayAdmissionSession');
  };
  let success = true;
  let responseStatus: number | undefined;
  let routePath: string | undefined;
  let ingressEdge: AttemptEdgeRef | undefined;
  let routeId: string | undefined;
  let routeServiceName: string | undefined;
  type ServiceFrame = {service:Service & {id:string};phase:PrecompiledHooks|null;context:MutableRequestContext;closed:boolean;release:()=>void};
  const enteredServiceFrames: ServiceFrame[] = [];
  let finalServiceIds: string[] = [];
  let finalDispatchAdapter:PrecompiledHooks|undefined;
  const closeServiceFrame = async (frame:ServiceFrame, ok:boolean, status?:number, error?:unknown) => {
    if(frame.closed)return;frame.closed=true;
    const context={...frame.context,body:frame.context.body,requestId,serviceName:frame.service.name,serviceId:frame.service.id,success:ok,statusCode:status,
      originalUrl:new URL(url),clientIP:frame.context.clientIP ?? 'unknown',latencyMs:Date.now()-startTime,error:error instanceof Error?error:new Error('service_branch_failed')};
    try {
      if(!ok)await frame.phase?.hooks.onError.promise(context);
    } finally {try{const finalContext={...context,phase:'request-level'};await frame.phase?.hooks.onFinally.promise(finalContext);}finally{frame.release();}}
  };
  let upstream: string | undefined;
  let lastAttemptedUpstreamId: string | undefined;
  let finalUpstreamIdForFinally: string | undefined;
  let deferFinallyToStream = false;
  let finalizationPromise: Promise<void> | undefined;
  let unstreamedResultToCleanup: ProxyRequestResult | undefined;
  let attemptLoggerCreated = false;
  let finalAttemptLogger: RequestLogger | undefined;
  let localFailureResponse: Response | undefined;
  let streamResult: ProxyRequestResult | undefined;
  let rootProtocolOutcome: ProtocolOutcome['status'] | undefined;
  let rootErrorMessage: string | undefined;
  let rootFailure:unknown;
  let rootProtocolCode: string | undefined;
  let requestProcessingSignal = req.signal;
  let processingDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const observeApplicationResponse = (response: Response, outboundRequestJson?: unknown): Response => {
    const session = transport.requestLogApplication;
    if (!session) return response;
    transport.requestLogApplication = undefined;
    return observeRequestLogHttp(response, session, runtimeContext?.accessId ?? requestId, req.signal,
      parseBodyParserLimit(config.body_parser_limit), {
        responseOrigin: transport.responseOrigin ?? 'gateway',
        executionCause: transport.executionCause,
        finalUpstreamResponse: transport.finalUpstreamResponse,
        outboundRequestJson,
      });
  };
  let rootPersisted = false;
  let rootPersisting: Promise<void> | undefined;
  const completedAttemptLoggers = new WeakSet<RequestLogger>();
  const completingAttemptLoggers = new WeakMap<RequestLogger, Promise<void>>();
  const participatingObservationOwners = new Map<string, { owner: AttemptObservationOwner; event: AttemptObservationEvent }>();
  const endpointFinalizers=new Map<string,(outcome:AttemptObservationOutcome)=>Promise<void>>();
  const endpointResults=new WeakMap<ProxyRequestResult,string>();
  const attemptEndCallbacks = new WeakMap<ProxyRequestResult, (outcome: AttemptObservationOutcome, observedAtMonotonicMs?:number) => Promise<void>>();
  const pendingAttemptEnds = new Map<string, (outcome: AttemptObservationOutcome, observedAtMonotonicMs?:number) => Promise<void>>();
  const observationStates = new Map<string, {
    readonly owners: readonly AttemptObservationOwner[];
    readonly identity: Pick<AttemptObservationEvent, 'requestId' | 'routeId' | 'routeUid' | 'serviceIds' | 'attemptId' | 'upstreamId' | 'keyId'>;
    disabled: Set<string>;
    incompleteReasons: Set<string>;
  }>();
  const observationTimeoutMs = 250;

  const dispatchObserver = async (owner: AttemptObservationOwner, event: AttemptObservationEvent): Promise<{ failed: boolean; timedOut: boolean; error?: unknown }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const leasedEvent: AttemptObservationEvent = Object.freeze({ ...event, keyId, isActive: () => active && event.isActive() });
    try {
      return await Promise.race([
        owner.hooks.promise(leasedEvent).then(
          () => ({ failed: false, timedOut: false }),
          (error) => ({ failed: true, timedOut: false, error }),
        ),
        new Promise<{ failed: true; timedOut: true }>((resolve) => {
          timer = clock ? clock.setTimeout(() => resolve({ failed: true, timedOut: true }), observationTimeoutMs)
            : setTimeout(() => resolve({ failed: true, timedOut: true }), observationTimeoutMs);
        }),
      ]);
    } finally {
      active = false;
      if (timer) clock ? clock.clearTimeout(timer) : clearTimeout(timer);
    }
  };

  const ownerIdentity = (owner: AttemptObservationOwner): string => `${owner.pluginName}\0${owner.scopeKey}`;
  const eventDirection = (event: AttemptObservationEvent): 'request' | 'response' | 'lifecycle' =>
    event.direction ?? (event.phase === 'request' ? 'request' : event.phase === 'response' ? 'response' : 'lifecycle');
  const acceptsObservation = (owner: AttemptObservationOwner, event: AttemptObservationEvent): boolean => {
    if (event.phase === 'request') return owner.observe?.request === true;
    if (event.phase === 'response') return (event.protocol === 'sse' ? owner.observe?.sse : owner.observe?.response) === true;
    return true;
  };
  const notifyObservationIncomplete = async (
    attemptId: string,
    reason: Extract<AttemptObservationEvent,{phase:'incomplete'}>['reason'],
    detail: Pick<AttemptObservationEvent,'direction'|'representation'|'view'|'observedAtMonotonicMs'> = {direction:'response',representation:'wire'},
    affectedOwners?: readonly AttemptObservationOwner[],
  ): Promise<void> => {
    const state = observationStates.get(attemptId);
    if (!state) return;
    const direction = detail.direction ?? 'response';
    await Promise.all((affectedOwners ?? state.owners.filter(owner => direction === 'request'
      ? owner.observe?.request : owner.observe?.response || owner.observe?.sse)).map(async owner => {
      const consumerId = ownerIdentity(owner);
      const key = `${consumerId}\0${direction}\0${reason}`;
      if (state.incompleteReasons.has(key)) return;
      state.incompleteReasons.add(key);
      state.disabled.add(`${consumerId}\0${direction}`);
      reqLogger.addStep('body_observer_incomplete',{source:detail.representation ?? 'wire',observer_incomplete:true,
        reason,direction,attemptId,consumerId,view:detail.view});
      const event: AttemptObservationEvent = Object.freeze({...state.identity,...detail,direction,consumerId,
        phase:'incomplete',reason,observedAtMonotonicMs:detail.observedAtMonotonicMs ?? performance.now(),isActive:()=>true});
      const result = await dispatchObserver(owner,event);
      if (result.failed) logger.error({error:result.error,timeout:result.timedOut,pluginName:owner.pluginName,
        requestId:event.requestId,attemptId,phase:'incomplete'},'Attempt observer could not accept incomplete marker');
    }));
  };
  const notifyObservationOwners = async (
    owners: readonly AttemptObservationOwner[], event: AttemptObservationEvent,
  ): Promise<void> => {
    if (event.phase === 'incomplete') return notifyObservationIncomplete(event.attemptId,event.reason,event);
    const state = observationStates.get(event.attemptId);
    const direction = eventDirection(event);
    const lifecycle = event.phase === 'end' || event.phase === 'request-end';
    await Promise.all(owners.filter(owner => acceptsObservation(owner,event)
      && (lifecycle || !state?.disabled.has(`${ownerIdentity(owner)}\0${direction}`))).map(async owner => {
      const result = await dispatchObserver(owner,Object.freeze({...event,consumerId:ownerIdentity(owner)}));
      if (!result.failed) return;
      logger.error({error:result.error,timeout:result.timedOut,pluginName:owner.pluginName,
        requestId:event.requestId,phase:event.phase,direction},'Attempt observer failed or timed out');
      // Failure belongs only to this consumer and this representation direction.
      // A failed request callback cannot disable official upstream response usage.
      await notifyObservationIncomplete(event.attemptId,result.timedOut ? 'observer-timeout':'observer-error',
        {direction:direction === 'lifecycle' ? 'request':direction,representation:event.representation,view:event.view},[owner]);
    }));
  };

  const finishAttemptObservation = async (result: ProxyRequestResult, outcome: AttemptObservationOutcome, preserveRequestState=false): Promise<void> => {
    const boundaryAt=performance.now();
    await result.observationCompletion;
    await attemptEndCallbacks.get(result)?.(outcome,result.observationEndedAtMonotonicMs ? result.observationEndedAtMonotonicMs() : boundaryAt);
    const id=endpointResults.get(result);
    if(id && !preserveRequestState)await endpointFinalizers.get(id)?.(outcome);
  };

  const completeAttempt = async (
    attemptLogger: RequestLogger,
    status: number,
    options: RequestLogCompletionOptions,
  ): Promise<void> => {
    if (!logging || completedAttemptLoggers.has(attemptLogger)) return;
    const inFlight = completingAttemptLoggers.get(attemptLogger);
    if (inFlight) return inFlight;
    const endedAt = requestLogNow();
    const complete = async () => {
      await attemptLogger.complete(status, options, endedAt);
      completedAttemptLoggers.add(attemptLogger);
    };
    const completion = complete().finally(() => {
      completingAttemptLoggers.delete(attemptLogger);
    });
    completingAttemptLoggers.set(attemptLogger, completion);
    await completion;
  };

  const persistRoot = (status: number, options: RequestLogCompletionOptions): Promise<void> => {
    if (runtimeContext?.operationLog) return Promise.resolve();
    if (!logging || rootPersisted) return Promise.resolve();
    if (rootPersisting) return rootPersisting;
    const endedAt = requestLogNow();
    const complete = async () => {
      await reqLogger.persistRoot(status, options, endedAt);
      rootPersisted = true;
    };
    rootPersisting = complete().finally(() => {
      rootPersisting = undefined;
    });
    return rootPersisting;
  };

  const headersForRootError=()=>{const headers:Record<string,string>={};req.headers.forEach((value,key)=>{headers[key]=value;});
    stripInboundCredentials(headers, new URL(url), [...appliedStripCarriers.values()]); return headers;};
  let requestBodySource: BodySource | undefined;
  const branchDisposers=new Set<()=>void>();
  const auxiliaryDisposers=new Set<()=>void>();
  const runFinalizeRequest = async () => {
    let finalizationPhase: ReturnType<RequestLogger['startPhase']> | undefined;
    try {

    const latencyMs = Date.now() - startTime;
    const streamInterrupted = streamResult?.streamCompletionState?.interrupted ?? false;
    const streamCancelled = streamResult?.streamCompletionState?.cancelled ?? false;
    const finalSuccess = success && !streamInterrupted && !streamCancelled;
    if (ingressEdge) {
      try {
        runtimeState?.recordTopologyEdges([{ ...ingressEdge, timestamp: Date.now(), durationMs: Math.max(0, latencyMs),
          outcome: streamCancelled || req.signal.aborted ? 'cancelled' : finalSuccess ? 'succeeded' : 'failed' }]);
      } catch { /* Observation must not interrupt request settlement. */ }
    }

    await Promise.all(Array.from(pendingAttemptEnds.values()).map((end) => end(req.signal.aborted ? 'cancelled' : 'failed')));
    for(const finish of [...endpointFinalizers.values()])await finish(finalSuccess?'completed':req.signal.aborted?'cancelled':'failed');

    await Promise.all(Array.from(participatingObservationOwners.values()).map(async ({ owner, event }) => {
      const requestEnd = Object.freeze({
        requestId: event.requestId,
        keyId,
        routeId: event.routeId,
        ...(event.routeUid ? { routeUid: event.routeUid } : {}),
        attemptId: event.attemptId,
        upstreamId: event.upstreamId,
        phase: 'request-end' as const,
        observedAtMonotonicMs:event.observedAtMonotonicMs,
        isActive: () => true,
      });
      await notifyObservationOwners([owner], requestEnd);
    }));
    observationStates.clear();


    if (!attemptLoggerCreated) {
      try {
        await persistRoot(responseStatus ?? 500, {
          routePath,
          protocolOutcome: rootProtocolOutcome ?? (finalSuccess ? 'completed' : 'failed'),
          protocolCode: rootProtocolCode,
          errorMessage: rootErrorMessage,
          success: finalSuccess,
        });
      } catch (logError) {
        logger.error({ error: logError }, 'Failed to write root request log');
      }
    } else if (finalAttemptLogger && !completedAttemptLoggers.has(finalAttemptLogger)) {
      try {
        await completeAttempt(finalAttemptLogger,responseStatus ?? 500,{
          routePath,upstream,protocolOutcome:rootProtocolOutcome ?? (finalSuccess?'completed':'failed'),
          protocolCode:rootProtocolCode,errorMessage:rootErrorMessage,success:finalSuccess,
        });
      } catch (logError) {
        logger.error({ error: logError }, 'Failed to write final attempt log');
      }
    }

    finalizationPhase = reqLogger.startPhase('request_finalization');
    if (!routeId) {
      return;
    }

    const scopedRegistry = requestRegistry;
    const finalHooks = scopedRegistry?.getPrecompiledHooks(routeId, finalUpstreamIdForFinally, finalServiceIds) ?? null;
    const finallyBaseContext = {
      method: req.method,
      originalUrl: new URL(url),
      clientIP: req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown',
      requestId,
      upstreamId: finalUpstreamIdForFinally ?? lastAttemptedUpstreamId,
      success: finalSuccess,
      statusCode: responseStatus,
      latencyMs,
    };

    for (const frame of [...enteredServiceFrames].reverse()) {
      try { await closeServiceFrame(frame,finalSuccess,responseStatus); }
      catch(error){logger.error({error,request:requestLog},'Failed to finish Service frame');}
    }

  const routeFinallyHooks = finalHooks?.routePrecompiled;
  if(!finalSuccess){
    const errorContext={...finallyBaseContext,headers:headersForRootError(),body:undefined,
      error:rootFailure instanceof Error?rootFailure:new Error('upstream_http_error')};
    try{await routeFinallyHooks?.hooks.onError.promise(errorContext);await finalHooks?.globalPrecompiled?.hooks.onError.promise(errorContext);await finalDispatchAdapter?.hooks.onError.promise(errorContext);}
    catch(error){logger.error({error,request:requestLog},'Failed to execute request error hooks');}
  }
  if (routeFinallyHooks?.hooks.onFinally.hasCallbacks()) {
    try {
      await routeFinallyHooks.hooks.onFinally.promise({
        ...buildRequestLevelFinallyContext(routeId, routeServiceName),
        ...finallyBaseContext,
      });
    } catch (error) {
      logger.error({ error, request: requestLog }, 'Failed to execute route-level onFinally hooks');
    }
  }

  if (finalHooks?.globalPrecompiled?.hooks.onFinally.hasCallbacks()) {
    try {
      await finalHooks.globalPrecompiled.hooks.onFinally.promise({
        ...buildRequestLevelFinallyContext(routeId, routeServiceName),
        ...finallyBaseContext,
      });
    } catch (error) {
      logger.error({ error, request: requestLog }, 'Failed to execute global-level onFinally hooks');
    }
  }
  if(finalDispatchAdapter?.hooks.onFinally.hasCallbacks()){
    try{await finalDispatchAdapter.hooks.onFinally.promise(finallyBaseContext);}
    catch(error){logger.error({error,request:requestLog},'Failed to finish dispatch adapter');}
  }
    } finally {
      finalizationPhase ??= reqLogger.startPhase('request_finalization');
      let releaseFailure: SettlementFailure | undefined;
      const releaseSafely = (release: () => void) => {
        try { release(); } catch (error) { releaseFailure ??= { error }; }
      };
      if (unstreamedResultToCleanup) {
        await cleanupAttempt(unstreamedResultToCleanup, req.signal, false, trackBackgroundSettlement, clock).catch(() => undefined);
      }
      for (const requestLogger of requestLoggers) releaseSafely(() => requestLogger.stopBodyLogging());
      for (const release of fileLogReleases.splice(0)) releaseSafely(release);
      for (const dispose of auxiliaryDisposers) releaseSafely(dispose);
      auxiliaryDisposers.clear();
      for (const dispose of branchDisposers) releaseSafely(dispose);
      branchDisposers.clear();
      releaseSafely(() => requestBodySource?.dispose());
      try { await dataAdmission?.release({ strict: Boolean(runtimeContext?.onBodySettled) }); } catch (error) { releaseFailure ??= { error }; }
      for (const release of leaseReleases.splice(0)) releaseSafely(release);
      if (processingDeadlineTimer) clock?.clearTimeout(processingDeadlineTimer);
      processingDeadlineTimer = undefined;
      if (releaseFailure) transport.finalizationFailure ??= releaseFailure;
      reqLogger.endPhase(finalizationPhase);
      transport.executionSettled = !releaseFailure;
      transport.publishExecutionMetadata?.();
    }
  };
  const finalizeRequest = (): Promise<void> => (finalizationPromise ??= runFinalizeRequest().catch(error => {
      transport.finalizationFailure ??= { error };
      transport.executionSettled = false;
      throw error;
    }));

  const createStreamTeardown = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const finalization = Promise.withResolvers<void>();
    transport.streamFinalization = finalization.promise;
    void finalization.promise.catch(() => undefined);
    let terminalWork: Promise<void> | undefined;
    const run = (work: () => Promise<void>) => {
      if (!terminalWork) {
        // Claim the terminal path before starting asynchronous work. A concurrent
        // pull or cancel joins the chosen path and cannot register a second cleanup.
        terminalWork = finalization.promise;
        void work().then(finalization.resolve, finalization.reject);
      }
      return terminalWork;
    };
    const release = () => reader.releaseLock();
    const cancelReader = async (reason?: unknown) => {
      const cancellation = Promise.resolve().then(() => reader.cancel(reason)).then(
        release,
        error => {
          release(); // A lock failure is never normal cancellation.
          if (!req.signal.aborted || error !== req.signal.reason) throw error;
        },
      );
      trackBackgroundSettlement(cancellation);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([cancellation, new Promise<void>(resolve => {
          timer = clock ? clock.setTimeout(resolve, 250) : setTimeout(resolve, 250);
        })]);
      } catch { /* The foreground remains bounded; settlement retains the failure. */ }
      finally { if (timer !== undefined) clock ? clock.clearTimeout(timer) : clearTimeout(timer); }
    };
    return { run, release, cancelReader, started: () => terminalWork !== undefined };
  };

  const finalizeStreamingResponse = (
    response: Response,
    result: ProxyRequestResult,
    attemptLogger: RequestLogger,
    onOutcome?: (outcome: ProtocolOutcome) => Promise<void> | void,
  ): Response => {
    transport.finalUpstreamResponse = result.responseOrigin === 'gateway' ? undefined : attemptLogger.getUpstreamResponse();
    transport.responseOrigin = result.responseOrigin;
    transport.executionCause = () => {
      attemptLogger.recordRequestAbort(req.signal);
      return attemptLogger.getExecutionCause();
    };
    if (logging) transport.logger = attemptLogger;
    transport.failureCode = result.transportFailureCode;
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { responseHeaders[key] = value; });
    attemptLogger.setResponseHeaders(responseHeaders);
    const observed = attemptLogger.observeBody(response.body, 'response', response.headers, config.logging?.body, req.signal, response.status);
    if (observed !== response.body) response = cloneResponseWithBody(response, observed as ReadableStream<Uint8Array>);
    response = observeApplicationResponse(response, result.outboundRequestJson);
    if (!isStreamingResponse(response) || !response.body) {
      unstreamedResultToCleanup = result;
      runtimeContext?.onCompletion?.(result.completion.then(async outcome=>{await finalizeRequest();return outcome;}));
      return response;
    }

    deferFinallyToStream = true;
    const reader = response.body.getReader();
    const teardown = createStreamTeardown(reader);
    const resolveOutcome = (outcome: ProtocolOutcome) => outcome;
    let protocolCompletionOutcome: ProtocolOutcome | undefined;
    void (result.protocolCompletion ?? result.streamCompletionState?.completion ?? result.completion).then(
      (outcome) => { protocolCompletionOutcome = outcome; },
      () => undefined,
    );
    const cancellationOutcome = (): ProtocolOutcome => resolveOutcome(
      protocolCompletionOutcome?.status === 'failed' || protocolCompletionOutcome?.status === 'incomplete'
        || (protocolCompletionOutcome?.status === 'cancelled' && protocolCompletionOutcome.code !== undefined)
        || (result.protocolCompletion !== undefined && protocolCompletionOutcome?.status === 'completed')
        ? protocolCompletionOutcome
        : { status: 'cancelled' },
    );
    let resolveFinalCompletion!: (outcome: ProtocolOutcome) => void;
    const finalCompletion = new Promise<ProtocolOutcome>((resolve) => {
      resolveFinalCompletion = resolve;
    });
    runtimeContext?.onCompletion?.(finalCompletion.then(async outcome=>{await finalizeRequest();return outcome;}));
    if (result.streamCompletionState) {
      result.streamCompletionState.finalCompletion = finalCompletion;
    }
    let settledOutcome: Promise<ProtocolOutcome> | undefined;
    const settleOutcome = (outcome: ProtocolOutcome): Promise<ProtocolOutcome> => {
      if (settledOutcome) return settledOutcome;
      settledOutcome = (async () => {
        attemptLogger.recordRequestAbort(req.signal);
        if (response.ok && outcome.status === 'failed' && outcome.code === 'response_plugin_failed')
          attemptLogger.recordExecutionCause({ kind: 'rejected', code: outcome.code });
        const persistedSuccess = outcome.status === 'completed' && response.status < 400;
        success = persistedSuccess;
        if (result.streamCompletionState) {
          result.streamCompletionState.cancelled = outcome.status === 'cancelled';
          result.streamCompletionState.clientCancelled = outcome.status === 'cancelled';
          result.streamCompletionState.interrupted = outcome.status === 'failed' || outcome.status === 'incomplete';
        }
        attemptLogger.updateProtocolOutcome(
          outcome.status,
          persistedSuccess,
          'code' in outcome ? outcome.code : undefined,
          'error' in outcome ? outcome.error : undefined,
        );
        try {
          await onOutcome?.(outcome);
        } finally {
          resolveFinalCompletion(outcome);
        }
        return outcome;
      })();
      return settledOutcome;
    };
    const cleanup = () => cleanupAttempt(result, req.signal, false, trackBackgroundSettlement, clock);
    const readFailed = async (controller: ReadableStreamDefaultController<Uint8Array>, error: unknown) => {
      try {
        const aborted = req.signal.aborted;
        const rawCompletion = result.streamCompletionState?.completion ?? result.completion;
        const completedOutcome = aborted ? cancellationOutcome() : await awaitProtocolCompletion(rawCompletion, req.signal);
        const outcome: ProtocolOutcome = !aborted && completedOutcome.status === 'completed'
          ? { status: 'failed', code: 'stream_read_failed' } : completedOutcome;
        try { controller.error(error); } catch { /* Client already left. */ }
        await teardown.cancelReader(error);
        await cleanup().catch(() => undefined);
        await settleOutcome(resolveOutcome(outcome));
      } finally {
        await finalizeRequest();
      }
    };
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let part: Awaited<ReturnType<typeof readWithAbort>>;
        try { part = await readWithAbort(reader, req.signal); }
        catch (error) {
          if (!teardown.started()) await teardown.run(() => readFailed(controller, error));
          return;
        }
        if (teardown.started()) return;
        if (!part.done) {
          controller.enqueue(part.value);
          return;
        }
        await teardown.run(async () => {
          let failure: SettlementFailure | undefined;
          try { teardown.release(); } catch (error) { failure = { error }; }
          let outcome: ProtocolOutcome;
          let closed = false;
          try {
            const rawCompletion = result.streamCompletionState?.completion ?? result.completion;
            outcome = await awaitProtocolCompletion(rawCompletion, req.signal);
            const nativeTurn = runtimeContext?.nativeResponses;
            // An interrupted turn ended by its own terminal event keeps the persistent socket reusable.
            const nativeEOF = result.responseOrigin === 'upstream'
              && (outcome.status === 'completed' || outcome.status === 'incomplete' || outcome.status === 'cancelled')
              && !req.signal.aborted && nativeTurn?.connection.markHostCompleted(nativeTurn.turnId) === true;
            // Wire EOF may precede accounting, but settlement awaits both.
            if (result.observationCompletion || nativeEOF) { try { controller.close(); } catch { /* Client already left. */ } closed = true; }
            await result.observationCompletion;
          } catch (error) {
            failure ??= { error };
            try { controller.error(error); } catch { /* Client already left. */ }
            outcome = req.signal.aborted ? cancellationOutcome() : { status: 'failed', code: 'stream_read_failed' };
            closed = true;
          }
          try {
            await cleanup().catch(() => {
              attemptLogger.addStep('attempt_cleanup_error', { message: 'upstream attempt cleanup failed' });
            });
            logger.info({ request: requestLog, httpStatus: response.status, protocolOutcome: outcome.status, protocolCode: 'code' in outcome ? outcome.code : undefined }, 'Upstream response protocol settled');
            await settleOutcome(resolveOutcome(outcome));
          } finally {
            await finalizeRequest();
          }
          if (!closed) try { controller.close(); } catch { /* Client already left. */ }
          if (failure) throw failure.error;
        });
      },
      cancel(reason) {
        return teardown.run(async () => {
          const outcome = cancellationOutcome();
          try {
            await teardown.cancelReader(reason);
            await cleanup().catch(() => undefined);
            await settleOutcome(outcome);
          } finally {
            await finalizeRequest();
          }
        });
      },
    }, { highWaterMark: 0 });

    return cloneResponseWithBody(response, wrappedBody);
  };

  const withCloseIfUnconsumedRequestBody = (response: Response): Response => {
    if (runtimeContext?.transport === 'websocket' || response.status === 101) return response;
    const method = req.method.toUpperCase();
    const hasUnconsumedBody = method !== 'GET' && method !== 'HEAD'
      && (requestBodySource ? requestBodySource.mode !== 'empty' && !requestBodySource.reachedEOF : req.body !== null);
    if (!hasUnconsumedBody || response.headers.get('connection')?.toLowerCase().split(',').some(token => token.trim() === 'close')) return response;
    const headers = new Headers(response.headers);
    headers.set('connection', 'close');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };

  const finalizeRootStreamingResponse = (response: Response): Response => {
    transport.responseOrigin = 'gateway';
    transport.finalUpstreamResponse = undefined;
    transport.executionCause = () => {
      reqLogger.recordRequestAbort(req.signal);
      return reqLogger.getExecutionCause();
    };
    const responseLogger = reqLogger;
    if (logging) transport.logger = reqLogger;
    responseLogger.beginResponseBodyLogging();
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { responseHeaders[key] = value; });
    responseLogger.setResponseHeaders(responseHeaders);
    const observed = responseLogger.observeBody(response.body, 'response', response.headers, config.logging?.body, req.signal, response.status);
    if (observed !== response.body) response = cloneResponseWithBody(response, observed as ReadableStream<Uint8Array>);
    response = observeApplicationResponse(response);
    if (!isStreamingResponse(response) || !response.body) return withCloseIfUnconsumedRequestBody(response);

    deferFinallyToStream = true;
    const reader = response.body.getReader();
    const teardown = createStreamTeardown(reader);
    const settle = (outcome: ProtocolOutcome) => {
      rootProtocolOutcome ??= outcome.status;
      success = outcome.status === 'completed' && response.status < 400;
      return finalizeRequest();
    };

    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let part: Awaited<ReturnType<typeof readWithAbort>>;
        try { part = await readWithAbort(reader, req.signal); }
        catch (error) {
          if (!teardown.started()) await teardown.run(async () => {
            await teardown.cancelReader(error);
            try { await settle(req.signal.aborted ? { status: 'cancelled' } : { status: 'failed', code: 'stream_read_failed' }); }
            finally { try { controller.error(error); } catch { /* Client already left. */ } }
          });
          return;
        }
        if (teardown.started()) return;
        if (!part.done) { controller.enqueue(part.value); return; }
        await teardown.run(async () => {
          try { teardown.release(); }
          finally { await settle({ status: 'completed' }); try { controller.close(); } catch { /* Client already left. */ } }
        });
      },
      cancel(reason) {
        return teardown.run(async () => {
          try { await teardown.cancelReader(reason); }
          finally { await settle({ status: 'cancelled' }); }
        });
      },
    }, { highWaterMark: 0 });

    return withCloseIfUnconsumedRequestBody(cloneResponseWithBody(response, wrappedBody));
  };

  const finalizeLocalResponse = (response: Response): Response =>
    logging && config.logging?.body?.enabled ? finalizeRootStreamingResponse(response) : withCloseIfUnconsumedRequestBody(response);

  const prepareProcessingErrorResponse = (error: DataAdmissionError | BodyProcessingError): Response => {
    if (error instanceof DataAdmissionError) return finalizeLocalResponse(Response.json({ error: error.code, ...error.details }, {
      status: error.status,
      headers: error.retryAfter === undefined ? {} : { 'retry-after': String(error.retryAfter) },
    }));
    return finalizeLocalResponse(Response.json({ error: error.code, code: error.code, message: error.code,
      ...(error.limitBytes === undefined ? {} : { limit_bytes: error.limitBytes }),
      ...(error.receivedBytes === undefined ? {} : { received_bytes: error.receivedBytes }),
    }, { status: error.status }));
  };

  try {
    logger.debug({ request: requestLog }, `\n=== Incoming Request ===`);

    const routeMatchStart = requestLogNow();
    const routeDecision = requireGatewayResult(await gatewayHooks().onGatewayRoute.promise({request:req,config}), 'onGatewayRoute');
    const routeMatchEndedAt = requestLogNow();
    let route = routeDecision.route;

    if (!route) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: 'route_not_found' });
      logger.error({ request: requestLog }, `No route found for path: ${url.pathname}`);
      success = false;
      responseStatus = 404;
      return finalizeLocalResponse(new Response(JSON.stringify({ error: 'Route not found' }), { status: 404 }));
    }

    // 记录匹配的路由（带耗时）
    routePath = route.path;
    transport.routePath = route.path;
    entryLogHooks = logging ? requestRegistry?.getRequestLogHooks?.(route.path) : undefined;
    let attemptApplicationFactory: RequestLogApplicationFactory | undefined;
    if (logging && !runtimeContext?.operationLog) {
      transport.requestLogApplication = createRequestLog(entryLogHooks, gatewayHooks(), req,
        route.path, 'http', runtimeContext?.accessId ?? requestId, logging);
      transport.httpExecutionMetadata = transport.requestLogApplication?.createExecutionMetadataReceiver(runtimeContext?.accessId ?? requestId);
    }
    if (logging) attemptApplicationFactory = transport.requestLogApplication?.applicationFactory
      ?? selectRequestLogApplicationFactory(entryLogHooks, gatewayHooks(), { method: req.method, path: url.pathname, transportType: 'http' });
    if (requestPreparation) reqLogger.endPhase(requestPreparation, routeMatchStart);
    reqLogger.addStepWithDuration('route_matched', routeMatchStart, routeMatchEndedAt, { path: route.path });
    requestPreparation = reqLogger.startPhase('request_preparation', routeMatchEndedAt);

    // 记录原始请求头和请求体（转换前）
    const originalHeaders: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      originalHeaders[key] = value;
    });
    reqLogger.setOriginalRequestHeaders(redactHeaderRecord(originalHeaders, sensitiveInboundHeaders));

    if (hasWorkerAdmissionSession() && !trustedIdentity) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: 'unauthorized' });
      success = false; responseStatus = 401;
      return finalizeLocalResponse(Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } }));
    }
    if (!runtimeContext?.auxiliary) {
      ingressEdge = { fromId: normalizeTopologyClientId(getTrustedWorkerPeer(req)), toId: `route:${route.id ?? route.path}`, edgeKind: 'client_route', pluginName: '' };
      try { runtimeState?.recordEdgeActivity([ingressEdge], 0, 0); } catch { /* Observation must not reject a request. */ }
    }
    if (routeDecision.response) {
      responseStatus = routeDecision.response.status;
      success = responseStatus < 400;
      return routeDecision.responseKind === 'rule' ? finalizeRootStreamingResponse(routeDecision.response) : finalizeLocalResponse(routeDecision.response);
    }

    // 创建请求快照（在任何 plugin 执行之前）
    // This ensures each upstream retry gets a clean copy of the original request
    const snapshotStart = requestLogNow();
    const processingTimeoutMs = route.timeouts?.request_ms ?? 30_000;
    const requestDeadlineMonotonicMs = (clock ? clock.now() : performance.now()) + processingTimeoutMs;
    let processingDeadline: AbortSignal;
    if (clock) {
      const deadlineController = new AbortController();
      processingDeadlineTimer = clock.setTimeout(() => deadlineController.abort(new DOMException('The operation timed out.', 'TimeoutError')), processingTimeoutMs);
      processingDeadline = deadlineController.signal;
    } else {
      processingDeadline = AbortSignal.timeout(processingTimeoutMs);
    }
    const processingSignal = AbortSignal.any([req.signal,processingDeadline]);
    requestProcessingSignal = processingSignal;
    const originalBody = runtimeContext?.operationLog ? req.body : reqLogger.observeBody(req.body, 'original-request', req.headers, config.logging?.body, req.signal, undefined,
      { identity: { requestId, attemptId: requestId, direction: 'request', stage: 'original-request', version: 0,
        contentType: req.headers.get('content-type') ?? '', contentEncoding: req.headers.get('content-encoding') ?? '' } });
    const requestSnapshot = await createRequestSnapshot(req, config.body_parser_limit, processingSignal, originalBody as ReadableStream<Uint8Array> | null,{requestId,attemptId:requestId,direction:'request',stage:'original-request',version:0,contentType:req.headers.get('content-type') ?? '',contentEncoding:req.headers.get('content-encoding') ?? ''});
    requestBodySource = requestSnapshot.bodySource;
    const entryRoute = route;
    const entryId = entryRoute.id ?? entryRoute.path;
    const entryForwardHeaders = { ...requestSnapshot.headers };
    // Captured before inbound credential stripping and scoped strictly to onGatewayAdmission.
    const rateLimitEntryHeaders: Record<string, string> = {};
    if (runtimeContext?.inboundRateLimit) {
      for (const [name, value] of Object.entries(runtimeContext.inboundRateLimit.headers)) {
        rateLimitEntryHeaders[name.toLowerCase()] = value;
      }
    } else {
      Object.assign(rateLimitEntryHeaders, requestSnapshot.headers);
    }
    const rateLimitEntryUrl = runtimeContext?.inboundRateLimit
      ? new URL(runtimeContext.inboundRateLimit.url)
      : new URL(url);
    const applyInbound = (inbound: Awaited<ReturnType<WorkerRequestAdmission['resolveInbound']>>, session: WorkerRequestAdmission,
      context?: HookMutableRequestContext) => {
      effectivePrincipal = inbound.principal;
      keyId = effectivePrincipal.domain === 'data' ? effectivePrincipal.keyId : null;
      // Do not remove values that a dispatch hook created after the same carrier was stripped.
      const unapplied = inbound.stripCarriers.filter(carrier => !appliedStripCarriers.has(credentialCarrierKey(carrier)));
      stripInboundCredentials(requestSnapshot.headers, url, unapplied, strippedSecrets);
      for (const carrier of unapplied) if (carrier.kind === 'header') delete entryForwardHeaders[carrier.name];
      requestSnapshot.url = url.href;
      if (context) {
        stripInboundCredentials(context.headers, context.url, unapplied, strippedSecrets);
        stripInboundCredentials({}, context.originalUrl, unapplied);
      }
      for (const carrier of unapplied) appliedStripCarriers.set(credentialCarrierKey(carrier), carrier);
      session.pinInbound(effectivePrincipal, [...appliedStripCarriers.values()]);
    };
    if (trustedIdentity && hasWorkerAdmissionSession()) {
      dataAdmission = await createInboundAdmission(entryId);
      const inbound = await dataAdmission.resolveInbound({ attemptId: requestId, upstreamId: 'entry', url: url.origin + url.pathname, model: null }, processingSignal);
      if (runtimeContext?.transport === 'websocket' && (trustedIdentity.principal.domain !== inbound.principal.domain
        || trustedIdentity.principal.keyId !== inbound.principal.keyId
        || trustedIdentity.principal.credentialVersion !== inbound.principal.credentialVersion)) {
        throw new DataAdmissionError(409, 'admission_policy_changed');
      }
      applyInbound(inbound, dataAdmission);
    }
    const dispatchContext = createPhaseContext(requestSnapshot,requestId,entryRoute.path,undefined);
    const dispatchHooks = requestRegistry?.getRoutePrecompiledHooks?.(entryRoute.path);
    const dispatchNeedsJson = dispatchHooks?.hooks.onDispatchRequest.hasCallbacks() &&
      collectPluginBodyRequirements([dispatchHooks], {
        requestId, method: req.method, url, routeId: entryRoute.path, stage: 'route',
      }).request !== 'none';
    if (runtimeContext?.auxiliary || dispatchNeedsJson) {
      await readSnapshotJson(requestSnapshot,'internal-dispatch',true);
      dispatchContext.body = structuredClone(requestSnapshot.body);
    }
    for(const owner of requestRegistry?.getRoutePluginOwners?.(entryRoute.path,true) ?? [])retainOwner(owner.pluginName,owner.scopeKey);
    const dispatchWork=()=>gatewayHooks().onGatewayDispatch.promise({config,entry:entryRoute,context:dispatchContext,
      signal:processingSignal,principal:effectivePrincipal,trustedPeer:getTrustedWorkerPeer(req),servingRevision:runtimeContext?.servingRevision,webSocketConnection:runtimeContext?.webSocketConnection});
    let dispatch:import('./contracts').GatewayDispatchDecision;
    if(runtimeContext?.auxiliary){
      const locked=resolveDispatchTarget(config,entryRoute,runtimeContext.auxiliary.target,dispatchContext,'responses');
      dispatch={route:locked,effective:resolveEffectiveRoute(config,locked),context:dispatchContext,target:runtimeContext.auxiliary.target,pluginName:runtimeContext.auxiliary.pluginName,entryRouteId:entryRoute.id??entryRoute.path,protocol:'responses'};
    }else dispatch=requireGatewayResult(await (requestRegistry ? requestRegistry.runWithRequestLeases(ownerLeases,dispatchWork) : dispatchWork()), 'onGatewayDispatch');
    const finalRouteId = dispatch.route.id ?? dispatch.route.path;
    if (dataAdmission && (finalRouteId !== entryId || dispatch.entryRouteId)) {
      const internalDispatch = dispatch.target && dispatch.pluginName ? {
        plugin: dispatch.pluginName,
        targetType: dispatch.target.type,
        ...(runtimeContext?.auxiliary ? { auxiliary: true as const } : {}),
      } : undefined;
      const finalAdmission = await createInboundAdmission(finalRouteId, dispatch.entryRouteId ?? entryId, internalDispatch);
      const inbound = await finalAdmission.resolveInbound({ attemptId: requestId, upstreamId: 'entry',
        url: dispatch.context.url.origin + dispatch.context.url.pathname, model: null }, processingSignal);
      if (effectivePrincipal && effectivePrincipal.domain !== 'anonymous'
        && (effectivePrincipal.domain !== inbound.principal.domain || effectivePrincipal.keyId !== inbound.principal.keyId
          || effectivePrincipal.credentialVersion !== inbound.principal.credentialVersion)) {
        throw new DataAdmissionError(409, 'admission_policy_changed');
      }
      applyInbound(inbound, finalAdmission, dispatch.context);
      dataAdmission = finalAdmission;
    }
    const nativeResponses = runtimeContext?.nativeResponses;
    const nativePath = runtimeContext?.transport === 'websocket' && dispatch.route.websocket?.enabled === true
      && (dispatch.protocol ?? 'responses') === 'responses' && !dispatch.target && !dispatch.adapter && !dispatch.prepareRequest;
    if (nativeResponses?.reference && (!nativePath || !trustedIdentity)) {
      throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
    }
    // Conversion cannot inherit the native socket's continuity or its capabilities.
    if (nativeResponses && !nativePath) await nativeResponses.connection.reset();
    if (runtimeContext?.webSocketHistoryLookup && !nativeResponses?.reference
      && (!effectivePrincipal || effectivePrincipal.domain === 'anonymous')) {
      if (runtimeContext.webSocketHistoryLookup === 'connection') {
        recordHistoryRejection(requestId, 'ws_connection_history', 'identity_anonymous');
        throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
      }
      throw new DataAdmissionError(422, 'codex_router_history_missing_start_new_conversation');
    }
    const crossModelHistory = runtimeContext?.crossModelHistory;
    if (crossModelHistory && (runtimeContext?.transport !== 'websocket' || !runtimeContext.webSocketConnection ||
      !effectivePrincipal || effectivePrincipal.domain === 'anonymous' ||
      !dispatch.target || dispatch.protocol !== 'chat_completions' || !dispatch.prepareRequest ||
      dispatch.context.body?.previous_response_id !== crossModelHistory.responseId)) {
      const reason = runtimeContext?.transport !== 'websocket' || !runtimeContext.webSocketConnection ||
        !effectivePrincipal || effectivePrincipal.domain === 'anonymous' ? 'session_context_invalid'
        : !dispatch.target ? 'dispatch_target_missing'
        : dispatch.protocol !== 'chat_completions' ? 'dispatch_protocol_mismatch'
        : !dispatch.prepareRequest ? 'dispatch_preparation_missing' : 'history_reference_mismatch';
      recordHistoryRejection(requestId, 'cross_model_dispatch', reason);
      throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
    }
    if (dispatch.canonicalInput) runtimeContext?.onCanonicalInput?.(dispatch.canonicalInput);
    if (dispatch.diagnostics?.length) reqLogger.addStep('codex_router_conversion',{requestId,protocol:dispatch.protocol,diagnostics:dispatch.diagnostics});
    route = dispatch.route;
    if (dispatch.target && !requestSnapshot.is_json_body) {
      await readSnapshotJson(requestSnapshot, 'internal-dispatch-selected', true);
      if (dispatch.context.body === undefined) dispatch.context.body = structuredClone(requestSnapshot.body);
    }
    const entryBody = requestSnapshot.body;
    if (dispatch.target) {
      requestSnapshot.body = dispatch.context.body;
      requestSnapshot.headers = { ...dispatch.context.headers };
      reqLogger.addStep('internal_dispatch',{entry:entryRoute.id ?? entryRoute.path,target:dispatch.target,model:dispatch.context.body?.model});
    }
    routeId = route.path;
    routeServiceName = undefined;
    const currentRouteId = route.path;
    const effectiveRoute = dispatch.effective;
    const endpoints = resolveReachableEndpoints(effectiveRoute,config.services);
    const reachableServices = resolveReachableServices(effectiveRoute,config.services);
    const physicalBudget = new PhysicalRequestBudget(config,effectiveRoute,processingSignal);

    if(dispatch.prepareRequest || runtimeContext?.auxiliary){
      reqLogger.addStep('request_identity',{requestId,...(runtimeContext?.auxiliary?{parentRequestId:runtimeContext.auxiliary.parentRequestId}:{})});
      const endpoint=endpoints[0];
      if(!endpoint)throw new DataAdmissionError(503,'upstream_unavailable');
      await dataAdmission?.inspect({attemptId:requestId,upstreamId:endpoint.id??'0',url:dispatch.context.url.href,
        model:typeof dispatch.context.body?.model==='string'?dispatch.context.body.model:null,body:dispatch.context.body,transport:runtimeContext?.transport},processingSignal);
      if(dispatch.prepareRequest){
        const preparation=()=>dispatch.prepareRequest!({context:dispatch.context,principal:effectivePrincipal,servingRevision:runtimeContext?.servingRevision,webSocketConnection:runtimeContext?.webSocketConnection,signal:processingSignal,
          ...(crossModelHistory ? {crossModelHistory: structuredClone(crossModelHistory)} : {}),
          executeAuxiliary:async input=>{
            // A finalized request no longer owns an auxiliary settlement slot:
            // registering one after finalization would settle into a closed owner.
            if(finalizationPromise)throw new DataAdmissionError(409,'request_already_finalized');
            const result=await executeAuxiliaryRequest(req,config,dispatch.pluginName,{...runtimeContext,onBodySettled:undefined,trackAuxiliary:undefined,crossModelHistory:undefined,webSocketHistoryLookup:undefined,inboundRateLimit:undefined,parentRequestId:requestId},
              input,processingSignal,requestRegistry?.getDeclaredDispatchTargets(entryRoute.path)??[],
              (input.signal ? runtimeContext?.trackAuxiliary : undefined) ?? (runtimeContext?.onBodySettled ? trackAuxiliaryOutcome : undefined));
            // An explicit signal transfers cancellation to an aggregate caller; its own
            // request still owns admission, route deadlines and independent owner leases.
            if(result.kind==='response' && !input.signal){if(finalizationPromise)result.dispose();else auxiliaryDisposers.add(result.dispose);}
            return result;
          }});
        const prepared=await (requestRegistry?requestRegistry.runWithRequestLeases(ownerLeases,preparation):preparation());
        processingSignal.throwIfAborted();
        if(crossModelHistory && (!prepared.canonicalInput || dispatch.context.body?.previous_response_id !== undefined)) {
          recordHistoryRejection(requestId, 'cross_model_preparation', !prepared.canonicalInput ? 'canonical_input_missing' : 'history_reference_retained');
          throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
        }
        dispatch={...dispatch,...prepared};requestSnapshot.body=dispatch.context.body;
        requestSnapshot.headers = { ...dispatch.context.headers };
        if(prepared.canonicalInput)runtimeContext?.onCanonicalInput?.(prepared.canonicalInput);
        if(prepared.diagnostics?.length)reqLogger.addStep('dispatch_conversion',{requestId,protocol:dispatch.protocol,diagnostics:prepared.diagnostics});
      }
    }

    const demandHooks = requestRegistry?.getPrecompiledHooks(currentRouteId, undefined, routeServiceName, dispatch.adapter);
    const demandContext = createPhaseContext(requestSnapshot,requestId,currentRouteId,routeServiceName);
    if (dispatch.target) demandContext.url = new URL(dispatch.context.url);
    applyRoutePathRewriteToContext(demandContext,route,requestLog);
    const routeDemand = collectPluginBodyRequirements([demandHooks?.routePhase,demandHooks?.servicePhase,demandHooks?.dispatchAdapter], {
      requestId,method:req.method,url:demandContext.url,routeId:currentRouteId,serviceId:routeServiceName,stage:'route',
    });
    const selectionConditionValues = [
      ...effectiveRoute.endpoints.map(endpoint=>endpoint.condition),
      ...(effectiveRoute.service_references ?? []).map(reference=>reference.condition),
    ];
    const principalForSelection = effectivePrincipal ?? ANONYMOUS_PRINCIPAL;
    const selectionNeedsBody = analyzeExpressionDependencies({
      conditions:selectionConditionValues,hash:effectiveRoute.load_balancing?.hash_policy?.expression,
      rate:route.rate_limit?.key_expression,
    },'request').requestBody
      || requestRegistry?.collectRoutingConditionBodyDemand(currentRouteId, {
        routeId: route.id ?? currentRouteId,
        entryRouteId: dispatch.entryRouteId ?? entryRoute.id,
        serviceIds: [],
        principal: principalForSelection,
        conditions: selectionConditionValues,
        candidateServiceIds: (effectiveRoute.service_references ?? []).map(ref => ref.service_id),
        candidateEndpointIds: effectiveRoute.endpoints.flatMap(endpoint => endpoint.id ? [endpoint.id] : []),
      }) === 'json-read' && await hasJsonBody(requestSnapshot);
    const routeRequestDemand = isJsonMediaType(requestSnapshot.content_type) || requestBodySource?.mode === 'empty'
      ? route.request : {headers:route.request?.headers,query:route.request?.query};
    const routeNeedsBody = analyzeExpressionDependencies(routeRequestDemand,'request').requestBody
      || analyzeExpressionDependencies(route.response,'response').requestBody;
    if (routeDemand.replay || route.retry?.enabled || effectiveRoute.failover?.enabled || reachableServices.some(service => service.failover?.enabled)) await requestBodySource?.buffer('configured-replay');
    if (!requestSnapshot.is_json_body && (selectionNeedsBody || routeNeedsBody || routeDemand.request !== 'none')) await readSnapshotJson(requestSnapshot,
      selectionNeedsBody ? 'selection-expression' : routeDemand.request !== 'none' ? 'plugin-body-demand' : 'route-expression',
      routeDemand.request === 'json-write' && !['GET','HEAD'].includes(req.method));
    const snapshotEndedAt = requestLogNow();
    if (requestPreparation) reqLogger.endPhase(requestPreparation, snapshotStart);
    reqLogger.addStepWithDuration('request_snapshot_created', snapshotStart, snapshotEndedAt, {
      method: requestSnapshot.method,
      hasBody: !!requestSnapshot.body,
      bodyType: requestSnapshot.is_json_body ? 'json' : 'binary',
    });
    reqLogger.addStep('request_body_plan',{mode:requestBodySource?.mode,reasons:requestBodySource?.reasons ?? [],replay:requestBodySource?.replayable ?? false,source:'wire'});
    requestPreparation = reqLogger.startPhase('request_preparation', snapshotEndedAt);

    // 构建表达式上下文（用于 upstream 条件过滤）
    const expressionHeaders = dispatch.target ? requestSnapshot.headers : entryForwardHeaders;
    const expressionUrl = dispatch.target ? dispatch.context.url : url;
    const expressionContext: ExpressionContext = {
      headers: expressionHeaders,
      body: requestSnapshot.is_json_body ? requestSnapshot.body : undefined,
      request: {headers:expressionHeaders,body:requestSnapshot.is_json_body ? requestSnapshot.body : undefined},
      url: { pathname: expressionUrl.pathname, search: expressionUrl.search, host: expressionUrl.hostname, protocol: expressionUrl.protocol },
      method: req.method,
      env: process.env as Record<string, string>,
    };

    const entryExpressionContext = dispatch.target ? { ...expressionContext, headers: entryForwardHeaders, body: entryBody,
      request: { headers: entryForwardHeaders, body: entryBody },
      url: { pathname: url.pathname, search: url.search, host: url.hostname, protocol: url.protocol },
    } : expressionContext;
    const entryRateLimitContext: ExpressionContext = {
      ...entryExpressionContext,
      headers: rateLimitEntryHeaders,
      request: { headers: rateLimitEntryHeaders, body: entryExpressionContext.body },
      url: { pathname: rateLimitEntryUrl.pathname, search: rateLimitEntryUrl.search, host: rateLimitEntryUrl.hostname, protocol: rateLimitEntryUrl.protocol },
    };
    const buildTargetRateLimitContext = (): ExpressionContext => {
      if (!dispatch.target || route.id === entryRoute.id) return entryRateLimitContext;
      const rateLimitStrippedCarriers = new Map<string, CredentialCarrier>(appliedStripCarriers);
      for (const carrier of runtimeContext?.inboundRateLimit?.strippedCarriers ?? []) {
        const key = credentialCarrierKey(carrier);
        if (!rateLimitStrippedCarriers.has(key)) rateLimitStrippedCarriers.set(key, carrier);
      }
      if (rateLimitStrippedCarriers.size === 0) return expressionContext;
      const headers = { ...expressionHeaders };
      const targetUrl = new URL(expressionUrl);
      const presentHeaders = new Set(Object.keys(headers).map(name => name.toLowerCase()));
      for (const carrier of rateLimitStrippedCarriers.values()) {
        if (carrier.kind === 'header') {
          const name = carrier.name.toLowerCase();
          if (!presentHeaders.has(name) && Object.hasOwn(rateLimitEntryHeaders, name)) {
            headers[name] = rateLimitEntryHeaders[name]!;
          }
        } else if (!targetUrl.searchParams.has(carrier.name)) {
          for (const value of rateLimitEntryUrl.searchParams.getAll(carrier.name)) {
            targetUrl.searchParams.append(carrier.name, value);
          }
        }
      }
      return {
        ...expressionContext,
        headers,
        request: { headers, body: expressionContext.body },
        url: { pathname: targetUrl.pathname, search: targetUrl.search, host: targetUrl.hostname, protocol: targetUrl.protocol },
      };
    };
    if (dispatch.target && entryRoute.id !== route.id && !runtimeContext?.skipEntryRate) {
      const entryAdmission = requireGatewayResult(await gatewayHooks().onGatewayAdmission.promise({route:entryRoute,trustedPeer:getTrustedWorkerPeer(req),context:entryRateLimitContext,servingRevision:runtimeContext?.servingRevision,signal:processingSignal}), 'onGatewayAdmission');
      if (!entryAdmission.allowed) throw new DataAdmissionError(entryAdmission.retryAfterMs === undefined ? 503 : 429,'entry_route_rate_limited');
    }
    const rateLimit = runtimeContext?.skipEntryRate && route.id === entryRoute.id ? {allowed:true as const} : requireGatewayResult(await gatewayHooks().onGatewayAdmission.promise({
      route,trustedPeer:getTrustedWorkerPeer(req),context:route.id === entryRoute.id ? entryRateLimitContext : buildTargetRateLimitContext(),
      servingRevision:runtimeContext?.servingRevision,signal:req.signal,
    }), 'onGatewayAdmission');
    if (!rateLimit.allowed) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: 'rate_limited' });
      success = false;
      if (rateLimit.retryAfterMs === undefined) {
        responseStatus = 503;
        return finalizeLocalResponse(new Response(JSON.stringify({ error: 'Service Unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      responseStatus = 429;
      return finalizeLocalResponse(new Response(JSON.stringify({ error: 'Too Many Requests' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(Math.max(1, Math.ceil(rateLimit.retryAfterMs / 1_000))),
        },
      }));
    }

    const scopedRegistry = requestRegistry;
    const requestPhaseHooks = scopedRegistry?.getPrecompiledHooks(currentRouteId, undefined, routeServiceName, dispatch.adapter) ?? null;
    finalDispatchAdapter=requestPhaseHooks?.dispatchAdapter;
    const phaseContext = createPhaseContext(requestSnapshot, requestId, currentRouteId, routeServiceName);
    phaseContext.annotations = dispatch.context.annotations !== undefined ? structuredClone(dispatch.context.annotations) : undefined;
    phaseContext.bodyWrite = !!dispatch.target || routeDemand.request === 'json-write';
    if (dispatch.target) phaseContext.url = new URL(dispatch.context.url);
    phaseContext.bodyRequirements = routeDemand;
    applyRoutePathRewriteToContext(phaseContext, route, requestLog);
    // Successful local responses still require current access authorization, without
    // reserving an upstream attempt or spending provider budgets.
    const authorizePhaseResponse = async (context: MutableRequestContext) => {
      await dataAdmission?.inspect({attemptId:requestId,upstreamId:endpoints[0]?.id ?? '0',url:context.url.href,
        serviceId:context.serviceId ?? null,
        model:typeof context.body?.model === 'string' ? context.body.model : null,body:context.body,transport:runtimeContext?.transport},processingSignal);
    };
    const routePhaseResponse = await executePreFailoverPhase(requestPhaseHooks?.routePhase, phaseContext, {
      phaseName: 'route',
      requestLog,
      requestId,
      routeId: currentRouteId,
      serviceName: routeServiceName,
      authorizeResponse: authorizePhaseResponse,
    });
    if (routePhaseResponse) {
      responseStatus = routePhaseResponse.status;
      success = routePhaseResponse.status < 400;
      return finalizeRootStreamingResponse(requireGatewayResult(await gatewayHooks().onGatewayCors.promise(routePhaseResponse, route.cors, req), 'onGatewayCors'));
    }

    const phase1and2Context = cloneMutableRequestContext(phaseContext);
    const checkRouteConditions = (scopeKey: string, id: string, context: Pick<ExpressionContext, 'headers' | 'body' | 'url' | 'method'>, includeGlobal = true) => {
      const outcome = scopedRegistry?.evaluateRouteConditions(scopeKey, {
        routeId: id, entryRouteId: dispatch.entryRouteId ?? entryRoute.id,
        serviceIds: [], candidateKind: 'route', candidateId: id,
        principal: principalForSelection, headers: context.headers, body: context.body, url: context.url,
        method: context.method, now: Date.now(),
      }, includeGlobal);
      if (outcome?.allowed === false) throw new DataAdmissionError(outcome.status ?? 429, outcome.error ?? 'routing_condition_denied');
    };
    const dispatchedAcrossRoutes = !!dispatch.target && entryRoute.path !== currentRouteId;
    if (dispatchedAcrossRoutes) checkRouteConditions(entryRoute.path, entryRoute.id ?? entryRoute.path, entryExpressionContext);
    checkRouteConditions(currentRouteId, route.id ?? currentRouteId, {
      headers: phase1and2Context.headers, body: phase1and2Context.body, method: phase1and2Context.method,
      url: { pathname: phase1and2Context.url.pathname, search: phase1and2Context.url.search,
        host: phase1and2Context.url.hostname, protocol: phase1and2Context.url.protocol },
    }, !dispatchedAcrossRoutes);
    const clientRequestModel = (() => {
      if (typeof phase1and2Context.body?.model === 'string' && phase1and2Context.body.model.length > 0) {
        return phase1and2Context.body.model;
      }
      const match = /\/models\/([^/:]+):(?:stream)?generatecontent$/i.exec(phase1and2Context.url.pathname);
      if (match?.[1]) {
        try { return decodeURIComponent(match[1]); } catch { return match[1]; }
      }
      return null;
    })();

    const settleStreamHealth = (selected: RuntimeUpstream, protocolOk: boolean, status: number, healthRoute:EffectiveRouteConfig): void => {
      if (!healthRoute.failover?.enabled) return;
      if (protocolOk && status < 400) {
        selected.consecutive_failures = 0;
        selected.consecutive_successes++;
        if (selected.status === 'HALF_OPEN') {
          selected.status = 'HEALTHY';
          selected.last_failure_time = undefined;
          selected.recovery_attempt_count = 0;
          activateSlowStart(selected, healthRoute);
        } else if (selected.status === 'UNHEALTHY') {
          const threshold = healthRoute.failover?.passive_health?.healthy_successes || 2;
          if (selected.consecutive_successes >= threshold) {
            selected.status = 'HEALTHY';
            selected.last_failure_time = undefined;
            selected.recovery_attempt_count = 0;
            activateSlowStart(selected, healthRoute);
          }
        }
        return;
      }

      selected.consecutive_successes = 0;
      // An opaque HTTP error that reached EOF retains the status-only health
      // policy. Protocol failures and retryable statuses are handled separately.
      if (protocolOk && status >= 400 && selected.status !== 'HALF_OPEN') return;
      selected.consecutive_failures++;
      if (selected.status === 'HALF_OPEN') {
        selected.status = 'UNHEALTHY';
        selected.last_failure_time = Date.now();
        selected.recovery_attempt_count++;
        deactivateSlowStart(selected);
      } else if (selected.status === 'HEALTHY' && selected.consecutive_failures >= (healthRoute.failover?.passive_health?.consecutive_failures || 3)) {
        selected.status = 'UNHEALTHY';
        selected.last_failure_time = Date.now();
      } else if (selected.status === 'UNHEALTHY') {
        selected.last_failure_time = Date.now();
      }
    };

    const settleUpstreamFailure = (selected: RuntimeUpstream, reason: string, healthRoute:EffectiveRouteConfig): void => {
      if (!healthRoute.failover?.enabled) return;
      selected.consecutive_failures++;
      selected.consecutive_successes = 0;

      const auto_disable_threshold = healthRoute.failover?.passive_health?.auto_disable_threshold;
      if (auto_disable_threshold
        && selected.consecutive_failures >= auto_disable_threshold
        && !selected.is_disabled) {
        selected.is_disabled = true;
        logger.error({
          upstreamId: selected.upstream_id,
          consecutive_failures: selected.consecutive_failures,
          auto_disable_threshold,
        }, 'Upstream automatically disabled after exceeding failure threshold');
        reqLogger.addStep('upstream_auto_disabled', {
          target: urlForLog(selected.target),
          consecutive_failures: selected.consecutive_failures,
        });
      }

      if (selected.status === 'HALF_OPEN') {
        selected.status = 'UNHEALTHY';
        selected.last_failure_time = Date.now();
        selected.recovery_attempt_count++;
        deactivateSlowStart(selected);
        logger.warn({ upstreamId: selected.upstream_id, error: messageForLog(reason) }, 'HALF_OPEN upstream failed, circuit breaker reopened');
        reqLogger.addStep('circuit_breaker_reopened', { target: urlForLog(selected.target) });
      } else {
        const failureThreshold = healthRoute.failover?.passive_health?.consecutive_failures || 3;
        if (selected.consecutive_failures >= failureThreshold && selected.status !== 'UNHEALTHY') {
          selected.status = 'UNHEALTHY';
          selected.last_failure_time = Date.now();
          logger.warn({
            upstreamId: selected.upstream_id,
            consecutive_failures: selected.consecutive_failures,
            failureThreshold,
          }, 'Upstream marked as UNHEALTHY after consecutive failures (circuit breaker opened)');
          reqLogger.addStep('circuit_breaker_opened', {
            target: urlForLog(selected.target),
            consecutive_failures: selected.consecutive_failures,
          });
        } else if (selected.status === 'UNHEALTHY') {
          selected.last_failure_time = Date.now();
        }
      }
    };

    let repairClaimed=false;
    const dispatchedAttempts = new WeakMap<RequestLogger, number>();
    const proxyWithRouteRetry = async (
      selectedUpstream: RuntimeUpstream,
      attemptLogger: RequestLogger,
      layer:EffectiveRouteConfig, branchContext:MutableRequestContext, serviceIds:string[], edges: readonly AttemptEdgeRef[]
    ): Promise<ProxyRequestResult> => {
      if(dispatch.requiredUpstreamId && selectedUpstream.upstream_id!==dispatch.requiredUpstreamId) {
        recordHistoryRejection(requestId, 'required_upstream', 'upstream_mismatch');
        throw new DataAdmissionError(422,'codex_router_unrestorable_history_start_new_conversation');
      }
      const phaseAwareHooks = scopedRegistry?.getPrecompiledHooks(currentRouteId, selectedUpstream.upstream_id, serviceIds, dispatch.adapter) ?? null;
      const derived=deriveRequestSnapshot(requestSnapshot,branchContext,{requestId,attemptId:requestId,direction:'request',stage:'outbound-request',version:1,
        contentType:requestSnapshot.content_type,contentEncoding:requestSnapshot.headers['content-encoding'] ?? ''});
      const branchSnapshot=derived.snapshot;branchDisposers.add(derived.dispose);
      if(requestSnapshot.bodySource?.replayable)await branchSnapshot.bodySource?.buffer('branch-replay');
      const attemptLoggers=new Map<ProxyRequestResult,RequestLogger>();
      const recoveryAttempt=selectedUpstream.status==='HALF_OPEN';
      let attemptStarted=false;
      const runAttempt = async (requestOverride?:import('./contracts').GatewayRequestOverride): Promise<ProxyRequestResult> => {
        const currentLogger=attemptStarted?createRequestLogger(req,{isFailoverAttempt:true,parentRequestId:reqLogger.getRequestId(),attemptNumber:++attemptNumber,attemptUpstream:selectedUpstream.target,requestType:recoveryAttempt?'recovery':'final'}):attemptLogger;
        attemptStarted=true;finalAttemptLogger=currentLogger;
        if (currentLogger!==attemptLogger) {
          currentLogger.inheritOriginalBody(reqLogger);
          currentLogger.setOriginalRequestHeaders(redactHeaderRecord(originalHeaders, sensitiveInboundHeaders));
        }
        currentLogger.beginBodyLoggingAttempt();
        const attemptId = crypto.randomUUID();
        const ownerUrl=new URL(branchContext.url);rebaseToUpstream({url:ownerUrl} as MutableRequestContext,selectedUpstream);
        const owners = scopedRegistry?.getAttemptObservationOwners?.(currentRouteId, selectedUpstream.upstream_id, serviceIds,{requestId,method:req.method,url:ownerUrl,routeId:currentRouteId,serviceId:serviceIds.at(-1),upstreamId:selectedUpstream.upstream_id,stage:'selected'}) ?? [];
        for (const owner of owners) retainOwner(owner.pluginName, owner.scopeKey);
        for (const owner of scopedRegistry?.getBoundControlOwners?.(currentRouteId, selectedUpstream.upstream_id) ?? []) retainOwner(owner.pluginName, owner.scopeKey);
        let preparedAdmission: PreparedAdmissionAttempt[] = [];
        const identity = { requestId, keyId, routeId: currentRouteId, ...(route.id ? { routeUid: route.id } : {}), serviceIds, attemptId, upstreamId: selectedUpstream.upstream_id };
        if (owners.length > 0) observationStates.set(attemptId, { owners, identity, disabled: new Set(), incompleteReasons: new Set() });
        const selectedEvent: AttemptObservationEvent = Object.freeze({ ...identity, phase: 'selected', observedAtMonotonicMs:performance.now(), isActive: () => true });
        for (const owner of owners) {
          participatingObservationOwners.set(`${owner.pluginName}\0${owner.scopeKey}`, { owner, event: selectedEvent });
        }
        try { await notifyObservationOwners(owners, selectedEvent); }
        catch (error) { currentLogger.endPhase(); throw error; }
        let physicalStatus:number|undefined;let endpointErrorNotified=false;let physicalError:unknown;
        endpointFinalizers.set(attemptId,async outcome=>{
          endpointFinalizers.delete(attemptId);
          const finalContext={requestId,attemptId,routeId:currentRouteId,upstreamId:selectedUpstream.upstream_id,
            originalUrl:new URL(url),method:req.method,clientIP:branchContext.clientIP ?? 'unknown',
            latencyMs:Date.now()-startTime,success:outcome==='completed' && physicalStatus!==undefined && physicalStatus<400,statusCode:physicalStatus,phase:'final-upstream-level',serviceName:branchContext.serviceName};
          try{if(!finalContext.success && !endpointErrorNotified)await phaseAwareHooks?.upstreamPhase.hooks.onError.promise({...finalContext,headers:branchContext.headers,body:branchContext.body,error:physicalError instanceof Error?physicalError:new Error('upstream_http_error')});}
          finally{await phaseAwareHooks?.upstreamPhase.hooks.onFinally.promise(finalContext);}
        });
        let sent = false;
        let ended = false;
        const end = async (outcome: AttemptObservationOutcome, observedAtMonotonicMs?:number): Promise<void> => {
          if(outcome !== 'completed') observedAtMonotonicMs ??= performance.now();
          if (ended) return;
          ended = true;
          pendingAttemptEnds.delete(attemptId);
          const endEvent=Object.freeze({...identity,phase:'end' as const,outcome,sent,observedAtMonotonicMs,isActive:()=>true});
          for(const owner of owners) participatingObservationOwners.set(`${owner.pluginName}\0${owner.scopeKey}`,{owner,event:endEvent});
          await notifyObservationOwners(owners,endEvent);

          const results = await Promise.allSettled(preparedAdmission.map(prepared => prepared.onResult?.({sent,outcome})));
          for (const result of results) if (result.status === 'rejected') {
            logger.error({error:result.reason,requestId,attemptId}, 'Admission attempt result could not be settled');
          }
        };
        pendingAttemptEnds.set(attemptId, end);
        try {
          const executeProxy = () => proxyRequest(
            branchSnapshot, layer, selectedUpstream, requestLog, config, currentRouteId,
            currentLogger, phaseAwareHooks, branchContext, processingSignal,
            {
              managesRequestLifecycle:true,
              trackBackgroundSettlement,
              onErrorNotified:()=>{endpointErrorNotified=true;},
              takePhysicalBudget:()=>physicalBudget.take(),
              servingRevision: runtimeContext?.servingRevision,
              websocketBridge: runtimeContext?.websocketBridge,
              nativeWebSocket: runtimeContext?.transport === 'websocket' && route.websocket?.enabled === true && (dispatch.protocol ?? 'responses') === 'responses',
              nativeResponses: nativePath && trustedIdentity ? nativeResponses : undefined,
              onNativeControl: runtimeContext?.onNativeControl, onNativeLateControl: runtimeContext?.onNativeLateControl,
              onBeforeDispatch: runtimeContext?.onBeforeDispatch,
              nativeResponsesScope: nativePath && trustedIdentity ? JSON.stringify([
                dispatch.entryRouteId ?? entryRoute.id ?? entryRoute.path, route.id ?? currentRouteId,
                serviceIds, selectedUpstream.upstream_id, runtimeContext?.servingRevision, effectivePrincipal,
              ]) : undefined,
              attemptId,requestOverride,requestDeadlineMonotonicMs,
              inboundCredentialHeaderNames: sensitiveInboundHeaders, inboundCredentialSecrets: [...strippedSecrets],
              clock,
              requestLogApplicationFactory: attemptApplicationFactory,
              beforeReuse: runtimeContext?.auxiliary ? async (resolveIdentity,target) => {
                await dataAdmission?.inspect({...target,attemptId,upstreamId:selectedUpstream.upstream_id,serviceId:serviceIds.at(-1) ?? null,serviceIds,clientModel:clientRequestModel},processingSignal);
                return runtimeContext.auxiliary!.onIdentity(resolveIdentity(dataAdmission ? effectivePrincipal : undefined));
              } : undefined,
              beforeSend: dataAdmission ? async (target) => {
                preparedAdmission = requireGatewayResult(await gatewayHooks().onGatewayAdmissionPrepare.promise({session:dataAdmission!,target:{...target,clientModel:clientRequestModel,transport:runtimeContext?.transport,attemptId,upstreamId:selectedUpstream.upstream_id,serviceId:serviceIds.at(-1) ?? null,serviceIds},signal:processingSignal,readBody:async optional => {
                  if (requestOverride) return requestOverride.body;
                  if (optional && !await hasJsonBody(branchSnapshot)) return undefined;
                  return readSnapshotJson(branchSnapshot, 'admission-body');
                }}), 'onGatewayAdmissionPrepare');
              } : undefined,
              onRequestDispatch: () => { sent = true; },
              onUpstreamExecution: () => dispatchedAttempts.set(currentLogger, Date.now()),
              onTransfer: (tx, rx) => {
                try { runtimeState?.recordEdgeActivity(edges, tx, rx); } catch { /* Never interrupt forwarding for metering. */ }
              },
              observeRequest: owners.some(owner=>owner.observe?.request) ? async (rawEvent) => {
                const event = Object.freeze({ ...rawEvent, keyId, ...(identity.routeUid ? { routeUid: identity.routeUid } : {}) });
                for (const owner of owners) {
                  participatingObservationOwners.set(`${owner.pluginName}\0${owner.scopeKey}`, { owner, event });
                }
                await notifyObservationOwners(owners, event);
              } : undefined,
              shouldObserveResponse: protocol => owners.some(owner=>protocol === 'sse' ? owner.observe?.sse : owner.observe?.response) || preparedAdmission.some(prepared=>prepared.observeResponse !== undefined),
              observeResponse: owners.length > 0 || dataAdmission ? async (rawEvent) => {
                const event = Object.freeze({ ...rawEvent, keyId, ...(identity.routeUid ? { routeUid: identity.routeUid } : {}) });
                for (const owner of owners) {
                  participatingObservationOwners.set(`${owner.pluginName}\0${owner.scopeKey}`, { owner, event });
                }
                await notifyObservationOwners(owners, event);
                await Promise.all(preparedAdmission.map(prepared => prepared.observeResponse?.(event)));
              } : undefined,
              observeIncomplete: async (reason, detail) => notifyObservationIncomplete(attemptId, reason, detail),
            },
          );
          const result = await (scopedRegistry?.runWithRequestLeases
            ? scopedRegistry.runWithRequestLeases(ownerLeases, executeProxy) : executeProxy());
          if (nativeResponses?.connection.ownsTurn(nativeResponses.turnId)) {
            result.upstreamConnected = true;
            delete result.repairRetry;
          }
          physicalStatus=result.response.status;
          result.attemptLogger=currentLogger;attemptLoggers.set(result,currentLogger);
          attemptEndCallbacks.set(result, end);endpointResults.set(result,attemptId);
          return result;
        } catch (error) {
          currentLogger.endPhase();
          currentLogger.recordRequestAbort(req.signal);
          const rejection = normalizeAdmissionError(error);
          if (rejection) currentLogger.recordExecutionCause({ kind: 'rejected', code: rejection.code });
          physicalError=error;
          reportAttemptEdges(currentLogger, edges, req.signal.aborted && !isDeadlineFailure(error) ? 'cancelled' : 'failed');
          await end(req.signal.aborted && !isDeadlineFailure(error) ? 'cancelled' : 'failed');
          await endpointFinalizers.get(attemptId)?.(req.signal.aborted?'cancelled':'failed');
          if(requestOverride){
            if(!recoveryAttempt)currentLogger.setRequestType('retry');
            await completeAttempt(currentLogger,503,{routePath,upstream:selectedUpstream.target,protocolOutcome:req.signal.aborted?'cancelled':'failed',
              protocolCode:'repair_attempt_failed',errorMessage:'repair attempt failed',success:false});
          }
          if (nativeResponses?.connection.ownsTurn(nativeResponses.turnId) && !normalizeAdmissionError(error)) {
            throw new DataAdmissionError(502, 'upstream_websocket_response_failed');
          }
          throw error;
        }
      };
      const finishFromCompletion = async (result: ProxyRequestResult, preserveRequestState=false): Promise<void> => {
        try {
          const completion = await result.completion;
          await finishAttemptObservation(result, completion.status === 'completed' ? 'completed' : completion.status === 'cancelled' ? 'cancelled' : 'failed',preserveRequestState);
        } catch {
          await finishAttemptObservation(result, req.signal.aborted ? 'cancelled' : 'failed');
        }
      };
      return requireGatewayResult(await gatewayHooks().onGatewayRetry.promise({
        snapshot:branchSnapshot,route,signal:processingSignal,clientSignal:req.signal,runAttempt,finish:finishFromCompletion,
        claimRepair:()=>{if(repairClaimed)return false;repairClaimed=true;return true;},
        recordAttempt:async(result)=>{const currentLogger=attemptLoggers.get(result);if(!currentLogger)return;
          reportAttemptEdges(currentLogger, edges, 'failed');
          if(!recoveryAttempt)currentLogger.setRequestType('retry');
          trackBodyLogTask((async()=>{const outcome=await result.completion;await completeAttempt(currentLogger,result.response.status,{routePath,upstream:selectedUpstream.target,
            protocolOutcome:outcome.status,protocolCode:'code' in outcome?outcome.code:undefined,protocolError:'error' in outcome?outcome.error:undefined,
            success:outcome.status==='completed'&&result.response.ok});})().catch(error=>logger.warn({error,requestId},'Attempt diagnostic logging failed')));},
        cleanup:(result, signal)=>cleanupAttempt(result, signal, true, trackBackgroundSettlement, clock),end:(result,cancelled)=>finishAttemptObservation(result,cancelled ? 'cancelled':'failed'),
      }), 'onGatewayRetry');
    };

    class LocalServiceResponse {constructor(readonly response:Response){}}
    class SelectionUnavailableError extends Error {}
    type Branch = { result:ProxyRequestResult; endpoint:RuntimeUpstream; layer:EffectiveRouteConfig;
      context:MutableRequestContext; frames:ServiceFrame[]; ownRetryable?:boolean; release:()=>void; logger:RequestLogger;
      edges: readonly AttemptEdgeRef[] };
    const reportAttemptEdges = (attemptLogger: RequestLogger, edges: readonly AttemptEdgeRef[], outcome: 'succeeded' | 'failed' | 'cancelled'): void => {
      const startedAt = dispatchedAttempts.get(attemptLogger);
      if (startedAt === undefined) return;
      dispatchedAttempts.delete(attemptLogger);
      try {
        const now = Date.now();
        const durationMs = Math.max(0, now - startedAt);
        const batch: TopologyEdgeObservation[] = edges.filter(edge => edge.edgeKind !== 'client_route').map(edge => ({
          timestamp: now,
          fromId: edge.fromId,
          toId: edge.toId,
          edgeKind: edge.edgeKind,
          ...(edge.pluginName ? { pluginName: edge.pluginName } : {}),
          outcome,
          durationMs,
        }));
        runtimeState?.recordTopologyEdges(batch);
      } catch { /* Topology edge metering is best-effort and must never affect proxy traffic. */ }
    };
    let attemptNumber=0;
    const expressionFor=(context:MutableRequestContext):ExpressionContext=>({headers:context.headers,body:context.body,
      request:{headers:context.headers,body:context.body},url:{pathname:context.url.pathname,search:context.url.search,
      host:context.url.hostname,protocol:context.url.protocol},method:context.method,env:process.env as Record<string,string>});
    const routingInputFor=(context:MutableRequestContext,serviceIds:readonly string[],candidate:RuntimeCandidate)=>({
      routeId: route.id ?? currentRouteId,
      entryRouteId: dispatch.entryRouteId ?? entryRoute.id,
      serviceIds,
      candidateKind: isServiceReference(candidate) ? 'service' as const : 'endpoint' as const,
      candidateId: isServiceReference(candidate) ? candidate.service_id : candidate.upstream_id,
      principal: principalForSelection,
      headers: context.headers,
      body: context.body,
      url: { pathname: context.url.pathname, search: context.url.search, host: context.url.hostname, protocol: context.url.protocol },
      method: context.method,
      now: Date.now(),
    });
    const discardBranch=async(branch:Branch,error?:unknown)=>{
      try {
        if(branch.result.drainRetryObservation)await branch.result.drainRetryObservation();
        await cleanupAttempt(branch.result,processingSignal,true,trackBackgroundSettlement,clock);
        await finishAttemptObservation(branch.result,'failed');
        const outcome=await branch.result.completion;
        if(branch.endpoint.status!=='HALF_OPEN')branch.logger.setRequestType('retry');
        if(branch.ownRetryable || outcome.status==='failed' && outcome.code==='upstream_http_error' && !isNeutralClientError(branch.result.response.status,outcome,false))settleUpstreamFailure(branch.endpoint,'upstream_branch_failed',branch.layer);
        await completeAttempt(branch.logger,branch.result.response.status,{routePath,upstream:branch.endpoint.target,
          protocolOutcome:outcome.status,protocolCode:'code' in outcome?outcome.code:undefined,protocolError:'error' in outcome?outcome.error:undefined,success:false,errorMessage:'upstream branch failed'});
        // Cancelling a discarded response body is not a client cancellation.
        reportAttemptEdges(branch.logger, branch.edges, req.signal.aborted && !isDeadlineFailure(error) ? 'cancelled' : 'failed');
      }finally{
        branch.release();
        for(const frame of [...branch.frames].reverse())await closeServiceFrame(frame,false,branch.result.response.status,error);
      }
    };
    const retryableResponse=async(branch:Branch,layer:EffectiveRouteConfig,canSwitch:boolean):Promise<boolean>=>{
      if(branch.result.upstreamConnected || !layer.failover?.enabled || branch.result.repairFallback || branch.result.shortCircuitedByPlugin)return false;
      const match=layer.failover.retry_on ? createStatusCodeMatcher(layer.failover.retry_on) : undefined;
      if(match?.(branch.result.response.status)){if(branch.layer===layer)branch.ownRetryable=true;return true;}
      if(canSwitch && layer.failover.retry_on_response?.length){
        const checked=await checkResponseForFailover(branch.result.response,layer.failover.retry_on_response);
        if(checked.response)branch.result.response=checked.response;
        if(checked.hit && branch.layer===layer)branch.ownRetryable=true;
        return checked.hit;
      }
      return false;
    };
    const terminalError=(error:unknown)=>!(isUpstreamNetworkError(error)||isUpstreamTimeoutError(error)||isUpstreamPhaseFailoverSignal(error)||error instanceof UpstreamResponseValidationError||error instanceof SelectionUnavailableError) || processingSignal.aborted || error instanceof DataAdmissionError || error instanceof BodyProcessingError
      || error instanceof AttemptCleanupError || isManagedUpstreamAccessError(error)
      || (requestSnapshot.method==='POST' && (isUpstreamNetworkError(error)||isUpstreamTimeoutError(error)));
    const executeLayer=async(layer:EffectiveRouteConfig,context:MutableRequestContext,serviceIds:string[],ancestorCanSwitch=false):Promise<Branch>=>{
      processingSignal.throwIfAborted();
      const upstreams=layerEndpoints(layer,runtimeState);
      const baseExpression = expressionFor(context);
      const candidateContext = (candidate: RuntimeCandidate): ExpressionContext => ({
        ...baseExpression,
        pluginCondition: (pluginName: string, conditionKey: string) =>
          scopedRegistry?.evaluateRoutingCondition(pluginName, { key: conditionKey, ...routingInputFor(context, serviceIds, candidate) }) ?? false,
      });
      const candidateFilter = (candidate: RuntimeCandidate): boolean =>
        scopedRegistry?.shouldIncludeRoutingCandidate(currentRouteId, routingInputFor(context, serviceIds, candidate)) ?? true;
      const failoverPhase=attemptLoggerCreated ? reqLogger.startPhase('failover_coordination') : undefined;
      let coordinator: NonNullable<Awaited<ReturnType<typeof hooks.onGatewayFailover.promise>>>;
      try {
        coordinator=requireGatewayResult(await gatewayHooks().onGatewayFailover.promise({upstreams,
          runtimeState,references:layerReferences(config,layer,runtimeState),route:layer,recoveryIntervalMs:layer.failover?.recovery?.backoff_base_ms ?? 5000,
          context:baseExpression,candidateContext,candidateFilter}),'onGatewayFailover');
      } finally { if(failoverPhase)reqLogger.endPhase(failoverPhase); }
      const useCustomSelector=upstreamSelector!==selectUpstream && !layer.service_references?.length && !layer.failover?.enabled;
      let lastError:unknown;
      while(coordinator.hasNext()){
        processingSignal.throwIfAborted();
        const selectionPhase=attemptLoggerCreated ? reqLogger.startPhase('upstream_selection') : undefined;
        let choice: NonNullable<Awaited<ReturnType<typeof hooks.onGatewaySelect.promise>>>;
        try {
          choice=requireGatewayResult(await gatewayHooks().onGatewaySelect.promise({upstreams,route:layer,
            runtimeState,context:baseExpression,candidateContext,candidateFilter,coordinator:useCustomSelector?undefined:coordinator,selector:upstreamSelector}),'onGatewaySelect');
        } finally { if(selectionPhase)reqLogger.endPhase(selectionPhase); }
        if(!choice.upstream && !choice.reference)break;
        let branch:Branch|undefined;
        let frame:ServiceFrame|undefined;
        try{
          if(choice.reference){
            const reference=choice.reference;
            const service=serviceById(config,reference.service_id);
            if(serviceIds.includes(service.id))throw new DataAdmissionError(422,'service_reference_cycle');
            const childContext=cloneMutableRequestContext(context);
            childContext.serviceId=service.id;childContext.serviceName=service.name;
            const phase=scopedRegistry?.getPrecompiledHooks(currentRouteId,undefined,service.id).servicePhase ?? null;
            for(const owner of scopedRegistry?.getServicePluginOwners?.(currentRouteId,service.id) ?? [])retainOwner(owner.pluginName,owner.scopeKey);
            const demand=collectPluginBodyRequirements([phase],{requestId,method:req.method,url:childContext.url,
              routeId:currentRouteId,serviceId:service.id,stage:'route'});
            if(demand.replay)await requestSnapshot.bodySource?.buffer('service-replay');
            const serviceConditions = [
              ...service.endpoints.map(endpoint=>endpoint.condition),
              ...(service.service_references ?? []).map(ref=>ref.condition),
            ];
            const selectionNeedsBody=analyzeExpressionDependencies({conditions:serviceConditions,hash:service.load_balancing?.hash_policy?.expression},'request').requestBody
              || scopedRegistry?.collectRoutingConditionBodyDemand(currentRouteId, {
                routeId: route.id ?? currentRouteId,
                entryRouteId: dispatch.entryRouteId ?? entryRoute.id,
                serviceIds: [...serviceIds, service.id],
                principal: principalForSelection,
                conditions: serviceConditions,
                candidateServiceIds: (service.service_references ?? []).map(ref => ref.service_id),
                candidateEndpointIds: service.endpoints.flatMap(endpoint => endpoint.id ? [endpoint.id] : []),
              }) === 'json-read' && (childContext.body !== undefined || await hasJsonBody(requestSnapshot));
            if(childContext.body===undefined && (demand.request!=='none'||selectionNeedsBody))childContext.body=structuredClone(await readSnapshotJson(requestSnapshot,'service-body-demand',demand.request==='json-write'));
            childContext.bodyWrite=childContext.bodyWrite || demand.request==='json-write';
            childContext.bodyRequirements=collectPluginBodyRequirements([...(scopedRegistry?.getPrecompiledHooks(currentRouteId,undefined,serviceIds).servicePhases ?? []),phase,requestPhaseHooks?.routePhase,requestPhaseHooks?.dispatchAdapter],
              {requestId,method:req.method,url:childContext.url,routeId:currentRouteId,serviceId:service.id,stage:'route'});
            const derived=deriveRequestSnapshot(requestSnapshot,childContext,{requestId,attemptId:requestId,direction:'request',stage:'outbound-request',version:serviceIds.length+1,contentType:requestSnapshot.content_type,contentEncoding:''});
            childContext.bodyHandle=derived.snapshot.bodySource?.handle();
            runtimeState?.incrementActiveRequests(layer.state_key ?? layer.path,reference.id);
            frame={service,phase,context:childContext,closed:false,release:()=>{derived.dispose();runtimeState?.decrementActiveRequests(layer.state_key ?? layer.path,reference.id);}};
            enteredServiceFrames.push(frame);
            const local=await executePreFailoverPhase(phase,childContext,{phaseName:'service',requestLog,requestId,routeId:currentRouteId,serviceName:service.name,authorizeResponse:authorizePhaseResponse});
            if(local)throw new LocalServiceResponse(local);
            branch=await executeLayer(serviceLayer(layer,service),childContext,[...serviceIds,service.id],
              ancestorCanSwitch || !!layer.failover?.enabled && coordinator.hasNext());
            branch.frames.unshift(frame);
          }else{
            const endpoint=choice.upstream!;
            if(choice.shouldTransitionToHalfOpen)endpoint.status='HALF_OPEN';
            endpoint.last_used_time=Date.now();
            const stateKey=layer.state_key ?? layer.path;
            const attemptEdges = buildAttemptEdges(ingressEdge?.fromId, entryRoute, route, dispatch.target, dispatch.pluginName, serviceIds, endpoint.target);
            runtimeState?.incrementActiveRequests(stateKey,endpoint.upstream_id);
            const releaseEdges=trackActiveEdges(runtimeState,attemptEdges);
            let released=false;
            const release=()=>{
              if(released)return;
              released=true;
              releaseEdges();
              runtimeState?.decrementActiveRequests(stateKey,endpoint.upstream_id);
              runtimeState?.releaseHalfOpenSlot(stateKey,endpoint.upstream_id);
            };
            attemptNumber++;upstream=endpoint.target;transport.upstream=endpoint.target;lastAttemptedUpstreamId=endpoint.upstream_id;
            const recoveryAttempt=endpoint.status==='HALF_OPEN';
            const isFailoverAttempt=!!effectiveRoute.failover?.enabled || serviceIds.some(id=>serviceById(config,id).failover?.enabled) || attemptNumber>1;
            let attemptLogger=createRequestLogger(req,{isFailoverAttempt,...(isFailoverAttempt ? {parentRequestId:reqLogger.getRequestId()}:{}),
              attemptNumber,attemptUpstream:endpoint.target,requestType:recoveryAttempt?'recovery':'final'});
            finalAttemptLogger=attemptLogger;
            attemptLogger.inheritOriginalBody(reqLogger);attemptLoggerCreated=true;
            attemptLogger.setOriginalRequestHeaders(redactHeaderRecord(originalHeaders, sensitiveInboundHeaders));
            attemptLogger.addStep('upstream_selected',{target:urlForLog(endpoint.target),serviceIds});
            try{
              const result=await proxyWithRouteRetry(endpoint,attemptLogger,layer,context,serviceIds,attemptEdges);
              attemptLogger=result.attemptLogger ?? attemptLogger;
              branch={result,endpoint,layer,context,frames:[],release,logger:attemptLogger,edges:attemptEdges};
            }catch(caught){
              attemptLogger=finalAttemptLogger ?? attemptLogger;
              attemptLogger.endPhase();
              const error=normalizeAdmissionError(caught) ?? caught;
              release();
              if(!terminalError(error))settleUpstreamFailure(endpoint,error instanceof Error?error.message:'upstream_failed',layer);
              if(!terminalError(error) && (ancestorCanSwitch || layer.failover?.enabled && coordinator.hasNext()) && !recoveryAttempt)attemptLogger.setRequestType('retry');
              if(!(error instanceof DataAdmissionError) && !(error instanceof BodyProcessingError))await completeAttempt(attemptLogger,isUpstreamTimeoutError(error)?504:503,{routePath,upstream:endpoint.target,
                protocolOutcome:req.signal.aborted && !isDeadlineFailure(error)?'cancelled'
                  : error instanceof UpstreamResponseValidationError && attemptLogger.getExecutionCause()?.kind==='rejected'?undefined:'failed',success:false,
                protocolCode:isUpstreamTimeoutError(error)?'upstream_timeout':error instanceof DataAdmissionError?error.code:undefined,errorMessage:error instanceof Error?error.message:'upstream_failed'});
              reportAttemptEdges(attemptLogger, attemptEdges, req.signal.aborted && !isDeadlineFailure(error) ? 'cancelled' : 'failed');
              throw error;
            }
          }
          const retryable=await retryableResponse(branch,layer,coordinator.hasNext());
          if(!retryable || !coordinator.hasNext() || !requestSnapshot.bodySource?.replayable)return branch;
          await discardBranch(branch);branch=undefined;
        }catch(caught){
          const error=normalizeAdmissionError(caught) ?? caught;
          if(error instanceof LocalServiceResponse)throw error;
          if(branch)await discardBranch(branch,error);
          else if(frame)await closeServiceFrame(frame,false,undefined,error);
          lastError=error;
          if(terminalError(error) || !layer.failover?.enabled || !requestSnapshot.bodySource?.replayable)throw error;
        }
      }
      throw lastError ?? new SelectionUnavailableError('upstream_unavailable');
    };
    let finalBranch:Branch;
    try{finalBranch=await executeLayer(effectiveRoute,phase1and2Context,[]);}
    catch(error){
      rootFailure=error;
      if(error instanceof LocalServiceResponse){responseStatus=error.response.status;success=responseStatus<400;return finalizeRootStreamingResponse(requireGatewayResult(await gatewayHooks().onGatewayCors.promise(error.response,route.cors,req),'onGatewayCors'));}
      const executionCause = finalAttemptLogger?.getExecutionCause();
      if (executionCause) reqLogger.recordExecutionCause(executionCause);
      else if (error instanceof SelectionUnavailableError) reqLogger.recordExecutionCause({ kind: 'rejected', code: 'upstream_unavailable' });
      if(error instanceof DataAdmissionError || error instanceof BodyProcessingError)throw error;
      if(!isUpstreamNetworkError(error) && !isUpstreamTimeoutError(error) && !isUpstreamPhaseFailoverSignal(error) && !(error instanceof SelectionUnavailableError) && !(error instanceof UpstreamResponseValidationError) && !(error instanceof AttemptCleanupError) && !isManagedUpstreamAccessError(error))throw error;
      success=false;responseStatus=isUpstreamTimeoutError(error)?504:error instanceof SelectionUnavailableError && !effectiveRoute.service_references?.length && !effectiveRoute.failover?.enabled?500:503;
      return finalizeLocalResponse(Response.json({error:responseStatus===500?'Internal server error':isUpstreamTimeoutError(error)?'Gateway Timeout':'Service Unavailable'},{status:responseStatus}));
    }
    const {result,endpoint,layer,logger:attemptLogger}=finalBranch;
    streamResult=result;finalAttemptLogger=attemptLogger;finalServiceIds=finalBranch.frames.map(frame=>frame.service.id);
    routeServiceName=finalBranch.context.serviceName;
    finalUpstreamIdForFinally=result.upstreamId;responseStatus=result.response.status;success=result.response.status<400;
    const settleFinal=async(outcome:ProtocolOutcome)=>{
      try{
        await finishAttemptObservation(result,outcome.status==='completed'?'completed':outcome.status==='cancelled'?'cancelled':'failed');
        const statusMatcher=layer.failover?.retry_on ? createStatusCodeMatcher(layer.failover.retry_on):undefined;
        const localHookFailure = outcome.status === 'failed' && outcome.code === 'response_plugin_failed';
        const retryableUpstreamFailure = finalBranch.ownRetryable || outcome.status === 'failed' && outcome.code === 'upstream_http_error';
        if((!localHookFailure || retryableUpstreamFailure) && !result.shortCircuitedByPlugin && !isNeutralClientError(result.response.status,outcome,!!statusMatcher?.(result.response.status))
          && (outcome.status!=='cancelled' || (!req.signal.aborted && !result.streamCompletionState?.clientCancelled && outcome.code !== 'interrupted'))){
          if(retryableUpstreamFailure)settleUpstreamFailure(endpoint,'upstream_http_error',layer);
          else settleStreamHealth(endpoint,outcome.status==='completed',result.response.status,layer);
        }
        await completeAttempt(attemptLogger,result.response.status,{routePath,upstream:endpoint.target,protocolOutcome:outcome.status,
          protocolCode:'code' in outcome?outcome.code:undefined,protocolError:'error' in outcome?outcome.error:undefined,
          success:outcome.status==='completed'&&result.response.ok});
        reportAttemptEdges(
          attemptLogger,
          finalBranch.edges,
          outcome.status === 'cancelled' ? 'cancelled' : outcome.status === 'completed' && result.response.ok ? 'succeeded' : 'failed',
        );
      }finally{finalBranch.release();}
    };
    if(!result.response.body)await settleFinal(await result.completion);
    return finalizeStreamingResponse(requireGatewayResult(await gatewayHooks().onGatewayCors.promise(result.response,route.cors,req),'onGatewayCors'),
      result,attemptLogger,settleFinal);

  } catch (error) {
    (finalAttemptLogger ?? reqLogger).endPhase();
    (finalAttemptLogger ?? reqLogger).recordRequestAbort(req.signal);
    reqLogger.recordRequestAbort(requestProcessingSignal);
    const denial = normalizeAdmissionError(error);
    error = denial ? sanitizeError(denial, [...strippedSecrets]) : error;
    rootFailure=error;
    success = false;
    if (error instanceof DataAdmissionError) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: error.code });
      responseStatus = error.status;
      rootProtocolOutcome = 'failed'; rootProtocolCode = error.code; rootErrorMessage = error.code;
      reqLogger.addStep('request_rejected',{code:error.code,...(error.details?.param?{param:error.details.param}:{})});
      return localFailureResponse ?? prepareProcessingErrorResponse(error);
    }
    if (error instanceof BodyProcessingError && !(error instanceof RequestBodyTooLargeError)) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: error.code });
      responseStatus = error.status; rootProtocolOutcome = 'failed'; rootProtocolCode = error.code;
      rootErrorMessage = error.message;
      const body = {error:error.code, code:error.code, message:error.code,
        ...(error.limitBytes === undefined ? {} : {limit_bytes:error.limitBytes}),
        ...(error.receivedBytes === undefined ? {} : {received_bytes:error.receivedBytes})};
      reqLogger.addStep(error.status === 413 ? 'request_body_rejected' : 'body_processing_rejected',body);
      reqLogger.setResponseHeaders({'content-type':'application/json'});
      return localFailureResponse ?? finalizeLocalResponse(Response.json(body,{status:error.status}));
    }
    if (error instanceof RequestBodyTooLargeError) {
      reqLogger.recordExecutionCause({ kind: 'rejected', code: error.code });
      responseStatus = 413;
      rootProtocolOutcome = 'failed';
      rootProtocolCode = error.code;
      rootErrorMessage = error.message;
      const body = {
        error: 'Payload Too Large',
        code: error.code,
        message: error.message,
        limit_bytes: error.maxBytes,
        received_bytes: error.receivedBytes,
      };
      reqLogger.addStep('request_body_rejected', body);
      reqLogger.setResponseHeaders({ 'content-type': 'application/json' });
      return finalizeLocalResponse(Response.json(body, { status: responseStatus }));
    }
    throw error;
  } finally {
    if (requestPreparation) reqLogger.endPhase(requestPreparation);
    if (!deferFinallyToStream) {
      await finalizeRequest();
    }
  }
}

import type { Plugin, PluginHooks } from '@jeffusion/bungee-core/plugin';
export class HttpRequestPlugin implements Plugin {
  bodyRequirements() { return {request:'none' as const}; }
  register(hooks: PluginHooks): void {
    hooks.onGatewayRequest.tapPromise('builtin.onGatewayRequest', executeHttpRequest);
  }
}
