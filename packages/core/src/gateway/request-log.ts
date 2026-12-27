import { randomUUID } from 'node:crypto';
import type { PluginHooks } from '../hooks';
import { getTrustedDataIdentity } from '../config-worker/private-transport';
import { trackBodyLogTask } from '../logger/body-capture';
import type { RequestLogger, RequestLoggerDependencies } from '../logger/request-logger';
import { requestLogNow } from '../logger/request-logger';
import type { WebSocketObservationIncompleteReason, WebSocketObservationFailureDetail } from '../websocket/observation';
import type { RequestLogAdmissionRejection, RequestLogAdmissionTrace, RequestLogAdmissionStage } from '../data-admission/worker';
import type { AccessLogEntry } from '../logger/access-log-writer';
import { WebSocketBodyCapture } from '../logger/websocket-body-capture';
import { createWebSocketMessageView } from '../websocket/message';
import { bodyResources } from './body-resources';
import type { BodyConsumer, BodyEvent, BodyHandle } from './body-contracts';
import { bodyEventByteOffset } from './body-events';
import { createBodySource } from './body-factory';
import { BodyBufferLease, BodyProcessingError, bodyObservationSourceFor } from './body-service';
import type {
  RequestLogContext, RequestLogEvent, RequestLogObserver, RequestLogRecords, RequestLogWebSocketBodies, RequestLogWebSocketBody, RequestLogWebSocketEvent,
  LogObservationBinding, LogSemanticClaim, LogTerminalCandidate, LogContentPatch, LogExecutionCause,
} from './request-log-contracts';

const LOG_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
const MAX_ACTIVE_OPERATIONS = 64;
const MAX_WS_INSPECTION_BYTES = 64 * 1024;
const FINISH_DEADLINE_MS = 250;
const NOT_CAPTURED = { state: 'unavailable', reason: 'not_captured' } as const;
const UNCAPTURED_CONTENT = { capture: NOT_CAPTURED, projection: 'partial', contentRef: NOT_CAPTURED, nativeRef: NOT_CAPTURED } as const;
const httpFrameByteOffsets = new WeakMap<BodyHandle, WeakMap<BodyEvent, number>>();
export type RequestLogApplicationFactory = (context: RequestLogContext) => RequestLogObserver | undefined;

export function selectRequestLogApplicationFactory(hooks: PluginHooks | undefined, globalHooks: PluginHooks, context: RequestLogContext): RequestLogApplicationFactory | undefined {
  for (const source of new Set([hooks, globalHooks])) {
    try {
      if (source?.onRequestLogApplication.call(context)) return context => source.onRequestLogApplication.call(context);
    } catch { /* optional application selection cannot own traffic */ }
  }
}

type RequestLogDelivery = (records: RequestLogRecords) => void | Promise<void>;
type OperationStartRejection = RequestLogAdmissionRejection | 'bridge-closing' | 'session-stopped' | 'session-closing' | 'lease-inactive' | 'admission-false';
type AcceptsOperations = (onRejected?: (reason: OperationStartRejection) => void, trace?: RequestLogAdmissionTrace) => boolean | Promise<boolean>;
type DeliveryStage = 'delivery-enter' | 'start-enter' | 'admission-begin' | 'admission-end' | 'claim-done' | RequestLogAdmissionStage;
type DeliveryTiming = { origin: number; stage: DeliveryStage; times: Partial<Record<DeliveryStage, number>>; signal?: AbortSignal };

export interface RequestLogExecutionMetadata {
  readonly settled: boolean;
  readonly syntheticTerminal?: true;
  readonly responseOrigin: 'upstream' | 'gateway';
  readonly executionCause?: LogExecutionCause;
  readonly finalUpstreamResponse?: { readonly attemptId: string; readonly httpStatus: number };
}

export interface RequestLogCloseOptions {
  readonly observationCause?: WebSocketObservationIncompleteReason | 'prepare-error' | 'delivery-error' | 'finish-timeout' | 'invalid-record' | 'selection-error' | 'observation-lost'
    | 'rpc-timeout' | 'rpc-error';
  readonly observationDetail?: WebSocketObservationFailureDetail;
  readonly observationMessage?: RequestLogWebSocketEvent['message'];
  readonly closeCode?: number;
  readonly clientDisconnected?: true;
  readonly closedBy?: 'client';
  readonly executionCause?: LogExecutionCause;
  readonly finalUpstreamResponse?: { readonly attemptId: string; readonly httpStatus: number };
}

export interface RequestLogHttpObservationOptions {
  readonly stage?: 'upstream-response' | 'client-response';
  readonly finishLease?: (finish: () => void) => void;
  readonly responseOrigin: 'upstream' | 'gateway';
  readonly executionCause?: () => LogExecutionCause | undefined;
  readonly finalUpstreamResponse?: { readonly attemptId: string; readonly httpStatus: number };
  readonly outboundRequestJson?: unknown;
}

interface OperationObservation {
  claim?: LogSemanticClaim;
  candidate?: LogTerminalCandidate;
  finished: boolean;
  initialized: boolean;
  revision: number;
  requiredOutputSequence?: number;
  requiredHttpBodyBytes?: number;
  hostSettled: boolean;
  metadata?: RequestLogExecutionMetadata;
  deadline?: Timer;
  closed?: { observation: 'complete' | 'lost'; observationEndedAt: number };
  startRejection?: OperationStartRejection;
  syntheticCandidate?: 'synthetic-cleared' | 'synthetic-suppressed';
  finishWithoutResultSeen?: true;
  missingEvidenceDiagnosed?: true;
  preparedBodies?: Set<RequestLogWebSocketBody>;
  recovered?: true;
  /** Admission was refused before claim: never observed, so no record is written. */
  suppressed?: true;
}

