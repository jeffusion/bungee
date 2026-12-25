/// <reference path="./vendor.d.ts" />
import WebSocket from '@bungee/ws-client';
import { DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, MAX_WEBSOCKET_MAX_MESSAGE_BYTES } from '@jeffusion/bungee-types';
import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import type { RawResponseCompletion } from '../plugin-control/contracts';
import type { WebSocketMessageView, WebSocketSessionMetrics } from '../gateway/websocket-contracts';
import type { LogExecutionCause, RequestLogTransportFacts } from '../gateway/request-log-contracts';
import { downstreamHeaders, isWebSocketUpgradeRequest, offeredProtocols, upstreamHeaders, validateWebSocketRequest } from './headers';
import { createWebSocketMessageView } from './message';
import { DataAdmissionError } from '../data-admission/errors';

export const WEBSOCKET_BRIDGE_DEFAULTS = Object.freeze({
  maxMessageBytes: DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES,
  maxConnections: null as number | null,
  maxHandshakes: null as number | null,
  handshakeTimeoutMs: 10_000,
  maxBufferedBytes: 2 * DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES + 64 * 1024,
  maxTotalBufferedBytes: 64 * 1024 * 1024,
  maxEarlyMessages: 16,
  maxFragments: 1024,
  maxRejectedBodyBytes: 64 * 1024,
  closeTimeoutMs: 1000,
  keepaliveIntervalMs: 30_000 as number | null,
});

type Limits = { [K in keyof typeof WEBSOCKET_BRIDGE_DEFAULTS]: K extends 'maxConnections' | 'maxHandshakes' | 'keepaliveIntervalMs' ? number | null : number };
export type WebSocketBridgeOptions = Partial<Limits> & {
  /** Ingress reads the active admission policy for each new client connection. */
  readonly connectionLimit?: () => number | null;
  /** Captured synchronously with worker selection, then fixed for the session. */
  readonly messageLimit?: () => number;
  /** Publish a fresh native handler before accepting connections with changed limits. */
  readonly onNativeLimitsChanged?: () => void;
};

/** Opaque token prevents callbacks from taking ownership of another bridge's session. */
export interface WebSocketBridgeData { readonly connection: object }

interface WebSocketUpgradeServer {
  upgrade(request: Request, options: { data: WebSocketBridgeData; headers?: HeadersInit }): boolean;
}

export interface WebSocketUpgradeOptions {
  readonly url: URL | string;
  readonly headers: Headers;
  /** Client cancellation is observed until the handshake finishes. */
  readonly signal?: AbortSignal;
  /** Ingress admission retirement ends pending handshakes and established connections. */
  readonly retirementSignal?: AbortSignal;
  readonly onOpen?: () => unknown;
  readonly onExecution?: () => unknown;
  readonly onExecutionCause?: (cause: LogExecutionCause) => unknown;
  readonly onUpstreamResponse?: (httpStatus: number) => unknown;
  readonly onMessage?: (direction: 'client' | 'upstream', message: WebSocketMessageView, messageSequence: number) => unknown;
  readonly onDownstreamMessage?: (message: WebSocketMessageView, messageSequence: number) => unknown;
  readonly onTransfer?: (txBytes: number, rxBytes: number) => void;
  readonly onDownstreamTransport?: (facts: Extract<RequestLogTransportFacts, { transportType: 'websocket' }>) => unknown;
  readonly onDispatch?: (message: WebSocketMessageView, outcome: 'dispatching' | 'queued' | 'dropped' | 'failed') => unknown;
  /** Runs once after both native close callbacks, for committed sessions only. */
  readonly onClose?: (code: number, reason: string, metrics: WebSocketSessionMetrics) => unknown;
}

/** Application-owned messages, independent of the HTTP handshake lifetime. */
export interface ManagedWebSocketSession {
  readonly signal: AbortSignal;
  /** Resolves after native drain when Bun has queued the frame. Never resends it. */
  send(message: string, onSent?: (messageSequence: number) => void): Promise<void>;
  close(code: number, reason: string): void;
}

export interface ManagedWebSocketSessionOptions {
  readonly headers?: Headers;
  /** Handshake cancellation only; the session owns its established lifetime. */
  readonly signal?: AbortSignal;
  readonly onOpen?: (session: ManagedWebSocketSession) => void | Promise<void>;
  /** Invoked synchronously; returned jobs retain admission until they settle. */
  readonly onMessage: (session: ManagedWebSocketSession, message: WebSocketMessageView, messageSequence: number) => void | Promise<void>;
  readonly onClose?: (code: number, reason: string, metrics: WebSocketSessionMetrics) => unknown;
}

export interface WebSocketResponsesRequestOptions {
  readonly onTransfer?: (txBytes: number, rxBytes: number) => void;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly onExecution?: () => void;
  readonly onDispatch?: () => void;
  readonly onMessage?: (direction: 'client' | 'upstream', message: WebSocketMessageView, protocolOutcome?: RawResponseCompletion['status'], protocolCode?: string) => void;
  readonly onHandshakeRejected?: (status: number) => void;
  /** Receives the control-frame sender while a generation is running, and undefined once it ends. */
  readonly onControl?: (send: ((payload: Record<string, unknown>) => boolean) | undefined) => void;
  /** A control acknowledgement that arrives after the turn's terminal event. */
  readonly onLateControl?: (event: Record<string, unknown>) => void;
}

export interface WebSocketBridgeStats {
  readonly accepting: boolean;
  readonly connections: number;
  readonly handshakes: number;
  readonly bufferedBytes: number;
  readonly processBufferedBytes: number;
  readonly downstreamBackpressureEvents: number;
  readonly downstreamDrainEvents: number;
}

// Shared across bridge instances in one process. This accounts for bridge-held
// early messages and sampled native send queues; parser/TLS/kernel memory is
// subject to message size, public admission and OS resources, not this counter.
interface TransportSession {
  readonly token: object;
  readonly bufferedBytes: number;
  readonly processLimit: number;
  readonly maxMessageBytes: number;
  refreshBuffered(): void;
  cancelHandshake(status: number, reason: string, cause?: LogExecutionCause): void;
  downstreamOpen(socket: Bun.ServerWebSocket<WebSocketBridgeData>): void;
  fromClient(message: Message): void;
  downstreamDrain(): void;
  downstreamClose(code: number, reason: string): void;
  close(code: number, reason: string): void;
  terminate(): void;
}
const PROCESS_SESSIONS = new Set<TransportSession>();
let processBufferedBytes = 0;

function observe(callback: (() => unknown) | undefined): void {
  if (!callback) return;
  try { void Promise.resolve(callback()).catch(() => undefined); } catch { /* observers never own transport */ }
}

function wireCloseCode(code: number): number {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))
    || (code >= 3000 && code <= 4999) ? code : 1011;
}

function closeReason(reason: string): string {
  if (Buffer.byteLength(reason) <= 123) return reason;
  // A close reason is UTF-8, and the wire limit is bytes rather than characters.
  let result = '';
  for (const character of reason) {
    if (Buffer.byteLength(result) + Buffer.byteLength(character) > 123) break;
    result += character;
  }
  return result;
}

/** A full input and output may overlap while the generation job remains active. */
export function webSocketMessageLimits(maxMessageBytes = DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES) {
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1 || maxMessageBytes > MAX_WEBSOCKET_MAX_MESSAGE_BYTES) {
    throw new TypeError('Invalid WebSocket message limit');
  }
  const maxBufferedBytes = Math.max(8 * 1024 * 1024, 2 * maxMessageBytes + 64 * 1024);
  return { maxMessageBytes, maxBufferedBytes, maxTotalBufferedBytes: Math.max(64 * 1024 * 1024, maxBufferedBytes) };
}

function transportDiagnostic(event: 'websocket_message_too_large' | 'websocket_abnormal_close', direction: string,
  limitBytes: number, messageBytes: number | null = null): void {
  const role = process.env.BUNGEE_ROLE;
  try {
    process.stderr.write(`${JSON.stringify({ event, level: 'warn', timestamp: new Date().toISOString(),
      role: role === 'ingress' || role === 'worker' ? role : 'standalone', pid: process.pid,
      direction, limitBytes, messageBytes, ...(event === 'websocket_abnormal_close' ? { closeCode: 1006 } : {}) })}\n`);
  } catch { /* Diagnostics never own transport. */ }
}

export interface UpstreamCloseInfo {
  readonly code: number;
  readonly reason: string;
}
const UPSTREAM_RESPONSES_CLOSED = 'Upstream Responses connection closed';
const UPSTREAM_RESPONSES_KEEPALIVE_TIMEOUT = 'Upstream Responses keepalive timed out';
const UPSTREAM_RESPONSES_INVALID_TAIL = 'Responses event after terminal';

function responsesDiagnostic(event: 'websocket_responses_upstream_closed' | 'websocket_responses_post_terminal_event',
  fields: { closeCode: number; stage: 'handshake' | 'active_stream' | 'idle' } | { eventType: string; ignored: boolean }): void {
  const role = process.env.BUNGEE_ROLE;
  try {
    process.stderr.write(`${JSON.stringify({ event, level: 'warn', timestamp: new Date().toISOString(),
      role: role === 'ingress' || role === 'worker' ? role : 'standalone', pid: process.pid, ...fields })}\n`);
  } catch { /* Diagnostics never own transport. */ }
}

function resolveLimits(options: WebSocketBridgeOptions): Limits {
  const { connectionLimit: _connectionLimit, messageLimit: _messageLimit, onNativeLimitsChanged: _onNativeLimitsChanged, ...overrides } = options;
  const limits = { ...WEBSOCKET_BRIDGE_DEFAULTS, ...overrides } as Limits;
  for (const [name, value] of Object.entries(limits)) {
    if (value === null && (name === 'maxConnections' || name === 'maxHandshakes' || name === 'keepaliveIntervalMs')) continue;
    if (!Number.isSafeInteger(value) || value === null || value <= 0
      || value > (name === 'maxBufferedBytes' || name === 'maxTotalBufferedBytes' ? Number.MAX_SAFE_INTEGER : 0x7fffffff)) {
      throw new TypeError(`Invalid WebSocket bridge limit: ${name}`);
    }
  }
  if (limits.maxBufferedBytes < limits.maxMessageBytes + 14
    || limits.maxTotalBufferedBytes < limits.maxBufferedBytes) {
    throw new TypeError('WebSocket buffer budgets must accommodate one maximum-sized message and framing');
  }
  return Object.freeze(limits);
}

/** Both transparent and Responses sessions use the real ws parser and TLS checks. */
function createUpstream(url: URL, headers: Headers, protocols: readonly string[], limits: Readonly<Limits>): WebSocket {
  // The alias avoids Bun's bare-ws shim, which ignores parser limits and headers.
  return new WebSocket(url, [], {
    headers: upstreamHeaders(headers, protocols), followRedirects: false,
    rejectUnauthorized: true, perMessageDeflate: false,
    maxPayload: limits.maxMessageBytes, maxFragments: limits.maxFragments,
    maxBufferedChunks: limits.maxFragments, handshakeTimeout: limits.handshakeTimeoutMs,
  });
}

function validateUpstreamHandshake(response: IncomingMessage, protocols: readonly string[]): boolean {
  const connection = response.headers.connection;
  const protocol = response.headers['sec-websocket-protocol'];
  if (typeof connection !== 'string' || !connection.split(',').some((token) => token.trim().toLowerCase() === 'upgrade')
    || (protocol !== undefined && (typeof protocol !== 'string' || !protocols.includes(protocol)))) return false;
  // ws validates Upgrade, fresh-key Accept and extensions; a selected protocol
  // is optional because the offer is sent in the header rather than constructor.
  delete response.headers['sec-websocket-protocol'];
  return true;
}

