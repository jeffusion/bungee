import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { createServer } from 'node:http';
import type { AppConfig } from '@jeffusion/bungee-types';
import { parseLogSse, parseLogText, registerRequestLogs, requestLogWriter } from '../../helpers/request-log';
import { createLogGateway } from '../../helpers/request-log-facts';

const { makeCanonicalTempDir } = await import('../../../../../tests/helpers/canonical-temp');


const { accessLogWriter } = await import('../../../src/logger/access-log-writer');
const { RequestLogger } = await import('../../../src/logger/request-logger');
const { BodyStorageManager } = await import('../../../src/logger/body-storage');
const { captureBody, flushBodyCaptures } = await import('../../../src/logger/body-capture');
const { handleRequest: requestHandler } = await import('../../../src/worker/request/handler');
const { createGatewayHooks, runWithGatewayHooks } = await import('../../../src/gateway/runtime');
const gatewayHooks = createGatewayHooks();
registerRequestLogs(gatewayHooks);
const handleRequest: typeof requestHandler = (...args) => runWithGatewayHooks(gatewayHooks, () => requestHandler(...args));
const withSseBodyParser = ({ contentType }: { contentType: string }) =>
  contentType.startsWith('text/event-stream') ? parseLogSse : undefined;
const encoder = new TextEncoder();
const roots: string[] = [];
const requestIds: string[] = [];
const maxBytes = 5 * 1024 * 1024;

async function setup(maxSize = maxBytes) {
  // macOS temporary paths can contain symlink ancestors; storage requires physical paths.
  const root = makeCanonicalTempDir('bungee-body-log-bypass');
  roots.push(root);
  const storage = new BodyStorageManager({ enabled: true, maxSize }, root);
   const logging = { accessLogWriter: {
    ...requestLogWriter,
    writeAttempt(entry: Parameters<typeof accessLogWriter.writeAttempt>[0]) {
      if (!requestIds.includes(entry.requestId)) requestIds.push(entry.requestId);
      accessLogWriter.writeAttempt(entry);
    },
  }, fileLogWriter: { write() {} }, bodyStorage: storage };
  const config = (target: string, route = {}): AppConfig => ({
    logging: { body: { enabled: true, max_size: maxSize, retention_days: 1 } },
    routes: [{ path: '/test', ...route, endpoints: [{ target }] }],
  });
  const rows = async () => {
    await flushBodyCaptures();
    await accessLogWriter.flush();
    return requestIds.map(id => accessLogWriter.getDatabase().query('SELECT * FROM access_logs WHERE request_id=?').get(id) as Record<string, any>);
  };
  return { storage, logging, config, rows };
}

afterEach(async () => {
  await flushBodyCaptures();
  await accessLogWriter.flush();
  for (const id of requestIds.splice(0)) {
    accessLogWriter.getDatabase().query('DELETE FROM request_log_facts WHERE request_id=?').run(id);
    accessLogWriter.getDatabase().query('DELETE FROM access_logs WHERE request_id=?').run(id);
  }
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

test('models-sized opaque response is logged without a body demand', async () => {
  const { logging, storage, config, rows } = await setup();
  const text = JSON.stringify({ models: 'x'.repeat(613_950) });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(text, { headers: { 'content-type': 'application/json' } }) });
  try {
    const response = await handleRequest(new Request('http://gateway/test/models'), config(server.url.origin), { logging });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(text);
    const [row] = await rows();
    expect(await storage.load(row.resp_body_id)).toEqual({found:true,value:JSON.parse(text)});
    const steps = JSON.parse(row.processing_steps);
    expect(steps).toContainEqual(expect.objectContaining({ step: 'response_body_plan', detail: expect.objectContaining({ mode: 'opaque-stream', reasons: [] }) }));
    expect(steps.some((step: any) => step.step === 'body_logging_incomplete')).toBe(false);
  } finally { await server.stop(true); }
});