export class RequestLogSession {
  private readonly deliveryTimings = new WeakMap<RequestLogWebSocketEvent['message'], DeliveryTiming>();
  private readonly deliveryOperations = new WeakMap<RequestLogWebSocketEvent['message'], { id: string; operation: OperationObservation }>();
  private preparingOperation?: OperationObservation;
  private readonly preparedBodyOperations = new WeakMap<RequestLogWebSocketBody, OperationObservation>();
  private readonly open = new Map<string, OperationObservation>();
  private readonly root: OperationObservation = { finished: false, initialized: true, revision: 0, hostSettled: false };
  private readonly captures = new Map<RequestLogWebSocketBody, WebSocketBodyCapture>();
  private readonly activeBodies = new Map<string, WebSocketBodyCapture>();
  private readonly deliveries = new WeakMap<RequestLogWebSocketEvent['message'], {
    event: RequestLogWebSocketEvent;
    deliver?: RequestLogDelivery;
    failureCause?: 'prepare-error';
  }>();
  private readonly bodies?: RequestLogWebSocketBodies;
  private stopped = false;
  private closing?: 'complete' | 'lost';
  private closeDisposition?: Pick<RequestLogCloseOptions, 'closeCode' | 'clientDisconnected' | 'closedBy'>;
  private lostDiagnosed = false;
  private readonly pending = new Set<Promise<void>>();
  private httpStarted = false;
  private boundaryAt = Date.now();
  private readonly startedAt = Date.now();
  private messageTokens = new WeakMap<RequestLogWebSocketEvent['message'], object>();
  private dispatches = new WeakMap<object, {
    entry: AccessLogEntry; operationId?: string; ended: boolean; monotonicStartedAt: number;
  }>();
  private readonly executions = new Map<string, { entry: AccessLogEntry; ended: boolean; monotonicStartedAt: number }>();
  private operationMessages = new WeakMap<object, string>();

  dispatchWebSocket(message: RequestLogWebSocketEvent['message'], outcome: 'dispatching' | 'queued' | 'dropped' | 'failed', upstream: string): void {
    if (this.stopped || outcome === 'dropped') return;
    const token = this.messageTokens.get(message);
    if (!token) return;
    const monotonicNow = requestLogNow();
    let dispatch = this.dispatches.get(token);
    if (!dispatch) {
      if (outcome !== 'dispatching') return;
      const wallNow = Date.now();
      dispatch = { ended: false, monotonicStartedAt: monotonicNow, entry: { requestId: randomUUID(), scope: 'request', revision: 0, recordKind: 'attempt', accessId: this.accessId,
        timestamp: wallNow, method: 'WS', path: this.context.path, status: null, duration: 0, transportType: 'websocket',
        routePath: this.routePath, upstream, attemptUpstream: upstream, attemptNumber: 1, requestType: 'final',
        transportOutcome: 'unknown', processingSteps: [] } };
      this.dispatches.set(token, dispatch);
      const id = this.operationMessages.get(token);
      if (id) this.bindExecution(id, dispatch);
    }
    dispatch.entry.processingSteps!.push({ step: 'websocket_dispatch',
      timestamp: dispatch.entry.timestamp + (monotonicNow - dispatch.monotonicStartedAt), detail: { outcome } });
    if (outcome === 'failed') { dispatch.entry.transportOutcome = 'failed'; dispatch.entry.transportCode = 'websocket_send_failed'; }
    if (dispatch.operationId) this.writeExecution(dispatch.entry);
  }

  private writeExecution(entry: AccessLogEntry): void {
    entry.revision++;
    const snapshot = { ...entry, processingSteps: entry.processingSteps && [...entry.processingSteps] };
    this.fact(writer => writer.writeAttempt(snapshot));
  }

  private writeExecutionFile(entry: AccessLogEntry): void {
    try {
      const written = this.logging.fileLogWriter?.write({ ...entry, recordKind: 'attempt' });
      if (written && typeof written !== 'boolean') trackBodyLogTask(written.then(() => undefined, () => undefined));
    } catch { /* diagnostic sink cannot own the operation */ }
  }

  private bindExecution(id: string, dispatch: { entry: AccessLogEntry; operationId?: string; ended: boolean; monotonicStartedAt: number }): void {
    if (!this.open.has(id) || dispatch.operationId) return;
    dispatch.operationId = id;
    dispatch.entry.operationId = id;
    dispatch.entry.parentRequestId = id;
    this.executions.set(id, dispatch);
    this.writeExecution(dispatch.entry);
    if (this.binding && dispatch.entry.upstream) {
      this.fact(writer => writer.patchMetadata({ ...this.binding!, requestId: id, metadata: { upstream: dispatch.entry.upstream } }));
    }
  }

  constructor(
    private readonly observer: RequestLogObserver,
    private readonly context: RequestLogContext,
    private readonly accessId: string,
    private readonly routePath: string,
    private readonly logging: RequestLoggerDependencies,
    private readonly acceptsOperations?: AcceptsOperations,
    maxBodyBytes?: number,
    private readonly binding?: LogObservationBinding,
    readonly applicationFactory?: RequestLogApplicationFactory,
  ) {
    if (maxBodyBytes && logging.captureBody !== false && logging.bodyStorage?.saveStream) {
      this.bodies = Object.freeze({
        start: (request: RequestLogWebSocketEvent['message']) => {
          if (this.stopped || this.captures.size >= MAX_ACTIVE_OPERATIONS) return;
          const capture = new WebSocketBodyCapture(request, maxBodyBytes);
          const operation = this.preparingOperation;
          const body = Object.freeze({
            append: (direction: 'input' | 'output', message: RequestLogWebSocketEvent['message']) => capture.append(direction, message),
             project: (...args: Parameters<RequestLogWebSocketBody['project']>) => capture.project(...args),
             discardNative: (...args: Parameters<RequestLogWebSocketBody['discardNative']>) => capture.discardNative(...args),
             discardRequest: () => capture.discardRequest(),
            discardResponse: (reason?: 'size_limit') => capture.discardResponse(reason),
            discard: () => {
              operation?.preparedBodies?.delete(body);
              this.preparedBodyOperations.delete(body);
              if (this.captures.delete(body)) capture.discard();
            },
          });
          this.captures.set(body, capture);
          operation?.preparedBodies?.add(body);
          if (operation) this.preparedBodyOperations.set(body, operation);
          return body;
        },
      });
    }
  }

