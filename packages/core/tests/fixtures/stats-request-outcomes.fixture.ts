import type { AppConfig } from '@jeffusion/bungee-types';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerRequestLogs } from '../helpers/request-log';
import { createLogGateway } from '../helpers/request-log-facts';
import { startAnonymousAdmission } from '../helpers/anonymous-admission';

type Scenario = 'managed' | 'failover' | 'cancelled' | 'timed-out' | 'edges' | 'aborted' | 'stats-api'
  | 'terminal-responses' | 'terminal-chat' | 'terminal-anthropic' | 'terminal-incomplete'
  | 'terminal-failed' | 'terminal-truncated' | 'terminal-failover' | 'finite-business' | 'finite-http500' | 'finite-binary' | 'finite-recovery' | 'pending';

const scenario = process.argv[2] as Scenario;
const accessDb = process.env.BUNGEE_ACCESS_DB_PATH;

if (!accessDb || !['managed', 'failover', 'cancelled', 'timed-out', 'edges', 'aborted', 'stats-api',
  'terminal-responses', 'terminal-chat', 'terminal-anthropic', 'terminal-incomplete',
  'terminal-failed', 'terminal-truncated', 'terminal-failover', 'finite-business', 'finite-http500', 'finite-binary', 'finite-recovery', 'pending'].includes(scenario)) {
  throw new Error('unknown stats request outcomes scenario');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForLogs(
  writer: typeof import('../../src/logger/access-log-writer').accessLogWriter,
  path: string,
  count: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    await writer.flush();
    const result = writer.getDatabase().prepare("SELECT SUM(main_request=1 AND result_state!='running') AS complete,SUM(main_request=0 AND record_kind='attempt') AS attempts FROM access_logs WHERE path=?").get(path) as { complete:number;attempts:number };
    if (result.complete>=1 && (count<=1 || result.attempts>=count)) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${count} access log(s) at ${path}`);
}

async function main(): Promise<void> {
  const { MigrationManager } = await import('../../src/migrations/migration-manager');
  const migration = await new MigrationManager(accessDb!).migrate();
  if (!migration.success) throw new Error(`migration failed: ${migration.error ?? 'unknown error'}`);

  const { accessLogWriter } = await import('../../src/logger/access-log-writer');
  const { fileLogWriter } = await import('../../src/logger/file-log-writer');
  accessLogWriter.setProjectionSink(entry=>{void fileLogWriter.write(entry);});
  const { handleRequest } = await import('../../src/worker/request/handler');
  const { createGatewayHooks, runWithGatewayHooks } = await import('../../src/gateway/runtime');
  const gatewayHooks = createGatewayHooks();
  registerRequestLogs(gatewayHooks);
  const logging = { accessLogWriter, fileLogWriter };
  const { initializeRuntimeState, runtimeState } = await import('../../src/worker/state/runtime-state');
  const { setPluginRegistry } = await import('../../src/worker/state/plugin-manager');
  const { setBoundControlClientProvider } = await import('../../src/config-worker/runtime-dependencies');
  const { LogQueryService } = await import('../../src/api/logs');

  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const gateways:Array<Awaited<ReturnType<typeof createLogGateway>>>=[];
  const cleanups: Array<() => void> = [];
  let closeAdmission: (() => Promise<void>) | undefined;
  const fileLogs = async () => {
    await fileLogWriter.flush();
    const dir = process.env.BUNGEE_FILE_LOG_DIR!;
    return readdirSync(dir).filter(name => name.startsWith('access-')).flatMap(name =>
      readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))).filter(entry=>entry.recordKind!=='attempt');
  };
  try {
    const serve = async (config: AppConfig) => {
      const server = await createLogGateway(accessLogWriter,(request,ownerId)=>runWithGatewayHooks(gatewayHooks, () => handleRequest(request,config,{servingRevision:1,logging:{...logging,ownerId}})));
      gateways.push(server);
      return server;
    };

    if (scenario === 'stats-api') {
      const { StatsHandler } = await import('../../src/api/handlers/stats');
      const { LogsHandler } = await import('../../src/api/handlers/logs');
      const statsHandler = new StatsHandler(new LogQueryService(accessLogWriter.getDatabase()));
      const logsHandler = new LogsHandler({
        logQueryService: new LogQueryService(accessLogWriter.getDatabase()),
        bodyStorage: {} as any,
        headerStorage: {} as any,
        cleanupService: {} as any,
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
      console.log(`RESULT:${JSON.stringify({ upstream, logs })}`);
      return;
    }

    closeAdmission = await startAnonymousAdmission();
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
            contributes: { upstreamSources: [{
              id: 'provider',
              credentialPolicy: {
                allowedOrigins: [`http://127.0.0.1:${upstream.port}`],
                allowedRequests: [{ pathname: '/control-unavailable', methods: ['POST'] }],
                allowedHeaderNames: ['authorization'],
              },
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
            plugins: [{ id: 'binding', name: 'provider', enabled: true, options: {} }],
            managedBy: { plugin: 'provider', contributionId: 'provider', bindingId: 'binding' },
          }, { id: 'fallback', target: `http://127.0.0.1:${upstream.port}`, priority: 1 }],
        }],
        routes: [{ path: '/control-unavailable', service_references:[{id:'ref-'+('managed'),service_id:'managed',position:0,weight:100,priority:1,is_disabled:false}] }],
      } as any;
      initializeRuntimeState(config);
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/control-unavailable`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: 'test' }),
      });
      await waitForLogs(accessLogWriter, '/control-unavailable', 1);
      const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
      console.log(`RESULT:${JSON.stringify({ status: response.status, upstreamHits, stats })}`);
      return;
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
      initializeRuntimeState(config);
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/failover`, { method: 'POST', body: '{}' });
      await response.text();
      await waitForLogs(accessLogWriter, '/failover', 2);
      const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
      console.log(`RESULT:${JSON.stringify({ status: response.status, upstreamHits, stats })}`);
      return;
    }

    if (scenario.startsWith('finite-')) {
      const payload = scenario === 'finite-binary' ? new Uint8Array([0, 255, 128, 13, 10])
        : 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"quota"}}}\n\n';
      const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0,
        fetch: () => new Response(payload, { status: scenario === 'finite-http500' ? 500 : 200,
          headers: { 'content-type': scenario === 'finite-binary' ? 'application/octet-stream' : 'text/event-stream' } }) });
      servers.push(upstream);
      const endpoints = [{ target: `http://127.0.0.1:${upstream.port}` }];
      const config = (scenario === 'finite-recovery'
        ? { services: [{ id:'recovery', name: 'recovery', endpoints, failover: { enabled: true } }], routes: [{ path: '/finite', service_references:[{id:'ref-'+('recovery'),service_id:'recovery',position:0,weight:100,priority:1,is_disabled:false}] }] }
        : { routes: [{ path: '/finite', endpoints }] }) as AppConfig;
      initializeRuntimeState(config);
      if (scenario === 'finite-recovery') runtimeState.get('recovery')!.upstreams[0].status = 'HALF_OPEN';
      const gateway = await serve(config);
      const response = await fetch(`http://127.0.0.1:${gateway.port}/finite`);
      const bytes = [...new Uint8Array(await response.arrayBuffer())];
      await waitForLogs(accessLogWriter, '/finite', 1);
      const query = new LogQueryService(accessLogWriter.getDatabase());
      console.log(`RESULT:${JSON.stringify({ status: response.status, bytes, expected: [...new Uint8Array(await new Response(payload).arrayBuffer())],
        stats: await query.getStats(), fileLogs: await fileLogs() })}`);
      return;
    }

    if (scenario === 'cancelled' || scenario === 'timed-out' || scenario === 'pending' || scenario.startsWith('terminal-')) {
      let interval: Timer | undefined;
      let upstreamHits = 0;
      const path = `/${scenario}`;
      let resolveDiscarded!: () => void;
      const discarded = new Promise<void>(resolve => { resolveDiscarded = resolve; });
      cleanups.push(() => { if (interval) clearInterval(interval); });
      const payload = scenario === 'terminal-chat' ? 'data: [DONE]\n\n'
        : scenario === 'terminal-anthropic' ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        : scenario === 'terminal-incomplete' ? 'data: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n'
        : scenario === 'terminal-failed' ? 'data: {"type":"response.failed","response":{"status":"failed"}}\n\ndata: [DONE]\n\n'
        : scenario === 'terminal-truncated' ? 'data: {"type":"response.completed","response":{"status":"completed"}}\n'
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
            setTimeout(() => {
              controller.enqueue(bytes.slice(3));
              interval = setInterval(() => controller.enqueue(new TextEncoder().encode(': keep-alive\n\n')), 100);
            }, 10);
          },
          cancel() {
            if (interval) clearInterval(interval);
          },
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
        routes: [{ path, service_references:[{id:'ref-'+('sse'),service_id:'sse',position:0,weight:100,priority:1,is_disabled:false}], ...(scenario === 'timed-out' ? { timeouts: { request_ms: 500 } } : {}) }],
      } as any;
      initializeRuntimeState(config);
      const gateway = await serve(config);
      const controller = new AbortController();
      cleanups.push(() => controller.abort('fixture cleanup'));
      const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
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
        await waitForLogs(accessLogWriter, path, 1);
        console.log(`RESULT:${JSON.stringify({ before, after: await new LogQueryService(accessLogWriter.getDatabase()).query({ path }) })}`);
        return;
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
      const { StatsHandler } = await import('../../src/api/handlers/stats');
      const dashboard = await (await new StatsHandler(query).getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'))).json();
      console.log(`RESULT:${JSON.stringify({ status: response.status, stats, upstreamStats, upstreamHits, dashboard, readFailed, beforeAbort, request: (await query.query({ path })).data[0], payloadReceived: received.includes(payload) })}`);
      return;
    }

    if (scenario === 'aborted') {
      const projected = Promise.withResolvers<{requestId:string;writing:Promise<void>}>();
      accessLogWriter.setProjectionSink(entry=>{
        const writing=fileLogWriter.write(entry);
        void writing.catch(()=>{});
        if(entry.path==='/aborted')projected.resolve({requestId:entry.requestId,writing});
      });
      let fallbackHits = 0;
      const pending = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise<Response>(() => {}) });
      const fallback = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { fallbackHits++; return new Response('unexpected'); } });
      servers.push(pending, fallback);
      const config = {
        services: [{ id:'aborted', name: 'aborted', failover: { enabled: true, retry_on: [503] }, endpoints: [
          { id: 'first', target: `http://127.0.0.1:${pending.port}`, priority: 0 },
          { id: 'second', target: `http://127.0.0.1:${fallback.port}`, priority: 1 },
        ] }],
        routes: [{ path: '/aborted', service_references:[{id:'ref-'+('aborted'),service_id:'aborted',position:0,weight:100,priority:1,is_disabled:false}] }],
      } as any;
      initializeRuntimeState(config);
      const gateway = await serve(config);
      const controller = new AbortController();
      const request = fetch(`http://127.0.0.1:${gateway.port}/aborted`, { method: 'POST', body: '{}', signal: controller.signal });
      await sleep(100);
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
      console.log(`RESULT:${JSON.stringify({ fallbackHits, stats, fileLogs: await fileLogs() })}`);
      return;
    }

    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('retry', { status: 503 }) });
    servers.push(upstream);
    const unavailable = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('unused') });
    const unavailablePort = unavailable.port;
    unavailable.stop(true);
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
    initializeRuntimeState(config);
    const gateway = await serve(config);
    const before = await fetch(`http://127.0.0.1:${gateway.port}/before-attempt`);
    const after = await fetch(`http://127.0.0.1:${gateway.port}/after-attempt`);
    await before.text();
    await after.text();
    await waitForLogs(accessLogWriter, '/before-attempt', 1);
    await waitForLogs(accessLogWriter, '/after-attempt', 2);
    const stats = await new LogQueryService(accessLogWriter.getDatabase()).getStats();
    console.log(`RESULT:${JSON.stringify({ before: before.status, after: after.status, stats })}`);
  } finally {
    for (const cleanup of cleanups) cleanup();
    setPluginRegistry(null);
    setBoundControlClientProvider(null);
    runtimeState.clear();
    for(const gateway of gateways)await gateway.stop();
    await closeAdmission?.();
    for (const server of servers) {
      try { server.stop(true); } catch { /* best-effort fixture teardown */ }
    }
    await accessLogWriter.close();await fileLogWriter.close();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