test('media type selects the body parser independently of the final outbound Accept', async () => {
  const { logging, storage, config, rows } = await setup();
  const text = ': ping\nevent: named\ndata: {"x":1}\n\ndata: [DONE]\n\n';
  let seenAccept: string | null = null;
  let payload = text;
  let media = '';
  // Node's HTTP server leaves Content-Type absent; Bun Response infers a type.
  const server = createServer(async (req, res) => {
    seenAccept = req.headers.accept ?? null;
    for await (const _ of req) { /* finish the upload before responding */ }
    if (media) res.setHeader('content-type', media);
    res.end(payload);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const cases = [
      { accept: 'text/event-stream', payload: text, media: '', expected: null },
      { accept: 'text/event-stream', payload: 'upstream failed', media: '', expected: null },
      { accept: 'text/event-stream', payload: text, media: 'text/plain', expected: text },
      { accept: 'application/json', payload: text, media: '', expected: null },
    ];
    for (const fixture of cases) {
      payload = fixture.payload; media = fixture.media;
      // Request rules overwrite the incoming Accept without changing the logging policy.
      const response = await handleRequest(new Request('http://gateway/test', { method: 'POST', body: '{"x":1}',
        headers: { accept: 'application/json', 'content-type': 'application/json' } }),
        config(target, { request: { headers: { replace: { Accept: fixture.accept } } } }), { logging });
      expect<string | null>(seenAccept).toBe(fixture.accept);
      expect(response.headers.get('content-type')).toBe(media || null);
      expect(await response.text()).toBe(payload);
      const row = (await rows()).at(-1)!;
      if (fixture.expected === null) expect(row.resp_body_id).toBeNull();
      else expect(await storage.load(row.resp_body_id)).toEqual({found:true,value:fixture.expected});
      expect(await storage.load(row.req_body_id)).toEqual({found:true,value:{ x: 1 }});
      expect(JSON.parse(row.processing_steps).some((step: any) => step.step === 'body_logging_incomplete')).toBe(false);
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('opaque request and response logging preserve compressed, malformed and binary wire bytes', async () => {
  const { logging, storage, config, rows } = await setup();
  let forwarded: Uint8Array<ArrayBuffer> | undefined;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    forwarded = new Uint8Array(await req.arrayBuffer());
    return new Response(forwarded, { headers: req.headers });
  } });
  try {
    const plain = '{ "model": "m" }';
    const cases = [
      { bytes: gzipSync(encoder.encode(plain)), coding: 'gzip', expected: JSON.parse(plain) },
      { bytes: zstdCompressSync(encoder.encode(plain)), coding: 'zstd', expected: JSON.parse(plain) },
      { bytes: encoder.encode('{bad'), coding: '', expected: null },
      { bytes: new Uint8Array([255, 128, 0, 1]), coding: 'unknown', expected: null },
    ];
    for (const { bytes, coding, expected } of cases) {
      const response = await handleRequest(new Request('http://gateway/test', { method: 'POST', body: Uint8Array.from(bytes),
        headers: { 'content-type': 'application/json', ...(coding ? { 'content-encoding': coding } : {}) } }), config(server.url.origin), { logging });
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
      expect(forwarded).toEqual(new Uint8Array(bytes));
      const row = (await rows()).at(-1)!;
      for (const field of ['req_body_id', 'original_req_body_id', 'resp_body_id']) {
        if (expected === null) expect(row[field]).toBeNull();
        else expect(await storage.load(row[field])).toEqual({found:true,value:expected});
      }
    }
  } finally { await server.stop(true); }
});

test('body modifications log the final request and response while retaining the original request', async () => {
  const { logging, storage, config, rows } = await setup();
  const original = '{ "x": 1 }';
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) { return new Response(await req.text(), { headers: { 'content-type': 'application/json' } }); } });
  try {
    const response = await handleRequest(new Request('http://gateway/test', { method: 'POST', body: original, headers: { 'content-type': 'application/json' } }),
      config(server.url.origin, { request: { body: { add: { x: 2 } } }, response: { body: { add: { x: 3, flag: false } } } }), { logging });
    expect(await response.json()).toEqual({ x: 3, flag: false });
    const [row] = await rows();
    expect(await storage.load(row.original_req_body_id)).toEqual({found:true,value:{ x: 1 }});
    expect(await storage.load(row.req_body_id)).toEqual({found:true,value:{ x: 2 }});
    expect(await storage.load(row.resp_body_id)).toEqual({found:true,value:{ x: 3, flag: false }});
  } finally { await server.stop(true); }
});