  static observeAttempt(response: Response, observer: RequestLogObserver, logger: RequestLogger, maxBytes: number, outboundRequestJson?: unknown): { completion: Promise<void>; finish: () => void } {
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    let finishLease = () => {};
    let claimed = false;
    let terminal = false;
    let eof = false;
    let lost = false;
    const frames = new WeakSet<BodyEvent>();
    const source = response.body && bodyObservationSourceFor(response.body);
    if (!source) { finish(); return { completion, finish: () => {} }; }
    void source.completion.then(() => { eof = true; }, () => {});
    const id = logger.getRequestId();
    const session = {
      markBoundary() {},
      close() { finish(); },
      observe(event: RequestLogEvent, isActive: () => boolean) {
        if (event.kind !== 'http') return;
        const raw = event.body;
        const body = Object.freeze({
          ...raw,
          events(consumer?: BodyConsumer) {
            const events = raw.events(consumer);
            return (async function* () {
              try {
                for await (const frame of events) {
                  if (frame.truncated) lost = true;
                  else frames.add(frame);
                  yield frame;
                }
              } catch (error) { lost = true; throw error; }
            })();
          },
        });
        return observer!.observe(Object.freeze({ ...event, body }), Object.freeze({
          async start(claim) {
            if (!isActive() || claimed || !LOG_NAME.test(claim.protocol) || !LOG_NAME.test(claim.operation)
              || typeof claim.requireTerminal !== 'boolean') return;
            claimed = true;
            return id;
          },
          finish(requestId, result, frame) {
            if (!isActive() || requestId !== id || !claimed || terminal || !result
              || !['succeeded', 'failed', 'incomplete', 'cancelled'].includes(result.state)
               || (frame ? frame.truncated || !frames.has(frame) : !eof || lost)) return;
            terminal = true;
            logger.recordAttemptProtocol(result.state === 'succeeded' ? 'completed' : result.state,
              result.code && LOG_NAME.test(result.code) ? result.code : undefined);
          },
        } satisfies RequestLogRecords));
      },
    };
    observeRequestLogHttp(response, session, id, new AbortController().signal, maxBytes, {
      responseOrigin: 'upstream', stage: 'upstream-response', outboundRequestJson, finishLease: finish => { finishLease = finish; },
    });
    return { completion, finish: () => finishLease() };
  }

  createExecutionMetadataReceiver(requestId: string, receivedAt = Date.now()): (metadata: RequestLogExecutionMetadata) => void {
    if (this.stopped || !this.open.has(requestId) && this.open.size >= MAX_ACTIVE_OPERATIONS) return () => {};
    const operation: OperationObservation = this.context.transportType === 'http' ? this.root : this.open.get(requestId)
      ?? { finished: false, initialized: false, revision: 0, hostSettled: false };
    if (!this.stopped && !this.open.has(requestId) && this.open.size < MAX_ACTIVE_OPERATIONS) this.open.set(requestId, operation);
    return metadata => {
      if (operation.suppressed || operation.metadata?.settled) return;
      operation.metadata = metadata;
      if (metadata.syntheticTerminal && operation.candidate?.state === 'succeeded' && operation.candidate.basis === 'protocol') {
        operation.candidate = undefined;
        operation.syntheticCandidate = 'synthetic-cleared';
      }
      if (!operation.initialized && (metadata.settled || operation.claim || operation.closed)) this.initializeOperation(requestId, operation, receivedAt);
      if (operation.closed) this.writeClosed(requestId, operation);
      else if (operation.hostSettled && metadata.settled && operation.finished) this.closeOperation(requestId, 'complete', Date.now());
    };
  }

  private initializeOperation(id: string, operation: OperationObservation, timestamp: number, capture?: WebSocketBodyCapture): void {
    if (operation.initialized || !this.binding) return;
    operation.initialized = true;
    const unavailable = { capture: { state: 'unavailable' as const, reason: 'capture_disabled' }, projection: 'partial' as const,
      contentRef: { state: 'unavailable' as const, reason: 'capture_disabled' }, nativeRef: { state: 'unavailable' as const, reason: 'capture_disabled' } };
    const pending = { capture: { state: 'pending' as const }, projection: 'complete' as const,
      contentRef: { state: 'pending' as const }, nativeRef: { state: 'pending' as const } };
    const content = capture || this.bodies ? (operation.closed ? UNCAPTURED_CONTENT : pending) : unavailable;
    this.fact(writer => {
      writer.beginRequest({ scope: 'request', requestId: id, accessId: this.accessId, ownerId: this.binding!.ownerId,
        path: this.context.path, method: this.context.method, transportType: 'websocket', routePath: this.routePath,
        connectionId: this.accessId, startedAt: timestamp, input: content, output: content });
      writer.bindObservation({ ...this.binding!, requestId: id });
    });
  }

  private writeClosed(id: string, operation: OperationObservation): void {
    const closed = operation.closed;
    if (!this.binding || !closed || !operation.initialized) return;
    const revision = ++operation.revision;
    const candidate = this.context.webSocketMode === 'responses' && operation.candidate?.state === 'succeeded'
      && (!operation.hostSettled || !operation.metadata?.settled) ? undefined : operation.candidate;
    this.fact(writer => writer.writeSemantic({ ...this.binding!, requestId: id, revision, kind: 'closed',
      claim: operation.claim, candidate, ...closed,
      requiredOutputSequence: operation.requiredOutputSequence,
      requiredHttpBodyBytes: candidate?.state === 'succeeded' && candidate.basis === 'protocol' ? operation.requiredHttpBodyBytes : undefined,
      executionCause: operation.metadata?.executionCause,
      finalUpstreamResponse: operation.metadata?.finalUpstreamResponse }));
    this.diagnoseMissingEvidence(id, operation, candidate);
  }

