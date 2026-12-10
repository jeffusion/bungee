import type { BodyConsumer, BodyEvent, BodyHandle, BodyViewIdentity } from './body-contracts';
import type { WebSocketMessageView } from './websocket-contracts';
import type { TransportType } from '../logger/transport-outcome';

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type RequestLogScope = 'request' | 'connection';

export type LogExecutionCause =
  | { readonly kind: 'cancelled'; readonly source: 'caller' | 'gateway' | 'unknown'; readonly code?: string }
  | { readonly kind: 'timeout' | 'rejected' | 'transport_error'; readonly code: string }
  | { readonly kind: 'interrupted'; readonly code?: string };

export type RequestResult =
  | { readonly state: 'running' }
  | { readonly state: 'unconfirmed'; readonly reason: string }
  | { readonly state: 'succeeded' | 'failed' | 'cancelled' | 'incomplete'; readonly basis: 'http' | 'protocol' | 'gateway' | 'transport'; readonly code?: string };

export type ContentPart =
  | { readonly type: 'text'; readonly group?: string; readonly text: string }
  | { readonly type: 'json'; readonly group?: string; readonly value: JsonValue; readonly nativeType?: string }
  | { readonly type: 'blob'; readonly group?: string; readonly ref: string; readonly mediaType: string };

export type ContentAvailability =
  | { readonly state: 'pending' | 'empty' }
  | { readonly state: 'available'; readonly ref: string }
  | { readonly state: 'unavailable'; readonly reason: string };

export interface ContentView {
  readonly capture: { readonly state: 'pending' | 'available' | 'empty' } | { readonly state: 'unavailable'; readonly reason: string };
  readonly projection: 'complete' | 'partial';
  /** Canonical ContentPart storage and native evidence are independently available. */
  readonly contentRef: ContentAvailability;
  readonly nativeRef: ContentAvailability;
}

/** Ordered contributions; replace targets only the same group (including the unnamed group).
 * A final text snapshot replaces its group's deltas rather than appending them again. */
export interface RequestLogContentContribution {
  readonly mode: 'append' | 'replace';
  readonly part: ContentPart;
}

export type RequestLogContentDirection = 'input' | 'output';
export type RequestLogProjection = ContentView['projection'];

export interface RequestLogContentSink {
  /** Synchronously copy into the host's bounded spool; capture disabled/closed drops content only.
   * Contributions use the same redaction, byte limits and retention as native evidence. */
  project(direction: RequestLogContentDirection, contributions: readonly RequestLogContentContribution[], projection: RequestLogProjection): void;
}

/** Actual ingress facts only. WS accepted send is neither completed delivery nor client read. */
export type RequestLogTransportFacts =
  | {
    readonly transportType: 'http';
    readonly httpStatus: number | null;
    readonly outcome: 'pending' | 'completed' | 'failed' | 'cancelled' | 'unknown';
    readonly observedAt: number;
    readonly code?: string;
  }
  | {
    readonly transportType: 'websocket';
    readonly httpStatus: null;
    readonly delivery?: 'pending' | 'accepted' | 'failed' | 'cancelled';
    readonly deliveredThrough?: number;
    readonly observedAt: number;
    readonly code?: string;
    readonly closeCode?: number;
    /** Present only when the client side closed the connection before the server did. */
    readonly closedBy?: 'client';
  };

/** HTTP requestId equals accessId. WS protocol identity arrives through semantic facts.
 * ownerId is the public ingress process UUID + boot_nonce for either transport;
 * never a PID, master generation or configuration revision. No producer supplies result. */
export interface LogRequestInit {
  readonly scope: RequestLogScope;
  readonly requestId: string;
  readonly accessId: string;
  readonly ownerId: string;
  readonly transportType: TransportType;
  readonly startedAt: number;
  readonly method: string;
  readonly path: string;
  readonly query?: string;
  readonly routePath?: string;
  readonly connectionId?: string;
  readonly input: ContentView;
  readonly output: ContentView;
}

export interface LogRequestMetadata {
  readonly routePath?: string;
  readonly upstream?: string;
  readonly transformer?: string;
  readonly transformedPath?: string;
  readonly authSuccess?: boolean;
  readonly authLevel?: string;
  readonly errorMessage?: string;
  readonly reqHeaderId?: string;
  readonly respHeaderId?: string;
  readonly originalReqHeaderId?: string;
  readonly processingSteps?: readonly {
    readonly step: string;
    readonly detail?: JsonValue;
    readonly timestamp: number;
    readonly duration?: number;
  }[];
}

export interface RequestLogRecord extends LogRequestInit, LogRequestMetadata {
  /** Actual semantic observation worker UUID + boot_nonce, independently bound from ingress. */
  readonly observationOwnerId?: string;
  readonly protocol?: string;
  readonly operation?: string;
  readonly settledAt?: number;
  readonly observationEndedAt?: number;
  readonly observation: 'active' | 'complete' | 'lost';
  readonly requireTerminal: boolean;
  readonly result: RequestResult;
  readonly transport: RequestLogTransportFacts;
}

