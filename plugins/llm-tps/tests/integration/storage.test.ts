import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TPS_RETENTION_MS, type TpsSample } from '../../contract';
import { createObservationAdapter } from '../../server/storage';
import { createStorage } from '../helpers/context';

const stores: ReturnType<typeof createStorage>[] = [];
const directories: string[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function store() { const value = createStorage(); stores.push(value); return value; }
function sample(patch: Partial<TpsSample> = {}): TpsSample {
  return { attemptId: 'attempt', requestId: 'request', routeId: 'route', endpointId: 'endpoint', upstreamHost: 'api.test', model: 'model-shared', finishedAtMs: Date.now(), outputTokens: 100,
    generationDurationMs: 1000, outputSource: 'official', ...patch };
}

describe('TPS observation storage', () => {
  test('groups actual hosts across endpoints and routes, separates changed hosts, and omits unknown hosts', async () => {
    const { adapter } = store(); const now = Date.now();
    await adapter.recordSample(sample({ attemptId: 'a', endpointId: 'first', upstreamHost: 'same.test:8443', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'b', endpointId: 'second', upstreamHost: 'same.test:8443', outputTokens: 300, generationDurationMs: 9000, finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'c', endpointId: 'first', upstreamHost: '[2001:db8::1]:9443', outputTokens: 50, finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'd', routeId: 'other', upstreamHost: 'same.test:8443', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'unknown', upstreamHost: null, finishedAtMs: now }));
    const stats = await adapter.queryStats({ range: '1h', asOfMs: now });
    expect(stats.endpoints.map(row => [row.upstreamHost, row.sampleCount])).toEqual([
      ['[2001:db8::1]:9443', 1], ['same.test:8443', 3],
    ]);
    expect(stats.endpoints[0]!.tps).toBe(50);
    expect(stats.endpoints[1]!.tps!).toBeCloseTo(500 / 11, 10);
    expect(stats.total.sampleCount).toBe(5);
    expect(stats.models.reduce((sum, row) => sum + row.sampleCount, 0)).toBe(5);
    expect(JSON.stringify(stats.endpoints)).not.toMatch(/endpointId|first|second/);
  });
  test.each(['https://user:secret@api.test/path?key=private#fragment', 'user:secret@api.test', 'api.test/path', 'api.test?private', 'api.test#private', 'api.test\\private', 'api.test\n', 'api.test\u0000'])('rejects confidential or malformed host on write and read %j', async upstreamHost => {
    const { adapter, access } = store(); const now = Date.now();
    await expect(adapter.recordSample(sample({ upstreamHost, finishedAtMs: now }))).rejects.toThrow('invalid llm-tps upstream host');
    expect(access.query('SELECT COUNT(*) AS count FROM llm_tps_samples').get()).toEqual({ count: 0 });
    await adapter.recordSample(sample({ finishedAtMs: now }));
    expect(() => access.run('UPDATE llm_tps_samples SET upstream_host = ?', [upstreamHost])).toThrow();
    access.run('PRAGMA ignore_check_constraints = ON');
    try { access.run('UPDATE llm_tps_samples SET upstream_host = ?', [upstreamHost]); }
    finally { access.run('PRAGMA ignore_check_constraints = OFF'); }
    await expect(adapter.queryStats({ range: '1h', asOfMs: now })).rejects.toThrow('invalid llm-tps upstream host');
  });
  test('weights by duration, counts estimates, and sorts by descending TPS with stable ties', async () => {
    const { adapter } = store(); const now = Date.now();
    await adapter.recordSample(sample({ attemptId: 'a', endpointId: 'slow', upstreamHost: 'slow.test', outputTokens: 100, generationDurationMs: 1000, finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'b', endpointId: 'slow', upstreamHost: 'slow.test', outputTokens: 300, generationDurationMs: 9000, outputSource: 'estimated', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'c', endpointId: 'fast', upstreamHost: 'fast.test', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'd', endpointId: 'alpha', upstreamHost: 'alpha.test', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'e', endpointId: 'fast', upstreamHost: 'fast.test', routeId: 'aaa', finishedAtMs: now }));
    const stats = await adapter.queryStats({ range: '24h', asOfMs: now });
    expect(stats.total).toMatchObject({ outputTokens: 700, generationDurationMs: 13000, sampleCount: 5, estimatedSampleCount: 1 });
    expect(stats.total.tps!).toBeCloseTo(700 / 13, 10);
    expect(stats.endpoints.map(row => [row.upstreamHost, row.tps, row.sampleCount])).toEqual([
      ['alpha.test', 100, 1], ['fast.test', 100, 2], ['slow.test', 40, 2],
    ]);
    expect(stats.routes.map(row => [row.routeId, row.tps, row.sampleCount])).toEqual([
      ['aaa', 100, 1], ['route', 50, 4],
    ]);
  });
  test.each(['1h', '12h', '24h'] as const)('uses inclusive %s boundaries and excludes future samples', async range => {
    const { adapter } = store(); const now = Date.now(); const hours = range === '1h' ? 1 : range === '12h' ? 12 : 24;
    const start = now - hours * 3600000;
    for (const [index, finishedAtMs] of [start - 1, start, now, now + 1].entries()) await adapter.recordSample(sample({ attemptId: `${index}`, finishedAtMs }));
    const stats = await adapter.queryStats({ range, asOfMs: now });
    expect(stats.total.sampleCount).toBe(2);
    expect(stats.models[0]!.sampleCount).toBe(2);
  });
  test('deduplicates across adapters sharing the database', async () => {
    const { access, adapter } = store(); const other = createObservationAdapter({ withDatabase: operation => operation(access) }); const now = Date.now();
    await Promise.all([adapter.recordSample(sample({ finishedAtMs: now })), other.recordSample(sample({ outputTokens: 999, finishedAtMs: now }))]);
    const stats = await other.queryStats({ range: '1h', asOfMs: now });
    expect(stats.total.outputTokens).toBe(100);
    expect(stats.models[0]).toMatchObject({ model: 'model-shared', outputTokens: 100, sampleCount: 1 });
  });
  test.each(['1h', '12h', '24h'] as const)('returns weighted %s history with gaps and inclusive window boundaries', async range => {
    const { adapter } = store();
    const bucketMs = range === '1h' ? 60000 : range === '12h' ? 1800000 : 3600000;
    const now = Math.floor(Date.now() / bucketMs) * bucketMs + 1000;
    const hours = range === '1h' ? 1 : range === '12h' ? 12 : 24;
    const start = now - hours * 3600000;
    for (const [attemptId, finishedAtMs, outputTokens, generationDurationMs] of [
      ['before', start - 1, 999, 1000], ['boundary', start, 20, 1000],
      ['a', now - bucketMs, 100, 1000], ['b', now - bucketMs, 300, 9000],
      ['current', now, 75, 1000], ['future', now + 1, 999, 1000],
    ] as const) await adapter.recordSample(sample({ attemptId, finishedAtMs, outputTokens, generationDurationMs }));
    const { history } = await adapter.queryStats({ range, asOfMs: now });
    expect(history[0]).toMatchObject({ bucketStartMs: Math.floor(start / bucketMs) * bucketMs, tps: 20, sampleCount: 1 });
    expect(history[1]).toMatchObject({ tps: null, sampleCount: 0 });
    expect(history.at(-2)).toMatchObject({ tps: 40, sampleCount: 2 });
    expect(history.at(-1)).toMatchObject({ bucketStartMs: Math.floor(now / bucketMs) * bucketMs, tps: 75, sampleCount: 1 });
    expect(history.reduce((sum, point) => sum + point.sampleCount, 0)).toBe(4);
  });
  test('persists samples and incomplete reporting across reopen', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bungee-tps-')); directories.push(directory);
    const accessPath = join(directory, 'access.db'), statePath = join(directory, 'plugin-state.db');
    const first = createStorage(new Database(accessPath), new Database(statePath));
    const now = Date.now();
    try { await first.adapter.recordSample(sample({ finishedAtMs: now })); await first.storage.set('reporting:incomplete', true); } finally { first.close(); }
    const reopened = createStorage(new Database(accessPath), new Database(statePath)); stores.push(reopened);
    const stats = await reopened.adapter.queryStats({ range: '24h', asOfMs: now });
    expect(stats.total.sampleCount).toBe(1);
    expect(stats.models[0]).toMatchObject({ model: 'model-shared', sampleCount: 1 });
    expect(await reopened.storage.readStrict('reporting:incomplete')).toEqual({ found: true, value: true });
  });
  test('cleans at most 500 expired rows per transaction', async () => {
    const { access, adapter } = store(); const expired = Date.now() - TPS_RETENTION_MS - 10000;
    const insert = access.query('INSERT INTO llm_tps_samples (attempt_id,request_id,route_id,endpoint_id,finished_at_ms,output_tokens,generation_duration_ms,output_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    access.transaction(() => { for (let index = 0; index < 501; index++) insert.run(`expired-${index}`, 'r', 'route', 'endpoint', expired, 1, 100, 'official'); })();
    await adapter.recordSample(sample());
    expect(access.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM llm_tps_samples').get()!.count).toBe(2);
  });
  test('returns null for empty window and zero for a valid zero output', async () => {
    const { adapter } = store(); const now = Date.now();
    expect((await adapter.queryStats({ range: '24h', asOfMs: now })).total.tps).toBeNull();
    await adapter.recordSample(sample({ outputTokens: 0, finishedAtMs: now }));
    expect((await adapter.queryStats({ range: '24h', asOfMs: now })).total.tps).toBe(0);
  });
  test('rejects unsafe records and corrupted persisted aggregates', async () => {
    const { access, adapter } = store(); const now = Date.now();
    await expect(adapter.recordSample(sample({ outputTokens: Number.MAX_SAFE_INTEGER + 1 }))).rejects.toThrow();
    await adapter.recordSample(sample({ outputTokens: Number.MAX_SAFE_INTEGER, finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'overflow', outputTokens: 1, finishedAtMs: now }));
    await expect(adapter.queryStats({ range: '24h', asOfMs: now })).rejects.toThrow();
    access.run('DELETE FROM llm_tps_samples');
    await adapter.recordSample(sample({ finishedAtMs: now }));
    access.run('PRAGMA ignore_check_constraints = ON');
    try { access.run('UPDATE llm_tps_samples SET generation_duration_ms = -1'); }
    finally { access.run('PRAGMA ignore_check_constraints = OFF'); }
    await expect(adapter.queryStats({ range: '24h', asOfMs: now })).rejects.toThrow();
  });
  test('models weight across endpoints and routes, omit unknown identities and preserve attempt deduplication', async () => {
    const { adapter, access } = store(); const now = Date.now();
    await adapter.recordSample(sample({ attemptId: 'a', endpointId: 'first', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'b', endpointId: 'second', outputTokens: 300, generationDurationMs: 9000, outputSource: 'estimated', finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'c', routeId: 'other', outputTokens: 90, finishedAtMs: now }));
    await adapter.recordSample(sample({ attemptId: 'd', model: 'model-fast', outputTokens: 150, finishedAtMs: now }));
    // An existing row without model or host remains in total and route only.
    access.run('INSERT INTO llm_tps_samples (attempt_id,request_id,route_id,endpoint_id,finished_at_ms,output_tokens,generation_duration_ms,output_source) VALUES (?,?,?,?,?,?,?,?)',
      ['unknown', 'request', 'route', 'endpoint', now, 999, 1000, 'official']);
    await adapter.recordSample(sample({ attemptId: 'a', model: 'different', outputTokens: 999, finishedAtMs: now }));
    const stats = await adapter.queryStats({ range: '1h', asOfMs: now });
    expect(stats.models.map(row => [row.model, row.sampleCount, row.estimatedSampleCount])).toEqual([
      ['model-fast', 1, 0], ['model-shared', 3, 1],
    ]);
    expect(stats.models[0]!.tps).toBe(150);
    expect(stats.models[1]!.tps!).toBeCloseTo(490 / 11, 10);
    expect(stats.routes.map(row => [row.routeId, row.sampleCount])).toEqual([
      ['route', 4], ['other', 1],
    ]);
    expect(stats.routes[0]!.tps!).toBeCloseTo(1549 / 12, 10);
    expect(stats.routes[1]!.tps).toBe(90);
    expect(stats.total.sampleCount).toBe(5);
    expect(stats.endpoints.reduce((sum, row) => sum + row.sampleCount, 0)).toBe(4);
  });
  test('models and routes retain zero speeds, sort ties deterministically and reject invalid model names', async () => {
    const { adapter } = store(); const now = Date.now();
    for (const [attemptId, routeId, model, outputTokens] of [
      ['a', 'a', 'beta', 100], ['b', 'a', 'alpha', 100], ['c', 'b', 'alpha', 100], ['z', 'a', 'zero', 0],
    ] as const) await adapter.recordSample(sample({ attemptId, routeId, model, outputTokens, finishedAtMs: now }));
    const stats = await adapter.queryStats({ range: '1h', asOfMs: now });
    expect(stats.models.map(row => [row.model, row.tps, row.sampleCount])).toEqual([
      ['alpha', 100, 2], ['beta', 100, 1], ['zero', 0, 1],
    ]);
    expect(stats.routes.map(row => [row.routeId, row.sampleCount])).toEqual([['b', 1], ['a', 3]]);
    expect(stats.routes[1]!.tps!).toBeCloseTo(200 / 3, 10);
    await expect(adapter.recordSample(sample({ model: ' ' }))).rejects.toThrow();
  });
});
