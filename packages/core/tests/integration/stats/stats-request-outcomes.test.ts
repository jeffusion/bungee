import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const fixture = resolve(import.meta.dir, '../../fixtures/stats-request-outcomes.fixture.ts');
const roots: string[] = [];
const databases: Database[] = [];

type AccessRow = {
  request_id: string;
  access_id: string | null;
  parent_request_id: string | null;
  status: number | null;
  request_type: string;
  protocol_outcome: string | null;
  protocol_code: string | null;
  transport_outcome: string | null;
  transport_code: string | null;
  is_failover_attempt: number;
  attempt_number: number | null;
};

afterEach(async () => {
  for (const database of databases.splice(0)) database.close(true);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runScenario(scenario: string): Promise<{ result: Record<string, any>; rows: (path: string) => AccessRow[]; database: Database }> {
  const root = await mkdtemp(join(tmpdir(), 'bungee-stats-outcomes-'));
  roots.push(root);
  const dbPath = join(root, 'access.db');
  const child = Bun.spawn([process.execPath, fixture, scenario], {
    cwd: resolve(import.meta.dir, '../../..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      BUN_ENV: 'test',
      BUNGEE_ACCESS_DB_PATH: dbPath,
      BUNGEE_FILE_LOG_DIR: join(root, 'logs'),
      BUNGEE_BODY_LOG_DIR: join(root, 'bodies'),
      BUNGEE_HEADER_LOG_DIR: join(root, 'headers'),
      DATA_DIR: join(root, 'stats'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const exit = await Promise.race<number | 'timeout'>([
    child.exited,
    Bun.sleep(12_000).then(() => {
      child.kill();
      return 'timeout' as const;
    }),
  ]);
  const output = await stdout;
  const errors = await stderr;
  if (exit === 'timeout') {
    // The killed fixture must be fully reaped and its stdio drained before
    // throwing, otherwise afterEach's rm can race the dying process.
    await child.exited;
    throw new Error(`fixture timed out: ${scenario}\n${errors || output}`);
  }
  if (exit !== 0) throw new Error(`fixture failed: ${scenario}\n${errors || output}`);
  const encoded = output.match(/RESULT:(.+)$/m)?.[1];
  if (!encoded) throw new Error(`fixture returned no result: ${errors || output}`);
  const database = new Database(dbPath);
  databases.push(database);
  return {
    database,
    result: JSON.parse(encoded),
    rows: (path) => database.query(`
      SELECT request_id, access_id, parent_request_id, status, request_type,
             protocol_outcome, protocol_code, transport_outcome, transport_code, is_failover_attempt, attempt_number
      FROM access_logs WHERE path = ? AND main_request=0 AND record_kind='attempt' ORDER BY id
    `).all(path) as AccessRow[],
  };
}

describe('stats request outcomes over real HTTP', () => {
  for (const scenario of ['finite-business', 'finite-http500', 'finite-binary', 'finite-recovery']) {
    test(`keeps HTTP and transport independent with exact opaque bytes: ${scenario}`, async () => {
      const { result, rows } = await runScenario(scenario);
      expect(result.status).toBe(scenario === 'finite-http500' ? 500 : 200);
      expect(result.bytes).toEqual(result.expected);
      expect(rows('/finite')).toEqual([expect.objectContaining({ transport_outcome: 'completed' })]);
      expect(result.stats.transportCounts).toEqual({ pending: 0, completed: 1, failed: 0, cancelled: 0, unknown: 0 });
       expect(result.fileLogs).toEqual([expect.objectContaining({transport:expect.objectContaining({transportType:'http',outcome:'completed'})})]);
    }, 15_000);
  }
  test('publishes in-progress metadata and replaces it with exactly one terminal row', async () => {
    const { result } = await runScenario('pending');
    expect(result.before.total).toBe(1);
    expect(result.before.data[0]).toMatchObject({transport:{outcome:'pending'},result:{state:'running'}});
    expect(result.after.total).toBe(1);
    expect(result.after.data[0]).toMatchObject({transport:{outcome:'cancelled'},result:{state:'cancelled'}});
  }, 15_000);

  test('records one final failed row when managed control is unavailable', async () => {
    const { result, rows } = await runScenario('managed');

    expect(result.status).toBe(503);
    expect(result.upstreamHits).toBe(0);
    const attempts = rows('/control-unavailable');
    expect(attempts).toEqual([expect.objectContaining({
      status: null, request_type: 'final', protocol_outcome: null, protocol_code: null, is_failover_attempt: 1,
    })]);
    expect(attempts[0].parent_request_id).not.toBeNull();
    expect(result.stats).toMatchObject({ totalRequests: 1, successRequests: 0, failedRequests: 1 });
  }, 15_000);

  test('keeps real failover attempts in one successful chain', async () => {
    const { result, rows } = await runScenario('failover');
    const attempts = rows('/failover');

    expect(result.status).toBe(200);
    expect(result.upstreamHits).toBe(2);
    expect(attempts).toHaveLength(2);
    expect(attempts.map(({ status, request_type, attempt_number }) => ({ status, request_type, attempt_number }))).toEqual([
      { status: 503, request_type: 'retry', attempt_number: 1 },
      { status: 200, request_type: 'final', attempt_number: 2 },
    ]);
    expect(new Set(attempts.map((row) => row.parent_request_id))).toEqual(new Set([attempts[0].parent_request_id]));
    expect(attempts[0].parent_request_id).not.toBeNull();
    expect(result.stats).toMatchObject({ totalRequests: 1, successRequests: 1, failedRequests: 0 });
  }, 15_000);

  test('counts an unclaimed client-aborted SSE request separately while preserving the interruption cause', async () => {
    const { result, rows } = await runScenario('cancelled');

    expect(result.status).toBe(200);
    expect(rows('/cancelled')).toEqual([expect.objectContaining({
      status: 200, request_type: 'final', protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled',
    })]);
    expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
    expect(result.dashboard.history.errors.reduce((sum: number, value: number) => sum + value, 0)).toBe(0);
    expect(result.dashboard.upstreams).toEqual([expect.objectContaining({failedRequests:0,status2xx:1,failed2xx:0,transportCounts:expect.objectContaining({cancelled:1})})]);
  }, 15_000);

  test('records a stream timeout after HTTP 200 as failed, not cancelled, across dashboard panels', async () => {
    const { result, rows } = await runScenario('timed-out');
    expect(result).toMatchObject({ status: 200, stats: { totalRequests: 1, failedRequests: 1 } });
    expect(rows('/timed-out')).toEqual([expect.objectContaining({
      status: 200, protocol_outcome: null, protocol_code: null, transport_outcome: 'failed', transport_code: 'request_timeout',
    })]);
    expect(result.dashboard.history.errors.reduce((sum: number, value: number) => sum + value, 0)).toBe(1);
    expect(result.dashboard.upstreams).toEqual([expect.objectContaining({
      totalRequests: 1, failedRequests: 1, status2xx: 1, failed2xx: 1,
    })]);
  }, 15_000);

  test('does not leak roots before or after an attempt exception', async () => {
    const { result, rows, database } = await runScenario('edges');
    const before = rows('/before-attempt');
    const after = rows('/after-attempt');

    expect(result).toMatchObject({ before: 500, after: 503 });
    expect(before).toEqual([]);
    expect(database.query(`
      SELECT request_type, parent_request_id, status, record_kind, main_request
      FROM access_logs WHERE path = ?
    `).all('/before-attempt')).toEqual([{
      request_type: 'final', parent_request_id: null, status: 500, record_kind: 'access', main_request: 1,
    }]);
    expect(after).toHaveLength(2);
    expect(after.map(({ request_type, parent_request_id }) => ({ request_type, parent_request_id }))).toEqual([
      { request_type: 'retry', parent_request_id: after[0].parent_request_id },
      { request_type: 'final', parent_request_id: after[0].parent_request_id },
    ]);
    expect(after[0].parent_request_id).not.toBeNull();
  }, 15_000);

  for (const protocol of ['responses', 'chat', 'anthropic'] as const) {
    test(`records cancelled after opaque ${protocol} terminal-shaped bytes and immediate client abort`, async () => {
      const scenario = `terminal-${protocol}`;
      const { result, rows } = await runScenario(scenario);
      expect(result.payloadReceived).toBe(true);
      expect(rows(`/${scenario}`)).toEqual([expect.objectContaining({
        status: 200, request_type: 'final', protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled',
      })]);
      expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
      expect(result.upstreamStats).toEqual([expect.objectContaining({totalRequests:1,successRequests:0,failedRequests:0,transportCounts:expect.objectContaining({cancelled:1})})]);
    }, 15_000);
  }

  for (const scenario of [
    'terminal-incomplete', 'terminal-failed', 'terminal-truncated',
  ]) {
    test(`records cancelled for opaque ${scenario} bytes followed by client abort`, async () => {
      const { result, rows } = await runScenario(scenario);
      expect(result.payloadReceived).toBe(true);
      expect(rows(`/${scenario}`)).toEqual([expect.objectContaining({
        status: 200, protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled',
      })]);
      expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
    }, 15_000);
  }

  test('counts an opaque client-cancelled failover chain once while retaining the failed upstream attempt', async () => {
    const { result, rows } = await runScenario('terminal-failover');
    expect(result.payloadReceived).toBe(true);
    const attempts = rows('/terminal-failover');
    const beforeId = result.beforeAbort.request.requestId;
    expect(typeof beforeId).toBe('string');
    expect(result.beforeAbort.request.result.state).toBe('running');
    expect(result.beforeAbort.attempts).toEqual([{
      access_id:beforeId,parent_request_id:expect.any(String),status:503,request_type:'retry',transport_outcome:'cancelled',
    }]);
    expect(result.upstreamHits).toBe(2);
    expect(attempts).toEqual([
      expect.objectContaining({ status: 503, request_type: 'retry', attempt_number: 1, protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled' }),
      expect.objectContaining({ status: 200, request_type: 'final', attempt_number: 2, protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled' }),
    ]);
    expect(attempts[0].parent_request_id).toBe(attempts[1].parent_request_id);
    expect(attempts[0].parent_request_id).toEqual(expect.any(String));
    expect(attempts[0].parent_request_id).toBe(result.beforeAbort.attempts[0].parent_request_id);
    expect(beforeId).toBe(result.request.requestId);
    expect(attempts.map(row=>row.access_id)).toEqual([result.request.requestId,result.request.requestId]);
    expect(result.request).toMatchObject({result:{state:'cancelled'}});
    expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
    expect(result.upstreamStats).toEqual([expect.objectContaining({totalRequests:2,successRequests:0,failedRequests:1,status5xx:1,status2xx:1,transportCounts:{pending:0,completed:0,failed:0,cancelled:2,unknown:0}})]);
  }, 15_000);

  test('records client abort as one final attempt without selecting fallback', async () => {
    const { result, rows } = await runScenario('aborted');
    const attempts = rows('/aborted');

    expect(result).toMatchObject({ fallbackHits: 0, stats: { totalRequests: 1, failedRequests: 0, requestCounts: { cancelled: 1 } } });
    expect(attempts).toEqual([expect.objectContaining({ request_type: 'final', parent_request_id: expect.any(String) })]);
    expect(result.fileLogs).toEqual([expect.objectContaining({
      transport: expect.objectContaining({ outcome: 'cancelled', code: 'client_cancelled', httpStatus: null }),
      result: { state: 'cancelled', basis: 'gateway', code: 'request_aborted' },
    })]);
  }, 15_000);

  test('returns real DTOs for every legal stats range and filter', async () => {
    const { result } = await runScenario('stats-api');
    const upstream = result.upstream.flat() as Array<{ status: number; body: { data: unknown[]; type?: string } }>;
    const logs = result.logs as Array<{ status: number; body: unknown }>;

    expect(upstream).toHaveLength(18);
    expect(upstream.every(({ status, body }) => status === 200 && Array.isArray(body.data))).toBeTrue();
    expect(upstream.filter(({ body }) => body.type !== undefined).map(({ body }) => body.type).sort()).toEqual([
      'all', 'all', 'all', 'failure', 'failure', 'failure', 'success', 'success', 'success',
    ]);
    expect(logs).toEqual([
      expect.objectContaining({ status: 200, body: expect.objectContaining({ totalRequests: 0 }) }),
      expect.objectContaining({ status: 200, body: expect.any(Array) }),
    ]);
  }, 15_000);
});
