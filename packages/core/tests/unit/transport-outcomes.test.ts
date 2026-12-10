import { expect, spyOn, test } from 'bun:test';
import { observeTransportResponse } from '../../src/logger/transport-outcome';
import { createIngressPublicListener } from '../../src/public-listener/listener';
import { generateWorkerTransportSecret } from '../../src/config-worker/private-transport';
import { servingWorker } from '../fixtures/public-listener';

test('HTTP errors and application error frames are independent of complete byte transport', async () => {
  for (const status of [200, 500]) {
    const payload = 'event: response.failed\ndata: {"error":{"code":"quota"}}\n\n';
    const records: unknown[] = [];
    const response = observeTransportResponse(new Response(payload, { status }), new AbortController().signal,
      (outcome, code) => records.push([outcome, code]));
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(payload);
    expect(records).toEqual([['completed', undefined]]);
  }
});

test('preserves opaque binary bytes and backpressure without pre-reading', async () => {
  let pulls = 0;
  const bytes = new Uint8Array([0, 255, 128, 13, 10]);
  const source = new ReadableStream<Uint8Array>({ pull(controller) { pulls++; controller.enqueue(bytes); controller.close(); } }, { highWaterMark: 0 });
  const records: string[] = [];
  const response = observeTransportResponse(new Response(source), new AbortController().signal, outcome => records.push(outcome));
  await Promise.resolve();
  expect(pulls).toBe(0);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(records).toEqual(['completed']);
});

test('public HEAD submission checks cancellation without waiting for a body Bun will omit', async () => {
  let fetchHandler: Parameters<typeof Bun.serve>[0]['fetch'];
  const server = {port:0,requestIP:()=>null,reload(){},stop(){}} as ReturnType<typeof Bun.serve>;
  const serve = spyOn(Bun, 'serve').mockImplementation(options => { fetchHandler=options.fetch; return server; });
  const fetch = spyOn(Bun, 'fetch').mockImplementation(async input => String(input).endsWith('/empty')
    ? new Response(null,{status:204}) : new Response('submitted',{status:200}));
  const outcomes: unknown[] = [];
  const worker = servingWorker(0,1);
  const listener = createIngressPublicListener({hostname:'127.0.0.1',port:0,transportSecret:generateWorkerTransportSecret(),ownerId:'ingress:boot',
    admission:{requestLoggingEnabled:true,acquire:()=>({worker,release(){}})},
    requestLogWriter:{beginRequest(){},bindObservation(){},writeSemantic(){},patchContent(){},
      patchTransport(value){outcomes.push(value.transport);}}});
  try {
    listener.start();
    const active = new AbortController();
    const accepted = await fetchHandler!.call(server,new Request('http://local/head',{method:'HEAD',signal:active.signal}),server);
    expect(accepted?.status).toBe(200);
    active.abort();
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await fetchHandler!.call(server,new Request('http://local/head',{method:'HEAD',signal:aborted.signal}),server);
    expect(cancelled?.status).toBe(200);
    const empty = await fetchHandler!.call(server,new Request('http://local/empty',{signal:aborted.signal}),server);
    expect(empty?.status).toBe(204);
    const submitted = new AbortController();
    const body = await fetchHandler!.call(server,new Request('http://local/body',{signal:submitted.signal}),server);
    await body?.body?.cancel();
    submitted.abort();
    expect(outcomes).toEqual([
      expect.objectContaining({httpStatus:200,outcome:'completed'}),
      expect.objectContaining({httpStatus:null,outcome:'cancelled',code:'client_cancelled'}),
      expect.objectContaining({httpStatus:null,outcome:'cancelled',code:'client_cancelled'}),
      expect.objectContaining({httpStatus:200,outcome:'pending'}),
      expect.objectContaining({httpStatus:200,outcome:'cancelled',code:'client_cancelled'}),
    ]);
  } finally {
    try { await listener.stop(); } finally { fetch.mockRestore(); serve.mockRestore(); }
  }
});

test('a read failure after HTTP 200 uses transport deadline evidence', async () => {
  const records: unknown[] = [];
  const source = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('socket closed')); } });
  const response = observeTransportResponse(new Response(source), new AbortController().signal,
    (outcome, code) => records.push([outcome, code]), () => 'request_timeout');
  await expect(response.text()).rejects.toThrow('socket closed');
  expect(records).toEqual([['failed', 'request_timeout']]);
});