test('local responses and rejected requests also retain response bodies and failure codes', async () => {
  const { logging, storage, config, rows } = await setup();
  let cfg = config('http://127.0.0.1:1', { response_rules: [{ path: '/test', match_type: 'exact', enabled: true, type: 'response', status: 201, body: 'local' }] });
  const completed = Promise.withResolvers<void>();
  const completedRequests = new Set<string>();
  const gateway = await createLogGateway({...accessLogWriter,beginRequest(init){
    requestIds.push(init.requestId);accessLogWriter.beginRequest(init);
  },patchTransport(patch){
    accessLogWriter.patchTransport(patch);
    if(patch.transport.transportType==='http' && patch.transport.outcome!=='pending'){
      completedRequests.add(patch.requestId);
      if(completedRequests.size===3)completed.resolve();
    }
  }},(request,ownerId)=>handleRequest(request,cfg,{logging:{...logging,ownerId,accessLogWriter}}));
  try {
  const base = `http://127.0.0.1:${gateway.port}`;
  const localResponse = await fetch(`${base}/test`);
  expect(localResponse.status).toBe(201);
  expect(await localResponse.text()).toBe('local');
  const missing = await fetch(`${base}/missing`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: 'Route not found' });
  cfg = { ...config('http://127.0.0.1:1'), body_parser_limit: '1kb' };
  const rejected = await fetch(`${base}/test`, { method: 'POST', body: 'x'.repeat(2048) });
  expect(rejected.status).toBe(413);
  const rejectedBody = await rejected.json();
  await completed.promise;
  const [local, notFound, failure] = await rows();
  expect([local,notFound,failure].every(row=>row.main_request===1)).toBe(true);
  expect(await storage.load(JSON.parse(local.record_json).output.nativeRef.ref)).toEqual({found:true,value:'local'});
  expect(JSON.parse(notFound.record_json).output.nativeRef.state).toBe('unavailable');
  expect(await storage.load(JSON.parse(failure.record_json).output.nativeRef.ref)).toEqual({found:true,value:rejectedBody});
  expect(JSON.parse(failure.record_json).result).toMatchObject({state:'failed',code:'request_body_too_large'});
  } finally { await gateway.stop(); }
});

test('logging never reads ahead, waits for persistence, or turns storage failure into a transfer failure', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulls = 0;
  let resolveSave!: () => void;
  const saveGate = new Promise<void>(resolve => { resolveSave = resolve; });
  const saved: unknown[] = [];
  const capture = captureBody(new ReadableStream<Uint8Array>({ start(c) { controller = c; }, pull() { pulls++; } }, { highWaterMark: 0 }), 1024, '',
    parseLogText, async value => { saved.push(value); await saveGate; }, () => {});
  expect(pulls).toBe(0);
  const reader = capture.body.getReader();
  controller.enqueue(encoder.encode('first'));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
  expect(saved).toEqual([]);
  controller.enqueue(encoder.encode('last')); controller.close();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('last');
  expect(await Promise.race([reader.read(), Bun.sleep(100).then(() => 'blocked')])).toEqual({ done: true, value: undefined });
  resolveSave(); await capture.completion;
  expect(saved).toEqual(['firstlast']);

  const { logging, config, rows } = await setup();
  const completed = Promise.withResolvers<void>();
  let streamSaves = 0;
  const gateway=await createLogGateway({...accessLogWriter,beginRequest(init){
    requestIds.push(init.requestId);accessLogWriter.beginRequest(init);
  },patchTransport(patch){
    accessLogWriter.patchTransport(patch);
    if(patch.transport.transportType==='http' && patch.transport.outcome!=='pending')completed.resolve();
  }},(request,ownerId)=>handleRequest(request,config('http://127.0.0.1:1',{
    response_rules:[{path:'/test',match_type:'exact',enabled:true,type:'response',body:'ok'}],
  }),{logging:{...logging,ownerId,accessLogWriter,bodyStorage:{
    async save(){throw new Error('disk unavailable');},
    async saveStream(){streamSaves++;throw new Error('disk unavailable');},
  }}}));
  try{
    const response=await fetch(`http://127.0.0.1:${gateway.port}/test`);
    expect(await response.text()).toBe('ok');
    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([completed.promise,new Promise<never>((_,reject)=>{
        completionTimer=setTimeout(()=>reject(new Error('storage-failure request transport did not finish')),2000);
      })]);
    } finally { clearTimeout(completionTimer); }
    const records=await rows();
    expect(streamSaves).toBeGreaterThan(0);
    expect(records.filter(row=>row.record_kind==='attempt')).toEqual([]);
    const main=records.find(row=>row.main_request===1)!;
    expect(main).toMatchObject({record_kind:'access',status:200});
    expect(JSON.parse(main.record_json).output.nativeRef).toMatchObject({state:'unavailable'});
    expect(JSON.parse(main.processing_steps)).toContainEqual(expect.objectContaining({step:'body_logging_incomplete'}));
  }finally{await gateway.stop();}
});

test('attempt snapshots retain body IDs before enqueue, while queued and after persistence', async () => {
  for (const phase of ['before', 'queued', 'persisted']) {
    const id = crypto.randomUUID(); requestIds.push(id);
    const entry = { recordKind: 'attempt' as const, requestId: id, timestamp: Date.now(), method: 'POST', path: '/test', status: 200, duration: 1 };
    let revision=0;
    const write = (bodies = {}) => accessLogWriter.writeAttempt({scope:'request',revision:++revision,...entry, ...bodies});
    if (phase !== 'before') write();
    if (phase === 'persisted') await accessLogWriter.flush();
    write({ reqBodyId: 'req', respBodyId: 'resp', originalReqBodyId: 'original' });
    await accessLogWriter.flush();
    expect(accessLogWriter.getDatabase().query('SELECT req_body_id,resp_body_id,original_req_body_id FROM access_logs WHERE request_id=?').get(id))
      .toEqual({ req_body_id: 'req', resp_body_id: 'resp', original_req_body_id: 'original' });
  }
});

