import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  createWorkerRuntimeSnapshotFromState,
  MAX_WORKER_RUNTIME_SNAPSHOT_BODY_BYTES,
  normalizeWorkerRuntimeSnapshotBody,
  parseWorkerRuntimeSnapshot,
  WorkerRuntimeSnapshotError,
} from '../../src/supervision';
import { createRuntimeStateStore, MAX_RUNTIME_STATE_SNAPSHOT_RECORDS, RUNTIME_EDGE_ACTIVITY_WINDOW_MS } from '../../src/worker/state/runtime-state';
const runtimeState = createRuntimeStateStore();
import type { RuntimeUpstream } from '../../src/worker/types';
import type { TopologyEdgeObservation } from '../../src/logger/access-log-writer';

const IDENTITY = {
  master_generation: '00000000-0000-0000-0000-000000000001',
  worker_instance_id: '00000000-0000-0000-0000-000000000002',
  worker_slot: 0,
  boot_nonce: '00000000-0000-0000-0000-000000000003',
  pid: 123,
  private_port: 41001,
  revision: 7,
  content_hash: `sha256:${'a'.repeat(64)}`,
  plugin_catalog_hash: `sha256:${'b'.repeat(64)}`,
  captured_at: 1_700_000_000_000,
} as const;

function upstream(upstream_id: string, extra: Partial<RuntimeUpstream> = {}): RuntimeUpstream {
  return {
    target: `http://${upstream_id}.test`, upstream_id, status: 'HEALTHY',
    consecutive_failures: 0, consecutive_successes: 0, recovery_attempt_count: 0,
    health_check_successes: 0, health_check_failures: 0, active_request_count: 99,
    ...extra,
  } as RuntimeUpstream;
}

function complete() {
  const result = createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState);
  if (result.result.kind !== 'complete') throw new Error(`unexpected ${result.result.reason} overflow`);
  return result;
}

function snapshotResult() {
  const result = complete().result;
  if (result.kind !== 'complete') throw new Error('expected complete');
  return result;
}

const EDGE = { fromId: 'client:10.0.0.1', toId: 'route:entry', edgeKind: 'client_route', pluginName: '' } as const;
/** The same edge as the snapshot wire carries it. */
const WIRE_EDGE = { from_id: EDGE.fromId, to_id: EDGE.toId, edge_kind: EDGE.edgeKind, plugin_name: EDGE.pluginName };

function record(state_key = 'state', upstream_id = 'a'): Record<string, unknown> {
  return {
    state_key, upstream_id, circuit_state: 'HEALTHY', active_request_count: 0,
    last_used_time: null, last_failure_time: null, consecutive_failures: 0,
    consecutive_successes: 0, health_check_successes: 0, health_check_failures: 0,
    recovery_attempt_count: 0,
  };
}

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'bungee-worker-runtime-snapshot-v1', ...IDENTITY,
    result: { kind: 'complete', records: [record()] }, ...overrides,
  };
}

