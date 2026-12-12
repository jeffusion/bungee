import { api, openEventStream } from './client';

export type CircuitState = 'HEALTHY' | 'UNHEALTHY' | 'HALF_OPEN' | 'MIXED' | 'UNKNOWN';

export interface RuntimeUpstream {
  state_key: string;
  upstream_id: string;
  circuit_state: CircuitState;
  active_request_count: number | null;
  active_connections?: number | null;
  /** Maximum observed timestamp; completeness is independent of whether it is null. */
  last_used_time: number | null;
  last_used_complete: boolean;
  last_failure_time: number | null;
  last_failure_complete: boolean;
  workers: readonly Record<string, unknown>[];
}

interface RuntimeEnvelope {
  schema: 'bungee-runtime-upstreams-v1';
  generated_at: number;
  /** Monotonic time on this client, not a server timestamp. */
  receivedAt?: number;
  admission: Record<string, unknown> | null;
  workers: { observed: readonly Record<string, unknown>[]; missing: readonly Record<string, unknown>[] };
}

export interface RuntimeActiveEdge {
  from_id: string;
  to_id: string;
  edge_kind: 'client_route' | 'route_route' | 'route_service' | 'service_route' | 'service_service' | 'route_endpoint' | 'service_endpoint';
  plugin_name: string;
  active_request_count: number;
  last_activity_at?: number;
  tx_bytes?: number;
  rx_bytes?: number;
}

export type RuntimeUpstreamsResponse = RuntimeEnvelope & (
  | { availability: 'complete' | 'partial'; reason: null; upstreams: RuntimeUpstream[]; active_edges?: readonly RuntimeActiveEdge[] }
  | { availability: 'unknown' | 'overflow'; reason: string; upstreams: []; active_edges?: readonly RuntimeActiveEdge[] }
);

/** Complete snapshots as `data: <json>\n\n` events; aborting the signal closes the stream. */
export async function* streamRuntimeUpstreams(signal: AbortSignal): AsyncGenerator<RuntimeUpstreamsResponse> {
  const reader = await openEventStream('/runtime/upstreams', signal);
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (event === '') continue;
      if (!event.startsWith('data:')) throw new Error('runtime_upstreams_stream_invalid');
      const snapshot = JSON.parse(event.slice(5)) as RuntimeUpstreamsResponse;
      snapshot.receivedAt = performance.now();
      yield snapshot;
    }
  }
}

export interface RouteBodyDirectionPlan { mode: string; reasons: string[]; body_formats?: string[] }
export interface RouteBodyPlan {
  route_id: string; path: string; request: RouteBodyDirectionPlan; response: RouteBodyDirectionPlan;
  replay: boolean; dynamic_plugins: string[];
  endpoints: Array<Omit<RouteBodyPlan, 'route_id' | 'path' | 'endpoints'> & { upstream_id: string }>;
}
export interface RouteBodyPlansResponse {
  schema: 'bungee-route-body-plan-v1'; source: 'committed_configuration'; revision: number;
  publication: { serving_complete: boolean; serving_revision: number | null };
  routes: RouteBodyPlan[];
}
export function getRouteBodyPlans(): Promise<RouteBodyPlansResponse> {
  return api.get<RouteBodyPlansResponse>('/runtime/routes');
}

export function findRuntimeUpstream(response: RuntimeUpstreamsResponse | null, stateKey: string, id?: string): RuntimeUpstream | undefined {
  if (!id || !response || response.availability === 'unknown' || response.availability === 'overflow') return undefined;
  return response.upstreams.find(upstream => upstream.state_key === stateKey && upstream.upstream_id === id);
}

export function runtimeAvailabilityKey(response: RuntimeUpstreamsResponse | null): string {
  if (!response) return 'runtime.unavailable';
  if (response.availability === 'unknown' && response.reason === 'no_fresh_active_admission') return 'runtime.noAdmission';
  return `runtime.${response.availability}`;
}

export const runtimeStatus = {
  HEALTHY: { dot: 'ok', badge: 'active', key: 'upstreamsModal.statusHealthy' },
  UNHEALTHY: { dot: 'danger', badge: 'fault', key: 'upstreamsModal.statusUnhealthy' },
  HALF_OPEN: { dot: 'warn', badge: 'standby', key: 'upstreamsModal.statusHalfOpen' },
  MIXED: { dot: 'warn', badge: 'standby', key: 'runtime.mixed' },
  UNKNOWN: { dot: 'idle', badge: 'muted', key: 'upstreamsModal.statusUnknown' },
} as const;