test('oversized logs are skipped without truncating the wire and capacity is released', async () => {
  const { logging, config, storage, rows } = await setup(64);
  const text = 'x'.repeat(1024);
  const cfg = config('http://127.0.0.1:1', { response_rules: [{ path: '/test', match_type: 'exact', enabled: true, type: 'response', body: text }] });
  const completed = Promise.withResolvers<void>();
  const gateway = await createLogGateway({...accessLogWriter,beginRequest(init){
    requestIds.push(init.requestId);accessLogWriter.beginRequest(init);
  },patchTransport(patch){
    accessLogWriter.patchTransport(patch);
    if(patch.transport.transportType==='http' && patch.transport.outcome!=='pending')completed.resolve();
  }},(request,ownerId)=>handleRequest(request,cfg,{logging:{...logging,ownerId,accessLogWriter}}));
  try {
  expect(await (await fetch(`http://127.0.0.1:${gateway.port}/test`)).text()).toBe(text);
  await completed.promise;
  const [row] = await rows();
  expect(row.main_request).toBe(1);
  expect(JSON.parse(row.record_json).output.nativeRef).toMatchObject({state:'unavailable'});
  expect(JSON.parse(row.processing_steps)).toContainEqual(expect.objectContaining({ step: 'body_logging_incomplete', detail: expect.objectContaining({ reason: 'size_limit' }) }));
  const small = new RequestLogger(new Request('http://gateway/test'), undefined, { ...logging, bodyParser: () => parseLogText });
  const body = small.observeBody('ok', 'response', new Headers(), cfg.logging!.body);
  expect(await new Response(body).text()).toBe('ok');
  await small.bodyLoggingCompletion(); await small.complete(200);
  expect(await storage.load((await rows()).at(-1)!.resp_body_id)).toEqual({found:true,value:'ok'});
  } finally { await gateway.stop(); }
});

test('route retries record the final response rather than the discarded first response', async () => {
  const { logging, storage, config, rows } = await setup();
  let attempts = 0;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    await req.arrayBuffer();
    return new Response(++attempts === 1 ? 'discarded' : 'final', { status: attempts === 1 ? 503 : 200 });
  } });
  try {
    const response = await handleRequest(new Request('http://gateway/test', { method: 'POST', body: '{"x":1}', headers: { 'content-type': 'application/json' } }),
      config(server.url.origin, { retry: { enabled: true, retry_on: [503], max_retries: 1 } }), { logging });
    expect(await response.text()).toBe('final'); expect(attempts).toBe(2);
    const row = (await rows()).find(row => row.status === 200)!;
    expect(await storage.load(row.resp_body_id)).toEqual({found:true,value:'final'});
    expect(await storage.load(row.req_body_id)).toEqual({found:true,value:{ x: 1 }});
  } finally { await server.stop(true); }
});