export class WebSocketBridge {
  readonly limits: Readonly<Limits>;
  readonly websocket: Bun.WebSocketHandler<WebSocketBridgeData>;
  private nativeMessageBytes: number;
  private processBufferBudget: number;
  readonly #sessions = new Map<object, TransportSession>();
  readonly #waiters = new Set<() => void>();
  #accepting = true;
  #handshakes = 0;
  #stopPromise: Promise<void> | undefined;
  #backpressureEvents = 0;
  #drainEvents = 0;

  constructor(private readonly options: WebSocketBridgeOptions = {}) {
    this.limits = resolveLimits(options);
    const policy = options.messageLimit === undefined ? this.limits : webSocketMessageLimits(options.messageLimit());
    this.nativeMessageBytes = policy.maxMessageBytes;
    this.processBufferBudget = policy.maxTotalBufferedBytes;
    this.websocket = {
      data: {} as WebSocketBridgeData,
      perMessageDeflate: false,
      maxPayloadLength: this.nativeMessageBytes,
      backpressureLimit: Math.min(0xffffffff, policy.maxBufferedBytes),
      closeOnBackpressureLimit: false,
      // Sessions own their lifecycle; the HTTP timeout and AbortSignal do not.
      idleTimeout: 0,
      sendPings: true,
      open: (socket) => { this.#session(socket)?.downstreamOpen(socket); },
      message: (socket, message) => { this.#session(socket)?.fromClient(message); },
      drain: (socket) => {
        const session = this.#session(socket);
        if (session) { this.#drainEvents++; session.downstreamDrain(); }
      },
      close: (socket, code, reason) => { this.#session(socket)?.downstreamClose(code, reason); },
    };
  }

  /** @internal */ sessionLimits(): Readonly<Limits> {
    return this.options.messageLimit === undefined ? this.limits
      : resolveLimits({ ...this.limits, ...webSocketMessageLimits(this.options.messageLimit()) });
  }

  /** @internal Old sessions keep their budget while new handshakes adopt the published policy. */
  refreshMessagePolicy(maxMessageBytes = this.options.messageLimit?.()): void {
    if (maxMessageBytes === undefined) return;
    for (const session of this.#sessions.values()) maxMessageBytes = Math.max(maxMessageBytes, session.maxMessageBytes);
    const policy = webSocketMessageLimits(maxMessageBytes);
    if (this.nativeMessageBytes !== maxMessageBytes) {
      const previousPayload = this.websocket.maxPayloadLength;
      const previousBackpressure = this.websocket.backpressureLimit;
      this.websocket.maxPayloadLength = maxMessageBytes;
      this.websocket.backpressureLimit = Math.min(0xffffffff, policy.maxBufferedBytes);
      try { this.options.onNativeLimitsChanged?.(); }
      catch (error) {
        this.websocket.maxPayloadLength = previousPayload;
        this.websocket.backpressureLimit = previousBackpressure;
        throw error;
      }
      this.nativeMessageBytes = maxMessageBytes;
    }
    this.processBufferBudget = policy.maxTotalBufferedBytes;
  }

  /** @internal */ get processBufferLimit(): number { return this.processBufferBudget; }

  get stats(): WebSocketBridgeStats {
    let bufferedBytes = 0;
    for (const session of PROCESS_SESSIONS) session.refreshBuffered();
    for (const session of this.#sessions.values()) bufferedBytes += session.bufferedBytes;
    return Object.freeze({
      accepting: this.#accepting, connections: this.#sessions.size, handshakes: this.#handshakes,
      bufferedBytes, processBufferedBytes,
      downstreamBackpressureEvents: this.#backpressureEvents, downstreamDrainEvents: this.#drainEvents,
    });
  }

  #capacityRejection(operation: 'upgrade' | 'upgradeSession' | 'requestResponses'): Response | undefined {
    const connections = this.#sessions.size, handshakes = this.#handshakes;
    const maxConnections = this.options.connectionLimit ? this.options.connectionLimit() : this.limits.maxConnections;
    const { maxHandshakes } = this.limits;
    const exceeded = [];
    if (maxConnections !== null && connections >= maxConnections) exceeded.push('connections');
    if (maxHandshakes !== null && handshakes >= maxHandshakes) exceeded.push('handshakes');
    if (exceeded.length === 0) return;
    const role = process.env.BUNGEE_ROLE;
    try {
      // Worker production diagnostics use inherited stderr, not the application logger.
      process.stderr.write(`${JSON.stringify({
        event: 'websocket_capacity_exceeded', level: 'warn', timestamp: new Date().toISOString(),
        role: role === 'ingress' || role === 'worker' ? role : 'standalone', pid: process.pid,
        operation, exceeded, connections, maxConnections, handshakes, maxHandshakes,
      })}\n`);
    } catch { /* Diagnostics must not replace the admission refusal. */ }
    return new Response('WebSocket bridge capacity exceeded', { status: 503 });
  }

  /** Call only for upgrade candidates; ordinary HTTP returns undefined without taking ownership. */
  upgrade(request: Request, server: WebSocketUpgradeServer, options: WebSocketUpgradeOptions): Promise<Response | undefined> {
    if (!isWebSocketUpgradeRequest(request)) return Promise.resolve(undefined);
    const invalid = validateWebSocketRequest(request);
    if (invalid) return Promise.resolve(invalid);
    if (!this.#accepting) return Promise.resolve(new Response('WebSocket bridge is stopping', { status: 503 }));
    const capacityRejection = this.#capacityRejection('upgrade');
    if (capacityRejection) return Promise.resolve(capacityRejection);
    if (options.signal?.aborted) {
      const cause: LogExecutionCause = options.signal.reason instanceof DOMException && options.signal.reason.name === 'TimeoutError'
        ? { kind: 'timeout', code: 'websocket_handshake_timeout' }
        : { kind: 'cancelled', source: 'unknown', code: 'websocket_handshake_cancelled' };
      observe(options.onExecutionCause && (() => options.onExecutionCause!(cause)));
      return Promise.resolve(new Response('WebSocket handshake cancelled', { status: 499 }));
    }
    if (options.retirementSignal?.aborted) return Promise.resolve(new Response('Worker admission retired', { status: 503 }));
    let url: URL;
    try {
      url = new URL(options.url);
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('Invalid protocol');
      if (url.hash) throw new Error('WebSocket URL cannot contain a fragment');
    } catch { return Promise.resolve(new Response('Invalid WebSocket upstream URL', { status: 502 })); }
    this.refreshMessagePolicy();
    const session = new BridgeSession(this, request, server, options, url);
    this.#sessions.set(session.token, session);
    PROCESS_SESSIONS.add(session);
    this.#handshakes++;
    session.start();
    return session.response;
  }

  /** Uses the same native handler and admission budgets without an upstream socket. */
  upgradeSession(request: Request, server: WebSocketUpgradeServer, options: ManagedWebSocketSessionOptions): Promise<Response | undefined> {
    if (!isWebSocketUpgradeRequest(request)) return Promise.resolve(undefined);
    const invalid = validateWebSocketRequest(request);
    if (invalid) return Promise.resolve(invalid);
    if (!this.#accepting) return Promise.resolve(new Response('WebSocket bridge is stopping', { status: 503 }));
    const capacityRejection = this.#capacityRejection('upgradeSession');
    if (capacityRejection) return Promise.resolve(capacityRejection);
    if (options.signal?.aborted) return Promise.resolve(new Response('WebSocket handshake cancelled', { status: 499 }));
    const headers = new Headers(options.headers);
    const protocol = headers.get('sec-websocket-protocol');
    if (protocol !== null && !offeredProtocols(request).includes(protocol)) {
      return Promise.resolve(new Response('Invalid WebSocket selected protocol', { status: 502 }));
    }
    const denied: string[] = [];
    headers.forEach((_value, name) => {
      if (name.startsWith('sec-websocket-') && name !== 'sec-websocket-protocol') denied.push(name);
    });
    for (const name of denied) headers.delete(name);
    this.refreshMessagePolicy();
    const session = new ManagedSession(this, options);
    this.#sessions.set(session.token, session);
    PROCESS_SESSIONS.add(session);
    this.#handshakes++;
    // Bun 1.4.2 caches native offer headers while the fetch callback (including
    // its microtasks) is running. Commit in the next turn so deleting the offer
    // prevents Bun from silently selecting its first protocol or appending it.
    return new Promise((resolve) => { setTimeout(() => resolve(session.upgrade(request, server, headers)), 0); });
  }

  /** One native Responses generation, exposed to the normal HTTP body pipeline as SSE. */
  requestResponses(options: WebSocketResponsesRequestOptions): Promise<Response> {
    const session = this.openResponses(options);
    if (session instanceof Response) return Promise.resolve(session);
    session.start();
    return session.response;
  }

  /** @internal Core-owned lifetime; ordinary callers still get one-shot sessions. */
  openResponses(options: WebSocketResponsesRequestOptions, persistent = false, onUpstreamClose?: (info: UpstreamCloseInfo) => void): ResponsesSession | Response {
    if (!this.#accepting) return new Response('WebSocket bridge is stopping', { status: 503 });
    const capacityRejection = this.#capacityRejection('requestResponses');
    if (capacityRejection) return capacityRejection;
    if (options.signal.aborted) return new Response('WebSocket request cancelled', { status: 499 });
    let url: URL;
    let message: string;
    try {
      url = new URL(options.url);
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      if (!['ws:', 'wss:'].includes(url.protocol) || url.hash) throw new Error('Invalid URL');
      message = JSON.stringify({ ...options.body, type: 'response.create' });
    } catch { return new Response('Invalid WebSocket Responses request', { status: 502 }); }
    const messageBytes = Buffer.byteLength(message);
    const maxMessageBytes = this.sessionLimits().maxMessageBytes;
    if (messageBytes > maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'upstream-send', maxMessageBytes, messageBytes);
      return new Response('WebSocket Responses request too large', { status: 413 });
    }
    this.refreshMessagePolicy();
    const session = new ResponsesSession(this, options, url, message, persistent, onUpstreamClose);
    this.#sessions.set(session.token, session); PROCESS_SESSIONS.add(session); this.#handshakes++;
    return session;
  }

  stopAccepting(): void {
    if (!this.#accepting) return;
    this.#accepting = false;
    for (const session of this.#sessions.values()) session.cancelHandshake(503, 'WebSocket bridge is stopping',
      { kind: 'cancelled', source: 'gateway', code: 'websocket_bridge_stopping' });
  }

  /** 1012 close, bounded grace, then terminate, and require actual native close confirmation. */
  stop(): Promise<void> {
    return this.#stopPromise ??= this.#stop();
  }

  async #stop(): Promise<void> {
    this.stopAccepting();
    for (const session of this.#sessions.values()) session.close(1012, 'Service restarting');
    if (await this.#waitForClose(this.limits.closeTimeoutMs)) return;
    await this.forceStop();
  }

  async forceStop(): Promise<void> {
    this.stopAccepting();
    for (const session of this.#sessions.values()) session.terminate();
    if (!await this.#waitForClose(this.limits.closeTimeoutMs)) {
      throw new Error('WebSocket bridge stop unconfirmed: native socket close callback missing');
    }
  }

  get accepting(): boolean { return this.#accepting; }

  /** @internal */ endHandshake(): void { this.#handshakes--; }
  /** @internal */ backpressure(): void { this.#backpressureEvents++; }
  /** @internal */ confirmGone(session: TransportSession): void {
    if (!this.#sessions.delete(session.token)) return;
    PROCESS_SESSIONS.delete(session);
    this.refreshMessagePolicy();
    if (this.#sessions.size === 0) { for (const resolve of this.#waiters) resolve(); this.#waiters.clear(); }
  }

  #session(socket: Bun.ServerWebSocket<WebSocketBridgeData>): TransportSession | undefined {
    return this.#sessions.get(socket.data?.connection);
  }

  #waitForClose(timeoutMs: number): Promise<boolean> {
    if (this.#sessions.size === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (): void => { clearTimeout(timer); this.#waiters.delete(finish); resolve(true); };
      const timer = setTimeout(() => { this.#waiters.delete(finish); resolve(false); }, timeoutMs);
      timer.unref?.();
      this.#waiters.add(finish);
    });
  }
}

type Message = string | Buffer;

/** Distinguishes an observed peer close from a local send or transport failure. */
export const MANAGED_WEBSOCKET_PEER_CLOSED = new Error('WebSocket session closed');

/** Core-private capability. Neither references nor handshake profiles cross the plugin SDK. */
export interface NativeResponsesTurn {
  readonly connection: NativeResponsesConnection;
  readonly turnId: string;
  readonly sourceModel: string;
  readonly previousId?: string;
  readonly reference?: object;
  readonly inboundHeaders: Headers;
}

export class NativeResponsesConnection {
  #session: ResponsesSession | undefined;
  readonly #closingSessions = new Set<ResponsesSession>();
  readonly #resettingSessions = new Set<ResponsesSession>();
  #upstreamInvalidated = false;
  #profile: string | undefined;
  #references = new Map<string, { token: object; model: string; session: ResponsesSession }>();
  #turn: string | undefined;
  #disposed = false;
  #sourceModel: string | undefined;
  #unchanged = true;
  #hostCompleted = false;

  constructor(private readonly bridge: WebSocketBridge, private readonly onUpstreamClose?: (info?: UpstreamCloseInfo) => void) {}

  /** A missing close info blocks new turns pending native confirmation. */
  pollUpstreamClose(): boolean {
    if (this.#disposed || this.#turn !== undefined || !this.#references.size || !this.#session?.upstreamClosing) return false;
    this.#detachClosingSession(this.#session);
    return true;
  }

  #detachClosingSession(session: ResponsesSession): void {
    this.#upstreamInvalidated = true;
    this.#references.clear(); this.#profile = undefined;
    this.#session = undefined;
    this.#closingSessions.add(session);
    observe(() => this.onUpstreamClose?.(session.upstreamClose));
    void session.awaitUpstreamClose().finally(() => this.#closingSessions.delete(session));
  }

  #handleSessionUpstreamClose(session: ResponsesSession, info: UpstreamCloseInfo): void {
    if (this.#disposed) return;
    if (this.#closingSessions.has(session)) {
      observe(() => this.onUpstreamClose?.(info));
      return;
    }
    if (this.#session !== session || this.#turn !== undefined) return;
    const hadReferences = this.#references.size > 0;
    this.#references.clear(); this.#profile = undefined; this.#session = undefined;
    // Locally detected invalidation may notify before native close confirmation.
    this.#closingSessions.add(session);
    void session.awaitUpstreamClose().finally(() => this.#closingSessions.delete(session));
    if (hadReferences) {
      this.#upstreamInvalidated = true;
      observe(() => this.onUpstreamClose?.(info));
    }
  }
  ownsTurn(turnId: string): boolean { return this.#turn === turnId; }
  disqualify(turnId: string): void { if (this.ownsTurn(turnId)) this.#unchanged = false; }
  hasReference(id: string): boolean { return this.#references.has(id); }
  markHostCompleted(turnId: string): boolean {
    if (!this.ownsTurn(turnId) || this.#disposed || !this.#unchanged) return false;
    this.#hostCompleted = true;
    return true;
  }
  hostCompleted(turnId: string): boolean {
    return this.ownsTurn(turnId) && !this.#disposed && this.#unchanged && this.#hostCompleted;
  }
  /** Forwards a turn-scoped client control frame over the live upstream socket. */
  interrupt(turnId: string, payload: Record<string, unknown>): boolean {
    if (this.#disposed || this.#turn !== turnId || !this.#session) return false;
    return this.#session.sendControl(payload);
  }

  reference(id: string, model: string): object | undefined {
    const reference = this.#references.get(id);
    return !this.#disposed && this.#session?.live && reference?.session === this.#session && reference.model === model
      ? reference.token : undefined;
  }

  request(options: WebSocketResponsesRequestOptions, scope: string, turn: NativeResponsesTurn): Promise<Response> {
    this.pollUpstreamClose();
    options.signal.throwIfAborted();
    if (this.#upstreamInvalidated) throw new Error(UPSTREAM_RESPONSES_CLOSED);
    const url = new URL(options.url);
    if (url.protocol === 'http:') url.protocol = 'ws:';
    if (url.protocol === 'https:') url.protocol = 'wss:';
    const headers = upstreamHeaders(options.headers, []);
    const profile = JSON.stringify([scope, url.href, Object.entries(headers).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      options.body.model, turn.sourceModel, 'GET', 'ws-client/no-protocol/no-compression/tls-verified']);
    const id = options.body.previous_response_id;
    const owned = typeof id === 'string' ? this.#references.get(id) : undefined;
    if (this.#disposed || this.#turn || id !== turn.previousId || (id !== undefined && (!turn.reference || owned?.token !== turn.reference
      || owned.model !== turn.sourceModel || owned.session !== this.#session || !this.#session?.live || this.#profile !== profile))) {
      throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
    }
    this.#turn = turn.turnId; this.#sourceModel = turn.sourceModel; this.#unchanged = true; this.#hostCompleted = false;
    const onDispatch = options.onDispatch;
    const model = options.body.model;
    options = { ...options, url, headers: new Headers(options.headers), onDispatch: () => {
      if (this.#disposed || this.#turn !== turn.turnId || options.signal.aborted || !this.#session?.live
        || options.body.previous_response_id !== turn.previousId || options.body.model !== model
        || (turn.reference && (this.#profile !== profile || this.#references.get(turn.previousId!)?.token !== turn.reference
          || this.#references.get(turn.previousId!)?.session !== this.#session))) {
        throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
      }
      onDispatch?.();
    } };
    if (this.#session && (!this.#session.live || this.#profile !== profile)) {
      const previous = this.#session;
      this.#references.clear(); this.#profile = undefined;
      previous.close(1000, 'Responses admission scope changed');
      return previous.closed.then(() => {
        if (this.#session === previous) this.#session = undefined;
        if (this.#disposed || options.signal.aborted) throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
        return this.#start(options, profile);
      });
    }
    if (this.#session) return this.#session.next(options);
    return this.#start(options, profile);
  }

  #start(options: WebSocketResponsesRequestOptions, profile: string): Promise<Response> {
    const session = this.bridge.openResponses(options, true, info => {
      if (!(session instanceof Response)) this.#handleSessionUpstreamClose(session, info);
    });
    if (session instanceof Response) return Promise.resolve(session);
    this.#session = session; this.#profile = profile;
    session.start();
    return session.response;
  }

  async finish(turn: string, successful: boolean, delivered?: string): Promise<void> {
    if (this.#turn !== turn) {
      if (!this.#turn && !successful) await this.reset();
      return;
    }
    this.#turn = undefined;
    const session = this.#session;
    const proof = session?.proof;
    // Retaining the socket and registering a continuation reference are separate decisions:
    // an interrupted turn keeps the connection and its earlier references without becoming one.
    if (successful && this.#hostCompleted && this.#unchanged && delivered && session?.finish(delivered)) {
      if (proof && proof.digest === delivered) {
        const model = this.#sourceModel;
        if (typeof model === 'string' && !this.#references.has(proof.id)) {
          while (this.#references.size >= 32) this.#references.delete(this.#references.keys().next().value!);
          this.#references.set(proof.id, { token: Object.freeze({}), model, session });
        }
      }
      return;
    }
    if (!this.#disposed && successful && this.#hostCompleted && this.#unchanged && delivered
      && session?.upstreamClosing && (this.#references.size > 0 || session.hasClosingProof(delivered))) {
      this.#detachClosingSession(session);
      return;
    }
    // A delivered completion releases the turn, not the still-tracked closing socket.
    const closed = this.reset();
    if (!delivered) await closed;
  }

  async reset(): Promise<void> {
    this.#references.clear(); this.#profile = undefined;
    const session = this.#session;
    if (!session) return;
    this.#session = undefined;
    this.#resettingSessions.add(session);
    try {
      session.close(1000, 'Responses connection disposed');
      await session.closed;
    } finally {
      this.#resettingSessions.delete(session);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.reset();
    while (this.#closingSessions.size > 0 || this.#resettingSessions.size > 0) {
      const pending = [...this.#closingSessions, ...this.#resettingSessions];
      for (const session of pending) session.close(1000, 'Responses connection disposed');
      await Promise.allSettled(pending.map(session => session.closed));
    }
  }
}

class ResponsesSession implements TransportSession {
  readonly token = Object.freeze({});
  response: Promise<Response>;
  readonly #bridge: WebSocketBridge;
  readonly #limits: Readonly<Limits>;
  #options: Pick<WebSocketResponsesRequestOptions, 'headers' | 'signal' | 'onExecution' | 'onDispatch' | 'onMessage' | 'onHandshakeRejected' | 'onControl' | 'onLateControl' | 'onTransfer'>;
  readonly #url: URL;
  #message: string | undefined;
  #pendingBytes: number;
  readonly #queue: Uint8Array[] = [];
  #queueBytes = 0;
  #rejectionBytes = 0;
  #bufferedBytes = 0;
  #socket: WebSocket | undefined;
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #resolve!: (response: Response) => void;
  #handshakeFinished = false;
  #streamDone = true;
  #demand = false;
  #terminal = false;
  #terminalError = false;
  #localReset = false;
  #awaitingUpstreamClose = false;
  #upstreamClose: UpstreamCloseInfo | undefined;
  #notifiedUpstreamClose = false;
  #keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  #awaitingPong = false;
  #responseId: string | undefined;
  readonly #responseIds = new Set<string>();
  #responseIdBytes = 0;
  #closing = false;
  #gone = true;
  #finished = false;
  #consumed = false;
  #reused = false;
  #proof: { id: string; digest: string } | undefined;
  #reusableDigest: string | undefined;
  #interruptSent = false;
  #lastInterruptedResponseId: string | undefined;
  #onLateControl: ((event: Record<string, unknown>) => void) | undefined;
  #resolveClosed!: () => void;
  readonly closed = new Promise<void>(resolve => { this.#resolveClosed = resolve; });
  #handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #abort: () => void;

  constructor(bridge: WebSocketBridge, options: WebSocketResponsesRequestOptions, url: URL, message: string,
    private readonly persistent = false, private readonly onUpstreamClose?: (info: UpstreamCloseInfo) => void) {
    this.#bridge = bridge; this.#limits = bridge.sessionLimits(); this.#options = { headers: new Headers(options.headers), signal: options.signal,
      onExecution: options.onExecution, onDispatch: options.onDispatch, onMessage: options.onMessage, onHandshakeRejected: options.onHandshakeRejected, onControl: options.onControl, onTransfer: options.onTransfer };
    this.#onLateControl = options.onLateControl;
    this.#url = url; this.#message = message; this.#pendingBytes = Buffer.byteLength(message) + 14;
    this.response = new Promise((resolve) => { this.#resolve = resolve; });
    this.#abort = () => {
      if (!this.upstreamClosing) this.#localReset = true;
      if (!this.#handshakeFinished) this.cancelHandshake(499, 'WebSocket request cancelled');
      else {
        if (this.persistent) this.#resolve(new Response('WebSocket request cancelled', { status: 499 }));
        this.#fail('WebSocket request cancelled');
      }
    };
  }

  get bufferedBytes(): number { return this.#bufferedBytes; }
  get processLimit(): number { return this.#bridge.processBufferLimit; }
  get maxMessageBytes(): number { return this.#limits.maxMessageBytes; }
  get live(): boolean { return !this.#closing && !this.#gone && this.#socket?.readyState === WebSocket.OPEN; }
  get proof(): { id: string; digest: string } | undefined { return this.live && this.#consumed ? this.#proof : undefined; }
  get reusableDigest(): string | undefined { return this.live && this.#consumed ? this.#reusableDigest : undefined; }

  hasClosingProof(digest: string): boolean {
    return this.#consumed && this.#reusableDigest === digest && this.upstreamClosing;
  }

  get upstreamClose(): UpstreamCloseInfo | undefined { return this.#upstreamClose; }
  get upstreamClosing(): boolean {
    return !this.#localReset && !this.#terminalError && this.#handshakeFinished
      && (this.#upstreamClose !== undefined || this.#awaitingUpstreamClose || this.#gone
        || (this.#socket !== undefined && this.#socket.readyState !== WebSocket.OPEN));
  }

  awaitUpstreamClose(): Promise<void> {
    this.#awaitingUpstreamClose = true;
    this.#stopKeepalive();
    if (!this.#closeTimer && !this.#finished && !this.#gone) {
      this.#closeTimer = setTimeout(() => this.#terminateNative(), this.#limits.closeTimeoutMs);
      this.#closeTimer.unref?.();
    }
    if (!this.#gone) {
      try { this.#socket?.resume(); } catch { /* wait for native close */ }
    }
    return this.closed;
  }

  #recordUpstreamClose(code: number, reason: string): void {
    this.#upstreamClose ??= Object.freeze({ code: code === 1006 ? 1001 : wireCloseCode(code), reason });
  }

  #notifyUpstreamClose(): void {
    const info = this.#upstreamClose;
    if (!this.persistent || !info || this.#notifiedUpstreamClose) return;
    this.#notifiedUpstreamClose = true;
    observe(() => this.onUpstreamClose?.(info));
  }

  #stopKeepalive(): void {
    if (this.#keepaliveTimer) clearInterval(this.#keepaliveTimer);
    this.#keepaliveTimer = undefined;
    this.#awaitingPong = false;
  }

  #startKeepalive(): void {
    this.#stopKeepalive();
    const interval = this.#limits.keepaliveIntervalMs;
    if (!this.persistent || interval === null || !this.live) return;
    this.#keepaliveTimer = setInterval(() => {
      if (!this.live || !this.#socket) { this.#stopKeepalive(); return; }
      if (!this.#awaitingPong) {
        this.#awaitingPong = true;
        try { this.#socket.ping(); return; } catch { /* Treat a failed ping as loss of liveness. */ }
      }
      this.#recordUpstreamClose(1001, UPSTREAM_RESPONSES_KEEPALIVE_TIMEOUT);
      this.#beginClose(1001, UPSTREAM_RESPONSES_KEEPALIVE_TIMEOUT);
      this.#notifyUpstreamClose();
    }, interval);
    this.#keepaliveTimer.unref?.();
  }

  /** Detach the completed turn's cancellation before retaining an idle socket. */
  finish(digest: string): boolean {
    if (!this.persistent || this.reusableDigest !== digest) return false;
    this.#options.signal.removeEventListener('abort', this.#abort);
    const control = this.#options.onControl;
    this.#options = { headers: new Headers(), signal: this.#options.signal };
    try { control?.(undefined); } catch { /* control registration never owns transport */ }
    this.#controller = undefined;
    this.#resolve = () => {};
    this.#socket?.resume();
    this.#startKeepalive();
    return true;
  }

  /** Sends a client control frame for the running turn; it never starts a generation. */
  sendControl(payload: Record<string, unknown>): boolean {
    if (!this.live || !this.#handshakeFinished || this.#terminal || this.#streamDone || !this.#socket) return false;
    const message = JSON.stringify(payload);
    const bytes = Buffer.byteLength(message);
    if (bytes > this.#limits.maxMessageBytes || !this.#canBuffer(bytes + 14)) return false;
    this.#interruptSent = true;
    this.#lastInterruptedResponseId = typeof payload.response_id === 'string' ? payload.response_id : this.#responseId;
    observe(this.#options.onMessage && (() => this.#options.onMessage!('client', createWebSocketMessageView(message))));
    this.#socket.send(message, { binary: false, compress: false }, (error) => {
      this.refreshBuffered();
      if (error) this.#fail('WebSocket Responses request send failed');
    });
    observe(() => this.#options.onTransfer?.(bytes, 0));
    this.refreshBuffered();
    return true;
  }

  next(options: WebSocketResponsesRequestOptions): Promise<Response> {
    if (!this.live || !this.#consumed || !this.#reusableDigest || options.signal.aborted) throw new DataAdmissionError(422, 'codex_router_unrestorable_history_start_new_conversation');
    const message = JSON.stringify({ ...options.body, type: 'response.create' });
    if (Buffer.byteLength(message) > this.#limits.maxMessageBytes) throw new DataAdmissionError(413, 'request_body_too_large');
    this.#stopKeepalive();
    this.#options = options;
    this.#reused = true;
    this.#onLateControl = options.onLateControl ?? this.#onLateControl;
    this.#message = message; this.#pendingBytes = Buffer.byteLength(message) + 14;
    this.#terminal = false; this.#terminalError = false; this.#responseId = undefined;
    this.#proof = undefined; this.#reusableDigest = undefined; this.#interruptSent = false;
    this.#consumed = false; this.#demand = false;
    this.#controller = undefined;
    this.response = new Promise(resolve => { this.#resolve = resolve; });
    this.#options.signal.addEventListener('abort', this.#abort, { once: true });
    observe(this.#options.onExecution);
    this.#open();
    return this.response;
  }

  start(): void {
    this.refreshBuffered();
    if (!this.#canBuffer(0)) { this.cancelHandshake(503, 'WebSocket send budget exceeded'); return; }
    if (this.#options.signal.aborted) { this.cancelHandshake(499, 'WebSocket request cancelled'); return; }
    this.#handshakeTimer = setTimeout(() => this.cancelHandshake(504, 'WebSocket upstream handshake timed out'), this.#limits.handshakeTimeoutMs);
    this.#handshakeTimer.unref?.();
    this.#options.signal.addEventListener('abort', this.#abort, { once: true });
    try {
      observe(this.#options.onExecution);
      const socket = this.#socket = createUpstream(this.#url, this.#options.headers, [], this.#limits);
      this.#gone = false;
      socket.on('upgrade', (response) => {
        if (!this.#handshakeFinished && !validateUpstreamHandshake(response, [])) {
          this.cancelHandshake(502, 'Invalid WebSocket upstream handshake');
        }
      });
      socket.on('unexpected-response', (_request, response) => this.#rejected(response));
      socket.on('open', () => this.#open());
      socket.on('pong', () => { this.#awaitingPong = false; });
      socket.on('message', (data, binary) => {
        if (this.#closing) return;
        if (binary) { this.#fail('Binary WebSocket Responses message'); return; }
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        this.#messageReceived(buffer);
      });
      socket.on('error', (error: Error & { code?: string }) => {
        if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') transportDiagnostic('websocket_message_too_large', 'upstream', this.#limits.maxMessageBytes);
        if (!this.#handshakeFinished) this.cancelHandshake(502, 'WebSocket upstream handshake failed');
        else this.#fail('WebSocket Responses upstream failed');
      });
      socket.on('close', (code) => {
        if (code === 1006 && !this.#closing) transportDiagnostic('websocket_abnormal_close', 'upstream', this.#limits.maxMessageBytes);
        const stage = !this.#handshakeFinished ? 'handshake' : !this.#terminal && !this.#streamDone ? 'active_stream' : 'idle';
        if (!this.#localReset && !this.#terminalError && (this.persistent || stage === 'active_stream')) {
          responsesDiagnostic('websocket_responses_upstream_closed', { closeCode: code, stage });
          if (this.persistent && this.#handshakeFinished) this.#recordUpstreamClose(code, UPSTREAM_RESPONSES_CLOSED);
        }
        this.#stopKeepalive();
        this.#gone = true;
        if (!this.#handshakeFinished) this.cancelHandshake(502, 'WebSocket upstream closed before upgrade');
        else if (!this.#terminal && !this.#streamDone) this.#fail('WebSocket Responses stream truncated before terminal event');
        this.refreshBuffered(); this.#maybeFinish();
        this.#notifyUpstreamClose();
      });
      if (this.#options.signal.aborted) this.#abort();
    } catch {
      this.#gone = true;
      this.cancelHandshake(502, 'WebSocket upstream handshake failed');
      this.#maybeFinish();
    }
  }

  #open(): void {
    if (this.#handshakeFinished && !this.persistent) return;
    if (this.#options.signal.aborted) { this.#abort(); return; }
    if (!this.#bridge.accepting) { this.cancelHandshake(503, 'WebSocket bridge is stopping'); return; }
    const socket = this.#socket!;
    socket.pause();
    if (!this.#canBuffer(0)) { this.cancelHandshake(503, 'WebSocket send budget exceeded'); return; }
    try {
      // Exactly one request; send callbacks report completion, never retry.
      const message = this.#message!;
      this.#message = undefined; this.#pendingBytes = 0;
      observe(this.#options.onMessage && (() => this.#options.onMessage!('client', createWebSocketMessageView(message))));
      if (this.persistent) this.#options.onDispatch?.();
      else observe(this.#options.onDispatch);
      socket.send(message, { binary: false, compress: false }, (error) => {
        this.refreshBuffered();
        if (error) this.#fail('WebSocket Responses request send failed');
      });
      observe(() => this.#options.onTransfer?.(Buffer.byteLength(message), 0));
      this.refreshBuffered();
      if (!this.#canBuffer(0)) { this.cancelHandshake(503, 'WebSocket send budget exceeded'); return; }
    } catch (error) {
      this.cancelHandshake(error instanceof DataAdmissionError ? error.status : 502,
        error instanceof DataAdmissionError ? error.code : 'WebSocket Responses request send failed');
      return;
    }
    if (this.#closing) return;
    this.#streamDone = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => { this.#controller = controller; },
      pull: () => this.#pull(),
      cancel: () => {
        if (!this.upstreamClosing) this.#localReset = true;
        this.#streamDone = true; this.#discard(); this.#beginClose(1000, 'Response consumer cancelled'); this.#maybeFinish();
      },
    }, { highWaterMark: 0 });
    const response = new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
    if (this.#handshakeFinished) this.#resolve(response);
    else this.#finishHandshake(response);
    try { this.#options.onControl?.((payload) => this.sendControl(payload)); } catch { /* control registration never owns transport */ }
  }

  #messageReceived(buffer: Buffer): void {
    if (buffer.byteLength > this.#limits.maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'upstream', this.#limits.maxMessageBytes, buffer.byteLength);
      this.#fail('WebSocket Responses message too large'); return;
    }
    if (buffer.byteLength) observe(() => this.#options.onTransfer?.(0, buffer.byteLength));
    let event: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(buffer.toString('utf8'));
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid event');
      event = value as Record<string, unknown>;
      if (typeof event.type !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(event.type)) throw new Error('Invalid type');
    } catch { this.#fail('Invalid JSON WebSocket Responses event'); return; }
    const response = event.response && typeof event.response === 'object' && !Array.isArray(event.response)
      ? event.response as Record<string, unknown> : undefined;
    const declaredResponseId = response?.id ?? event.response_id;
    if (this.persistent && response?.id !== undefined && event.response_id !== undefined && response.id !== event.response_id) {
      this.#fail('Invalid Responses event'); return;
    }
    const responseId = typeof declaredResponseId === 'string' && declaredResponseId.length > 0 && declaredResponseId.length <= 256
      ? declaredResponseId : undefined;
    const type = event.type as string;
    const status = type.slice('response.'.length);
    const opening = type === 'response.created' || type === 'response.in_progress';
    const terminal = status === 'completed' || status === 'failed' || status === 'incomplete' || status === 'cancelled';
    const associated = this.#responseId !== undefined && responseId === this.#responseId;
    const initialTerminal = !this.#reused && this.#responseId === undefined;
    const metadata = type === 'codex.response.metadata' || type === 'codex.rate_limits';
    const interruptControl = type === 'response.interrupt.accepted' || type === 'response.interrupt.failed';
    const notification = !type.startsWith('response.') && type !== 'error' && response === undefined
      && declaredResponseId === undefined && event.item === undefined && event.delta === undefined
      && event.output_index === undefined && event.content_index === undefined && event.error === undefined && event.status === undefined
      && !/(?:^|\.)(?:created|in_progress|completed|failed|incomplete|cancelled|delta|done|error)$/.test(type);
    // An acknowledgement left over from an earlier interrupted turn belongs to no running generation.
    if (!this.#terminal && interruptControl && responseId !== undefined
      && responseId === this.#lastInterruptedResponseId && responseId !== this.#responseId) return;
    if (this.persistent) {
      if ((declaredResponseId !== undefined && responseId === undefined)
        || (responseId !== undefined && this.#responseId !== undefined && !associated)
        || (metadata && responseId !== undefined && !associated)) {
        this.#fail('Invalid Responses event'); return;
      }
      // The client may keep the turn open until the interruption is acknowledged, even after its terminal event.
      if (this.#terminal && interruptControl && this.#interruptSent
        && (!responseId || responseId === this.#responseId || responseId === this.#lastInterruptedResponseId)) {
        this.#interruptSent = false;
        observe(this.#onLateControl && (() => this.#onLateControl!(event)));
        return;
      }
      if (this.#terminal) {
        const responseMetadata = type === 'response.metadata' && response === undefined && event.item === undefined
          && event.delta === undefined && event.output_index === undefined && event.content_index === undefined
          && event.error === undefined && event.status === undefined && (responseId === undefined || associated);
        const ignored = metadata || notification || responseMetadata;
        responsesDiagnostic('websocket_responses_post_terminal_event', { eventType: type.slice(0, 128), ignored });
        if (ignored) return;
        this.#proof = undefined; this.#reusableDigest = undefined;
        this.#recordUpstreamClose(1011, UPSTREAM_RESPONSES_INVALID_TAIL);
        this.#beginClose(1011, UPSTREAM_RESPONSES_INVALID_TAIL);
        this.#notifyUpstreamClose();
        return;
      }
      if (opening && responseId && this.#responseIds.has(responseId) && !associated) {
        this.#fail('Invalid Responses event'); return;
      }
    }
    const interruptedIncomplete = type === 'response.incomplete'
      && Boolean(response?.incomplete_details && typeof response.incomplete_details === 'object' && !Array.isArray(response.incomplete_details)
        && (response.incomplete_details as Record<string, unknown>).reason === 'interrupted');
    let observed = false;
    let protocolOutcome: RawResponseCompletion['status'] | undefined;
    if (type === 'error') {
      const errorResponseId = typeof event.response_id === 'string' && event.response_id.length > 0 && event.response_id.length <= 256
        ? event.response_id : undefined;
      const error = event.error && typeof event.error === 'object' && !Array.isArray(event.error)
        ? event.error as Record<string, unknown> : undefined;
      const envelope = typeof error?.message === 'string' && (typeof error.type === 'string' || typeof error.code === 'string');
      const openAIError = typeof event.message === 'string' && Number.isInteger(event.sequence_number)
        && (event.code === null || typeof event.code === 'string') && (event.param === null || typeof event.param === 'string');
      // A provider rejecting response.create before response.created reports it as a wrapped error envelope.
      observed = (!this.#responseId || !errorResponseId || errorResponseId === this.#responseId)
        && (openAIError || envelope);
      if (observed) protocolOutcome = 'failed';
    } else if (type.startsWith('response.') && (!this.#responseId || !responseId || responseId === this.#responseId)) {
      if (opening || terminal) {
        observed = response?.object === 'response' && responseId !== undefined
          && (!terminal || response.status === undefined || response.status === status);
        if (observed) {
          if (this.persistent && opening && !this.#responseIds.has(responseId!)) {
            const bytes = Buffer.byteLength(responseId!) * 2 + 64;
            if (!this.#canBuffer(bytes)) { this.#fail('WebSocket Responses receive budget exceeded'); return; }
            this.#responseIds.add(responseId!); this.#responseIdBytes += bytes; this.refreshBuffered();
          }
          this.#responseId ??= responseId;
          if (terminal) protocolOutcome = interruptedIncomplete ? 'cancelled' : status;
        }
      } else observed = Boolean(this.#responseId) || interruptControl;
    }
    if (observed) {
      observe(this.#options.onMessage && (() => this.#options.onMessage!('upstream', createWebSocketMessageView(buffer.toString('utf8')), protocolOutcome, protocolOutcome === 'cancelled' && interruptedIncomplete ? 'interrupted' : undefined)));
    }
    if (this.persistent && !observed && !metadata && !notification) { this.#fail('Invalid Responses event'); return; }
    if (this.persistent && terminal && !(observed && (associated || initialTerminal) && type.startsWith('response.')
      && (response?.status === status || (initialTerminal && response?.status === undefined)))) {
      this.#fail('WebSocket Responses upstream failed'); return;
    }
    // An interrupted response is committed like a completed one: clients continue the conversation from its ID.
    if (this.persistent && observed && associated && response?.status === status
      && (type === 'response.completed' || type === 'response.incomplete' || type === 'response.cancelled')) {
      const digest = createHash('sha256').update(JSON.stringify(event)).digest('hex');
      this.#reusableDigest = digest;
      if (type === 'response.completed' || interruptedIncomplete) this.#proof = { id: responseId!, digest };
    }
    const chunk = new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    // Account for SSE expansion, not just the incoming JSON payload. pause()
    // cannot retract other frames already decoded from the same native chunk.
    if (!this.#canBuffer(chunk.byteLength)) {
      const scope = this.#bufferedBytes + chunk.byteLength > this.#limits.maxBufferedBytes ? 'session' : 'process';
      let limit = this.#limits.maxBufferedBytes;
      if (scope === 'process') {
        limit = this.processLimit;
        for (const session of PROCESS_SESSIONS) limit = Math.min(limit, session.processLimit);
      }
      const bufferedBytes = scope === 'session' ? this.#bufferedBytes : processBufferedBytes;
      this.#fail(`WebSocket Responses ${scope} receive budget exceeded (queuedMessages=${this.#queue.length}, queuedBytes=${this.#queueBytes}, bufferedBytes=${bufferedBytes}, incomingBytes=${chunk.byteLength}, limitBytes=${limit})`); return;
    }
    this.#queue.push(chunk); this.#queueBytes += chunk.byteLength; this.refreshBuffered();
    this.#socket?.pause();
    this.#terminalError = event.type === 'error';
    this.#terminal = this.#terminalError || ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type as string)
      || ((this.persistent || this.#interruptSent) && type === 'response.cancelled');
    if (this.#demand) this.#pull();
    if (this.#terminal && (!this.persistent || !this.#reusableDigest)) {
      if (!this.upstreamClosing) this.#localReset = true;
      this.#beginClose(this.#terminalError ? 1011 : 1000, 'Response terminal event');
    }
  }

  #pull(): void {
    if (this.#streamDone) return;
    if (this.#queue.length > 0) {
      const chunk = this.#queue.shift()!;
      this.#queueBytes -= chunk.byteLength; this.refreshBuffered(); this.#demand = false;
      this.#controller!.enqueue(chunk);
      if (this.#terminal && this.#queue.length === 0) {
        this.#streamDone = true;
        this.#consumed = true;
        // Normal attempt cleanup aborts its signal; it no longer owns this socket.
        if (this.persistent && this.#reusableDigest) {
          this.#options.signal.removeEventListener('abort', this.#abort);
          this.#socket?.resume();
        }
        if (this.#terminalError) this.#controller!.error(new Error('WebSocket Responses upstream error event'));
        else this.#controller!.close();
        this.#maybeFinish();
      }
      return;
    }
    this.#demand = true;
    if (!this.#closing) this.#socket?.resume();
  }

  #rejected(response: IncomingMessage): void {
    if (this.#handshakeFinished) { response.destroy(); return; }
    const candidate = response.statusCode;
    const status = candidate !== undefined && candidate >= 200 && candidate <= 599 ? candidate : 502;
    if (candidate !== undefined && candidate >= 400 && candidate <= 599) {
      observe(() => this.#options.onHandshakeRejected?.(candidate));
    }
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      if (this.#handshakeFinished) return;
      if (this.#rejectionBytes + chunk.byteLength > this.#limits.maxRejectedBodyBytes || !this.#canBuffer(chunk.byteLength)) {
        response.destroy(); this.cancelHandshake(502, 'WebSocket upstream rejection body exceeded limit'); return;
      }
      chunks.push(chunk); this.#rejectionBytes += chunk.byteLength; this.refreshBuffered();
    });
    response.on('error', () => this.cancelHandshake(502, 'WebSocket upstream rejection failed'));
    response.on('aborted', () => this.cancelHandshake(502, 'WebSocket upstream rejection aborted'));
    response.on('end', () => {
      if (this.#handshakeFinished) return;
      const body = [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
      this.#rejectionBytes = 0; this.refreshBuffered();
      this.#finishHandshake(new Response(body, { status, headers: downstreamHeaders(response, true) }));
      this.#localReset = true;
      this.#beginClose(1011, 'Upstream rejected upgrade');
    });
  }

  cancelHandshake(status: number, reason: string): void {
    const response = () => this.persistent && status === 422 ? Response.json({ error: reason }, { status }) : new Response(reason, { status });
    if (this.#handshakeFinished) {
      if (this.persistent) {
        this.#resolve(response());
        this.#fail(reason);
      }
      return;
    }
    this.#rejectionBytes = 0; this.#message = undefined; this.#pendingBytes = 0; this.refreshBuffered();
    this.#finishHandshake(response());
    if (!this.upstreamClosing) this.#localReset = true;
    this.#beginClose(1011, reason);
  }

  #finishHandshake(response: Response): void {
    if (this.#handshakeFinished) return;
    this.#handshakeFinished = true;
    if (this.#handshakeTimer) clearTimeout(this.#handshakeTimer);
    this.#bridge.endHandshake(); this.#resolve(response);
  }

  #canBuffer(bytes: number): boolean {
    let processLimit = this.processLimit;
    for (const session of PROCESS_SESSIONS) { session.refreshBuffered(); processLimit = Math.min(processLimit, session.processLimit); }
    return this.#bufferedBytes + bytes <= this.#limits.maxBufferedBytes && processBufferedBytes + bytes <= processLimit;
  }

  refreshBuffered(): void {
    const native = !this.#gone ? this.#socket?.bufferedAmount ?? 0 : 0;
    const bytes = native + this.#queueBytes + this.#rejectionBytes + this.#pendingBytes + this.#responseIdBytes;
    processBufferedBytes += bytes - this.#bufferedBytes; this.#bufferedBytes = bytes;
  }

  #discard(): void { this.#queue.length = 0; this.#queueBytes = 0; this.#rejectionBytes = 0; this.#pendingBytes = 0; this.#message = undefined; this.refreshBuffered(); }

  #fail(reason: string, code = 1011): void {
    if (!this.#handshakeFinished) { this.cancelHandshake(502, reason); return; }
    if (!this.#streamDone) { this.#streamDone = true; this.#controller?.error(new Error(reason)); }
    this.#discard(); this.#beginClose(code, reason); this.#maybeFinish();
  }

  #beginClose(code: number, reason: string): void {
    if (this.#closing || this.#finished) return;
    this.#closing = true;
    this.#stopKeepalive();
    this.#closeTimer ??= setTimeout(() => this.#terminateNative(), this.#limits.closeTimeoutMs);
    this.#closeTimer.unref?.();
    try {
      if (this.#socket?.readyState === WebSocket.CONNECTING) this.#socket.terminate();
      else if (this.#socket?.readyState === WebSocket.OPEN) { this.#socket.resume(); this.#socket.close(wireCloseCode(code), closeReason(reason)); }
    } catch { this.#terminateNative(); }
    this.refreshBuffered(); this.#maybeFinish();
  }

  close(code: number, reason: string): void {
    if (!this.upstreamClosing) this.#localReset = true;
    if (!this.#handshakeFinished) this.cancelHandshake(503, reason);
    else this.#fail(reason || 'WebSocket Responses session closed', code);
  }

  terminate(): void { this.close(1012, 'WebSocket bridge is stopping'); this.#terminateNative(); }
  #terminateNative(): void { try { this.#socket?.terminate(); } catch { /* admission waits for native close */ } }
  downstreamOpen(socket: Bun.ServerWebSocket<WebSocketBridgeData>): void { socket.terminate(); }
  fromClient(_message: Message): void {}
  downstreamDrain(): void {}
  downstreamClose(_code: number, _reason: string): void {}

  #maybeFinish(): void {
    if (this.#finished || !this.#handshakeFinished || !this.#gone || !this.#streamDone) return;
    this.#finished = true;
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#options.signal.removeEventListener('abort', this.#abort);
    try { this.#options.onControl?.(undefined); } catch { /* control registration never owns transport */ }
    this.#stopKeepalive();
    this.#responseIds.clear(); this.#responseIdBytes = 0;
    this.#discard(); this.#bridge.confirmGone(this);
    this.#resolveClosed();
  }
}

class ManagedSession implements TransportSession {
  readonly token = Object.freeze({});
  readonly #bridge: WebSocketBridge;
  readonly #limits: Readonly<Limits>;
  readonly #options: ManagedWebSocketSessionOptions;
  readonly #controller = new AbortController();
  readonly #session: ManagedWebSocketSession;
  readonly #drainWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
  #socket: Bun.ServerWebSocket<WebSocketBridgeData> | undefined;
  #committed = false;
  #handshakeFinished = false;
  #handshakeRejection: Response | undefined;
  #gone = true;
  #closing = false;
  #finished = false;
  #blocked = false;
  #jobs = 0;
  #activeBytes = 0;
  #pendingSends = 0;
  #pendingBytes = 0;
  #bufferedBytes = 0;
  #openedAt: number | undefined;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  #code = 1006;
  #reason = '';
  #clientMessages = 0;
  #clientBytes = 0;
  #sentMessages = 0;
  #sentBytes = 0;

  constructor(bridge: WebSocketBridge, options: ManagedWebSocketSessionOptions) {
    this.#bridge = bridge; this.#limits = bridge.sessionLimits(); this.#options = options;
    this.#session = Object.freeze({
      signal: this.#controller.signal,
      send: (message: string, onSent?: (messageSequence: number) => void) => this.#send(message, onSent),
      close: (code: number, reason: string) => this.close(code, reason),
    });
  }

  get bufferedBytes(): number { return this.#bufferedBytes; }
  get processLimit(): number { return this.#bridge.processBufferLimit; }
  get maxMessageBytes(): number { return this.#limits.maxMessageBytes; }

  upgrade(request: Request, server: WebSocketUpgradeServer, headers: Headers): Response | undefined {
    if (this.#options.signal?.aborted) this.cancelHandshake(499, 'WebSocket handshake cancelled');
    if (!this.#bridge.accepting) this.cancelHandshake(503, 'WebSocket bridge is stopping');
    if (this.#handshakeRejection) {
      this.#handshakeFinished = true; this.#bridge.endHandshake(); this.#maybeFinish();
      return this.#handshakeRejection;
    }
    // Bun echoes the client's offer unless it is removed from the native request.
    request.headers.delete('sec-websocket-protocol');
    this.#committed = true; this.#gone = false;
    let upgraded = false;
    try { upgraded = server.upgrade(request, { data: { connection: this.token }, headers }); } catch { /* reject below */ }
    this.#handshakeFinished = true;
    this.#bridge.endHandshake();
    if (!upgraded) {
      this.#committed = false; this.#gone = true;
      this.close(1011, 'Downstream upgrade failed');
      this.#maybeFinish();
      return new Response('WebSocket downstream upgrade failed', { status: 502 });
    }
    this.#maybeFinish();
    return undefined;
  }

  cancelHandshake(status: number, reason: string): void {
    if (!this.#handshakeFinished && !this.#handshakeRejection) {
      this.#handshakeRejection = new Response(reason, { status }); this.close(1011, reason);
    }
  }

  downstreamOpen(socket: Bun.ServerWebSocket<WebSocketBridgeData>): void {
    if (this.#socket || this.#finished) { socket.terminate(); return; }
    this.#socket = socket;
    if (this.#closing) { socket.close(wireCloseCode(this.#code), this.#reason); return; }
    if (!this.#bridge.accepting) { this.close(1012, 'Service restarting'); return; }
    this.#openedAt = performance.now();
    if (this.#options.onOpen) this.#run(() => this.#options.onOpen!(this.#session), 0);
  }

  fromClient(message: Message): void {
    if (this.#closing || !this.#socket) return;
    const bytes = typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength;
    if (bytes > this.#limits.maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'client', this.#limits.maxMessageBytes, bytes);
      this.close(1009, 'Message too large'); return;
    }
    if (this.#jobs >= this.#limits.maxEarlyMessages || !this.#canBuffer(bytes + 14)) {
      this.close(1013, 'WebSocket message-job budget exceeded'); return;
    }
    this.#clientMessages++; this.#clientBytes += bytes;
    const view = createWebSocketMessageView(message);
    // No promise chain or input queue: busy/cancel commands enter immediately.
    const sequence = this.#clientMessages;
    this.#run(() => this.#options.onMessage(this.#session, view, sequence), bytes + 14);
  }

  #run(callback: () => void | Promise<void>, bytes: number): void {
    this.#jobs++; this.#activeBytes += bytes; this.refreshBuffered();
    const finish = (): void => {
      this.#jobs--; this.#activeBytes -= bytes; this.refreshBuffered(); this.#maybeFinish();
    };
    try {
      const job = callback();
      if (job === undefined) finish();
      else void Promise.resolve(job).catch(() => this.close(1011, 'WebSocket message handler failed')).finally(finish);
    } catch { this.close(1011, 'WebSocket message handler failed'); finish(); }
  }

  async #send(message: string, onSent?: (messageSequence: number) => void): Promise<void> {
    if (this.#closing || !this.#socket || this.#socket.readyState !== 1) throw new Error('WebSocket session closed');
    if (typeof message !== 'string') throw new TypeError('Managed WebSocket messages must be strings');
    const bytes = Buffer.byteLength(message);
    if (bytes > this.#limits.maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'downstream', this.#limits.maxMessageBytes, bytes);
      this.close(1009, 'Message too large'); throw new Error('WebSocket message too large');
    }
    if (this.#pendingSends >= this.#limits.maxEarlyMessages || !this.#canBuffer(bytes + 14)) {
      this.close(1013, 'WebSocket send budget exceeded'); throw new Error('WebSocket send budget exceeded');
    }
    let reserved = bytes + 14;
    this.#pendingSends++; this.#pendingBytes += reserved; this.refreshBuffered();
    try {
      while (this.#blocked) await this.#waitForDrain();
      if (this.#closing || this.#socket.readyState !== 1) throw new Error('WebSocket session closed');
      // Transfer the reservation to Bun's native queue, never retaining an
      // application send queue alongside the native one.
      this.#pendingBytes -= reserved; reserved = 0;
      const status = this.#socket.send(message, false);
      this.refreshBuffered();
      if (status === 0 && bytes !== 0) throw new Error('WebSocket downstream send failed');
      this.#sentMessages++; this.#sentBytes += bytes;
      const sequence = this.#sentMessages;
      observe(onSent && (() => onSent(sequence)));
      if (!this.#canBuffer(0)) {
        this.close(1013, 'WebSocket send budget exceeded'); throw new Error('WebSocket send budget exceeded');
      }
      if (status === -1) {
        this.#blocked = true; this.#bridge.backpressure();
        await this.#waitForDrain();
      }
    } catch (error) {
      if (!this.#closing) this.close(1011, 'WebSocket downstream send failed');
      throw error;
    } finally {
      this.#pendingSends--; this.#pendingBytes -= reserved;
      this.refreshBuffered(); this.#maybeFinish();
    }
  }

  #waitForDrain(): Promise<void> {
    if (this.#closing) return Promise.reject(new Error('WebSocket session closed'));
    return new Promise((resolve, reject) => { this.#drainWaiters.add({ resolve, reject }); });
  }

  downstreamDrain(): void {
    this.refreshBuffered();
    if (this.#closing) return;
    this.#blocked = false;
    const waiters = [...this.#drainWaiters]; this.#drainWaiters.clear();
    for (const waiter of waiters) waiter.resolve();
  }

  #canBuffer(bytes: number): boolean {
    let processLimit = this.processLimit;
    for (const session of PROCESS_SESSIONS) {
      session.refreshBuffered(); processLimit = Math.min(processLimit, session.processLimit);
    }
    return this.#bufferedBytes + bytes <= this.#limits.maxBufferedBytes
      && processBufferedBytes + bytes <= processLimit;
  }

  refreshBuffered(): void {
    let native = 0;
    if (!this.#gone && this.#socket) {
      try { native = this.#socket.getBufferedAmount(); } catch { /* real close confirms release */ }
    }
    const bytes = native + this.#activeBytes + this.#pendingBytes;
    processBufferedBytes += bytes - this.#bufferedBytes; this.#bufferedBytes = bytes;
  }

  close(code: number, reason: string, error = new Error('WebSocket session closed')): void {
    if (this.#closing || this.#finished) return;
    this.#closing = true; this.#code = code; this.#reason = closeReason(reason);
    this.#controller.abort(error);
    for (const waiter of this.#drainWaiters) waiter.reject(error);
    this.#drainWaiters.clear();
    this.#closeTimer = setTimeout(() => this.terminate(), this.#limits.closeTimeoutMs);
    this.#closeTimer.unref?.();
    try { this.#socket?.close(wireCloseCode(code), this.#reason); } catch { this.#socket?.terminate(); }
    this.refreshBuffered();
  }

  terminate(): void {
    if (this.#finished) return;
    this.close(1012, 'Service restarting');
    try { this.#socket?.terminate(); } catch { /* retain admission until native close */ }
  }

  downstreamClose(code: number, reason: string): void {
    if (code === 1006 && !this.#closing) transportDiagnostic('websocket_abnormal_close', 'client', this.#limits.maxMessageBytes);
    this.close(code, reason, MANAGED_WEBSOCKET_PEER_CLOSED);
    this.#gone = true; this.#code = code; this.#reason = reason;
    this.refreshBuffered(); this.#maybeFinish();
  }

  #maybeFinish(): void {
    if (this.#finished || !this.#handshakeFinished || !this.#gone || this.#jobs > 0 || this.#pendingSends > 0) return;
    this.#finished = true;
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.refreshBuffered(); this.#bridge.confirmGone(this);
    if (this.#committed) {
      const metrics = Object.freeze({
        durationMs: this.#openedAt === undefined ? 0 : Math.max(0, performance.now() - this.#openedAt),
        clientMessages: this.#clientMessages, clientBytes: this.#clientBytes,
        upstreamMessages: this.#sentMessages, upstreamBytes: this.#sentBytes,
      });
      observe(this.#options.onClose ? () => this.#options.onClose!(this.#code, this.#reason, metrics) : undefined);
    }
  }
}

class BridgeSession {
  readonly token = Object.freeze({});
  readonly response: Promise<Response | undefined>;
  readonly #bridge: WebSocketBridge;
  readonly #limits: Readonly<Limits>;
  readonly #request: Request;
  readonly #server: WebSocketUpgradeServer;
  readonly #options: WebSocketUpgradeOptions;
  readonly #url: URL;
  readonly #protocols: string[];
  readonly #early: Array<{ message: Message; sequence: number }> = [];
  #earlyBytes = 0;
  #bufferedBytes = 0;
  #upstream: WebSocket | undefined;
  #downstream: Bun.ServerWebSocket<WebSocketBridgeData> | undefined;
  #upstreamGone = false;
  #downstreamGone = true;
  #committed = false;
  #openedAt: number | undefined;
  #handshakeFinished = false;
  #closing = false;
  #clientDisconnected = false;
  #finished = false;
  #blocked = false;
  #responseHeaders = new Headers();
  #selectedProtocol: string | undefined;
  #resolveResponse!: (response: Response | undefined) => void;
  #handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  #abort: (() => void) | undefined;
  #code = 1006;
  #reason = '';
  #clientMessages = 0;
  #upstreamMessages = 0;
  #clientBytes = 0;
  #upstreamBytes = 0;
  #outputSequence = 0;
  #deliveredThrough = 0;
  #uncertainOutput = false;
  #delivery: 'pending' | 'accepted' | 'failed' | 'cancelled' = 'pending';
  #deliveryCode: string | undefined;
  #publicCloseCode: number | undefined;
  #closedBy: 'client' | undefined;
  #publishedTransport?: Extract<RequestLogTransportFacts, { transportType: 'websocket' }>;
  #executionCause: LogExecutionCause | undefined;
  readonly #retire = (): void => {
    this.#reportExecutionCause({ kind: 'cancelled', source: 'gateway', code: 'worker_admission_retired' });
    this.cancelHandshake(503, 'Worker admission retired', { kind: 'cancelled', source: 'gateway', code: 'worker_admission_retired' });
    this.terminate();
  };

  constructor(bridge: WebSocketBridge, request: Request, server: WebSocketUpgradeServer, options: WebSocketUpgradeOptions, url: URL) {
    this.#bridge = bridge; this.#limits = bridge.sessionLimits(); this.#request = request; this.#server = server; this.#options = options; this.#url = url;
    this.#protocols = offeredProtocols(request);
    this.response = new Promise((resolve) => { this.#resolveResponse = resolve; });
  }

  get bufferedBytes(): number { return this.#bufferedBytes; }
  get processLimit(): number { return this.#bridge.processBufferLimit; }
  get maxMessageBytes(): number { return this.#limits.maxMessageBytes; }

  start(): void {
    this.#handshakeTimer = setTimeout(() => this.cancelHandshake(504, 'WebSocket upstream handshake timed out',
      { kind: 'timeout', code: 'websocket_handshake_timeout' }), this.#limits.handshakeTimeoutMs);
    this.#handshakeTimer.unref?.();
    this.#abort = () => this.cancelHandshake(499, 'WebSocket handshake cancelled', this.#abortCause());
    this.#options.signal?.addEventListener('abort', this.#abort, { once: true });
    this.#options.retirementSignal?.addEventListener('abort', this.#retire, { once: true });
    try {
      observe(this.#options.onExecution);
      const socket = this.#upstream = createUpstream(this.#url, this.#options.headers, this.#protocols, this.#limits);
      socket.on('upgrade', (response) => this.#upgraded(response));
      socket.on('unexpected-response', (_request, response) => this.#rejected(response));
      socket.on('open', () => this.#upstreamOpen());
      socket.on('message', (data, binary) => {
        const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        this.#fromUpstream(binary ? buffer : buffer.toString('utf8'));
      });
      socket.on('error', (error: Error & { code?: string }) => {
        this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_upstream_error' });
        if (error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') transportDiagnostic('websocket_message_too_large', 'upstream', this.#limits.maxMessageBytes);
        if (!this.#handshakeFinished) this.cancelHandshake(502, 'WebSocket upstream handshake failed');
        else this.close(error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ? 1009
          : error.code === 'WS_ERR_TOO_MANY_BUFFERED_PARTS' ? 1008 : 1011, 'WebSocket upstream failed');
      });
      socket.on('close', (code, reason) => this.#upstreamClose(code, reason.toString('utf8')));
      // Abort may have happened while constructing the socket.
      if (this.#options.signal?.aborted) this.cancelHandshake(499, 'WebSocket handshake cancelled', this.#abortCause());
      if (this.#options.retirementSignal?.aborted) this.#retire();
    } catch {
      this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_handshake_failed' });
      this.#upstreamGone = true;
      this.#finishHandshake(new Response('WebSocket upstream handshake failed', { status: 502 }));
      this.#maybeFinish();
    }
  }

  #upgraded(response: IncomingMessage): void {
    if (response.statusCode !== undefined) observe(this.#options.onUpstreamResponse && (() => this.#options.onUpstreamResponse!(response.statusCode!)));
    if (this.#handshakeFinished) return;
    this.#responseHeaders = downstreamHeaders(response);
    const protocol = response.headers['sec-websocket-protocol'];
    if (!validateUpstreamHandshake(response, this.#protocols)) {
      this.cancelHandshake(502, 'Invalid WebSocket upstream handshake', { kind: 'transport_error', code: 'invalid_websocket_upstream_handshake' });
      return;
    }
    this.#selectedProtocol = protocol;
  }

  #upstreamOpen(): void {
    if (this.#handshakeFinished || !this.#bridge.accepting || this.#options.signal?.aborted) {
      this.cancelHandshake(this.#options.signal?.aborted ? 499 : 503, 'WebSocket handshake cancelled',
        this.#options.signal?.aborted ? this.#abortCause() : { kind: 'cancelled', source: 'gateway', code: 'websocket_bridge_stopping' });
      this.close(1012, 'Service restarting');
      return;
    }
    if (this.#selectedProtocol) this.#responseHeaders.set('Sec-WebSocket-Protocol', this.#selectedProtocol);
    // Bun otherwise echoes the original offer as its selected protocol. The
    // native request object must remain the upgrade owner, but its copied
    // Headers can be sanitized before committing the hop-specific response.
    this.#request.headers.delete('sec-websocket-protocol');
    this.#committed = true;
    this.#downstreamGone = false;
    // No await between checking admission and native upgrade: stopAccepting
    // cannot race a successful commit in this event-loop turn.
    let upgraded = false;
    try {
      upgraded = this.#server.upgrade(this.#request, { data: { connection: this.token }, headers: this.#responseHeaders });
    } catch { /* response below; the upstream is always closed */ }
    if (!upgraded) {
      this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_downstream_upgrade_failed' });
      this.#committed = false;
      this.#downstreamGone = true;
      this.#finishHandshake(new Response('WebSocket downstream upgrade failed', { status: 502 }));
      this.close(1011, 'Downstream upgrade failed');
      return;
    }
    this.#finishHandshake(undefined);
  }

  #rejected(response: IncomingMessage): void {
    if (response.statusCode !== undefined) observe(this.#options.onUpstreamResponse && (() => this.#options.onUpstreamResponse!(response.statusCode!)));
    if (this.#handshakeFinished) { response.destroy(); return; }
    const chunks: Buffer[] = [];
    let bytes = 0;
    response.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > this.#limits.maxRejectedBodyBytes) {
        this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_rejection_body_limit' });
        response.destroy();
        this.cancelHandshake(502, 'WebSocket upstream rejection body exceeded limit', { kind: 'transport_error', code: 'websocket_rejection_body_limit' });
      } else chunks.push(chunk);
    });
    response.on('error', () => this.cancelHandshake(502, 'WebSocket upstream rejection failed', { kind: 'transport_error', code: 'websocket_rejection_failed' }));
    response.on('aborted', () => this.cancelHandshake(502, 'WebSocket upstream rejection aborted', { kind: 'transport_error', code: 'websocket_rejection_aborted' }));
    response.on('end', () => {
      if (this.#handshakeFinished) return;
      const status = response.statusCode ?? 502;
      this.#finishHandshake(new Response(status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks), {
        status, headers: downstreamHeaders(response, true),
      }));
      // A handled unexpected-response leaves ws CONNECTING. terminate aborts
      // its HTTP request and produces the real close event used for admission.
      this.close(1011, 'Upstream rejected upgrade');
    });
  }

  cancelHandshake(status: number, reason: string, cause?: LogExecutionCause): void {
    if (this.#handshakeFinished) return;
    if (cause) this.#reportExecutionCause(cause);
    this.#finishHandshake(new Response(reason, { status }));
    this.close(1011, reason);
  }

  #abortCause(): LogExecutionCause {
    return this.#options.signal?.reason instanceof DOMException && this.#options.signal.reason.name === 'TimeoutError'
      ? { kind: 'timeout', code: 'websocket_handshake_timeout' }
      : { kind: 'cancelled', source: 'unknown', code: 'websocket_handshake_cancelled' };
  }

  #reportExecutionCause(cause: LogExecutionCause): void {
    if (this.#executionCause || this.#closing || this.#finished) return;
    this.#executionCause = cause;
    observe(this.#options.onExecutionCause && (() => this.#options.onExecutionCause!(cause)));
  }

  #finishHandshake(response: Response | undefined): void {
    if (this.#handshakeFinished) return;
    this.#handshakeFinished = true;
    if (this.#handshakeTimer) clearTimeout(this.#handshakeTimer);
    if (this.#abort) this.#options.signal?.removeEventListener('abort', this.#abort);
    this.#handshakeTimer = undefined; this.#abort = undefined;
    this.#bridge.endHandshake();
    this.#resolveResponse(response);
  }

  downstreamOpen(socket: Bun.ServerWebSocket<WebSocketBridgeData>): void {
    this.#downstream = socket;
    if (this.#options.retirementSignal?.aborted) { socket.terminate(); return; }
    if (this.#closing) { socket.close(wireCloseCode(this.#code), this.#reason); return; }
    if (!this.#bridge.accepting) { this.close(1012, 'Service restarting'); return; }
    this.#openedAt = performance.now();
    this.#publishTransport();
    observe(this.#options.onOpen);
    // Preserve observation order: open precedes buffered early upstream messages.
    while (this.#early.length > 0 && !this.#closing) {
      const { message, sequence } = this.#early.shift()!;
      this.#earlyBytes -= this.#messageBytes(message) + 14;
      this.refreshBuffered();
      const view = createWebSocketMessageView(message);
      observe(this.#options.onMessage ? () => this.#options.onMessage!('upstream', view, sequence) : undefined);
      this.#sendDownstream(message, view);
    }
    if (!this.#blocked && !this.#closing) this.#upstream?.resume();
  }

  fromClient(message: Message): void {
    if (this.#closing) return;
    const bytes = this.#messageBytes(message);
    if (bytes > this.#limits.maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'client', this.#limits.maxMessageBytes, bytes);
      this.close(1009, 'Message too large'); return;
    }
    this.#clientMessages++; this.#clientBytes += bytes;
    const view = createWebSocketMessageView(message);
    const sequence = this.#clientMessages;
    observe(this.#options.onMessage ? () => this.#options.onMessage!('client', view, sequence) : undefined);
    const upstream = this.#upstream;
    const dispatch = (outcome: 'dispatching' | 'queued' | 'dropped' | 'failed') =>
      observe(this.#options.onDispatch && (() => this.#options.onDispatch!(view, outcome)));
    if (!upstream || upstream.readyState !== WebSocket.OPEN) { dispatch('dropped'); this.close(1011, 'Upstream unavailable'); return; }
    // Bun exposes no receive pause. A slow upstream cannot grow an unlimited
    // send queue: refuse this session with 1013 before enqueueing excess bytes.
    if (!this.#canBuffer(bytes + 14)) { dispatch('dropped'); this.close(1013, 'WebSocket send budget exceeded'); return; }
    try {
      dispatch('dispatching');
      let failed = false;
      upstream.send(message, { binary: typeof message !== 'string', compress: false }, (error) => {
        this.refreshBuffered();
        if (error) { failed = true; this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_upstream_send_failed' }); dispatch('failed'); this.close(1011, 'WebSocket upstream send failed'); }
      });
      if (!failed) {
        if (this.#options.onTransfer) observe(() => this.#options.onTransfer!(bytes, 0));
        dispatch('queued');
      }
      this.refreshBuffered();
    } catch { this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_upstream_send_failed' }); dispatch('failed'); this.close(1011, 'WebSocket upstream send failed'); }
  }

  #fromUpstream(message: Message): void {
    if (this.#closing) return;
    const bytes = this.#messageBytes(message);
    if (bytes > this.#limits.maxMessageBytes) {
      transportDiagnostic('websocket_message_too_large', 'upstream', this.#limits.maxMessageBytes, bytes);
      this.close(1009, 'Message too large'); return;
    }
    this.#upstreamMessages++; this.#upstreamBytes += bytes;
    if (!this.#downstream) {
      if (this.#early.length >= this.#limits.maxEarlyMessages || !this.#canBuffer(bytes + 14)) {
        this.close(1013, 'WebSocket early-message budget exceeded'); return;
      }
      this.#early.push({ message, sequence: this.#upstreamMessages }); this.#earlyBytes += bytes + 14;
      this.refreshBuffered();
      this.#upstream?.pause();
      return;
    }
    const view = createWebSocketMessageView(message);
    const sequence = this.#upstreamMessages;
    observe(this.#options.onMessage ? () => this.#options.onMessage!('upstream', view, sequence) : undefined);
    this.#sendDownstream(message, view);
  }

  #sendDownstream(message: Message, view?: WebSocketMessageView): void {
    const socket = this.#downstream;
    if (!socket || socket.readyState !== 1) { this.close(1011, 'Downstream unavailable'); return; }
    const bytes = this.#messageBytes(message);
    if (!this.#canBuffer(bytes + 14)) { this.close(1013, 'WebSocket send budget exceeded'); return; }
    try {
      const empty = bytes === 0;
      let emptyBufferedBefore: number | undefined;
      if (empty && !this.#closing && !this.#downstreamGone && socket.readyState === 1) {
        try { emptyBufferedBefore = socket.getBufferedAmount(); } catch { /* observation must not prevent send */ }
      }
      const status = socket.send(message, false);
      // Bun's native empty success is 0; an empty pre-send queue excludes its drop gate.
      const emptyAccepted = empty && status === 0 && emptyBufferedBefore === 0
        && socket.readyState === 1 && !this.#closing && !this.#downstreamGone;
      let emptyBufferedAfter: number | undefined;
      if (emptyAccepted) {
        try { emptyBufferedAfter = socket.getBufferedAmount(); } catch { /* require a live drain instead */ }
      }
      this.refreshBuffered();
      if (status === -1) {
        // -1 means queued, not refused: never resend this message on drain.
        this.#blocked = true; this.#bridge.backpressure(); this.#upstream?.pause();
      } else if (status === 0 && !empty) {
        this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_send_failed' });
        this.#delivery = 'failed'; this.#deliveryCode = 'websocket_send_failed'; this.#publishTransport();
        this.close(1011, 'WebSocket downstream send failed');
        return;
      }
      const sequence = ++this.#outputSequence;
      if (this.#options.onTransfer && (status !== 0 || emptyAccepted)) observe(() => this.#options.onTransfer!(0, bytes));
      this.#delivery = 'accepted';
      if (status === 0 && !emptyAccepted) this.#uncertainOutput = true;
      if (emptyAccepted && emptyBufferedAfter !== 0) this.#blocked = true;
      if ((status > 0 || emptyAccepted && emptyBufferedAfter === 0) && !this.#blocked && !this.#uncertainOutput) this.#deliveredThrough = sequence;
      this.#publishTransport();
      observe(this.#options.onDownstreamMessage
        ? () => this.#options.onDownstreamMessage!(view ?? createWebSocketMessageView(message), sequence)
        : undefined);
    } catch {
      this.#reportExecutionCause({ kind: 'transport_error', code: 'websocket_send_failed' });
      this.#delivery = 'failed'; this.#deliveryCode = 'websocket_send_failed'; this.#publishTransport();
      this.close(1011, 'WebSocket downstream send failed');
    }
  }

  downstreamDrain(): void {
    this.refreshBuffered();
    if (this.#closing || this.#downstreamGone || this.#downstream?.readyState !== 1) return;
    try { if (this.#downstream.getBufferedAmount() !== 0) return; } catch { return; }
    if (this.#blocked && !this.#uncertainOutput) this.#deliveredThrough = this.#outputSequence;
    this.#blocked = false;
    this.#publishTransport();
    this.#upstream?.resume();
  }

  #publishTransport(): void {
    const publish = this.#options.onDownstreamTransport;
    if (!publish) return;
    const deliveredThrough = this.#deliveredThrough || undefined;
    const previous = this.#publishedTransport;
    if (previous && previous.deliveredThrough === deliveredThrough && previous.delivery === this.#delivery
      && previous.code === this.#deliveryCode && previous.closeCode === this.#publicCloseCode && previous.closedBy === this.#closedBy) return;
    const facts = Object.freeze({ transportType: 'websocket' as const, httpStatus: null, delivery: this.#delivery,
      deliveredThrough, observedAt: Date.now(), code: this.#deliveryCode, closeCode: this.#publicCloseCode,
      ...(this.#closedBy ? { closedBy: this.#closedBy } : {}) });
    this.#publishedTransport = facts;
    observe(() => publish(facts));
  }

  #canBuffer(bytes: number): boolean {
    let processLimit = this.processLimit;
    for (const session of PROCESS_SESSIONS) {
      session.refreshBuffered();
      processLimit = Math.min(processLimit, session.processLimit);
    }
    return this.#bufferedBytes + bytes <= this.#limits.maxBufferedBytes
      && processBufferedBytes + bytes <= processLimit;
  }

  refreshBuffered(): void {
    const upstream = !this.#upstreamGone ? this.#upstream?.bufferedAmount ?? 0 : 0;
    let downstream = 0;
    if (!this.#downstreamGone && this.#downstream) {
      try { downstream = this.#downstream.getBufferedAmount(); } catch { /* close confirmation owns release */ }
    }
    const bytes = this.#earlyBytes + upstream + downstream;
    processBufferedBytes += bytes - this.#bufferedBytes;
    this.#bufferedBytes = bytes;
  }

  #messageBytes(message: Message): number { return typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength; }

  close(code: number, reason: string): void {
    if (this.#finished || this.#closing) return;
    this.#closing = true; this.#code = code; this.#reason = closeReason(reason);
    this.#early.length = 0; this.#earlyBytes = 0;
    this.#closeTimer = setTimeout(() => this.terminate(), this.#limits.closeTimeoutMs);
    this.#closeTimer.unref?.();
    const upstream = this.#upstream;
    try {
      if (upstream?.readyState === WebSocket.CONNECTING) upstream.terminate();
      else if (upstream?.readyState === WebSocket.OPEN) { upstream.resume(); upstream.close(wireCloseCode(code), this.#reason); }
    } catch { upstream?.terminate(); }
    try { this.#downstream?.close(wireCloseCode(code), this.#reason); } catch { this.#downstream?.terminate(); }
    this.refreshBuffered();
    this.#maybeFinish();
  }

  terminate(): void {
    if (this.#finished) return;
    if (!this.#handshakeFinished) this.cancelHandshake(503, 'WebSocket bridge is stopping',
      { kind: 'cancelled', source: 'gateway', code: 'websocket_bridge_stopping' });
    this.#closing = true;
    try { this.#upstream?.terminate(); } catch { /* retain slot until real close */ }
    try { this.#downstream?.terminate(); } catch { /* retain slot until real close */ }
  }

  #upstreamClose(code: number, reason: string): void {
    if (code === 1006 && !this.#closing) transportDiagnostic('websocket_abnormal_close', 'upstream', this.#limits.maxMessageBytes);
    this.#upstreamGone = true;
    if (!this.#handshakeFinished) this.cancelHandshake(502, 'WebSocket upstream closed before upgrade',
      { kind: 'transport_error', code: 'websocket_upstream_closed_before_upgrade' });
    this.close(code, reason);
    this.refreshBuffered(); this.#maybeFinish();
  }

  downstreamClose(code: number, reason: string): void {
    // The client closed before any server-side close request: this request did not complete delivery.
    if (!this.#closing) {
      this.#closedBy = 'client';
      if (code === 1006) {
        this.#clientDisconnected = true;
        this.#delivery = 'cancelled';
        this.#deliveryCode = 'websocket_client_disconnected';
        transportDiagnostic('websocket_abnormal_close', 'client', this.#limits.maxMessageBytes);
      }
    }
    this.#downstreamGone = true;
    this.close(code, reason);
    // Report the actual downstream native close, including 1006 after a forced
    // termination; a requested close frame alone is not confirmation.
    this.#code = code; this.#reason = reason;
    this.#publicCloseCode = code;
    this.#publishTransport();
    this.refreshBuffered(); this.#maybeFinish();
  }

  #maybeFinish(): void {
    if (this.#finished || !this.#upstreamGone || !this.#downstreamGone) return;
    this.#finished = true;
    this.#options.retirementSignal?.removeEventListener('abort', this.#retire);
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#early.length = 0; this.#earlyBytes = 0;
    this.refreshBuffered();
    this.#bridge.confirmGone(this);
    if (this.#committed) {
      const metrics = Object.freeze({
        ...(this.#clientDisconnected ? { clientDisconnected: true as const } : {}),
        ...(this.#closedBy ? { closedBy: this.#closedBy } : {}),
        durationMs: this.#openedAt === undefined ? 0 : Math.max(0, performance.now() - this.#openedAt),
        clientMessages: this.#clientMessages, upstreamMessages: this.#upstreamMessages,
        clientBytes: this.#clientBytes, upstreamBytes: this.#upstreamBytes,
      });
      observe(this.#options.onClose ? () => this.#options.onClose!(this.#code, this.#reason, metrics) : undefined);
    }
  }
}

export function createWebSocketBridge(options: WebSocketBridgeOptions = {}): WebSocketBridge {
  return new WebSocketBridge(options);
}
