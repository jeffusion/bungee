import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@jeffusion/bungee-types';
import { initializeAccessDatabaseForMaster } from '../../../src/access-database';
import { LogQueryService } from '../../../src/api/logs';
import { LogsHandler } from '../../../src/api/handlers/logs';
import { StatsHandler } from '../../../src/api/handlers/stats';
import { setBoundControlClientProvider } from '../../../src/config-worker/runtime-dependencies';
import { createGatewayHooks, runWithGatewayHooks } from '../../../src/gateway/runtime';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { FileLogWriter } from '../../../src/logger/file-log-writer';
import { MigrationManager } from '../../../src/migrations/migration-manager';
import { handleRequest } from '../../../src/worker/request/handler';
import { setPluginRegistry } from '../../../src/worker/state/plugin-manager';
import { createRuntimeStateStore } from '../../../src/worker/state/runtime-state';
const runtimeState = createRuntimeStateStore();
import { startAnonymousAdmission } from '../../helpers/anonymous-admission';
import { registerRequestLogs } from '../../helpers/request-log';
import { createLogGateway } from '../../helpers/request-log-facts';

let templateRoot: string | undefined;
let templateDb: string;
let closeAdmission: (() => Promise<void>) | undefined;
const roots: string[] = [];
const databases: Database[] = [];

beforeAll(async () => {
  templateRoot = await mkdtemp(join(tmpdir(), 'bungee-stats-template-'));
  templateDb = join(templateRoot, 'access.db');
  initializeAccessDatabaseForMaster(templateDb);
  const migration = await new MigrationManager(templateDb).migrate();
  if (!migration.success) throw new Error(`migration failed: ${migration.error ?? 'unknown error'}`);
  // The migration has closed its only connection. Copy only a self-contained snapshot.
  if (['-journal', '-wal', '-shm'].some(suffix => existsSync(templateDb + suffix))) {
    throw new Error('stats database template has outstanding journal files');
  }
  closeAdmission = await startAnonymousAdmission();
});