test('SSE logging preserves the final event envelope with and without modification', async () => {
  const { logging, storage, config, rows } = await setup();
  const text = ': hello\nevent: named\nid: 7\nretry: 12\ndata: {"x":1}\n\ndata: [DONE]\n\n';
  let finish!: () => void;
  let gate: Promise<void>;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() {
    return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(encoder.encode(text.slice(0, -14)));
      await gate;
      controller.enqueue(encoder.encode(text.slice(-14))); controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  try {
    for (const modify of [false, true]) {
      gate = new Promise<void>(resolve => { finish = resolve; });
      const response = await handleRequest(new Request('http://gateway/test'), config(server.url.origin,
        modify ? { response: { body: { add: { x: 2 } } } } : {}), { logging: { ...logging, bodyParser: withSseBodyParser } });
      const reader = response.body!.getReader();
      const first = await Promise.race([reader.read(), Bun.sleep(100).then(() => 'blocked' as const)]);
      expect(first).not.toBe('blocked');
      finish();
      let wire = new TextDecoder().decode((first as ReadableStreamReadResult<Uint8Array>).value);
      while (true) { const next = await reader.read(); if (next.done) break; wire += new TextDecoder().decode(next.value); }
      expect(wire).toBe(modify ? text.replace('"x":1', '"x":2') : text);
      expect(await storage.load((await rows()).at(-1)!.resp_body_id)).toEqual({found:true,value:[
        { event: 'named', data: { x: modify ? 2 : 1 } },
        { event: 'message', data: '[DONE]' },
      ]});
    }
  } finally { finish?.(); await server.stop(true); }
});

test('all SSE body directions use the same array format while preserving compressed wire bytes', async () => {
  const { logging, storage, config, rows } = await setup();
  const text = 'event: named\r\ndata: {"x":1}\r\n\r\ndata: hello\r\ndata: world\r\n\r\ndata: [DONE]\r\n\r\n';
  const expected = [{ event: 'named', data: { x: 1 } }, { event: 'message', data: 'hello\nworld' }, { event: 'message', data: '[DONE]' }];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    return new Response(await req.arrayBuffer(), { headers: req.headers });
  } });
  try {
    for (const coding of ['', 'gzip', 'zstd']) {
      const bytes = coding === 'gzip' ? gzipSync(encoder.encode(text)) : coding === 'zstd' ? zstdCompressSync(encoder.encode(text)) : encoder.encode(text);
      const response = await handleRequest(new Request('http://gateway/test', { method: 'POST', body: Uint8Array.from(bytes),
        headers: { 'content-type': 'text/event-stream; charset=utf-8', ...(coding ? { 'content-encoding': coding } : {}) } }), config(server.url.origin), { logging: { ...logging, bodyParser: withSseBodyParser } });
      expect(response.headers.get('content-encoding') ?? '').toBe(coding);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
      const row = (await rows()).at(-1)!;
      for (const field of ['original_req_body_id', 'req_body_id', 'resp_body_id']) expect(await storage.load(row[field])).toEqual({found:true,value:expected});
    }
  } finally { await server.stop(true); }
});

test('simultaneous compressed log copies preserve every SSE body direction', async () => {
  const text = 'event: named\ndata: {"x":1}\n\ndata: [DONE]\n\n';
  const expected = [{ event: 'named', data: { x: 1 } }, { event: 'message', data: '[DONE]' }];
  for (const coding of ['gzip', 'zstd']) {
    const wire = coding === 'gzip' ? gzipSync(encoder.encode(text)) : zstdCompressSync(encoder.encode(text));
    const saved: unknown[] = [];
    const failures: string[] = [];
    const copies = Array.from({ length: 3 }, (_, index) => captureBody(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(wire); controller.close(); },
    }), maxBytes, coding, parseLogSse, async value => { saved[index] = value; }, reason => { failures.push(reason); }));
    const forwarded = await Promise.all(copies.map(copy => new Response(copy.body).arrayBuffer()));
    await Promise.all(copies.map(copy => copy.completion));
    for (const bytes of forwarded) expect(new Uint8Array(bytes)).toEqual(new Uint8Array(wire));
    expect(failures).toEqual([]);
    expect(saved).toEqual([expected, expected, expected]);
  }
});

test('SSE array expansion obeys the log size limit without affecting the response', async () => {
  const { logging, config, rows } = await setup(64);
  const text = 'data:\n\n'.repeat(4);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(text, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const response = await handleRequest(new Request('http://gateway/test'), config(server.url.origin), { logging: { ...logging, bodyParser: withSseBodyParser } });
    expect(response.status).toBe(200); expect(await response.text()).toBe(text);
    const [row] = await rows();
    expect(row.resp_body_id).toBeNull();
    expect(JSON.parse(row.processing_steps)).toContainEqual(expect.objectContaining({ step: 'body_logging_incomplete', detail: expect.objectContaining({ reason: 'size_limit' }) }));
  } finally { await server.stop(true); }
});

test('SSE parsing capacity exhaustion remains isolated and releases its reservations', async () => {
  const text = 'data:0\n\n'.repeat(200_000);
  const reasons: string[] = []; const saved: unknown[] = [];
  const capture = captureBody(new Response(text).body!, maxBytes, '', parseLogSse, async value => { saved.push(value); }, reason => reasons.push(reason));
  expect(await new Response(capture.body).text()).toBe(text); await capture.completion;
  expect(saved).toEqual([]); expect(reasons).toEqual(['buffer_capacity']);
  const after = captureBody(new Response('data: ok\n\n').body!, 1024, '', parseLogSse, async value => { saved.push(value); }, reason => reasons.push(reason));
  expect(await new Response(after.body).text()).toBe('data: ok\n\n'); await after.completion;
  expect(saved).toEqual([[{ event: 'message', data: 'ok' }]]); expect(reasons).toEqual(['buffer_capacity']);
});

