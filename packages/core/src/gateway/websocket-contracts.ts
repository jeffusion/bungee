import type { TokenMeteringResult } from '../plugin-services';

/** Read-only WebSocket SDK. HTTP bodies and WebSocket messages have separate owners. */
export interface WebSocketMessageView {
  readonly kind: 'text' | 'binary';
  readonly byteLength: number;
  /** Fast, conservative precheck for JSON string prefixes. Escaped text may match. */
  mayContainJsonString?(...prefixes: readonly string[]): boolean;
  /** Demand-driven, shared, deeply frozen JSON; binary is skipped unless explicitly requested. */
  json(options?: { readonly binary?: boolean }): unknown;
}

export interface WebSocketSessionContext {
  readonly connectionId: string;
  readonly keyId?: string | null;
  readonly routeId: string;
  /** Trusted configured route UUID, separate from the route path. */
  readonly routeUid?: string;
  readonly upstreamId: string;
  readonly upstreamUrl: string;
  readonly servingRevision?: number;
  readonly serviceIds?: readonly string[];
}

export interface WebSocketSessionMetrics {
  readonly clientDisconnected?: true;
  readonly closedBy?: 'client';
  readonly durationMs: number;
  readonly clientMessages: number;
  readonly upstreamMessages: number;
  readonly clientBytes: number;
  readonly upstreamBytes: number;
}

export type WebSocketObservationEvent = Readonly<WebSocketSessionContext & {
  /** Captured once before the independent observer queues. */
  readonly observedAtMonotonicMs?: number;
  /** Delivery lease expires when the observer returns or exceeds its deadline. */
  readonly isActive: () => boolean;
  /** Submit an identified response to admission accounting during the metering provider's delivery lease. */
  readonly onMeteringResult?: (result: TokenMeteringResult, clientModel?: string) => void;
} & (
  | { readonly phase: 'open' }
  | { readonly phase: 'message'; readonly direction: 'client' | 'upstream'; readonly message: WebSocketMessageView; readonly messageSequence?: number }
  | { readonly phase: 'incomplete'; readonly reason: 'observer-timeout' | 'observer-error' | 'buffer-limit' | 'message-limit' }
  | { readonly phase: 'close'; readonly code: number; readonly reason: string; readonly metrics: WebSocketSessionMetrics }
)>;

/** Handshake-only transforms; message data is never mutable through this hook. */
export interface WebSocketHandshakeContext {
  readonly connectionId: string;
  readonly routeId: string;
  readonly upstreamId: string;
  readonly signal: AbortSignal;
  url: URL;
  headers: Headers;
}
export interface GatewayWebSocketInput {
  readonly runtimeState?: import('../worker/state/runtime-state').RuntimeStateStore;
  readonly request: Request;
  readonly nativeRequest: Request;
  readonly server: Bun.Server<import('../websocket').WebSocketBridgeData>;
  readonly bridge: import('../websocket').WebSocketBridge;
  readonly config: import('@jeffusion/bungee-types').AppConfig;
  readonly servingRevision: number;
  readonly logging?: import('../logger/request-logger').RequestLoggerDependencies;
  /** Reports how the session's resources settled; exactly once, after every owner released. */
  readonly onSessionSettled?: (outcome: import('./body-observation-stream').BodySettlementOutcome) => void;
  /** Registers a background body this version must outlive; rejects once its slot closed. */
  readonly trackAuxiliary?: (settlement: Promise<import('./body-observation-stream').BodySettlementOutcome>) => void;
  /** Host shutdown barrier; retains observer/credential owners until close cleanup. */
  readonly retain: (completion: Promise<void>) => void;
}
export interface GatewayWebSocketResult { readonly response?: Response }
