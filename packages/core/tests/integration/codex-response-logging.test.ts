import { registerRequestLogs } from '../helpers/request-log';
import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
const { dataPlaneBodyLogDir } = dataPlaneRuntime;
import {startAnonymousAdmission} from '../helpers/anonymous-admission';
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '@jeffusion/bungee-types';

const { BodyStorageManager } = await import('../../src/logger/body-storage');
const { ScopedPluginRegistry, setScopedPluginRegistry } = await import('../../src/scoped-plugin-registry');
const { createIngressPublicListener } = await import('../../src/public-listener');
const { restoreWorkerTransportRequest } = await import('../../src/config-worker/private-transport');
import { TEST_WORKER_TRANSPORT_SECRET } from '../fixtures/config-worker-private-transport';
import { localAdmissionSelector, servingWorker } from '../fixtures/public-listener';

// The core body service owns SSE framing and uses the configured body limit.
const SSE_FRAME_LIMIT_BYTES = 1024 * 1024;
const RESPONSE_PAYLOAD_BYTES = 768 * 1024;
const BODY_LOG_LIMIT_BYTES = 256 * 1024;

test('Codex large response and durable failure diagnostics survive with bounded independent body logging', async () => {

  const [{ handleRequest }, { createRuntimeStateStore }, { accessLogWriter }, { fileLogWriter }, { flushBodyCaptures }] = await Promise.all([
    import('../../src/worker/request/handler'),
    import('../../src/worker/state/runtime-state'),
    import('../../src/logger/access-log-writer'),
    import('../../src/logger/file-log-writer'),
    import('../../src/logger/body-capture'),
  ]);
  const runtimeState = createRuntimeStateStore();
  const originalFetch = global.fetch;
  const bodyStorage = new BodyStorageManager({ enabled: true, maxSize: BODY_LOG_LIMIT_BYTES }, dataPlaneBodyLogDir);
  const routeId = '/codex/responses';
  let upstreamRequests = 0;
  let eventSize = RESPONSE_PAYLOAD_BYTES;
  let oversizedFrameGate: Promise<void> | undefined;
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    await req.arrayBuffer();
    upstreamRequests++;
    const encoder = new TextEncoder();
    const gate = oversizedFrameGate;
    const prefix = encoder.encode('data: {"type":"response.created","response":{"id":"replay"}}\n\n');
    const bytes = encoder.encode([
      eventSize > SSE_FRAME_LIMIT_BYTES ? ':'.repeat(eventSize) + '\n\n' : `data: ${JSON.stringify({ type: 'response.output_item.done', item: {
        type: 'reasoning', encrypted_content: 'x'.repeat(eventSize),
      } })}\n\n`,
      'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
      'data: [DONE]\n\n',
    ].join(''));
    let offset = 0;
    let sentPrefix = false;
    return new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
      if (!sentPrefix) {
        sentPrefix = true;
        controller.enqueue(prefix);
        return;
      }
      // Make this a stream failure after public response headers, not an upstream setup failure.
      if (gate) await gate;
      if (offset === bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.subarray(offset, offset + 64 * 1024));
      offset = Math.min(bytes.length, offset + 64 * 1024);
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  // Route the provider hostname to a local mock. Both transport hops still use HTTP.
  global.fetch = ((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return originalFetch(url.hostname === 'chatgpt.com' ? `http://127.0.0.1:${upstream.port}${url.pathname}` : input, init);
  }) as typeof fetch;
  const config: AppConfig = {
    body_parser_limit: '1mb',
    logging: { body: { enabled: true, max_size: BODY_LOG_LIMIT_BYTES, retention_days: 1 } },
    services: [{ id:'response-replay', name: 'response-replay', endpoints: [{ id: 'primary', target: 'https://chatgpt.com' }] }],
    routes: [{ path: routeId, service_references:[{id:'ref-'+('response-replay'),service_id:'response-replay',position:0,weight:100,priority:1,is_disabled:false}], path_rewrite: { '^/codex': '' } }],
  };
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: Number.MAX_SAFE_INTEGER, fetch(req) {
    const restored = restoreWorkerTransportRequest(req, TEST_WORKER_TRANSPORT_SECRET);
    return restored.ok
      ? handleRequest(restored.request, config, { runtimeState, logging: { accessLogWriter, fileLogWriter, bodyStorage } })
      : new Response(null, { status: restored.status });
  } });
  const listener = createIngressPublicListener({
    admission: localAdmissionSelector(() => servingWorker(0, worker.port!)),
    transportSecret: TEST_WORKER_TRANSPORT_SECRET, hostname: '127.0.0.1', port: 0,
  });
  const stopAdmission = await startAnonymousAdmission();
  listener.start();
  try {
    for (const limited of [false, true]) {
      const registry = new ScopedPluginRegistry(fileURLToPath(new URL('../../../../', import.meta.url)));
      await registry.createInstance({ type: 'upstream', routeId, upstreamId: 'primary' }, {
        name: 'chatgpt-oauth', options: { accountRef: 'replay-account' },
      } as any);
      registerRequestLogs(registry.getGatewayHooks(), { sse: true });
      setScopedPluginRegistry(registry);
      runtimeState.initialize(config);
      eventSize = limited ? SSE_FRAME_LIMIT_BYTES + 1 : RESPONSE_PAYLOAD_BYTES;
      const releaseOversizedFrame = limited ? Promise.withResolvers<void>() : undefined;
      oversizedFrameGate = releaseOversizedFrame?.promise;
      try {
        const response = await originalFetch(`http://127.0.0.1:${listener.port}${routeId}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'codex', stream: true, input: limited ? 'hi' : 'x'.repeat(RESPONSE_PAYLOAD_BYTES) }),
        });
        expect(response.status).toBe(200);
        if (limited) {
          releaseOversizedFrame!.resolve();
          await expect(response.text()).rejects.toBeInstanceOf(Error);
        } else {
          const text = await response.text();
          expect(text.length).toBeGreaterThan(RESPONSE_PAYLOAD_BYTES);
          expect(text).toContain('response.completed');
        }
        await flushBodyCaptures();
        await accessLogWriter.flush();
        const row = accessLogWriter.getDatabase().query("SELECT * FROM access_logs WHERE path=? AND record_kind = 'attempt' ORDER BY id DESC LIMIT 1").get(routeId) as Record<string, any>;
        expect(row).toMatchObject({ record_kind: 'attempt', status: 200, protocol_outcome: limited ? null : 'completed', transport_outcome: limited ? 'failed' : 'completed' });
        expect(row.resp_body_id).toBeNull();
        expect(JSON.parse(row.processing_steps)).toContainEqual(expect.objectContaining({ step: 'body_logging_incomplete', detail: expect.objectContaining({ observer_incomplete: true }) }));
        if (limited) {
          expect(row.protocol_code).toBeNull();
          expect(row.error_message).toBe('Response stream failed (body_limit)');
        } else {
          expect(row.original_req_body_id).toBeNull();
          expect(JSON.parse(row.processing_steps)).toContainEqual(expect.objectContaining({
            step: 'body_logging_incomplete', detail: expect.objectContaining({ direction: 'original-request', reason: 'size_limit' }),
          }));
        }
        expect(runtimeState.getActiveRequestCount('response-replay', 'primary')).toBe(0);
      } finally {
        releaseOversizedFrame?.resolve();
        oversizedFrameGate = undefined;
        runtimeState.cleanup();
        setScopedPluginRegistry(null);
        await registry.destroy();
      }
    }
    expect(upstreamRequests).toBe(2);
  } finally {
    await stopAdmission();
    global.fetch = originalFetch;
    await listener.stop();
    await worker.stop(true);
    await upstream.stop(true);
    await accessLogWriter.flush();
    accessLogWriter.getDatabase().query('DELETE FROM access_logs WHERE path=?').run(routeId);
  }
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
