/**
 * Runtime state management for upstream servers
 * Tracks health status and failure times for failover functionality
 */

import { map } from 'lodash-es';
import { logger } from '../../logger';
import type { AppConfig, Endpoint, LoadBalancingConfig } from '@jeffusion/bungee-types';
import type { EffectiveRouteConfig, RuntimeUpstream } from '../types';
import type { TopologyEdgeObservation } from '../../logger/access-log-writer';
import { createHealthCheckSchedulerManager } from '../health/scheduler';

export type RuntimeRouteState = { upstreams: RuntimeUpstream[]; load_balancing?: LoadBalancingConfig };
type RuntimeStateOptions = { readonly startHealthChecks?: boolean };

export const MAX_RUNTIME_STATE_SNAPSHOT_RECORDS = 1024;
/** An edge stays observable this long after its last message; a longer gap starts a new byte window. */
export const RUNTIME_EDGE_ACTIVITY_WINDOW_MS = 6000;
const TOPOLOGY_BUCKET_MS = 60_000;
/** Minimum spacing of capacity sweeps, so a full edge table stays cheap. */
const EDGE_EVICTION_INTERVAL_MS = 1000;

export class RuntimeStateSnapshotError extends Error {
  readonly name = 'RuntimeStateSnapshotError';

  constructor(readonly code: 'duplicate_upstream_id' | 'unsafe_count', message: string) {
    super(message);
  }
}

export interface RuntimeStateSnapshotRecord {
  readonly state_key: string;
  readonly upstream_id: string;
  /** Circuit-breaker state only; this is not proof of an active health probe. */
  readonly circuit_state: RuntimeUpstream['status'];
  /** Requests in flight; WebSocket connections are load for upstream selection but are reported separately. */
  readonly active_request_count: number;
  /** WebSocket connections in flight; present only while there is at least one. */
  readonly active_connections?: number;
  readonly last_used_time: number | null;
  readonly last_failure_time: number | null;
  readonly consecutive_failures: number;
  readonly consecutive_successes: number;
  readonly health_check_successes: number;
  readonly health_check_failures: number;
  readonly recovery_attempt_count: number;
}

export type RuntimeEdgeKind = 'client_route' | 'route_route' | 'route_service' | 'service_service' | 'route_endpoint' | 'service_endpoint';

export interface RuntimeStateEdgeRecord {
  readonly from_id: string;
  readonly to_id: string;
  readonly edge_kind: RuntimeEdgeKind;
  readonly plugin_name: string;
  /** In-flight requests only; pass-through WebSocket traffic reports 0 here. */
  readonly active_request_count: number;
  /** Bytes of the latest continuous traffic window; the three fields appear together while it is recent. */
  readonly last_activity_at?: number;
  readonly tx_bytes?: number;
  readonly rx_bytes?: number;
}

export interface RuntimeStateSnapshot {
  readonly records: readonly RuntimeStateSnapshotRecord[];
  readonly edges?: readonly RuntimeStateEdgeRecord[];
  readonly overflow: number;
}

export function createRuntimeUpstreams(endpoints: Endpoint[]): RuntimeUpstream[] {
  return map(endpoints, (endpoint, index) => ({
    ...endpoint,
    upstream_id: ('id' in endpoint && typeof endpoint.id === 'string' ? endpoint.id : String(index)),
    status: 'HEALTHY' as const,
    last_failure_time: undefined,
    last_used_time: undefined,
    consecutive_failures: 0,
    consecutive_successes: 0,
    health_check_successes: 0,
    health_check_failures: 0,
    recovery_attempt_count: 0,
    active_request_count: 0,
  })) as RuntimeUpstream[];
}

type RuntimeEdgeActivity = { at: number; tx: number; rx: number };

type RuntimeEdgeEntry = {
  from_id: string;
  to_id: string;
  edge_kind: RuntimeEdgeKind;
  plugin_name: string;
  count: number;
  activity?: RuntimeEdgeActivity;
  /** Topology bucket already reported for this entry; an evicted entry starts without one. */
  reported_bucket?: number;
};

function edgeKey(fromId: string, toId: string, edgeKind: RuntimeEdgeKind, pluginName: string): string {
  return JSON.stringify([fromId, toId, edgeKind, pluginName]);
}

/** The entry's traffic window while it is still recent, otherwise undefined. */
function recentActivity(entry: RuntimeEdgeEntry, now: number): RuntimeEdgeActivity | undefined {
  return entry.activity !== undefined && now - entry.activity.at < RUNTIME_EDGE_ACTIVITY_WINDOW_MS ? entry.activity : undefined;
}