/** Attempts are diagnostics linked to a main request, never additional main records. */
export interface RequestLogAttemptIdentity {
  readonly requestId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
}

/** Ingress binds the actually selected worker once; business retries do not change this binding. */
export interface LogObservationBinding {
  readonly requestId: string;
  readonly ownerId: string;
  readonly observationOwnerId: string;
}

/** Only the actual observation owner submits existing diagnostic fields, merged fieldwise
 * and idempotently; this cannot modify init identity, result or content. */
export interface LogMetadataPatch extends LogObservationBinding {
  readonly metadata: LogRequestMetadata;
}

export interface LogSemanticClaim {
  readonly protocol: string;
  readonly operation: string;
  readonly requireTerminal: boolean;
}

export interface LogTerminalCandidate {
  readonly state: 'succeeded' | 'failed' | 'cancelled' | 'incomplete';
  readonly basis: 'protocol' | 'gateway';
  readonly code?: string;
  /** Host-captured original message boundary time, not enqueue or persistence time. */
  readonly observedAt: number;
}

/** closed is self-contained, so it can precede claim/init in cross-process delivery.
 * Complete without claim explicitly means not-applicable; missing claim alone proves nothing. */
export type LogSemanticFact = LogObservationBinding & { readonly revision: number } & (
  | { readonly kind: 'claim'; readonly claim: LogSemanticClaim }
  | {
    readonly kind: 'closed';
    readonly claim?: LogSemanticClaim;
    readonly observation: 'complete' | 'lost';
    readonly observationEndedAt: number;
    readonly candidate?: LogTerminalCandidate;
    readonly requiredOutputSequence?: number;
    /** Complete terminal frame end offset in the final identity HTTP body. */
    readonly requiredHttpBodyBytes?: number;
    readonly executionCause?: LogExecutionCause;
    readonly finalUpstreamResponse?: { readonly attemptId: string; readonly httpStatus: number };
  }
);
export type LogSemanticClosed = Extract<LogSemanticFact, { readonly kind: 'closed' }>;

/** Content writers update only supplied fields in this direction, never replay a record/result.
 * Native and canonical completion can arrive independently. Duplicate completion is a no-op;
 * late pending updates cannot replace a closed availability. Invalid input is rejected, not coerced.
 * Storage/admission failure is best-effort logging failure and must not block proxy traffic. */
export interface LogContentPatch {
  readonly requestId: string;
  readonly direction: RequestLogContentDirection;
  readonly content: Partial<ContentView>;
}

/** Only the actual ingress owner supplies transport facts, never a logical result. */
export interface LogTransportPatch {
  readonly revision: number;
  readonly requestId: string;
  readonly ownerId: string;
  readonly transport: RequestLogTransportFacts;
  /** Final HTTP body bytes committed by ingress; never part of public transport. */
  readonly committedBodyBytes?: number;
}

/** Host proof of process exit/replacement or a drained, closed observation stream only.
 * Master takeover, temporary disconnect or failure to contact an owner is not such proof. */
export interface ConfirmedLogOwnerEnd {
  readonly ownerId: string;
  readonly endedAt: number;
  readonly reason: 'process_exit' | 'process_replaced' | 'observation_ended';
}

/** Mutators only bounded-enqueue; proxy traffic never awaits SQLite. The writer merges facts
 * and projects the sole result in one SQLite immediate transaction, checking persisted owner-end
 * fences even for late facts. Persist facts arriving before init; count only complete init records.
 * Closed/terminal facts cannot be replaced by pending facts or stale snapshots. Project only after
 * the transport/semantic barrier; persist a bounded deadline when the other side is missing, then
 * reproject on newer owner revisions. Flush control facts promptly, not on the five-second batch timer.
 * Reopening restores pending deadlines; never infer death by scanning all running records. */