  private diagnoseMissingEvidence(id: string, operation: OperationObservation, candidate: LogTerminalCandidate | undefined): void {
    const metadata = operation.metadata;
    // This is a published closed-fact snapshot, not a verdict about a later revision or frame.
    if (this.context.webSocketMode !== 'responses' || operation.missingEvidenceDiagnosed
      || operation.closed?.observation !== 'complete' || (operation.requiredOutputSequence ?? 0) <= 0
      || metadata?.responseOrigin === 'gateway' || metadata?.executionCause || this.root.metadata?.executionCause
      || (operation.candidate && operation.candidate.state !== 'succeeded') || (operation.claim && candidate)) return;
    operation.missingEvidenceDiagnosed = true;
    try {
      console.error(JSON.stringify({
        event: 'request_log_websocket_closed_evidence_snapshot', connectionId: this.accessId, operationId: id,
        claim: operation.claim ? 'present' : 'absent',
        candidate: candidate ? 'present' : operation.syntheticCandidate
          ?? (operation.candidate ? 'withheld' : 'absent'),
        startRejection: operation.startRejection ?? 'unknown',
        finishWithoutResultSeen: operation.finishWithoutResultSeen === true,
        hostSettled: operation.hostSettled, metadataSettled: metadata?.settled === true,
        executionSource: metadata?.responseOrigin ?? 'unknown',
      }));
    } catch { /* diagnostics cannot own traffic */ }
  }

  prepareWebSocket(input: Omit<RequestLogWebSocketEvent, 'timestamp'>): RequestLogWebSocketEvent['message'] | undefined {
    if (this.stopped || this.closing) return;
    const operation = input.relatedOperationId !== undefined ? this.open.get(input.relatedOperationId) : undefined;
    if (operation && input.direction === 'upstream' && !input.settled && input.messageSequence !== undefined) {
      // Keep the transport sequence even when the observer has no delivery callback.
      operation.requiredOutputSequence = Math.max(operation.requiredOutputSequence ?? 0, input.messageSequence);
    }
    const requestToken = input.direction === 'client' ? Object.freeze({}) : undefined;
    if (requestToken) this.messageTokens.set(input.message, requestToken);
    const event = { ...input, requestToken, timestamp: Date.now() };
    if (this.observer.prepareWebSocket || event.settled) {
      let delivery;
      let failureCause: 'prepare-error' | undefined;
      try {
        if (operation) {
          operation.preparedBodies ??= new Set();
          this.preparingOperation = operation;
        }
        const message = event.message;
        const inspected = message.byteLength > bodyResources.loggerMemoryBytes ? {
          ...event, oversized: true as const, message: Object.freeze({ ...message, json: () => undefined }),
        } : event;
        delivery = this.observer.prepareWebSocket?.(Object.freeze(inspected), this.bodies);
      } catch {
        failureCause = 'prepare-error';
        delivery = () => { throw new Error('request_log_websocket_prepare_failed'); };
      } finally {
        this.preparingOperation = undefined;
      }
      if (!delivery && !(event.settled && operation)) return;
      const projection = createWebSocketMessageView('');
      this.deliveries.set(projection, { event: { ...event, message: projection }, deliver: delivery, failureCause });
      if (operation) this.deliveryOperations.set(projection, { id: input.relatedOperationId!, operation });
      return projection;
    }
    if (event.message.byteLength <= MAX_WS_INSPECTION_BYTES) {
      try { if (this.observer.shouldObserveWebSocket?.(event.direction, event.message) === false) return; }
      catch { /* observe conservatively */ }
    }
    this.deliveries.set(event.message, { event });
    return event.message;
  }

  observeWebSocket(message: RequestLogWebSocketEvent['message'], isActive: () => boolean): void | Promise<void> {
    const delivery = this.deliveries.get(message);
    this.deliveries.delete(message);
    const operation = this.deliveryOperations.get(message)?.operation;
    if (operation?.closed || operation?.suppressed) return;
    if (delivery) return this.observe(delivery.event, isActive, delivery.deliver, delivery.failureCause);
  }