/** Mutable upstream state owned by one serving configuration. */
export class RuntimeStateStore {
  private readonly routes = new Map<string, RuntimeRouteState>();
  private readonly roundRobinCursors = new Map<string, number>();
  private readonly upstreamActiveCounters = new Map<string, number>();
  private readonly upstreamConnectionCounters = new Map<string, number>();
  private readonly edgeActiveCounters = new Map<string, RuntimeEdgeEntry>();
  private lastEdgeEvictionAt = 0;
  private readonly halfOpenInFlight = new Set<string>();
  private topologyWriter: ((entries: readonly TopologyEdgeObservation[]) => void) | undefined;
  private readonly healthSchedulers = createHealthCheckSchedulerManager();
  private pendingHealthChecks: Array<{ stateKey: string; healthRoute: EffectiveRouteConfig; upstreams: RuntimeUpstream[] }> = [];
  private healthChecksStarted = false;

  get(stateKey: string): RuntimeRouteState | undefined { return this.routes.get(stateKey); }
  set(stateKey: string, state: RuntimeRouteState): void { this.routes.set(stateKey, state); }
  delete(stateKey: string): boolean { return this.routes.delete(stateKey); }
  has(stateKey: string): boolean { return this.routes.has(stateKey); }
  clear(): void { this.routes.clear(); this.roundRobinCursors.clear(); }
  entries() { return this.routes.entries(); }
  values() { return this.routes.values(); }

  initialize(config: AppConfig, options?: RuntimeStateOptions): void {
    this.cleanup();
    for (const service of config.services ?? []) {
      if (!service.id) throw new Error('service_id_required');
      const stateKey = service.id;
      const upstreams = createRuntimeUpstreams(service.endpoints);
      this.routes.set(stateKey, { upstreams, load_balancing: service.load_balancing });
      if (service.health_check?.enabled) {
        const healthRoute: EffectiveRouteConfig = { path: '/', endpoints: service.endpoints, failover: service.failover,
          service_health_check: service.health_check, load_balancing: service.load_balancing, state_key: stateKey };
        this.pendingHealthChecks.push({ stateKey, healthRoute, upstreams });
      }
    }
    for (const route of config.routes) {
      this.routes.set(route.id ?? route.path, { upstreams: createRuntimeUpstreams(route.endpoints ?? []), load_balancing: route.load_balancing });
    }
    if (options?.startHealthChecks !== false) this.startHealthChecks();
    logger.info('Runtime state initialized.');
  }

  startHealthChecks(): void {
    if (this.healthChecksStarted) return;
    this.healthChecksStarted = true;
    for (const { stateKey, healthRoute, upstreams } of this.pendingHealthChecks) this.healthSchedulers.start(stateKey, healthRoute, upstreams);
  }

  stopHealthChecks(): void {
    this.healthSchedulers.stopAll();
    this.healthChecksStarted = false;
  }

  cleanup(): void {
    this.stopHealthChecks();
    this.pendingHealthChecks = [];
    this.clear();
    this.upstreamActiveCounters.clear();
    this.upstreamConnectionCounters.clear();
    this.edgeActiveCounters.clear();
    this.halfOpenInFlight.clear();
  }

  getActiveSchedulerCount(): number { return this.healthSchedulers.getActiveCount(); }

  nextRoundRobinIndex(stateKey: string, length: number): number {
    const cursor = this.roundRobinCursors.get(stateKey) ?? 0;
    this.roundRobinCursors.set(stateKey, cursor + 1);
    return cursor % length;
  }

  incrementActiveRequests(stateKey: string, upstreamId: string): void {
    const key = `${stateKey}::${upstreamId}`;
    this.upstreamActiveCounters.set(key, (this.upstreamActiveCounters.get(key) ?? 0) + 1);
  }

  decrementActiveRequests(stateKey: string, upstreamId: string): void {
    const key = `${stateKey}::${upstreamId}`;
    const current = this.upstreamActiveCounters.get(key);
    if (current === undefined) return;
    if (current <= 1) {
      this.upstreamActiveCounters.delete(key);
    } else {
      this.upstreamActiveCounters.set(key, current - 1);
    }
  }

  getActiveRequestCount(stateKey: string, upstreamId: string): number {
    return this.upstreamActiveCounters.get(`${stateKey}::${upstreamId}`) ?? 0;
  }

  /** A WebSocket connection counts towards upstream load, but is reported separately from HTTP requests. */
  incrementActiveConnections(stateKey: string, upstreamId: string): void {
    const key = `${stateKey}::${upstreamId}`;
    this.upstreamConnectionCounters.set(key, (this.upstreamConnectionCounters.get(key) ?? 0) + 1);
    this.incrementActiveRequests(stateKey, upstreamId);
  }