afterAll(async () => {
  try { await closeAdmission?.(); }
  finally { if (templateRoot) await rm(templateRoot, { recursive: true, force: true }); }
});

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
  runtimeState.cleanup();
  for (const database of databases.splice(0)) database.close(true);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function waitForLogs(
  writer: AccessLogWriter,
  path: string,
  count: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    await writer.flush();
    const result = writer.getDatabase().prepare("SELECT SUM(main_request=1 AND result_state!='running') AS complete,SUM(main_request=0 AND record_kind='attempt') AS attempts FROM access_logs WHERE path=?").get(path) as { complete:number;attempts:number };
    if (result.complete>=1 && (count<=1 || result.attempts>=count)) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${count} access log(s) at ${path}`);
}

async function exerciseScenario(scenario: string, dbPath: string, logsDir: string): Promise<Record<string, any>> {
  const accessLogWriter = new AccessLogWriter(dbPath);
  const fileLogWriter = new FileLogWriter(logsDir);
  accessLogWriter.setProjectionSink(entry => { void fileLogWriter.write(entry); });
  const gatewayHooks = createGatewayHooks();
  registerRequestLogs(gatewayHooks);
  const logging = { accessLogWriter, fileLogWriter };

  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const gateways:Array<Awaited<ReturnType<typeof createLogGateway>>>=[];
  const cleanups: Array<() => void> = [];
  const fileLogs = async () => {
    await fileLogWriter.flush();
    return readdirSync(logsDir).filter(name => name.startsWith('access-')).flatMap(name =>
      readFileSync(join(logsDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))).filter(entry=>entry.recordKind!=='attempt');
  };
  try {
    const serve = async (config: AppConfig) => {
      const server = await createLogGateway(accessLogWriter,(request,ownerId)=>runWithGatewayHooks(gatewayHooks, () => handleRequest(request,config,{runtimeState,servingRevision:1,logging:{...logging,ownerId}})));
      gateways.push(server);
      return server;
    };

    if (scenario === 'stats-api') {
      const statsHandler = new StatsHandler(new LogQueryService(accessLogWriter.getDatabase()));
      const logsHandler = new LogsHandler({
        logQueryService: new LogQueryService(accessLogWriter.getDatabase()),
        bodyStorage: {} as any,
        headerStorage: {} as any,
      });
      const responseJson = async (response: Response | Promise<Response>) => {
        const resolved = await response;
        return { status: resolved.status, body: await resolved.json() };
      };
      const ranges = ['1h', '12h', '24h'];
      const upstream = await Promise.all(ranges.flatMap((range) => [
        responseJson(statsHandler.getUpstreamDistribution(new Request(`http://localhost/api/stats/upstream-distribution?range=${range}`))),
        responseJson(statsHandler.getUpstreamFailures(new Request(`http://localhost/api/stats/upstream-failures?range=${range}`))),
        responseJson(statsHandler.getUpstreamStatusCodes(new Request(`http://localhost/api/stats/upstream-status-codes?range=${range}`))),
        ...(['all', 'success', 'failure'] as const).map((type) => responseJson(statsHandler.getUnifiedUpstreamStats(new Request(`http://localhost/api/stats/upstream-stats?range=${range}&type=${type}`)))),
      ]));
      const logs = [
        await responseJson(await logsHandler.getStats(new Request('http://localhost/api/logs/stats?startTime=0&endTime=1'))),
        await responseJson(await logsHandler.getTimeSeriesStats(new Request('http://localhost/api/logs/stats/timeseries?startTime=0&endTime=60000&interval=minute'))),
      ];
      return { upstream, logs };
    }

    if (scenario === 'managed') {
      let upstreamHits = 0;
      const upstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => {
          upstreamHits++;
          return new Response('must not reach managed upstream');
        },
      });
      servers.push(upstream);

      // Only the managed-control boundary is injected; client, handler, database and upstream are real.
      setPluginRegistry({
        getPluginStateSnapshot: () => ({
          pluginName: 'provider', discovery: 'discovered', validation: 'validated', persistedEnabled: 'enabled',
          manifest: {
            contributes: { endpointProviders: [{
              id: 'provider',
              profiles: { default: {
                origin: `http://127.0.0.1:${upstream.port}`,
                credentialPolicy: {
                  allowedOrigins: [`http://127.0.0.1:${upstream.port}`],
                  allowedRequests: [{ pathname: '/control-unavailable', methods: ['POST'] }],
                  allowedHeaderNames: ['authorization'],
                },
              } },
            }] },
          },
        }),
      } as any);
      const config = {
        services: [{
          id:'managed', name: 'managed',
          failover: { enabled: true, retry_on: [503] },
          endpoints: [{
            id: 'managed', target: `http://127.0.0.1:${upstream.port}`, priority: 0,
            plugins: [],
            provider: { plugin: 'provider', provider: 'provider', profile: 'default', ref: 'resource-1' },
          }, { id: 'fallback', target: `http://127.0.0.1:${upstream.port}`, priority: 1 }],
        }],
        routes: [{ path: '/control-unavailable', service_references:[{id:'ref-'+('managed'),service_id:'managed',position:0,weight:100,priority:1,is_disabled:false}] }],
      } as any;
      runtimeState.initialize(config);
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/control-unavailable`, {
        method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ input: 'test' }),
      });
      await response.arrayBuffer();
      await waitForLogs(accessLogWriter, '/control-unavailable', 1);
      const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
      return { status: response.status, upstreamHits, stats };
    }

    if (scenario === 'failover') {
      let upstreamHits = 0;
      const upstream = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch: () => new Response(upstreamHits++ === 0 ? 'retry' : 'ok', { status: upstreamHits === 1 ? 503 : 200 }),
      });
      servers.push(upstream);
      const config = {
        services: [{
          id:'failover', name: 'failover', failover: { enabled: true, retry_on: [503] },
          endpoints: [
            { id: 'first', target: `http://127.0.0.1:${upstream.port}`, priority: 0 },
            { id: 'second', target: `http://127.0.0.1:${upstream.port}`, priority: 1 },
          ],
        }],
        routes: [{ path: '/failover', service_references:[{id:'ref-'+('failover'),service_id:'failover',position:0,weight:100,priority:1,is_disabled:false}] }],
      } as any;
      runtimeState.initialize(config);
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/failover`, { method: 'POST', headers: { connection: 'close' }, body: '{}' });
      await response.text();
      await waitForLogs(accessLogWriter, '/failover', 2);
      const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
      return { status: response.status, upstreamHits, stats };
    }

    if (scenario.startsWith('finite-')) {
      const payload = 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"quota"}}}\n\n';
      const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0,
        fetch: () => new Response(payload, { status: scenario === 'finite-http500' ? 500 : 200,
          headers: { 'content-type': 'text/event-stream' } }) });
      servers.push(upstream);
      const endpoints = [{ target: `http://127.0.0.1:${upstream.port}` }];
      const config = (scenario === 'finite-recovery'
        ? { services: [{ id:'recovery', name: 'recovery', endpoints, failover: { enabled: true } }], routes: [{ path: '/finite', service_references:[{id:'ref-'+('recovery'),service_id:'recovery',position:0,weight:100,priority:1,is_disabled:false}] }] }
        : { routes: [{ path: '/finite', endpoints }] }) as AppConfig;
      runtimeState.initialize(config);
      if (scenario === 'finite-recovery') runtimeState.get('recovery')!.upstreams[0].status = 'HALF_OPEN';
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/finite`, { headers: { connection: 'close' } });
      const bytes = [...new Uint8Array(await response.arrayBuffer())];
      await waitForLogs(accessLogWriter, '/finite', 1);
      const query = new LogQueryService(accessLogWriter.getDatabase());
      return { status: response.status, bytes, expected: [...new Uint8Array(await new Response(payload).arrayBuffer())],
        stats: await query.getStats(), fileLogs: await fileLogs() };
    }

    if (scenario === 'cancelled' || scenario === 'timed-out' || scenario === 'pending' || scenario.startsWith('terminal-')) {
      let nextChunk: Timer | undefined;
      let interval: Timer | undefined;
      let upstreamHits = 0;
      const path = `/${scenario}`;
      let resolveDiscarded!: () => void;
      const discarded = new Promise<void>(resolve => { resolveDiscarded = resolve; });
      const stopChunks = () => { clearTimeout(nextChunk); clearInterval(interval); };
      cleanups.push(stopChunks);
      const payload = scenario === 'terminal-incomplete' ? 'data: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n'
        : (scenario === 'cancelled' || scenario === 'timed-out') ? 'data: first\n\n'
        : 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
      const upstream = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch: () => {
          upstreamHits++;
          if (scenario === 'terminal-failover' && upstreamHits === 1) return new Response(new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new TextEncoder().encode('retry')); },
            cancel() { resolveDiscarded(); },
          }), { status: 503 });
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              // No protocolCompletion plugin: these terminal-shaped bytes remain opaque.
              // Split framing and UTF-8 across chunks, keeping transport open until client cancellation.
              const bytes = new TextEncoder().encode(`: 中文\n\n${payload}`);
              controller.enqueue(bytes.slice(0, 3));
              nextChunk = setTimeout(() => {
                controller.enqueue(bytes.slice(3));
                interval = setInterval(() => controller.enqueue(new TextEncoder().encode(': keep-alive\n\n')), 100);
              }, 0);
            },
            cancel: stopChunks,
          }), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      servers.push(upstream);
      const config = {
        services: [{ id:'sse', name: 'sse',
          failover: scenario === 'terminal-failover' ? { enabled: true, retry_on: [503] } : undefined,
          endpoints: [{ id: 'sse', target: `http://127.0.0.1:${upstream.port}`, priority: 0 },
            ...(scenario === 'terminal-failover' ? [{ id: 'fallback', target: `http://127.0.0.1:${upstream.port}`, priority: 1 }] : [])],
        }],
        routes: [{ path, service_references:[{id:'ref-'+('sse'),service_id:'sse',position:0,weight:100,priority:1,is_disabled:false}], ...(scenario === 'timed-out' ? { timeouts: { request_ms: 100 } } : {}) }],
      } as any;
      runtimeState.initialize(config);
      const gateway = await serve(config);
      const controller = new AbortController();
      cleanups.push(() => controller.abort('fixture cleanup'));
      const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ stream: true }),
        signal: controller.signal,
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error('expected SSE body');
      let received = '';
      const decoder = new TextDecoder();
      while (!received.includes(payload)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('expected terminal payload before EOF');
        received += decoder.decode(chunk.value, { stream: true });
      }
      if (scenario === 'pending') {
        await accessLogWriter.flush();
        const before = await new LogQueryService(accessLogWriter.getDatabase()).query({ path });
        controller.abort('test client cancellation');
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
        await waitForLogs(accessLogWriter, path, 1);
        return { before, after: await new LogQueryService(accessLogWriter.getDatabase()).query({ path }) };
      }
      let readFailed = false;
      let beforeAbort;
      if (scenario === 'terminal-failover') {
        await discarded;
        await accessLogWriter.flush();
        beforeAbort = {
          attempts: accessLogWriter.getDatabase().query("SELECT access_id,parent_request_id,status,request_type,transport_outcome FROM access_logs WHERE path=? AND main_request=0 AND record_kind='attempt' AND request_type='retry' AND attempt_number=1 ORDER BY id").all(path),
          request: (await new LogQueryService(accessLogWriter.getDatabase()).query({ path })).data[0],
        };
      }
      if (scenario === 'timed-out') {
        try { while (!(await reader.read()).done) {} }
        catch { readFailed = true; }
      } else {
        controller.abort('test client cancellation');
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
      await waitForLogs(accessLogWriter, path, scenario === 'terminal-failover' ? 2 : 1);
      const query = new LogQueryService(accessLogWriter.getDatabase());
      const stats = await query.getStats();
      const upstreamStats = await query.getUnifiedUpstreamStats(0, Date.now(), 'all');
      const dashboard = await (await new StatsHandler(query).getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'))).json();
      return { status: response.status, stats, upstreamStats, upstreamHits, dashboard, readFailed, beforeAbort, request: (await query.query({ path })).data[0], payloadReceived: received.includes(payload) };
    }

    if (scenario === 'aborted') {
      const projected = Promise.withResolvers<{requestId:string;writing:Promise<void>}>();
      accessLogWriter.setProjectionSink(entry=>{
        const writing=fileLogWriter.write(entry);
        void writing.catch(()=>{});
        if(entry.path==='/aborted')projected.resolve({requestId:entry.requestId,writing});
      });
      let fallbackHits = 0;
      const pendingReceived = Promise.withResolvers<void>();
      const pending = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => {
        pendingReceived.resolve();
        return new Promise<Response>(() => {});
      } });
      const fallback = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { fallbackHits++; return new Response('unexpected'); } });
      servers.push(pending, fallback);
      const config = {
        services: [{ id:'aborted', name: 'aborted', failover: { enabled: true, retry_on: [503] }, endpoints: [
          { id: 'first', target: `http://127.0.0.1:${pending.port}`, priority: 0 },
          { id: 'second', target: `http://127.0.0.1:${fallback.port}`, priority: 1 },
        ] }],
        routes: [{ path: '/aborted', service_references:[{id:'ref-'+('aborted'),service_id:'aborted',position:0,weight:100,priority:1,is_disabled:false}] }],
      } as any;
      runtimeState.initialize(config);
      const gateway = await serve(config);
      const controller = new AbortController();
      cleanups.push(() => controller.abort('fixture cleanup'));
      const request = fetch(`http://127.0.0.1:${gateway.port}/aborted`, { method: 'POST', headers: { connection: 'close' }, body: '{}', signal: controller.signal });
      await Promise.race([pendingReceived.promise, request.then(() => { throw new Error('aborted fixture responded before reaching upstream'); })]);
      controller.abort('test abort');
      await request.catch(() => undefined);
      await waitForLogs(accessLogWriter, '/aborted', 1);
      const main = accessLogWriter.getDatabase().prepare<{request_id:string},[string]>(
        'SELECT request_id FROM access_logs WHERE path=? AND main_request=1').get('/aborted');
      let projectionTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([projected.promise.then(async projection=>{
          if(projection.requestId!==main?.request_id)throw new Error('aborted projection did not match the main request');
          await projection.writing;
        }),new Promise<never>((_,reject)=>{
          projectionTimer=setTimeout(()=>reject(new Error('aborted main JSONL write did not complete')),3000);
        })]);
      } finally { clearTimeout(projectionTimer); }
      const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
      return { fallbackHits, stats, fileLogs: await fileLogs() };
    }

    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('retry', { status: 503 }) });
    servers.push(upstream);
    const unavailable = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('unused') });
    const unavailablePort = unavailable.port;
    await unavailable.stop(true);
    const config = {
      services: [{
        id:'edges', name: 'edges', failover: { enabled: true, retry_on: [503] },
        endpoints: [
          { id: 'retry', target: `http://127.0.0.1:${upstream.port}`, priority: 0 },
          { id: 'throws', target: `http://127.0.0.1:${unavailablePort}`, priority: 1 },
        ],
      }],
      routes: [
        { path: '/before-attempt', endpoints: [] },
        { path: '/after-attempt', service_references:[{id:'ref-'+('edges'),service_id:'edges',position:0,weight:100,priority:1,is_disabled:false}] },
      ],
    } as any;
    runtimeState.initialize(config);
    const gateway = await serve(config);
    const before = await fetch(`http://127.0.0.1:${gateway.port}/before-attempt`, { headers: { connection: 'close' } });
    const after = await fetch(`http://127.0.0.1:${gateway.port}/after-attempt`, { headers: { connection: 'close' } });
    await before.text();
    await after.text();
    await waitForLogs(accessLogWriter, '/before-attempt', 1);
    await waitForLogs(accessLogWriter, '/after-attempt', 2);
    const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
    return { before: before.status, after: after.status, stats };
  } finally {
    const failures: unknown[] = [];
    const dispose = async (close: () => unknown) => {
      try { await close(); } catch (error) { failures.push(error); }
    };
    for (const cleanup of cleanups) await dispose(cleanup);
    for (const gateway of gateways) await dispose(() => gateway.stop());
    for (const server of servers) await dispose(() => server.stop(true));
    setPluginRegistry(null);
    setBoundControlClientProvider(null);
    runtimeState.cleanup();
    await dispose(() => accessLogWriter.close());
    await dispose(() => fileLogWriter.close());
    if (failures.length) throw new AggregateError(failures, 'stats scenario cleanup failed');
  }
}