test('concurrent logging saturation skips copies and releases all capacity without losing wire bytes', async () => {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const reasons: string[] = [];
  const chunk = new Uint8Array(5 * 1024 * 1024);
  const captures = Array.from({ length: 8 }, () => captureBody(new ReadableStream<Uint8Array>({ start(c) { controllers.push(c); } }, { highWaterMark: 0 }),
    chunk.length, '', parseLogText, async () => {}, reason => reasons.push(reason)));
  const readers = captures.map(capture => capture.body.getReader());
  try {
    for (let i = 0; i < captures.length; i++) {
      controllers[i]!.enqueue(chunk);
      expect((await readers[i]!.read()).value).toEqual(chunk);
    }
    expect(reasons).toContain('buffer_capacity');
    controllers.forEach(controller => controller.close());
    await Promise.all(readers.map(reader => reader.read()));
    await Promise.all(captures.map(capture => capture.completion));
    let saved: unknown;
    const after = captureBody(new Response('after').body!, 64, '', parseLogText, async value => { saved = value; }, reason => { throw new Error(reason); });
    expect(await new Response(after.body).text()).toBe('after'); await after.completion;
    expect(saved).toBe('after');
  } finally { await Promise.all(readers.map(reader => reader.cancel())); }
});

test('cancelled disk captures hold their slots until in-flight writes settle', async () => {
  const { bodyResources } = await import('../../../src/gateway/body-resources');
  const gate = Promise.withResolvers<void>();
  const cancelled: string[] = [];
  let writers = 0;
  const parser = { async *stream() { yield '"body"'; } };
  const capture = () => captureBody(new Response('wire').body!, 1024, '', parser,
    async () => {}, reason => cancelled.push(reason), undefined, {}, async () => {
      writers++;
      await gate.promise;
    });
  const pending = Array.from({ length: bodyResources.loggerConsumers }, capture);
  try {
    pending.forEach(log => log.stop());
    await Promise.all(pending.map(log => log.completion));
    const extra = capture();
    expect(await new Response(extra.body).text()).toBe('wire');
    await extra.completion;
    expect(cancelled.at(-1)).toBe('buffer_capacity');
    expect(writers).toBe(bodyResources.loggerConsumers);
  } finally {
    gate.resolve();
    await flushBodyCaptures();
    await Promise.all(pending.map(log => log.body.cancel()));
  }
});

test('Buffer views retain an independent log copy when the source buffer is reused', async () => {
  const chunk = Buffer.alloc(16 * 1024 * 1024).subarray(0, 5);
  chunk.set(encoder.encode('first'));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let saved: unknown;
  const capture = captureBody(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }, { highWaterMark: 0 }),
    64, '', parseLogText, async value => { saved = value; }, reason => { throw new Error(reason); });
  const reader = capture.body.getReader();
  controller.enqueue(chunk);
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
  chunk.fill(120); controller.close();
  expect((await reader.read()).done).toBe(true);
  await capture.completion;
  expect(saved).toBe('first');
});

test('file logs retain all late body references even when flushed before body storage finishes', async () => {
  const { logging, storage, rows } = await setup();
  const root = makeCanonicalTempDir('bungee-body-log-files'); roots.push(root);
  const { FileLogWriter } = await import('../../../src/logger/file-log-writer');
  const files = new FileLogWriter(root);
  let finishSave!: () => void;
  const gate = new Promise<void>(resolve => { finishSave = resolve; });
  const dependencies = { ...logging, fileLogWriter: files, bodyStorage: {
    async save(...args: Parameters<typeof storage.save>) { await gate; return storage.save(...args); },
  } };
  const original = new RequestLogger(new Request('http://gateway/test'), undefined, { ...dependencies, bodyParser: () => parseLogText });
  const attempt = new RequestLogger(new Request('http://gateway/test'), undefined, { ...dependencies, bodyParser: () => parseLogText });
  const cfg = { enabled: true, max_size: 1024 };
  try {
    const input = original.observeBody('original', 'original-request', new Headers(), cfg);
    attempt.inheritOriginalBody(original);
    expect(await new Response(input).text()).toBe('original');
    expect(await new Response(attempt.observeBody('sent', 'request', new Headers(), cfg)).text()).toBe('sent');
    expect(await new Response(attempt.observeBody('received', 'response', new Headers(), cfg)).text()).toBe('received');
    expect(await Promise.race([attempt.complete(200).then(() => 'completed'), Bun.sleep(100).then(() => 'blocked')])).toBe('completed');
    await files.flush();
    const file = path.join(root, `access-${new Date().toISOString().slice(0, 10)}.log`);
    expect(await fs.readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    })).toBe('');
    finishSave(); await flushBodyCaptures(); await files.flush();
    const [row] = await rows();
    const entry = JSON.parse((await fs.readFile(file, 'utf8')).trim());
    expect(entry).toMatchObject({ reqBodyId: row.req_body_id, respBodyId: row.resp_body_id, originalReqBodyId: row.original_req_body_id });
    expect(await storage.load(entry.reqBodyId)).toEqual({found:true,value:'sent'});
    expect(await storage.load(entry.respBodyId)).toEqual({found:true,value:'received'});
    expect(await storage.load(entry.originalReqBodyId)).toEqual({found:true,value:'original'});
  } finally { finishSave(); await flushBodyCaptures(); await files.close(); }
});