  decrementActiveConnections(stateKey: string, upstreamId: string): void {
    const key = `${stateKey}::${upstreamId}`;
    const current = this.upstreamConnectionCounters.get(key);
    if (current === undefined) return;
    if (current <= 1) this.upstreamConnectionCounters.delete(key);
    else this.upstreamConnectionCounters.set(key, current - 1);
    this.decrementActiveRequests(stateKey, upstreamId);
  }

  /** Returns false when edge capacity refused the increment; only accepted increments may be released. */
  incrementActiveEdge(fromId: string, toId: string, edgeKind: RuntimeEdgeKind, pluginName = ''): boolean {
    const entry = this.edgeEntry(fromId, toId, edgeKind, pluginName);
    if (entry === undefined) return false;
    entry.count++;
    return true;
  }

  decrementActiveEdge(fromId: string, toId: string, edgeKind: RuntimeEdgeKind, pluginName = ''): void {
    const key = edgeKey(fromId, toId, edgeKind, pluginName);
    const entry = this.edgeActiveCounters.get(key);
    if (entry === undefined || entry.count === 0) return;
    entry.count--;
    // Nothing stays observable once the last request ends without recent activity.
    if (entry.count === 0 && recentActivity(entry, Date.now()) === undefined) this.edgeActiveCounters.delete(key);
  }

  /**
   * Marks observed traffic on each edge. Every message is a call: zero bytes still mark activity
   * (for example received HTTP headers). `txBytes`/`rxBytes` are per-call deltas that accumulate
   * while the edge stays active.
   */
  recordEdgeActivity(
    edges: readonly { fromId: string; toId: string; edgeKind: RuntimeEdgeKind; pluginName: string }[],
    txBytes: number,
    rxBytes: number,
  ): void {
    if (edges.length === 0) return;
    const now = Date.now();
    const bucket = Math.floor(now / TOPOLOGY_BUCKET_MS);
    const reported: TopologyEdgeObservation[] = [];
    for (const edge of edges) {
      const entry = this.edgeEntry(edge.fromId, edge.toId, edge.edgeKind, edge.pluginName);
      if (!entry) continue;
      const previous = recentActivity(entry, now);
      entry.activity = { at: now, tx: txBytes + (previous?.tx ?? 0), rx: rxBytes + (previous?.rx ?? 0) };
      // History receives one row per edge per minute; an entry evicted inside the same minute is reported again.
      if (entry.reported_bucket !== bucket) {
        entry.reported_bucket = bucket;
        reported.push({ timestamp: now, fromId: edge.fromId, toId: edge.toId, edgeKind: edge.edgeKind,
          pluginName: edge.pluginName, outcome: 'activity', durationMs: 0 });
      }
    }
    this.recordTopologyEdges(reported);
  }

  /** Binds the topology history sink. It is process infrastructure, so it survives `cleanup`. */
  setTopologyWriter(writer: (entries: readonly TopologyEdgeObservation[]) => void): void {
    this.topologyWriter = writer;
  }

  /** Best effort: topology metering must never fail proxy traffic. */
  recordTopologyEdges(entries: readonly TopologyEdgeObservation[]): void {
    const writer = this.topologyWriter;
    if (entries.length === 0 || writer === undefined) return;
    try {
      writer(entries);
    } catch {
      // History is best effort; the activity state itself stays recorded.
    }
  }

  /** Existing entry, or a new one after a throttled sweep of expired entries; undefined while the table is full. */
  private edgeEntry(fromId: string, toId: string, edgeKind: RuntimeEdgeKind, pluginName: string): RuntimeEdgeEntry | undefined {
    const key = edgeKey(fromId, toId, edgeKind, pluginName);
    const existing = this.edgeActiveCounters.get(key);
    if (existing) return existing;
    if (this.edgeActiveCounters.size >= MAX_RUNTIME_STATE_SNAPSHOT_RECORDS) {
      // A full table must not turn every new key into a full sweep.
      const now = Date.now();
      if (now - this.lastEdgeEvictionAt >= EDGE_EVICTION_INTERVAL_MS) {
        this.lastEdgeEvictionAt = now;
        this.evictIdleEdges(now);
      }
    }
    if (this.edgeActiveCounters.size >= MAX_RUNTIME_STATE_SNAPSHOT_RECORDS) return undefined;
    const entry: RuntimeEdgeEntry = { from_id: fromId, to_id: toId, edge_kind: edgeKind, plugin_name: pluginName, count: 0 };
    this.edgeActiveCounters.set(key, entry);
    return entry;
  }