async function runScenario(scenario: string): Promise<{ result: Record<string, any>; rows: (path: string) => AccessRow[]; database: Database }> {
  const root = await mkdtemp(join(tmpdir(), 'bungee-stats-outcomes-'));
  roots.push(root);
  const dbPath = join(root, 'access.db');
  await copyFile(templateDb, dbPath);
  const result = await exerciseScenario(scenario, dbPath, join(root, 'logs'));
  const database = new Database(dbPath, { readonly: true });
  databases.push(database);
  return {
    database,
    result,
    rows: (path) => database.query(`
      SELECT request_id, access_id, parent_request_id, status, request_type,
             protocol_outcome, protocol_code, transport_outcome, transport_code, is_failover_attempt, attempt_number
      FROM access_logs WHERE path = ? AND main_request=0 AND record_kind='attempt' ORDER BY id
    `).all(path) as AccessRow[],
  };
}

describe('stats request outcomes over real HTTP', () => {
  for (const scenario of ['finite-business', 'finite-http500', 'finite-recovery']) {
    test(`keeps HTTP and transport independent with exact opaque bytes: ${scenario}`, async () => {
      const { result, rows } = await runScenario(scenario);
      expect(result.status).toBe(scenario === 'finite-http500' ? 500 : 200);
      expect(result.bytes).toEqual(result.expected);
      expect(rows('/finite')).toEqual([expect.objectContaining({ transport_outcome: 'completed' })]);
      expect(result.stats.transportCounts).toEqual({ pending: 0, completed: 1, failed: 0, cancelled: 0, unknown: 0 });
       expect(result.fileLogs).toEqual([expect.objectContaining({transport:expect.objectContaining({transportType:'http',outcome:'completed'})})]);
    });
  }
  test('publishes in-progress metadata and replaces it with exactly one terminal row', async () => {
    const { result } = await runScenario('pending');
    expect(result.before.total).toBe(1);
    expect(result.before.data[0]).toMatchObject({transport:{outcome:'pending'},result:{state:'running'}});
    expect(result.after.total).toBe(1);
    expect(result.after.data[0]).toMatchObject({transport:{outcome:'cancelled'},result:{state:'cancelled'}});
  });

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
  });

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
  });

  test('counts an unclaimed client-aborted SSE request separately while preserving the interruption cause', async () => {
    const { result, rows } = await runScenario('cancelled');

    expect(result.status).toBe(200);
    expect(rows('/cancelled')).toEqual([expect.objectContaining({
      status: 200, request_type: 'final', protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled',
    })]);
    expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
    expect(result.dashboard.history.errors.reduce((sum: number, value: number) => sum + value, 0)).toBe(0);
    expect(result.dashboard.upstreams).toEqual([expect.objectContaining({failedRequests:0,status2xx:1,failed2xx:0,transportCounts:expect.objectContaining({cancelled:1})})]);
  });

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
  });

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
  });

  for (const scenario of ['terminal-responses', 'terminal-incomplete'] as const) {
    test(`records cancelled for opaque ${scenario} bytes followed by client abort`, async () => {
      const { result, rows } = await runScenario(scenario);
      expect(result.payloadReceived).toBe(true);
      expect(rows(`/${scenario}`)).toEqual([expect.objectContaining({
        status: 200, request_type: 'final', protocol_outcome: null, protocol_code: null, transport_outcome: 'cancelled',
      })]);
      expect(result.stats).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
      if (scenario === 'terminal-responses') {
        expect(result.upstreamStats).toEqual([expect.objectContaining({totalRequests:1,successRequests:0,failedRequests:0,transportCounts:expect.objectContaining({cancelled:1})})]);
      }
    });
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
  });

  test('records client abort as one final attempt without selecting fallback', async () => {
    const { result, rows } = await runScenario('aborted');
    const attempts = rows('/aborted');

    expect(result).toMatchObject({ fallbackHits: 0, stats: { totalRequests: 1, failedRequests: 0, requestCounts: { cancelled: 1 } } });
    expect(attempts).toEqual([expect.objectContaining({ request_type: 'final', parent_request_id: expect.any(String) })]);
    expect(result.fileLogs).toEqual([expect.objectContaining({
      transport: expect.objectContaining({ outcome: 'cancelled', code: 'client_cancelled', httpStatus: null }),
      result: { state: 'cancelled', basis: 'gateway', code: 'request_aborted' },
    })]);
  });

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
  });
});
