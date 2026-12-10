/**
 * Runtime state management for upstream servers
 * Tracks health status and failure times for failover functionality
 */

import { map } from 'lodash-es';
import { logger } from '../../logger';
import type { AppConfig, Endpoint, LoadBalancingConfig } from '@jeffusion/bungee-types';
import type { EffectiveRouteConfig, RuntimeUpstream } from '../types';
import { createHealthCheckSchedulerManager } from '../health/scheduler';

export type RuntimeRouteState = { upstreams: RuntimeUpstream[]; load_balancing?: LoadBalancingConfig };
type RuntimeStateOptions = { readonly startHealthChecks?: boolean };

export const MAX_RUNTIME_STATE_SNAPSHOT_RECORDS = 1024;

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
  readonly active_request_count: number;
  readonly last_used_time: number | null;
  readonly last_failure_time: number | null;
  readonly consecutive_failures: number;
  readonly consecutive_successes: number;
  readonly health_check_successes: number;
  readonly health_check_failures: number;
  readonly recovery_attempt_count: number;
}

export interface RuntimeStateSnapshot {
  readonly records: readonly RuntimeStateSnapshotRecord[];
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

/** Mutable upstream state owned by one serving configuration. */
export class RuntimeStateStore {
  private readonly routes = new Map<string, RuntimeRouteState>();
  private readonly roundRobinCursors = new Map<string, number>();
  private readonly upstreamActiveCounters = new Map<string, number>();
  private readonly halfOpenInFlight = new Set<string>();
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

  /**
   * Synchronously copies the observable upstream state. `active_request_count`
   * deliberately comes from the live counter map, not RuntimeUpstream's field.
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
        records.push({
          state_key,
          upstream_id: upstream.upstream_id,
          circuit_state: upstream.status,
          active_request_count: this.getActiveRequestCount(state_key, upstream.upstream_id),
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

    return { records, overflow: 0 };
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