  recoverWebSocketOperation(message: RequestLogWebSocketEvent['message'], detail: WebSocketObservationFailureDetail): boolean {
    const hosted = this.deliveryOperations.get(message);
    const timing = this.deliveryTimings.get(message);
    if (this.stopped || this.closing || this.context.webSocketMode !== 'responses'
      || !hosted || hosted.operation.closed || this.open.get(hosted.id) !== hosted.operation
      || timing?.times['admission-begin'] === undefined || timing.times['admission-end'] !== undefined || hosted.operation.claim
      || !this.observer.abandonWebSocketOperation) return false;
    try {
      const result: unknown = this.observer.abandonWebSocketOperation(hosted.id);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        return false;
      }
    }
    catch { return false; }
    hosted.operation.recovered = true;
    this.closeOperation(hosted.id, 'lost', Date.now());
    this.diagnoseLost('observer-timeout', detail, message, hosted.id);
    return true;
  }

  observe(event: RequestLogEvent, isActive: () => boolean, deliver?: RequestLogDelivery,
    failureCause: 'prepare-error' | 'delivery-error' = 'delivery-error'): void | Promise<void> {
    if (this.stopped) return;
    let delivering = true;
    const timing: DeliveryTiming | undefined = this.context.webSocketMode === 'responses' && event.kind === 'websocket'
      && event.direction === 'client' ? { origin: performance.now(), stage: 'delivery-enter', times: { 'delivery-enter': 0 } } : undefined;
    if (timing && event.kind === 'websocket') this.deliveryTimings.set(event.message, timing);
    const mark = timing ? (stage: DeliveryStage, signal?: AbortSignal) => {
      timing.stage = stage;
      timing.times[stage] = performance.now() - timing.origin;
      if (stage === 'signal-created') timing.signal = signal;
    } : undefined;
    const active = () => !this.stopped && delivering && isActive()
      && !(this.observer.abandonWebSocketOperation && (hostedOperation?.closed || hostedOperation?.suppressed));
    let started = false;
    const touched = new Set<string>();
    const hostedOperation = this.context.webSocketMode === 'responses' && event.kind === 'websocket'
      && event.relatedOperationId !== undefined ? this.open.get(event.relatedOperationId) : undefined;
    const rejectStart = (reason: OperationStartRejection) => {
      if (hostedOperation) hostedOperation.startRejection ??= reason;
    };
    const inactiveStart = () => rejectStart(this.stopped ? 'session-stopped' : this.closing ? 'session-closing' : 'lease-inactive');
    const records: RequestLogRecords = {
      start: async ({ protocol, operation, requireTerminal, body, startedAt, requestToken }) => {
        mark?.('start-enter');
        if (!active()) { inactiveStart(); return; }
        if (started || !this.binding) return;
        const existing = event.kind === 'http' ? this.open.has(this.accessId) : event.relatedOperationId !== undefined && this.open.has(event.relatedOperationId);
        if (this.open.size >= MAX_ACTIVE_OPERATIONS && !existing || !LOG_NAME.test(protocol) || !LOG_NAME.test(operation) || typeof requireTerminal !== 'boolean') {
          this.close('lost', { observationCause: 'invalid-record' });
          return;
        }
        if (event.kind === 'http' && this.httpStarted) return;
        started = true;
        if (this.acceptsOperations) {
          mark?.('admission-begin');
          let accepted: boolean;
          try { accepted = await this.acceptsOperations(rejectStart, mark); }
          finally { mark?.('admission-end'); }
          if (!accepted) { rejectStart('admission-false'); this.refuseOperation(event, hostedOperation); return; }
          if (!active()) { inactiveStart(); return; }
        }
        this.httpStarted = event.kind === 'http';
        const id = event.kind === 'http' ? this.accessId : event.relatedOperationId ?? randomUUID();
        const current: OperationObservation = this.open.get(id) ?? (event.kind === 'http' ? this.root
          : { finished: false, initialized: false, revision: 0, hostSettled: false });
        if (current.claim) return;
        let timestamp = event.kind === 'websocket' ? event.timestamp : Date.now();
        if (event.kind === 'websocket' && typeof startedAt === 'number' && Number.isSafeInteger(startedAt)) {
          timestamp = Math.min(timestamp, Math.max(this.startedAt, startedAt));
        }
        const claim = { protocol, operation, requireTerminal };
        current.claim = claim;
        this.open.set(id, current);
        touched.add(id);
        const capture = body && this.captures.get(body);
        if (event.kind === 'websocket') this.initializeOperation(id, current, timestamp, capture);
        const revision = ++current.revision;
        this.fact(writer => writer.writeSemantic({ ...this.binding!, requestId: id, revision, kind: 'claim', claim }));
        const firstToken = requestToken ?? (event.kind === 'websocket' && event.direction === 'client' ? event.requestToken : undefined);
        if (event.kind === 'websocket' && this.context.webSocketMode !== 'responses' && firstToken) {
          this.operationMessages.set(firstToken, id);
          const dispatch = this.dispatches.get(firstToken);
          if (dispatch) this.bindExecution(id, dispatch);
        }
        const storage = this.logging.bodyStorage;
        if (event.kind === 'websocket' && body && capture && storage?.saveStream) {
          this.captures.delete(body);
          this.preparedBodyOperations.get(body)?.preparedBodies?.delete(body);
          this.preparedBodyOperations.delete(body);
          if (capture.attach(id, { saveStream: storage.saveStream.bind(storage) })) this.activeBodies.set(id, capture);
        }
        mark?.('claim-done');
        return id;
      },
      finish: (id, result, frame) => {
        if (!active()) return;
        if (result && !['succeeded', 'failed', 'incomplete', 'cancelled'].includes(result.state)) { this.close('lost', { observationCause: 'invalid-record' }); return; }
        if (event.kind === 'websocket' && event.relatedOperationId !== undefined && id !== event.relatedOperationId) return;
        const operation = this.open.get(id);
        if (!operation) return;
        touched.add(id);
        operation.finished = true;
        if (!result && this.context.webSocketMode === 'responses') operation.finishWithoutResultSeen = true;
        if (result?.state === 'succeeded' && !operation.candidate && operation.metadata?.syntheticTerminal
          && !(event.kind === 'websocket' && event.hostedErrorOutcome)) operation.syntheticCandidate ??= 'synthetic-suppressed';
        if (result && !operation.candidate && !(result.state === 'succeeded' && operation.metadata?.syntheticTerminal)
          && !(event.kind === 'websocket' && event.hostedErrorOutcome)) {
          operation.candidate = { state: result.state, basis: operation.metadata?.responseOrigin === 'gateway' ? 'gateway' : 'protocol',
            code: result.code && LOG_NAME.test(result.code) ? result.code : undefined,
            observedAt: event.kind === 'websocket' ? event.timestamp : this.boundaryAt };
          if (event.kind === 'http' && event.responseOrigin === 'upstream' && operation.claim?.requireTerminal
            && operation.candidate.basis === 'protocol' && result.state === 'succeeded' && frame) {
            operation.requiredHttpBodyBytes = httpFrameByteOffsets.get(event.body)?.get(frame);
          }
        }
        const execution = this.executions.get(id);
        if (execution && !execution.ended && result && event.kind === 'websocket' && event.direction === 'upstream'
          && !event.hostedErrorOutcome && operation.candidate?.basis === 'protocol') {
          execution.entry.protocolOutcome = result.state === 'succeeded' ? 'completed' : result.state;
          execution.entry.protocolCode = result.code;
          execution.entry.duration = Math.max(0, requestLogNow() - execution.monotonicStartedAt);
          execution.ended = true;
          this.writeExecution(execution.entry);
        }
      },
    };
    const writer = Object.freeze(records);
    const complete = () => {
      if (!active()) return;
      if (event.kind === 'websocket') {
        for (const [id, operation] of this.open) {
          if (event.relatedOperationId !== undefined && id !== event.relatedOperationId) continue;
          if (event.direction === 'upstream' && !event.settled && event.messageSequence !== undefined
            && (touched.has(id) || event.relatedOperationId === id) && event.messageSequence > (operation.requiredOutputSequence ?? 0)) {
            operation.requiredOutputSequence = event.messageSequence;
          }
          if (event.settled) {
            operation.hostSettled = true;
            operation.finished = true;
            if (!operation.metadata?.settled && !operation.deadline) {
              operation.deadline = setTimeout(() => this.closeOperation(id, 'complete', Date.now()), FINISH_DEADLINE_MS);
              operation.deadline.unref();
            }
          }
          if (!this.closing && operation.finished && (this.context.webSocketMode !== 'responses' || operation.hostSettled && operation.metadata?.settled)) {
            this.closeOperation(id, 'complete', Date.now());
          }
        }
      }
    };
    const finishDelivery = () => { try { complete(); } finally { delivering = false; } };
    const failDelivery = () => {
      delivering = false;
      if (!hostedOperation?.recovered) this.close('lost', { observationCause: failureCause });
    };
    try {
      const delivery = deliver ? deliver(writer)
        : event.kind === 'websocket' && event.settled ? undefined : this.observer.observe(Object.freeze(event), writer);
      if (delivery) {
        const pending = Promise.resolve(delivery).then(finishDelivery, failDelivery);
        this.pending.add(pending);
        void pending.finally(() => { this.pending.delete(pending); });
        return pending;
      }
      finishDelivery();
    } catch { failDelivery(); }
  }

  markBoundary(observedAt = Date.now()): void { this.boundaryAt = observedAt; }

  /**
   * Admission refused this operation before any claim, so nothing was observed.
   * A disabled or closing log owns no record; a transport refusal reports the lost observation.
   */
  private refuseOperation(event: RequestLogEvent, operation: OperationObservation | undefined): void {
    if (event.kind !== 'websocket' || operation === undefined || event.relatedOperationId === undefined) return;
    const id = event.relatedOperationId;
    clearTimeout(operation.deadline);
    operation.deadline = undefined;
    for (const body of operation.preparedBodies ?? []) body.discard();
    operation.preparedBodies?.clear();
    const rejection = operation.startRejection ?? 'admission-false';
    if (rejection === 'ingress-false' || rejection === 'admission-false' || rejection === 'bridge-closing') {
      if (operation.initialized) this.closeOperation(id, 'lost', Date.now());
      else operation.suppressed = true;
      this.open.delete(id);
      return;
    }
    this.closeOperation(id, 'lost', Date.now());
    if (rejection === 'rpc-timeout' || rejection === 'rpc-error') this.diagnoseLost(rejection, undefined, event.message, id);
  }

  webSocketOperationActive(operationId: string): () => boolean {
    if (!this.observer.abandonWebSocketOperation) return () => true;
    const operation = this.open.get(operationId);
    return () => !!operation && !operation.closed && !operation.suppressed && !this.stopped && !this.closing;
  }

  close(observation: 'complete' | 'lost' = 'complete', options: RequestLogCloseOptions = {}): void {
    if (this.stopped) return;
    if (observation === 'lost') this.diagnoseLost(options.observationCause ?? 'observation-lost', options.observationDetail, options.observationMessage);
    if (!this.root.metadata?.settled) {
      this.root.metadata = { settled: false, responseOrigin: this.root.metadata?.responseOrigin ?? 'gateway',
        executionCause: options.executionCause, finalUpstreamResponse: options.finalUpstreamResponse };
    }
    const { closeCode, clientDisconnected, closedBy } = options;
    if (closeCode !== undefined || clientDisconnected || closedBy) {
      this.closeDisposition = { ...this.closeDisposition,
        ...(closeCode !== undefined && { closeCode }), ...(clientDisconnected && { clientDisconnected }), ...(closedBy && { closedBy }) };
    }
    if (this.closing) { if (observation === 'lost') this.closing = 'lost'; return; }
    this.closing = observation;
    if (this.pending.size) {
      let timer: Timer | undefined;
      trackBodyLogTask(Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>(resolve => { timer = setTimeout(() => {
          this.closing = 'lost';
          this.diagnoseLost('finish-timeout');
          resolve();
        }, FINISH_DEADLINE_MS); timer.unref(); }),
      ]).then(() => { clearTimeout(timer); this.finishClose(); }));
    } else this.finishClose();
  }

  private diagnoseLost(cause: NonNullable<RequestLogCloseOptions['observationCause']>, detail?: WebSocketObservationFailureDetail,
    message?: RequestLogWebSocketEvent['message'], operationId?: string): void {
    if (this.context.transportType !== 'websocket' || !operationId && this.lostDiagnosed) return;
    if (!operationId) this.lostDiagnosed = true;
    // Production workers inherit stderr and have no application logger transport.
    try {
      const timing = (cause === 'rpc-timeout' || cause === 'rpc-error'
        || cause === 'observer-timeout' && detail?.source === 'hook' && detail.phase === 'message' && detail.direction === 'client')
        && message ? this.deliveryTimings.get(message) : undefined;
      const delivery = timing && { stage: timing.stage, elapsedMs: performance.now() - timing.origin,
        stagesMs: { ...timing.times },
        localClaimMs: timing.times['claim-done'] === undefined ? undefined
          : timing.times['claim-done'] - (timing.times['admission-end'] ?? timing.times['start-enter']!),
        signalAborted: timing.signal?.aborted };
      console.error(JSON.stringify({ event: 'request_log_websocket_observation_lost', connectionId: this.accessId, reason: cause,
        ...(operationId && { operationId }),
        ...(detail && { source: detail.source, phase: detail.phase, direction: detail.direction, queueDepth: detail.queueDepth, elapsedMs: detail.elapsedMs,
          hookEnterMs: detail.hookEnterMs, timerFiredMs: detail.timerFiredMs, timerDelayMs: detail.timerDelayMs }),
        ...(delivery && { delivery }),
      }));
    }
    catch { /* diagnostics cannot own traffic */ }
  }

  private finishClose(): void {
    const observation = this.closing!;
    this.stopped = true;
    const endedAt = Date.now();
    for (const id of this.open.keys()) this.closeOperation(id, observation, endedAt);
    this.messageTokens = new WeakMap();
    this.dispatches = new WeakMap();
    this.operationMessages = new WeakMap();
    this.executions.clear();
    if (this.context.transportType === 'http' && !this.httpStarted && this.binding && !this.root.closed) {
      this.root.closed = { observation, observationEndedAt: endedAt };
      this.writeClosed(this.accessId, this.root);
    }
    this.open.clear();
    for (const capture of this.captures.values()) capture.discard();
    this.captures.clear();
  }

  private closeOperation(id: string, observation: 'complete' | 'lost', endedAt: number): void {
    const operation = this.open.get(id);
    if (!operation || !this.binding) return;
    clearTimeout(operation.deadline);
    this.open.delete(id);
    for (const body of operation.preparedBodies ?? []) body.discard();
    operation.preparedBodies?.clear();
    const execution = this.executions.get(id);
    if (execution) {
      this.executions.delete(id);
      if (!execution.ended) {
        if (execution.entry.transportOutcome === 'unknown' && this.closeDisposition) {
          const { closeCode, clientDisconnected, closedBy } = this.closeDisposition;
          if (clientDisconnected || closedBy === 'client') {
            execution.entry.transportOutcome = 'cancelled';
            execution.entry.transportCode = clientDisconnected ? 'websocket_client_disconnected' : 'websocket_client_closed';
          } else if (closeCode !== undefined && closeCode !== 1000 && closeCode !== 1001) {
            execution.entry.transportOutcome = 'failed';
            execution.entry.transportCode = `websocket_closed_${closeCode}`;
          }
        }
        execution.entry.duration = Math.max(0, requestLogNow() - execution.monotonicStartedAt);
        execution.ended = true;
      }
      this.writeExecution(execution.entry);
    }
    operation.closed = { observation, observationEndedAt: endedAt };
    this.writeClosed(id, operation);
    const capture = this.activeBodies.get(id);
    if (!capture) {
      if (operation.initialized && this.bodies) {
        for (const direction of ['input', 'output'] as const) {
          this.fact(writer => writer.patchContent({ requestId: id, direction, content: UNCAPTURED_CONTENT }));
        }
      }
      if (execution) this.writeExecutionFile(execution.entry);
      return;
    }
    this.activeBodies.delete(id);
    trackBodyLogTask(capture.finish().then(result => {
      if (execution) {
        if (result.input.nativeRef?.state === 'available') {
          execution.entry.originalReqBodyId = result.input.nativeRef.ref;
          execution.entry.reqBodyId = result.input.nativeRef.ref;
        }
        if (result.output.nativeRef?.state === 'available') execution.entry.respBodyId = result.output.nativeRef.ref;
        this.writeExecution(execution.entry);
        this.writeExecutionFile(execution.entry);
      }
      for (const direction of ['input', 'output'] as const) {
        const patch: LogContentPatch = { requestId: id, direction, content: result[direction] };
        this.fact(writer => writer.patchContent(patch));
      }
    }).catch(() => { if (execution) this.writeExecutionFile(execution.entry); }));
  }

  private fact(write: (writer: NonNullable<RequestLoggerDependencies['accessLogWriter']>) => void): void {
    try { if (this.logging.accessLogWriter) write(this.logging.accessLogWriter); }
    catch { /* bounded logging admission must never affect traffic */ }
  }
}