export interface RequestLogFactWriter {
  beginRequest(init: LogRequestInit): void;
  bindObservation(binding: LogObservationBinding): void;
  writeSemantic(fact: LogSemanticFact): void;
  patchTransport(patch: LogTransportPatch): void;
  patchContent(patch: LogContentPatch): void;
  patchMetadata(patch: LogMetadataPatch): void;
  endOwner(fact: ConfirmedLogOwnerEnd): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface RequestLogContext {
  readonly transportType: TransportType;
  readonly method: string;
  readonly path: string;
  readonly webSocketMode?: 'responses';
}

export interface RequestLogBodyContext extends RequestLogContext {
  readonly stage: Exclude<BodyViewIdentity['stage'], 'upstream-response'>;
  readonly contentType: string;
}

/** Native evidence is explicit JSON, not an untyped canonical projection. */
export interface RequestLogBodyValue {
  readonly native: JsonValue;
}

/** Project through the bounded capture sink; return native evidence, or skip this representation. */
export type RequestLogBodyParser = (body: BodyHandle, consumer: BodyConsumer, content: RequestLogContentSink) => RequestLogBodyValue | undefined | Promise<RequestLogBodyValue | undefined>;

export interface RequestLogStreamBody extends RequestLogContentSink {
  /** Reject native storage only; continue consuming and projecting canonical content. */
  discardNative(): void;
  /** UTF-8 bytes granted/reserved from the existing logger budget, not a new setting.
   * Projection exhaustion must not discard native JSON saved through the streaming tokenizer.
   * The content API may expose that native reference as typed JSON without a second projection. */
  readonly projectionByteLimit: number;
  /** Incrementally decoded UTF-8 text from the shared body source. */
  textChunks(): AsyncIterable<string>;
  events(): AsyncIterable<BodyEvent>;
}

/** Native evidence: yield one serialized JSON value, or text fragments with format='text'.
 * Canonical parts go through body.project, never mixed into the native byte stream. */
export interface RequestLogBodyStreamParser {
  readonly format?: 'text';
  readonly stream: (body: RequestLogStreamBody) => AsyncIterable<string>;
}

export type RequestLogBodyHandler = RequestLogBodyParser | RequestLogBodyStreamParser;

export type RequestLogEvent =
  | { readonly kind: 'http'; readonly responseOrigin: 'upstream' | 'gateway'; readonly status: number; readonly contentType: string; readonly body: BodyHandle; readonly signal: AbortSignal;
      /** Final outbound JSON when already parsed by the request path. */
      readonly outboundRequestJson?: unknown }
  | RequestLogWebSocketEvent;

export interface RequestLogWebSocketEvent {
  readonly messageSequence?: number;
  readonly kind: 'websocket';
  readonly direction: 'client' | 'upstream';
  readonly message: WebSocketMessageView;
  /** Payload-free host token for the client frame's local dispatch. */
  readonly requestToken?: object;
  /** Wall-clock time at the client-side message boundary. */
  readonly timestamp: number;
  readonly relatedOperationId?: string;
  /** A final rejection sent by the hosted handler. Forwarded error events may be intermediate. */
  readonly hostedErrorOutcome?: 'failed' | 'cancelled';
  /** The hosted handler finished sending messages for this client request. */
  readonly settled?: true;
  /** JSON inspection is unavailable for this frame because it exceeded the observation budget. */
  readonly oversized?: true;
}

export interface RequestLogWebSocketBody extends RequestLogContentSink {
  /** Reject native storage without reading the optional frame; preserve its size/capacity failure reason. */
  discardNative(direction: RequestLogContentDirection, message?: WebSocketMessageView): void;
  /** start already includes the first input message; append subsequent input/output native messages in delivery order. */
  append(direction: RequestLogContentDirection, message: WebSocketMessageView): void;
  /** Discard the request when several candidates could have started the operation. */
  discardRequest(): void;
  /** Discard the response when its full membership cannot be established. */
  discardResponse(reason?: 'size_limit'): void;
  /** Release a candidate that cannot be attributed to an operation. */
  discard(): void;
}

export interface RequestLogWebSocketBodies {
  start(request: WebSocketMessageView): RequestLogWebSocketBody | undefined;
}

export interface RequestLogRecords {
  /** HTTP claims the existing access main record; WS creates an identified operation.
   * Resolves with its stable requestId after admission, or undefined when skipped. */
  start(fields: {
    readonly protocol: string;
    readonly operation: string;
    /** Protocol claim requires an explicit terminal; EOF without one is unconfirmed. */
    readonly requireTerminal: boolean;
    readonly body?: RequestLogWebSocketBody;
    /** For a WebSocket request confirmed by a later frame, the timestamp of its first client frame. */
    readonly startedAt?: number;
    /** Host token from the first client frame; never retain its payload for delayed identification. */
    readonly requestToken?: object;
  }): Promise<string | undefined>;
  /** Report a protocol terminal candidate, not a durable result. The host owns settlement:
   * drain bounded admitted deliveries and honor hosted rejection/transport failure first.
   * Missing terminal or observation loss is unconfirmed, never protocol incomplete.
   * Omit the candidate when observation ended without a confirmed terminal. */
  finish(id: string, result?: {
    readonly state: 'succeeded' | 'failed' | 'incomplete' | 'cancelled';
    readonly code?: string;
  }, frame?: BodyEvent): void;
}

export interface RequestLogObserver {
  /** Hosted WS only: synchronously and idempotently abandon this operation's undelivered
   * prepared work and body capture, without changing other operations or protocol selection.
   * Missing capability or a thrown error requires the host to stop conservatively. */
  abandonWebSocketOperation?(operationId: string): undefined;
  /** Fast, synchronous admission for the log queue. Return false only for messages the observer can ignore. */
  shouldObserveWebSocket?(direction: 'client' | 'upstream', message: WebSocketMessageView): boolean;
  /** Correlate ordered messages synchronously. Return lifecycle work that retains only bounded metadata. */
  prepareWebSocket?(event: RequestLogWebSocketEvent, bodies?: RequestLogWebSocketBodies):
    ((records: RequestLogRecords) => void | Promise<void>) | undefined;
  observe(event: RequestLogEvent, records: RequestLogRecords): void | Promise<void>;
}
