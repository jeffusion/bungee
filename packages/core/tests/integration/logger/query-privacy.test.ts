import { expect, spyOn, test } from 'bun:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '@jeffusion/bungee-types';
import { startAnonymousAdmission } from '../../helpers/anonymous-admission';
import { createDataPlaneRuntime } from '../../helpers/data-plane-runtime';
import { registerRequestLogs } from '../../helpers/request-log';
import { logOwner } from '../../helpers/request-log-facts';
import { TEST_WORKER_TRANSPORT_SECRET } from '../../fixtures/config-worker-private-transport';
import { localAdmissionSelector, servingWorker } from '../../fixtures/public-listener';

test('request query strings travel through HTTP retries and WebSocket handshakes without entering logs', async () => {
  const runtime = await createDataPlaneRuntime();
  const [
    { accessLogWriter }, { fileLogWriter }, { flushBodyCaptures }, { HeaderStorageManager }, { LogQueryService },
    { createGatewayHooks, runGatewayRequest, runGatewayWebSocket, runWithGatewayHooks },
    { createIngressPublicListener }, { createWebSocketBridge, isWebSocketUpgradeRequest },
    { restoreWorkerTransportRequest }, { logger },
  ] = await Promise.all([
    import('../../../src/logger/access-log-writer'), import('../../../src/logger/file-log-writer'),
    import('../../../src/logger/body-capture'), import('../../../src/logger/header-storage'),
    import('../../../src/api/logs'), import('../../../src/gateway/runtime'), import('../../../src/public-listener'),
    import('../../../src/websocket'), import('../../../src/config-worker/private-transport'), import('../../../src/logger'),
  ]);
  const input = 'query-privacy-incoming';
  const injected = 'query-privacy-rule';
  const configured = 'query-privacy-endpoint';
  const returned = 'query-privacy-location';
  const rejected = 'query-privacy-rejected';
  const searches: string[] = [];
  const referer = `https://fixture.test/source?token=${input}`;
  const location = `/destination?code=${returned}`;
  const link = `</next?cursor=${returned}>; rel="next", <https://fixture.test/prev?cursor=${input}>; rel="prev"`;
  const upstream = Bun.serve({
    hostname: '127.0.0.1', port: 0, websocket: { message() {} },
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname !== '/http' && url.pathname !== '/socket') return new Response(null, { status: 404 });
      searches.push(url.search);
      if (url.pathname === '/socket') {
        if (server.upgrade(request, { data: null })) return;
        return new Response(null, { status: 400 });
      }
      if (searches.length === 1) return new Response('retry', { status: 503 });
      if (request.headers.get('referer') !== referer) return new Response(null, { status: 400 });
      return new Response('done', { headers: { location, link } });
    },
  });
  const config: AppConfig = { routes: [
    { path: '/http', request: { query: { add: { injected } } }, retry: { enabled: true, max_retries: 1, retry_on: [503] },
      endpoints: [{ id: 'primary', target: `${upstream.url.origin}/?endpoint=${configured}` }] },
    { path: '/socket', websocket: { enabled: true }, endpoints: [{ target: upstream.url.origin }] },
  ] };
  const stopAdmission = await startAnonymousAdmission();
  const hooks = createGatewayHooks();
  registerRequestLogs(hooks);
  const bridge = createWebSocketBridge();
  const headerStorage = new HeaderStorageManager({}, runtime.dataPlaneHeaderLogDir);
  let selected: ReturnType<typeof servingWorker> | null;
  const completion: Promise<void>[] = [];
  const worker = Bun.serve({
    hostname: '127.0.0.1', port: 0, websocket: bridge.websocket,
    async fetch(nativeRequest, server) {
      const restored = restoreWorkerTransportRequest(nativeRequest, TEST_WORKER_TRANSPORT_SECRET);
      if (!restored.ok) return new Response(null, { status: restored.status });
      const { request } = restored;
      const logging = { ownerId: observationOwnerId, accessLogWriter, fileLogWriter, headerStorage };
      return runWithGatewayHooks(hooks, async () => isWebSocketUpgradeRequest(nativeRequest)
        ? (await runGatewayWebSocket({ request, nativeRequest, server, config, bridge, logging, servingRevision: 1,
          retain: promise => { completion.push(promise); } })).response
        : runGatewayRequest(request, config, { logging }));
    },
  });
  selected = servingWorker(0, worker.port!);
  const observationOwnerId = `${selected.process.identity.worker_instance_id}:${selected.boot_nonce}`;
  const listener = createIngressPublicListener({
    admission: { ...localAdmissionSelector(() => selected), requestLoggingEnabled: true },
    ownerId: logOwner(1), requestLogWriter: accessLogWriter, transportSecret: TEST_WORKER_TRANSPORT_SECRET,
    hostname: '127.0.0.1', port: 0,
  });
  accessLogWriter.setProjectionSink(entry => { void fileLogWriter.write(entry); });
  const debug = spyOn(logger, 'debug');
  const info = spyOn(logger, 'info');
  const warn = spyOn(logger, 'warn');
  const error = spyOn(logger, 'error');
  try {
    listener.start();
    const address = `127.0.0.1:${listener.port}`;
    const response = await fetch(`http://${address}/http?api_key=${input}`, { headers: { referer } });
    expect(response.headers.get('location')).toBe(location);
    expect(response.headers.get('link')).toBe(link);
    expect(await response.text()).toBe('done');
    expect(searches).toEqual([`?api_key=${input}&injected=${injected}`, `?api_key=${input}&injected=${injected}`]);

    await new Promise<void>((resolve, reject) => {
      const client = new WebSocket(`ws://${address}/socket?api_key=${input}`);
      client.onopen = () => client.close();
      client.onerror = () => reject(new Error('Fixture WebSocket did not open'));
      client.onclose = event => event.wasClean ? resolve() : reject(new Error('Fixture WebSocket did not close cleanly'));
    });
    expect(searches.at(-1)).toBe(`?api_key=${input}`);

    selected = null;
    const failed = await fetch(`http://${address}/unavailable?api_key=${rejected}`);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'service_unavailable' });
    const failedUpgrade = await fetch(`http://${address}/socket-unavailable?api_key=${rejected}`, { headers: {
      connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    } });
    expect(failedUpgrade.status).toBe(503);
    expect(await failedUpgrade.json()).toEqual({ error: 'service_unavailable' });
    await listener.stop();
    await bridge.stop();
    await Promise.all(completion);
    await flushBodyCaptures();
    await accessLogWriter.flush();
    await fileLogWriter.flush();

    const db = accessLogWriter.getDatabase();
    const query = new LogQueryService(db);
    const main = (await query.query()).data;
    expect(main.map(entry => entry.path).sort()).toEqual(['/http', '/socket', '/socket-unavailable', '/unavailable']);
    const http = main.find(entry => entry.path === '/http')!;
    const chain = await query.getChainDetail(http.requestId);
    expect(chain?.attempts.map(entry => entry.status)).toEqual([503, 200]);
    const socket = main.find(entry => entry.path === '/socket')!;
    const socketChain = await query.getChainDetail(socket.requestId);
    expect(socketChain?.attempts).toHaveLength(1);
    expect(socketChain?.attempts[0]?.upstream).toBe(`ws://${upstream.url.host}/socket`);
    const final = chain?.attempts[1]!;
    expect(await headerStorage.load(final.originalReqHeaderId!)).toMatchObject({ referer: 'https://fixture.test/source' });
    expect(await headerStorage.load(final.reqHeaderId!)).toMatchObject({ referer: 'https://fixture.test/source' });
    expect(await headerStorage.load(final.respHeaderId!)).toMatchObject({
      location: '/destination',
      link: '</next>; rel="next", <https://fixture.test/prev>; rel="prev"',
    });

    const jsonl = (await Promise.all((await readdir(runtime.dataPlaneFileLogDir))
      .filter(name => name.endsWith('.log'))
      .map(name => readFile(join(runtime.dataPlaneFileLogDir, name), 'utf8')))).join('');
    const fileRecords = jsonl.trim().split('\n').map(line => JSON.parse(line));
    expect(fileRecords).toEqual(expect.arrayContaining([
      ...main.map(entry => expect.objectContaining({ requestId: entry.requestId })),
      expect.objectContaining({ requestId: chain?.attempts[0]?.requestId }),
      expect.objectContaining({ requestId: final.requestId }),
    ]));
    expect(debug.mock.calls.some(([, message]) => message === "Applied query 'add' rule")).toBe(true);
    const surfaces = [db.query('SELECT * FROM access_logs').all(), db.query('SELECT * FROM request_log_facts').all(),
      await query.exportLogs(), await query.exportLogs({}, 'csv'), jsonl, [...debug.mock.calls, ...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]];
    for (const records of surfaces) {
      for (const sentinel of [input, injected, configured, returned, rejected]) {
        expect(JSON.stringify(records)).not.toContain(sentinel);
      }
    }
  } finally {
    debug.mockRestore();
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
    await listener.stop();
    await bridge.stop();
    await Promise.all([worker.stop(true), upstream.stop(true)]);
    await stopAdmission();
    await runtime.close();
  }
});