export function hasRequestLogCollector(hooks: PluginHooks): boolean {
  try { return hooks.onRequestLog.call() === true; }
  catch { return false; }
}

export function createRequestLog(
  hooks: PluginHooks | undefined, globalHooks: PluginHooks, request: Request, routePath: string, transportType: RequestLogContext['transportType'],
  accessId: string, logging: RequestLoggerDependencies | undefined,
  options?: { acceptsOperations: AcceptsOperations; webSocketMode?: RequestLogContext['webSocketMode']; maxBodyBytes?: number },
): RequestLogSession | undefined {
  if (!logging?.accessLogWriter) return;
  const identity = getTrustedDataIdentity(request);
  const trusted = identity?.requestId === accessId ? identity.requestLog : undefined;
  const binding = trusted && trusted.observationOwnerId === logging.ownerId ? { requestId: accessId, ...trusted } : undefined;
  if (!binding) return;
  if (routePath) {
    try { logging.accessLogWriter.patchMetadata({ ...binding, metadata: { routePath } }); }
    catch { /* route metadata never owns traffic */ }
  }
  const context = Object.freeze({
    method: request.method, path: new URL(request.url).pathname, transportType, webSocketMode: options?.webSocketMode,
  });
  let selectionFailed = false;
  for (const source of new Set([hooks, globalHooks])) {
    try {
      const observer = source?.onRequestLogApplication.call(context);
      if (observer) {
        const session = new RequestLogSession(observer, context, accessId, routePath, logging, options?.acceptsOperations, options?.maxBodyBytes, binding,
          attemptContext => source?.onRequestLogApplication.call(attemptContext));
        if (selectionFailed) session.close('lost', { observationCause: 'selection-error' });
        return session;
      }
    } catch { selectionFailed = true; }
  }
  const session = new RequestLogSession({ observe() {}, prepareWebSocket() { return undefined; } }, context, accessId, routePath, logging, undefined, undefined, binding);
  if (selectionFailed) session.close('lost', { observationCause: 'selection-error' });
  return session;
}

