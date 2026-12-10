import { registerRequestLogs } from '../helpers/request-log';
import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
const { dataPlaneBodyLogDir, dataPlaneFileLogDir } = dataPlaneRuntime;
import {startAnonymousAdmission} from '../helpers/anonymous-admission';
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { AppConfig } from '@jeffusion/bungee-types';

const { BodyStorageManager } = await import('../../src/logger/body-storage');
const { ScopedPluginRegistry, setScopedPluginRegistry } = await import('../../src/scoped-plugin-registry');
const { createIngressPublicListener } = await import('../../src/public-listener');
const { restoreWorkerTransportRequest } = await import('../../src/config-worker/private-transport');
import { TEST_WORKER_TRANSPORT_SECRET } from '../fixtures/config-worker-private-transport';
import { localAdmissionSelector, servingWorker } from '../fixtures/public-listener';

test('OAuth HTTP and SSE diagnostics reach clients and durable logs with independent body logging', async () => {

  const [{ handleRequest }, { createRuntimeStateStore }, { accessLogWriter }, { fileLogWriter }] = await Promise.all([
    import('../../src/worker/request/handler'), import('../../src/worker/state/runtime-state'),
    import('../../src/logger/access-log-writer'), import('../../src/logger/file-log-writer'),
  ]);
  const runtimeState = createRuntimeStateStore();
  const originalFetch = global.fetch;
  const routeId = '/codex-diagnostics/responses';
  const bodyStorage = new BodyStorageManager({ enabled: true, maxSize: 1024 * 1024 }, dataPlaneBodyLogDir);
  const config: AppConfig = {
    logging: { body: { enabled: true, max_size: 1024 * 1024, retention_days: 1 } },
    services: [{ id:'diagnostics', name: 'diagnostics', failover: { enabled: true, retry_on: [503] },
      endpoints: [{ id: 'primary', target: 'https://chatgpt.com' }] }],
    routes: [{ path: routeId, service_references:[{id:'ref-'+('diagnostics'),service_id:'diagnostics',position:0,weight:100,priority:1,is_disabled:false}], path_rewrite: { '^/codex-diagnostics': '' } }],
  };
  let httpError = false;
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    await req.arrayBuffer();
    const error = { code: httpError ? 'usage_limit_reached' : 'server_error', type: 'upstream_error', message: 'Retry later at /v1?customer=diagnostic_sentinel; Bearer private-token' };
    return httpError
      ? new Response(JSON.stringify({ error, request: 'private-payload' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } })
      : new Response(`data: {"type":"response.created","response":{"id":"r1"}}\n\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error, output: 'private-payload' } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } });
  global.fetch = ((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return originalFetch(url.hostname === 'chatgpt.com' ? `http://127.0.0.1:${upstream.port}${url.pathname}` : input, init);
  }) as typeof fetch;
  const registry = new ScopedPluginRegistry(fileURLToPath(new URL('../../../../', import.meta.url)));
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const restored = restoreWorkerTransportRequest(req, TEST_WORKER_TRANSPORT_SECRET);
    return restored.ok ? handleRequest(restored.request, config, { runtimeState, logging: { accessLogWriter, fileLogWriter, bodyStorage } })
      : new Response(null, { status: restored.status });
  } });
  const listener = createIngressPublicListener({ admission: localAdmissionSelector(() => servingWorker(0, worker.port!)),
    transportSecret: TEST_WORKER_TRANSPORT_SECRET, hostname: '127.0.0.1', port: 0 });
  const stopAdmission = await startAnonymousAdmission();
  listener.start();
  try {
    await registry.createInstance({ type: 'upstream', routeId, upstreamId: 'primary' }, { name: 'chatgpt-oauth', options: { accountRef: 'diagnostic-account' } } as any);
    registerRequestLogs(registry.getGatewayHooks(), { sse: true });
    setScopedPluginRegistry(registry);
    for (const scenario of [
      { httpError: false, stream: true, failover: true },
      { httpError: false, stream: false, failover: true },
      { httpError: false, stream: false, failover: false },
      { httpError: true, stream: true, failover: true },
    ]) {
      httpError = scenario.httpError;
      config.services![0].failover!.enabled = scenario.failover;
      runtimeState.initialize(config);
      const response = await originalFetch(`http://127.0.0.1:${listener.port}${routeId}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'codex', stream: scenario.stream, input: 'hi' }),
      });
      const text = await response.text();
      const code = httpError ? 'usage_limit_reached' : 'server_error';
      const expectedStatus = httpError ? 429 : scenario.stream ? 200 : 502;
      expect(response.status).toBe(expectedStatus);
      expect(text).toContain(code);
      expect(text).not.toContain('private-token');
      expect(text).not.toContain('private-payload');
      const { flushBodyCaptures } = await import('../../src/logger/body-capture');
      await flushBodyCaptures();
      await accessLogWriter.flush();
      const row = accessLogWriter.getDatabase().query("SELECT * FROM access_logs WHERE path=? AND record_kind = 'attempt' ORDER BY id DESC LIMIT 1").get(routeId) as Record<string, any>;
      expect(row).toMatchObject({ record_kind: 'attempt', status: httpError ? 429 : 200, protocol_outcome: 'failed', protocol_code: httpError ? 'upstream_http_error' : 'failed' });
      expect(row.error_message).toContain(code);
      expect(row.error_message).toContain('Retry later');
      expect(row.error_message).not.toContain('private-token');
      expect(row.error_message).toContain('/v1');
      expect(row.error_message).not.toContain('diagnostic_sentinel');
      expect(row.processing_steps).not.toContain('diagnostic_sentinel');
      expect(JSON.parse(row.processing_steps)).toContainEqual(expect.objectContaining({ step: 'response_error', detail: expect.objectContaining({ source: 'upstream', code }) }));
      expect(row.resp_body_id).toBeString();
      const loaded = await bodyStorage.load(row.resp_body_id);
      expect(loaded.found).toBeTrue();if(!loaded.found)throw new Error('expected persisted body');
      const recorded=loaded.value;
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        expect(recorded).toEqual(text.trim().split('\n\n').map(frame => ({
          event: frame.match(/^event: (.*)$/m)?.[1] ?? 'message',
          data: JSON.parse(frame.match(/^data: (.*)$/m)![1]),
        })));
      } else {
        expect(typeof recorded === 'string' ? recorded : JSON.stringify(recorded)).toBe(text);
      }
      await fileLogWriter.flush();
      const lines = (await Bun.file(join(dataPlaneFileLogDir, `access-${new Date().toISOString().slice(0, 10)}.log`)).text()).trim().split('\n');
      const entry = lines.map(line => JSON.parse(line)).find(entry => entry.requestId === row.request_id);
      expect(entry).toMatchObject({ recordKind: 'attempt', status: httpError ? 429 : 200, protocolOutcome: 'failed', protocolCode: row.protocol_code, errorMessage: row.error_message });
      expect(entry).not.toHaveProperty('success');
      expect(JSON.stringify(entry)).not.toContain('diagnostic_sentinel');
      expect(runtimeState.getActiveRequestCount('diagnostics', 'primary')).toBe(0);
    }
  } finally {
    await stopAdmission();
    global.fetch = originalFetch;
    await listener.stop(); await worker.stop(true); await upstream.stop(true);
    setScopedPluginRegistry(null); runtimeState.cleanup(); await registry.destroy();
    await accessLogWriter.flush();
    accessLogWriter.getDatabase().query('DELETE FROM access_logs WHERE path=?').run(routeId);
  }
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