test('cancel records a neutral lifecycle outcome and EOF is never overwritten by later abort', async () => {
  const abort = new AbortController();
  const cancelled: unknown[] = [];
  const response = observeTransportResponse(new Response(new ReadableStream({ cancel() {} }, { highWaterMark: 0 })), abort.signal,
    (outcome, code) => cancelled.push([outcome, code]));
  await response.body!.cancel();
  abort.abort();
  expect(cancelled).toEqual([['cancelled', undefined]]);
  const completeAbort = new AbortController();
  const completed: string[] = [];
  const finite = observeTransportResponse(new Response('done'), completeAbort.signal, outcome => completed.push(outcome));
  await finite.text();
  completeAbort.abort();
  expect(completed).toEqual(['completed']);
});

test('empty bodies complete and log sink exceptions do not affect response bytes', async () => {
  const records: string[] = [];
  const response = new Response(null, { status: 204 });
  expect(observeTransportResponse(response, new AbortController().signal, value => records.push(value))).toBe(response);
  expect(records).toEqual(['completed']);
  const aborted = new AbortController();
  aborted.abort();
  const cancelled: unknown[] = [];
  const empty = new Response(null, { status: 304 });
  expect(observeTransportResponse(empty, aborted.signal, (outcome, code) => cancelled.push([outcome, code]))).toBe(empty);
  expect(cancelled).toEqual([['cancelled', 'client_cancelled']]);
  const finite = observeTransportResponse(new Response('ok'), new AbortController().signal, () => { throw new Error('log unavailable'); });
  expect(await finite.text()).toBe('ok');
});

test('cancellation with an in-flight pull tears down once and diagnostic code failures preserve stream errors', async () => {
  let cancelCount = 0;
  const records: string[] = [];
  const response = observeTransportResponse(new Response(new ReadableStream({
    pull() { return new Promise(() => {}); }, cancel() { cancelCount++; },
  }, { highWaterMark: 0 })), new AbortController().signal, value => records.push(value));
  const reader = response.body!.getReader();
  const read = reader.read(); await Promise.resolve();
  await reader.cancel(); await read;
  expect(cancelCount).toBe(1); expect(records).toEqual(['cancelled']);
  const failed = observeTransportResponse(new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('original stream failure')); },
  })), new AbortController().signal, () => {}, () => { throw new Error('diagnostic failure'); });
  await expect(failed.text()).rejects.toThrow('original stream failure');
});

test('an evidenced deadline retains priority when a client cancellation arrives later', async () => {
  const abort = new AbortController(); const records: unknown[] = [];
  const response = observeTransportResponse(new Response(new ReadableStream({}, { highWaterMark: 0 })), abort.signal,
    (outcome, code) => records.push([outcome, code]), () => 'request_timeout');
  abort.abort(); await response.body!.cancel();
  expect(records).toEqual([['failed', 'request_timeout']]);
});

test('body settlement follows empty, EOF or read-error termination and unlocked ownership', async () => {
  for (const kind of ['empty', 'eof', 'read-error']) {
    const error = new Error('unreadable');
    const source = kind === 'empty' ? null : new ReadableStream<Uint8Array>({
      pull(controller) { if (kind === 'eof') controller.close(); else controller.error(error); },
    }, { highWaterMark: 0 });
    const calls: unknown[] = [];
    const response = observeTransportResponse(new Response(source), new AbortController().signal, () => {}, undefined,
      outcome => calls.push([outcome, source?.locked ?? false]));
    if (kind === 'read-error') await expect(response.text()).rejects.toBe(error);
    else expect(await response.text()).toBe('');
    expect(calls).toEqual([[{ clean: true }, false]]);
  }
});

test('abort records cancellation but settlement waits for the physical cancel and unlock', async () => {
  const signal = new AbortController();
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const source = new ReadableStream<Uint8Array>({ cancel() { started.resolve(); return unblock.promise; } });
  const records: unknown[] = [];
  const calls: unknown[] = [];
  const response = observeTransportResponse(new Response(source), signal.signal, v => records.push(v), undefined,
    outcome => calls.push([outcome, source.locked]));
  try {
    signal.abort();
    expect(records).toEqual(['cancelled']);
    expect(calls).toEqual([]);
    const closing = response.body!.cancel();
    await started.promise;
    expect(source.locked).toBe(true);
    expect(calls).toEqual([]);
    unblock.resolve();
    await closing;
    expect(calls).toEqual([[{ clean: true }, false]]);
  } finally { unblock.resolve(); }
});

test('rejecting cancellation is unclean even when the rejection reason is undefined', async () => {
  const source = new ReadableStream<Uint8Array>({ cancel: () => Promise.reject(undefined) });
  const calls: unknown[] = [];
  const response = observeTransportResponse(new Response(source), new AbortController().signal, () => {}, undefined,
    outcome => calls.push([outcome, source.locked]));
  const result = await Promise.allSettled([response.body!.cancel()]);
  expect(result).toEqual([{ status: 'rejected', reason: undefined }]);
  expect(calls).toEqual([[{ clean: false, error: undefined }, false]]);
});