  /** Drops edges that are neither in flight nor recently active; bounded by the table capacity. */
  private evictIdleEdges(now: number): void {
    for (const [key, entry] of this.edgeActiveCounters) {
      if (entry.count <= 0 && recentActivity(entry, now) === undefined) this.edgeActiveCounters.delete(key);
    }
  }

  /**
   * Synchronously copies the observable upstream state. `active_request_count`
   * deliberately comes from the live counter map, not RuntimeUpstream's field.
   * Edges are listed while in flight or recent; expired ones are dropped here.
   */
  getSnapshot(): RuntimeStateSnapshot {
    let upstream_count = 0;
    for (const state of this.routes.values()) {
      const count = state.upstreams.length;
      if (!Number.isSafeInteger(count) || count < 0 || upstream_count > Number.MAX_SAFE_INTEGER - count) {
        throw new RuntimeStateSnapshotError('unsafe_count', 'runtime upstream count is unsafe');
      }
      upstream_count += count;
    }

    if (upstream_count > MAX_RUNTIME_STATE_SNAPSHOT_RECORDS) {
      return { records: [], overflow: upstream_count - MAX_RUNTIME_STATE_SNAPSHOT_RECORDS };
    }

    const records: RuntimeStateSnapshotRecord[] = [];
    const seen = new Set<string>();
    for (const [state_key, state] of this.routes) {
      for (const upstream of state.upstreams) {
        const unique_key = JSON.stringify([state_key, upstream.upstream_id]);
        if (seen.has(unique_key)) {
          throw new RuntimeStateSnapshotError(
            'duplicate_upstream_id',
            `duplicate runtime upstream identity: ${state_key}/${upstream.upstream_id}`,
          );
        }
        seen.add(unique_key);
        const connections = this.upstreamConnectionCounters.get(`${state_key}::${upstream.upstream_id}`) ?? 0;
        records.push({
          state_key,
          upstream_id: upstream.upstream_id,
          circuit_state: upstream.status,
          active_request_count: this.getActiveRequestCount(state_key, upstream.upstream_id) - connections,
          ...(connections > 0 ? { active_connections: connections } : {}),
          last_used_time: upstream.last_used_time ?? null,
          last_failure_time: upstream.last_failure_time ?? null,
          consecutive_failures: upstream.consecutive_failures,
          consecutive_successes: upstream.consecutive_successes,
          health_check_successes: upstream.health_check_successes ?? 0,
          health_check_failures: upstream.health_check_failures ?? 0,
          recovery_attempt_count: upstream.recovery_attempt_count,
        });
      }
    }

    records.sort((left, right) => left.state_key < right.state_key ? -1
      : left.state_key > right.state_key ? 1
        : left.upstream_id < right.upstream_id ? -1
          : left.upstream_id > right.upstream_id ? 1 : 0);

    const now = Date.now();
    this.evictIdleEdges(now);
    const edges: RuntimeStateEdgeRecord[] = [];
    for (const entry of this.edgeActiveCounters.values()) {
      const activity = recentActivity(entry, now);
      edges.push({
        from_id: entry.from_id,
        to_id: entry.to_id,
        edge_kind: entry.edge_kind,
        plugin_name: entry.plugin_name,
        active_request_count: entry.count,
        ...(activity ? { last_activity_at: activity.at, tx_bytes: activity.tx, rx_bytes: activity.rx } : {}),
      });
    }
    edges.sort((a, b) => a.from_id.localeCompare(b.from_id) || a.to_id.localeCompare(b.to_id)
      || a.edge_kind.localeCompare(b.edge_kind) || a.plugin_name.localeCompare(b.plugin_name));

    return edges.length ? { records, edges, overflow: 0 } : { records, overflow: 0 };
  }

  tryAcquireHalfOpenSlot(stateKey: string, upstreamId: string): boolean {
    const key = `${stateKey}::${upstreamId}`;
    if (this.halfOpenInFlight.has(key)) return false;
    this.halfOpenInFlight.add(key);
    return true;
  }

  releaseHalfOpenSlot(stateKey: string, upstreamId: string): void {
    this.halfOpenInFlight.delete(`${stateKey}::${upstreamId}`);
  }

}

export function createRuntimeStateStore(config?: AppConfig, options?: RuntimeStateOptions): RuntimeStateStore {
  const state = new RuntimeStateStore();
  if (config !== undefined) state.initialize(config, options);
  return state;
}