describe('worker runtime snapshot', () => {
  beforeEach(() => runtimeState.cleanup());
  afterEach(() => runtimeState.cleanup());

  test('uses live active counters and recursively freezes the complete result', () => {
    runtimeState.set('z-state', { upstreams: [upstream('b')] });
    runtimeState.set('a-state', { upstreams: [upstream('a', { status: 'HALF_OPEN', last_used_time: 12 })] });
    runtimeState.incrementActiveRequests('z-state', 'b');
    runtimeState.incrementActiveRequests('z-state', 'b');
    try {
      const result = complete();
      if (result.result.kind !== 'complete') throw new Error('expected complete');
      const records = result.result.records;
      expect(records.map((item) => `${item.state_key}/${item.upstream_id}`)).toEqual([
        'a-state/a', 'z-state/b',
      ]);
      expect(records[1]?.active_request_count).toBe(2);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.result)).toBe(true);
      expect(Object.isFrozen(records)).toBe(true);
      expect(Object.isFrozen(records[0])).toBe(true);
      expect(() => ((records as unknown as Array<unknown>).pop())).toThrow();
      expect(() => ((records[0] as unknown as { last_used_time: number }).last_used_time = 999)).toThrow();
      expect((runtimeState.get('a-state')?.upstreams[0] as RuntimeUpstream).last_used_time).toBe(12);
    } finally {
      runtimeState.decrementActiveRequests('z-state', 'b');
      runtimeState.decrementActiveRequests('z-state', 'b');
    }
  });

  test('copies only the store selected for the snapshot revision', () => {
    const candidate = createRuntimeStateStore();
    runtimeState.set('shared', { upstreams: [upstream('a', { status: 'HALF_OPEN' })] });
    candidate.set('shared', { upstreams: [upstream('a')] });
    runtimeState.incrementActiveRequests('shared', 'a');
    try {
      const serving = complete();
      const next = createWorkerRuntimeSnapshotFromState({ ...IDENTITY, revision: IDENTITY.revision + 1 }, candidate);
      expect(serving).toMatchObject({ revision: IDENTITY.revision, result: { kind: 'complete', records: [
        { state_key: 'shared', upstream_id: 'a', circuit_state: 'HALF_OPEN', active_request_count: 1 },
      ] } });
      expect(next).toMatchObject({ revision: IDENTITY.revision + 1, result: { kind: 'complete', records: [
        { state_key: 'shared', upstream_id: 'a', circuit_state: 'HEALTHY', active_request_count: 0 },
      ] } });
    } finally { candidate.cleanup(); }
  });

  test('produces identical serialized bytes for different insertion orders', () => {
    runtimeState.set('z', { upstreams: [upstream('b')] });
    runtimeState.set('a', { upstreams: [upstream('a')] });
    const first = normalizeWorkerRuntimeSnapshotBody(complete());
    runtimeState.clear();
    runtimeState.set('a', { upstreams: [upstream('a')] });
    runtimeState.set('z', { upstreams: [upstream('b')] });
    const second = normalizeWorkerRuntimeSnapshotBody(complete());
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const parsed = parseWorkerRuntimeSnapshot(JSON.parse(JSON.stringify(first)));
    expect(parsed).toEqual(first);
    if (parsed.result.kind !== 'complete') throw new Error('expected complete');
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.result)).toBe(true);
    expect(Object.isFrozen(parsed.result.records)).toBe(true);
    expect(Object.isFrozen(parsed.result.records[0])).toBe(true);
  });

  test('rejects duplicate IDs in real runtime state with a typed error', () => {
    runtimeState.set('state', { upstreams: [upstream('a'), upstream('a')] });
    expect(() => createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState)).toThrow(WorkerRuntimeSnapshotError);
    try { createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState); }
    catch (error) { expect((error as WorkerRuntimeSnapshotError).code).toBe('runtime_state_invalid'); }
  });

  test('counts 1026 by length without reading the overflowing upstream', () => {
    const upstreams = Array.from({ length: 1026 }, (_, index) => upstream(String(index)));
    Object.defineProperty(upstreams, '1025', { configurable: true, get() { throw new Error('must not read'); } });
    runtimeState.set('state', { upstreams });
    const result = createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState);
    expect(result.result).toEqual({ kind: 'overflow', reason: 'record_count', upstream_count: 1026 });
  });

  test('returns record-count overflow without records at 1025', () => {
    runtimeState.set('state', {
      upstreams: Array.from({ length: 1025 }, (_, index) => upstream(String(index))),
    });
    const result = createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState);
    expect(result.result).toEqual({ kind: 'overflow', reason: 'record_count', upstream_count: 1025 });
    const wireBody = JSON.parse(JSON.stringify(result));
    expect(Buffer.byteLength(JSON.stringify(wireBody), 'utf8')).toBeLessThanOrEqual(MAX_WORKER_RUNTIME_SNAPSHOT_BODY_BYTES);
    const parsed = parseWorkerRuntimeSnapshot(wireBody);
    expect(parsed).toEqual(result);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.result)).toBe(true);
  });

  test('short-circuits hostile complete records into a frozen identity-preserving overflow', () => {
    const records: unknown[] = new Array(1025);
    Object.defineProperty(records, '0', { get() { throw new Error('first record must not be read'); } });
    Object.defineProperty(records, '1024', { get() { throw new Error('last record must not be read'); } });
    const parsed = parseWorkerRuntimeSnapshot(body({ result: { kind: 'complete', records } }));
    expect(parsed).toMatchObject({ ...IDENTITY, result: { kind: 'overflow', reason: 'record_count', upstream_count: 1025 } });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.result)).toBe(true);

    const roundTripped = parseWorkerRuntimeSnapshot(JSON.parse(JSON.stringify(parsed)));
    expect(roundTripped).toEqual(parsed);
    expect(Object.isFrozen(roundTripped)).toBe(true);
    expect(Object.isFrozen(roundTripped.result)).toBe(true);
  });

  test('returns identity-preserving payload overflow within the 240 KiB fallback limit', () => {
    runtimeState.set('x'.repeat(300), {
      upstreams: Array.from({ length: 1024 }, (_, index) => upstream(String(index))),
    });
    const result = createWorkerRuntimeSnapshotFromState(IDENTITY, runtimeState);
    expect(result.result).toMatchObject({ kind: 'overflow', reason: 'payload_bytes', upstream_count: 1024 });
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(MAX_WORKER_RUNTIME_SNAPSHOT_BODY_BYTES);
    const parsed = parseWorkerRuntimeSnapshot(JSON.parse(JSON.stringify(result)));
    expect(parsed).toEqual(result);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.result)).toBe(true);
  });

  test('accepts exact 240 KiB and reports one-byte/multibyte overflow', () => {
    const withState = (state_key: string) => body({ result: { kind: 'complete', records: [record(state_key)] } });
    const emptyBytes = Buffer.byteLength(JSON.stringify(withState('')), 'utf8');
    const stateKey = 'x'.repeat(MAX_WORKER_RUNTIME_SNAPSHOT_BODY_BYTES - emptyBytes);
    const exact = withState(stateKey);
    expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).toBe(MAX_WORKER_RUNTIME_SNAPSHOT_BODY_BYTES);
    expect(normalizeWorkerRuntimeSnapshotBody(exact).result.kind).toBe('complete');
    expect(normalizeWorkerRuntimeSnapshotBody(withState(`${stateKey}x`)).result).toMatchObject({
      kind: 'overflow', reason: 'payload_bytes', upstream_count: 1,
    });
    expect(normalizeWorkerRuntimeSnapshotBody(withState(`${stateKey}界`)).result.kind).toBe('overflow');
  });

  test('strictly parses object bodies and validates epochs, fields and identity', () => {
    const valid = body();
    expect(() => parseWorkerRuntimeSnapshot(JSON.stringify(valid))).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, captured_at: 1.5 })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, captured_at: Number.MAX_SAFE_INTEGER + 1 })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'complete', records: [{ ...record(), last_used_time: 1.5 }] } })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, unexpected: true })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'complete', records: [{ ...record(), extra: true }] } })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot(Object.assign(Object.create({}), valid))).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, worker_instance_id: 'not-a-uuid' })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, content_hash: 'sha256:bad' })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, private_port: 65_536 })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, revision: 0 })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'overflow', reason: 'record_count', upstream_count: 1, extra: true } })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'overflow', reason: 'record_count', upstream_count: 1024 } })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'overflow', reason: 'payload_bytes', upstream_count: 0 } })).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot({ ...valid, result: { kind: 'overflow', reason: 'payload_bytes', upstream_count: Number.MAX_SAFE_INTEGER + 1 } })).toThrow(WorkerRuntimeSnapshotError);
  });

  test('cleanup clears counters and half-open slots', () => {
    runtimeState.set('state', { upstreams: [upstream('a')] });
    runtimeState.incrementActiveRequests('state', 'a');
    expect(runtimeState.tryAcquireHalfOpenSlot('state', 'a')).toBe(true);
    runtimeState.cleanup();
    expect(runtimeState.getActiveRequestCount('state', 'a')).toBe(0);
    expect(runtimeState.tryAcquireHalfOpenSlot('state', 'a')).toBe(true);
  });

  test('cleanup removes producer state before the next snapshot', () => {
    runtimeState.set('sticky-service', { upstreams: [upstream('sticky')] });
    runtimeState.cleanup();

    const result = complete();
    if (result.result.kind !== 'complete') throw new Error('expected complete');
    expect(result.result.records).toEqual([]);
  });

  test('reports WebSocket connections apart from request load, only while present', () => {
    runtimeState.set('ws', { upstreams: [upstream('a')] });
    runtimeState.incrementActiveConnections('ws', 'a');
    runtimeState.incrementActiveRequests('ws', 'a');
    try {
      // Upstream selection still sees the connection as load.
      expect(runtimeState.getActiveRequestCount('ws', 'a')).toBe(2);
      expect(snapshotResult().records[0]).toMatchObject({ active_request_count: 1, active_connections: 1 });
      runtimeState.decrementActiveConnections('ws', 'a');
      expect(runtimeState.getActiveRequestCount('ws', 'a')).toBe(1);
      const remaining = snapshotResult().records[0]!;
      expect(remaining).toMatchObject({ active_request_count: 1 });
      expect(remaining).not.toHaveProperty('active_connections');
    } finally {
      runtimeState.decrementActiveRequests('ws', 'a');
    }
  });

  test('keeps edge traffic visible for the activity window, then reports a fresh window', () => {
    const now = spyOn(Date, 'now');
    try {
      const start = 1_700_000_000_000;
      const edgeLastSeen = start + RUNTIME_EDGE_ACTIVITY_WINDOW_MS - 1;
      now.mockReturnValue(start);
      runtimeState.recordEdgeActivity([EDGE], 10, 20);
      now.mockReturnValue(edgeLastSeen);
      runtimeState.recordEdgeActivity([EDGE], 1, 2);
      const retained = { ...WIRE_EDGE, active_request_count: 0 };
      expect(snapshotResult().edges).toEqual([{ ...retained, last_activity_at: edgeLastSeen, tx_bytes: 11, rx_bytes: 22 }]);

      // Idle for the whole window: the edge is no longer reported.
      now.mockReturnValue(edgeLastSeen + RUNTIME_EDGE_ACTIVITY_WINDOW_MS);
      expect(snapshotResult().edges).toBeUndefined();

      // An in-flight request keeps the edge listed without the bytes of the idle window.
      const settled = edgeLastSeen + RUNTIME_EDGE_ACTIVITY_WINDOW_MS;
      expect(runtimeState.incrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName)).toBe(true);
      expect(snapshotResult().edges).toEqual([{ ...retained, active_request_count: 1 }]);
      runtimeState.recordEdgeActivity([EDGE], 3, 4);
      expect(snapshotResult().edges).toEqual([{ ...retained, active_request_count: 1, last_activity_at: settled, tx_bytes: 3, rx_bytes: 4 }]);
      // Closed traffic keeps its latest window until it expires.
      runtimeState.decrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName);
      expect(snapshotResult().edges).toEqual([{ ...retained, last_activity_at: settled, tx_bytes: 3, rx_bytes: 4 }]);
    } finally {
      now.mockRestore();
    }
  });

  test('reports edge activity to history once per edge per minute, best effort', () => {
    const state = createRuntimeStateStore();
    const reported: TopologyEdgeObservation[][] = [];
    state.setTopologyWriter(entries => { reported.push([...entries]); });
    const now = spyOn(Date, 'now');
    try {
      // Zero bytes still mark activity, for example received HTTP headers.
      now.mockReturnValue(119_999);
      state.recordEdgeActivity([EDGE], 0, 0);
      state.recordEdgeActivity([EDGE], 1, 1);
      expect(state.getSnapshot().edges).toEqual([{ ...WIRE_EDGE, active_request_count: 0, last_activity_at: 119_999, tx_bytes: 1, rx_bytes: 1 }]);
      expect(reported).toEqual([[{ timestamp: 119_999, ...EDGE, outcome: 'activity', durationMs: 0 }]]);

      now.mockReturnValue(120_000);
      state.recordEdgeActivity([EDGE], 0, 0);
      expect(reported).toHaveLength(2);

      // An entry evicted inside the same minute is reported again when its traffic returns.
      now.mockReturnValue(127_000);
      expect(state.getSnapshot().edges).toBeUndefined();
      state.recordEdgeActivity([EDGE], 0, 0);
      expect(reported).toHaveLength(3);
      expect(reported[2]).toEqual([{ timestamp: 127_000, ...EDGE, outcome: 'activity', durationMs: 0 }]);

      state.setTopologyWriter(() => { throw new Error('history unavailable'); });
      now.mockReturnValue(180_000);
      expect(() => state.recordEdgeActivity([EDGE], 5, 6)).not.toThrow();
      expect(state.getSnapshot().edges).toEqual([{ ...WIRE_EDGE, active_request_count: 0, last_activity_at: 180_000, tx_bytes: 5, rx_bytes: 6 }]);
    } finally {
      now.mockRestore();
      state.cleanup();
    }
  });

  test('reclaims a full edge table after the window and ignores releases of refused traffic', () => {
    const now = spyOn(Date, 'now');
    try {
      const start = 1_700_000_000_000;
      now.mockReturnValue(start);
      for (let index = 0; index < MAX_RUNTIME_STATE_SNAPSHOT_RECORDS; index += 1) {
        runtimeState.recordEdgeActivity([{ ...EDGE, fromId: `client:192.168.${index >> 8}.${index & 255}` }], 1, 1);
      }
      now.mockReturnValue(start + 1);
      expect(runtimeState.incrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName)).toBe(false);

      // Expired entries leave the table, so old traffic never keeps it full.
      const returned = start + RUNTIME_EDGE_ACTIVITY_WINDOW_MS;
      now.mockReturnValue(returned);
      runtimeState.recordEdgeActivity([EDGE], 4, 6);
      const retained = { ...WIRE_EDGE, active_request_count: 0, last_activity_at: returned, tx_bytes: 4, rx_bytes: 6 };
      expect(snapshotResult().edges).toEqual([retained]);
      // Releasing the refused increment must not consume this later entry.
      runtimeState.decrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName);
      expect(snapshotResult().edges).toEqual([retained]);
      expect(runtimeState.incrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName)).toBe(true);
      runtimeState.decrementActiveEdge(EDGE.fromId, EDGE.toId, EDGE.edgeKind, EDGE.pluginName);
      expect(snapshotResult().edges).toEqual([retained]);
    } finally {
      now.mockRestore();
    }
  });

  test('validates optional connection and edge activity fields strictly', () => {
    const withRecord = (extra: Record<string, unknown>) => body({ result: { kind: 'complete', records: [{ ...record(), ...extra }] } });
    expect(parseWorkerRuntimeSnapshot(withRecord({ active_connections: 2 })).result)
      .toEqual({ kind: 'complete', records: [{ ...record(), active_connections: 2 }] });
    expect(() => parseWorkerRuntimeSnapshot(withRecord({ active_connections: 0 }))).toThrow(WorkerRuntimeSnapshotError);
    expect(() => parseWorkerRuntimeSnapshot(withRecord({ active_connections: 1.5 }))).toThrow(WorkerRuntimeSnapshotError);

    const edge = (extra: Record<string, unknown>) => body({ result: { kind: 'complete', records: [record()],
      edges: [{ from_id: 'a', to_id: 'b', edge_kind: 'route_route', plugin_name: '', active_request_count: 0, ...extra }] } });
    const parsedEdges = (value: Record<string, unknown>) => {
      const result = parseWorkerRuntimeSnapshot(value).result;
      return result.kind === 'complete' ? result.edges : undefined;
    };
    const wireEdge = { from_id: 'a', to_id: 'b', edge_kind: 'route_route', plugin_name: '' };
    expect(parsedEdges(edge({ active_request_count: 2 }))).toEqual([{ ...wireEdge, active_request_count: 2 }]);
    expect(parsedEdges(edge({ last_activity_at: 5, tx_bytes: 1, rx_bytes: 2 })))
      .toEqual([{ ...wireEdge, active_request_count: 0, last_activity_at: 5, tx_bytes: 1, rx_bytes: 2 }]);
    for (const unacceptable of [
      {},
      { tx_bytes: 1 },
      { last_activity_at: 5, tx_bytes: 1 },
      { last_activity_at: -1, tx_bytes: 1, rx_bytes: 2 },
      { last_activity_at: 5, tx_bytes: -1, rx_bytes: 2 },
      { last_activity_at: 5, tx_bytes: 1.5, rx_bytes: 2 },
      { last_activity_at: 5, tx_bytes: 1, rx_bytes: 2, extra: true },
    ]) {
      expect(() => parseWorkerRuntimeSnapshot(edge(unacceptable))).toThrow(WorkerRuntimeSnapshotError);
    }
  });
});