test('locally generated upstream timeouts capture bodies before immutable file log completion', async () => {
  const { logging, storage, config } = await setup();
  const root = makeCanonicalTempDir('bungee-body-log-timeout'); roots.push(root);
  const { FileLogWriter } = await import('../../../src/logger/file-log-writer');
  const { createRuntimeStateStore } = await import('../../../src/worker/state/runtime-state');
  const runtimeState = createRuntimeStateStore();
  const files = new FileLogWriter(root);
  const { AccessLogWriter } = await import('../../../src/logger/access-log-writer');
  const { spyOn } = await import('bun:test');
  const writer = new AccessLogWriter(dataPlaneRuntime.dataPlaneAccessDb);
  const sinkWrites: Promise<void>[] = [];
  writer.setProjectionSink(entry=>{
    const writing=files.write(entry);
    sinkWrites.push(writing);
    void writing.catch(()=>{});
  });
  let release!: () => void;
  let gate: Promise<void>;
  let streamStarted = Promise.withResolvers<void>();
  let streamSaves = 0;
  const dependencies = { ...logging, accessLogWriter:writer, bodyStorage: {
    save: storage.save.bind(storage),
    async saveStream(...args: Parameters<typeof storage.saveStream>) {
      streamSaves++;
      streamStarted.resolve();
      const [id, chunks, type, max, completed, signal, format] = args;
      return storage.saveStream(id, chunks, type, max, Promise.all([completed, gate]).then(() => {}), signal, format);
    },
  } };
  let upstreamHits = 0;
  let received = Promise.withResolvers<void>();
  let upstreamResponse = Promise.withResolvers<void>();
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch() {
    upstreamHits++;received.resolve();await upstreamResponse.promise;return new Response('late');
  } });
  let stopAdmission: (()=>Promise<void>) | undefined;
  try {
    const { startAnonymousAdmission } = await import('../../helpers/anonymous-admission');
    stopAdmission = await startAnonymousAdmission();
    for (const mode of ['static', 'failover', 'blocked-backup']) {
      const failover = mode !== 'static';
      gate = new Promise<void>(resolve => { release = resolve; });
      streamStarted = Promise.withResolvers<void>();
      streamSaves = 0;
      received = Promise.withResolvers<void>();
      upstreamResponse = Promise.withResolvers<void>();
      const cfg = config(server.url.origin, { timeouts: { first_response_ms: 10, request_ms: 500 } });
      if (mode === 'blocked-backup') cfg.routes[0]!.endpoints!.push({ id: 'backup', target: 'http://127.0.0.1:1', priority: 1 });
      if (failover) {
        cfg.services = [{ id:'timeout-service', name: 'timeout-service', failover: { enabled: true }, endpoints: cfg.routes[0]!.endpoints! }];
        cfg.routes[0]!.service_references = [{id:'timeout-reference',service_id:'timeout-service',position:0,weight:100,priority:1,is_disabled:false}]; delete cfg.routes[0]!.endpoints;
        runtimeState.initialize(cfg);
      }
      if (mode === 'blocked-backup') {
        const backup = runtimeState.get('timeout-service')!.upstreams.find(upstream => upstream.upstream_id === 'backup')!;
        backup.status = 'UNHEALTHY'; backup.last_failure_time = Date.now();
      }
      const completed = Promise.withResolvers<void>();
      let mainId!: string;
      const beginRequest = writer.beginRequest.bind(writer);
      const patchTransport = writer.patchTransport.bind(writer);
      const begin = spyOn(writer,'beginRequest').mockImplementation(init=>{
        mainId=init.requestId;requestIds.push(mainId);beginRequest(init);
      });
      const transport = spyOn(writer,'patchTransport').mockImplementation(patch=>{
        patchTransport(patch);
        if(patch.requestId===mainId && patch.transport.transportType==='http' && patch.transport.outcome!=='pending')completed.resolve();
      });
      let gateway: Awaited<ReturnType<typeof createLogGateway>> | undefined;
      const originalSetTimeout = globalThis.setTimeout;
      const originalSignalTimeout = AbortSignal.timeout;
      const processingController = new AbortController();
      const clientController = new AbortController();
      const deadline = Promise.withResolvers<()=>void>();
      let requestEntered = false, processingCaptured = false, firstCaptured = false, requestCaptured = false;
      let expireFirst!: ()=>void;
      let now = 1000;
      const clock = spyOn(performance,'now').mockImplementation(()=>now);
      const signalTimeout = spyOn(AbortSignal,'timeout').mockImplementation(delay=>{
        if(requestEntered && !processingCaptured && delay===500){
          processingCaptured=true;return processingController.signal;
        }
        return originalSignalTimeout.call(AbortSignal,delay);
      });
      const timer = spyOn(globalThis,'setTimeout').mockImplementation(new Proxy(originalSetTimeout,{
        apply(target,thisArg,args){
          const [callback,delay,...callbackArgs]=args;
          if(processingCaptured && !firstCaptured && delay===10 && typeof callback==='function'){
            firstCaptured=true;expireFirst=()=>callback(...callbackArgs);
          }else if(firstCaptured && !requestCaptured && delay===500 && typeof callback==='function'){
            requestCaptured=true;deadline.resolve(expireFirst);
          }else return Reflect.apply(target,thisArg,args);
          const handle=Reflect.apply(target,thisArg,[()=>{},0]);
          clearTimeout(handle);return handle;
        },
      }));
      let guard: ReturnType<typeof setTimeout> | undefined;
      let pending: Promise<Response> | undefined;
      try {
      gateway = await createLogGateway(writer,(request,ownerId)=>{
        requestEntered=true;
        return handleRequest(request,cfg,{runtimeState,logging:{...dependencies,ownerId}});
      });
      const hitsBefore = upstreamHits;
      let clientSettled = false;
      pending = fetch(`http://127.0.0.1:${gateway.port}/test`,{signal:clientController.signal});
      void pending.then(()=>{clientSettled=true;},()=>{clientSettled=true;});
      const guarded = new Promise<never>((_,reject)=>{
        guard=originalSetTimeout(()=>reject(new Error('controlled timeout request did not reach its deadline boundary')),2000);
      });
      const [,expire] = await Promise.race([Promise.all([received.promise,deadline.promise]),guarded]);
      expect(upstreamHits-hitsBefore).toBe(1);
      expect(clientSettled).toBe(false);
      now=1009;
      await Promise.resolve();
      expect(clientSettled).toBe(false);
      now=1010;expire();
      const response = await Promise.race([pending,guarded]);
      expect(response.status).toBe(504);
      expect(upstreamHits-hitsBefore).toBe(1);
      const responseBody = await Promise.race([response.json(),guarded]);
      expect(responseBody).toEqual({ error: 'Gateway Timeout' });
      let completionTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all([completed.promise,streamStarted.promise]),new Promise<never>((_,reject)=>{
          completionTimer=originalSetTimeout(()=>reject(new Error('timeout request transport or stream capture did not finish')),2000);
        })]);
      } finally { clearTimeout(completionTimer); }
      expect(streamSaves).toBeGreaterThan(0);
      await writer.flush();
      await Promise.all(sinkWrites);
      await files.flush();
      const file = path.join(root, `access-${new Date().toISOString().slice(0, 10)}.log`);
      const before = await fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      expect(before).not.toContain(mainId);
      release(); await flushBodyCaptures(); await writer.flush(); await Promise.all(sinkWrites); await files.flush();
      const row = writer.getDatabase().query<{record_json:string},[string]>('SELECT record_json FROM access_logs WHERE request_id=? AND main_request=1').get(mainId)!;
      const record = JSON.parse(row.record_json);
      const ref = record.output.nativeRef.ref;
      expect(ref).toBeString();
      const entry = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(entry => entry.requestId === mainId);
      expect(entry.output.nativeRef.ref).toBe(ref);
      expect(await storage.load(ref)).toEqual({found:true,value:responseBody});
      } finally {
        release();upstreamResponse.resolve();clientController.abort();
        clearTimeout(guard);
        try { await pending?.catch(()=>{});await gateway?.stop(); }
        finally {
          timer.mockRestore();clock.mockRestore();signalTimeout.mockRestore();
          begin.mockRestore();transport.mockRestore();
        }
      }
    }
  } finally {
    release?.();upstreamResponse.resolve();runtimeState.cleanup();
    try { await server.stop(true); }
    finally {
      try { await stopAdmission?.(); }
      finally {
        try { await flushBodyCaptures(); }
        finally {
          try { await writer.close(); }
          finally { try { await Promise.all(sinkWrites); } finally { await files.close(); } }
        }
      }
    }
  }
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