/** The response consumer drives the wire. Every view uses an optional lease. */
export function observeRequestLogHttp(
  response: Response, session: Pick<RequestLogSession, 'observe' | 'markBoundary' | 'close'>, accessId: string, signal: AbortSignal, maxBytes: number, options: RequestLogHttpObservationOptions,
): Response {
  const contentType = response.headers.get('content-type') ?? '';
  const contentEncoding = response.headers.get('content-encoding') ?? '';
  const existing = response.body && bodyObservationSourceFor(response.body);
  const source = existing || createBodySource(response.body, maxBytes, contentEncoding, undefined, {
    requestId: accessId, attemptId: accessId, direction: 'response', stage: 'client-response', version: 0, contentType, contentEncoding,
  });
  let wireFailed = false;
  let wireError: unknown;
  void source.completion.then(() => session.markBoundary(), error => { wireFailed = true; wireError = error; });
  const wire = existing ? response.body : source.take();
  const controller = new AbortController();
  const allocation = new BodyBufferLease(true);
  const streaming = /^text\/event-stream(?:\s*;|$)/i.test(contentType.trim());
  const identity = (coding: string) => !coding.trim() || coding.trim().toLowerCase() === 'identity';
  const frameOffsets = streaming && options.responseOrigin === 'upstream'
    && identity(contentEncoding) && identity(source.coding) && identity(source.identity.contentEncoding)
    ? new WeakMap<BodyEvent, number>() : undefined;
  const observationSignal = controller.signal;
  let deadline: Timer | undefined;
  let settled = false;
  const raw = source.handle({ ...source.identity, direction: 'response', stage: options.stage ?? 'client-response', contentType, contentEncoding }, streaming);
  const optional = (consumer?: BodyConsumer, viewSignal = observationSignal): BodyConsumer => ({
    ...consumer, id: consumer?.id ?? 'request-log-application', mandatory: false,
    signal: consumer?.signal ? AbortSignal.any([viewSignal, consumer.signal]) : viewSignal,
  });
  const finite = async <T>(read: () => Promise<T>): Promise<T> => {
    observationSignal.throwIfAborted();
    const release = source.retain(maxBytes, () => controller.abort());
    try {
      await source.completion;
      observationSignal.throwIfAborted();
      return await read();
    } finally { release(); }
  };
  const copyBytes = async (read: () => Promise<Uint8Array>) => {
    const bytes = await read();
    observationSignal.throwIfAborted();
    if (bytes.byteLength > maxBytes) throw new BodyProcessingError(413, 'body_log_too_large');
    allocation.add(bytes.byteLength);
    return new Uint8Array(bytes);
  };
  const body: BodyHandle = Object.freeze({
    ...raw,
    bytes: (consumer?: BodyConsumer) => finite(() => copyBytes(() => raw.bytes(optional(consumer)))),
    decoded: (consumer?: BodyConsumer) => finite(() => copyBytes(() => raw.decoded(optional(consumer)))),
    json: (consumer?: BodyConsumer, emptyObject?: boolean) => finite(() => raw.json(optional(consumer), emptyObject)),
    events: (consumer?: BodyConsumer) => {
      observationSignal.throwIfAborted();
      const offsets = frameOffsets;
      const events = raw.events(optional(consumer, observationSignal));
      return (async function* () {
        try {
          for await (const event of events) {
            const offset = offsets && bodyEventByteOffset(event);
            if (offsets && offset !== undefined) offsets.set(event, offset);
            session.markBoundary(event.observedAtMonotonicMs === undefined ? Date.now()
              : Date.now() - Math.max(0, performance.now() - event.observedAtMonotonicMs));
            yield event;
          }
        } catch (error) {
          // A draining SSE lease rethrows the wire error only after its bounded backlog is empty.
          if (!streaming || !signal.aborted || observationSignal.aborted || consumer?.signal?.aborted
            || !wireFailed || error !== wireError) throw error;
        }
      })();
    },
  });
  if (frameOffsets) httpFrameByteOffsets.set(body, frameOffsets);
  const stop = (observation: 'complete' | 'lost' = 'complete') => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    signal.removeEventListener('abort', startFinishDeadline);
    signal.removeEventListener('abort', onAbort);
    observationSignal.removeEventListener('abort', onAbort);
    controller.abort();
    allocation.dispose();
    session.close(observation, { executionCause: options.executionCause?.(), finalUpstreamResponse: options.finalUpstreamResponse });
    if (!existing) source.dispose();
  };
  // Bound cleanup without cancelling delivery of SSE frames already read from the wire.
  function startFinishDeadline(): void {
    if (settled || deadline) return;
    deadline = setTimeout(() => stop('lost'), FINISH_DEADLINE_MS);
    deadline.unref();
  }
  options.finishLease?.(startFinishDeadline);
  function onAbort(): void { stop('lost'); }
  if (signal.aborted) onAbort();
  else if (streaming) signal.addEventListener('abort', startFinishDeadline, { once: true });
  else signal.addEventListener('abort', onAbort, { once: true });
  // A retained-byte overrun still ends the observation.
  if (!settled) observationSignal.addEventListener('abort', onAbort, { once: true });
  let observing: Promise<void>;
  try {
    observing = Promise.resolve(session.observe({ kind: 'http', responseOrigin: options.responseOrigin, status: response.status,
      contentType, body, signal: observationSignal, outboundRequestJson: options.outboundRequestJson },
      () => !observationSignal.aborted));
  } catch (error) { observing = Promise.reject(error); }
  const finished = observing.catch(() => { stop('lost'); }).finally(() => {
    observationSignal.removeEventListener('abort', onAbort);
    stop();
  });
  // A streaming response can stay open indefinitely; track only its final drain.
  const trackFinish = () => {
    if (settled) return;
    // The wire is already complete: a later client disconnect must not discard the buffered observation.
    signal.removeEventListener('abort', onAbort);
    startFinishDeadline();
    trackBodyLogTask(Promise.race([finished, new Promise<void>(resolve => observationSignal.addEventListener('abort', () => resolve(), { once: true }))]));
  };
  void source.completion.then(trackFinish, streaming ? trackFinish : onAbort);
  return existing ? response : new Response(wire, { status: response.status, statusText: response.statusText, headers: response.headers });
}
