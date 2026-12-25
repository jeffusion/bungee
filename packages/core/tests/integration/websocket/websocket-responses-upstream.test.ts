import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { createWebSocketBridge, type WebSocketBridge, type WebSocketBridgeOptions, type WebSocketResponsesRequestOptions } from '../../../src/websocket';
import { NativeResponsesConnection, type NativeResponsesTurn } from '../../../src/websocket/transport';

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Condition timed out'); await delay(5); }
}
function bridge(limits: WebSocketBridgeOptions = {}): WebSocketBridge {
  const value = createWebSocketBridge({ handshakeTimeoutMs: 200, closeTimeoutMs: 100, ...limits });
  cleanups.push(() => value.stop()); return value;
}
function upstream(onMessage: (socket: Bun.ServerWebSocket<unknown>, data: string | Buffer) => void, fetcher?: (request: Request) => Response | undefined) {
  const received: unknown[] = []; const headers: Headers[] = []; const closed: number[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      headers.push(new Headers(request.headers));
      const rejection = fetcher?.(request); if (rejection) return rejection;
      if (server.upgrade(request)) return;
      return new Response('upgrade required', { status: 400 });
    },
    websocket: { perMessageDeflate: false, idleTimeout: 0, close(_socket, code) { closed.push(code); }, message(socket, data) {
      received.push(JSON.parse(data.toString())); onMessage(socket, data);
    } },
  });
  cleanups.push(() => server.stop(true));
  return { url: new URL(`ws://127.0.0.1:${server.port}/v1/responses`), received, headers, closed };
}
function request(gate: WebSocketBridge, url: URL, controller = new AbortController(), body: Record<string, unknown> = { model: 'fixture', input: 'hello' }) {
  return gate.requestResponses({ url, headers: new Headers({ Authorization: 'Bearer fixture', 'OpenAI-Beta': 'responses_websockets=2026-02-06' }), body, signal: controller.signal });
}
const send = (socket: Bun.ServerWebSocket<unknown>, event: Record<string, unknown>) => socket.send(JSON.stringify(event));
const terminal = (type = 'response.completed') => ({ type, response: { object:'response', id: 'resp_fixture', status: type.split('.')[1], usage: { input_tokens: 11, output_tokens: 4 } } });
const sse = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Native TCP fixture lets tests violate the handshake/frame protocol deliberately. */
function rawUpstream(onHandshake: (socket: Bun.Socket<{ headers: string; upgraded: boolean }>, accept: string) => void,
  onData?: (socket: Bun.Socket<{ headers: string; upgraded: boolean }>, data: Buffer) => void) {
  const peers = new Set<Bun.Socket<{ headers: string; upgraded: boolean }>>();
  const listener = Bun.listen<{ headers: string; upgraded: boolean }>({
    hostname: '127.0.0.1', port: 0, socket: {
      open(socket) { socket.data = { headers: '', upgraded: false }; peers.add(socket); },
      data(socket, data) {
        if (socket.data.upgraded) { onData?.(socket, data); return; }
        socket.data.headers += data.toString();
        if (!socket.data.headers.includes('\r\n\r\n')) return;
        const key = /sec-websocket-key:\s*([^\r\n]+)/i.exec(socket.data.headers)?.[1];
        const accept = createHash('sha1').update(key! + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.data.upgraded = true; onHandshake(socket, accept);
      },
      close(socket) { peers.delete(socket); },
    },
  });
  cleanups.push(() => { for (const peer of peers) peer.terminate(); listener.stop(true); });
  return new URL(`ws://127.0.0.1:${listener.port}`);
}
const handshake = (accept: string, connection = 'Upgrade', extra = '') => `HTTP/1.1 101 Switching Protocols\r\nConnection: ${connection}\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}\r\n`;

describe('native WebSocket Responses upstream as bounded SSE', () => {
  test('one response.create request preserves headers and JSON SSE events/terminal usage', async () => {
    const opening = {type:'response.created',response_id:'ignored-top-level',response:{object:'response',id:'resp_fixture',status:'completed'}};
    const delta = {type:'response.output_text.delta',delta:'你好\nworld'};
    const completed = {type:'response.completed',response_id:'resp_fixture',response:{object:'response',usage:{input_tokens:11,output_tokens:4}}};
    const events = [{type:'session.created'},
      {type:'response.created',response:{id:'not-a-response'}},
      {type:'response.created',response:{object:'response'}}, opening,
      {type:'response.output_text.delta',response_id:'stale',delta:'not this operation'},
      delta, completed];
    const up = upstream((socket) => { for (const event of events) send(socket, event); });
    const stages: string[] = [];
    const wire: {direction:string;body:unknown}[] = [];
    const protocol: string[] = [];
    const gate = bridge(); const response = await gate.requestResponses({url:up.url,headers:new Headers({Authorization:'Bearer fixture','OpenAI-Beta':'responses_websockets=2026-02-06'}),
      body:{type:'wrong',model:'fixture',input:'hello'},signal:new AbortController().signal,
      onExecution(){stages.push('execution');},onDispatch(){stages.push('dispatch');},
      onMessage(direction,message,outcome){wire.push({direction,body:message.json()});if(outcome)protocol.push(outcome);}});
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await response.text()).toBe(events.map(sse).join(''));
    expect(up.received).toEqual([{ type: 'response.create', model: 'fixture', input: 'hello' }]);
    expect(up.headers[0]?.get('authorization')).toBe('Bearer fixture');
    expect(up.headers[0]?.get('openai-beta')).toBe('responses_websockets=2026-02-06');
    expect(stages).toEqual(['execution','dispatch']);
    expect(protocol).toEqual(['completed']);
    expect(wire).toEqual([{direction:'client',body:{type:'response.create',model:'fixture',input:'hello'}},
      ...[opening,delta,completed].map(body=>({direction:'upstream',body}))]);
    await until(() => gate.stats.connections === 0);
    expect(gate.stats.handshakes).toBe(0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  test.each(['response.incomplete', 'response.failed'])('%s remains an explicit terminal event', async (type) => {
    const up = upstream((socket) => send(socket, terminal(type))); const gate = bridge();
    expect(await (await request(gate, up.url)).text()).toBe(sse(terminal(type)));
    await until(() => gate.stats.connections === 0);
  });

  test('non-101 refusals preserve status, safe headers and bounded body without redirects', async () => {
    const up = upstream(() => {}, () => new Response('denied', { status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'X-Bungee-Internal': 'secret' } }));
    const gate = bridge(); const response = await request(gate, up.url);
    expect(response.status).toBe(401); expect(await response.text()).toBe('denied');
    expect(response.headers.get('www-authenticate')).toBe('Bearer'); expect(response.headers.has('x-bungee-internal')).toBe(false);
    await until(() => gate.stats.connections === 0);
    const redirect = upstream(() => {}, () => new Response('redirect', { status: 302, headers: { Location: up.url.toString() } }));
    expect((await request(gate, redirect.url)).status).toBe(302); expect(redirect.headers.length).toBe(1);
    const large = upstream(() => {}, () => new Response('x'.repeat(65), { status: 429 }));
    const limited = bridge({ maxRejectedBodyBytes: 64 });
    expect((await request(limited, large.url)).status).toBe(502);
    await until(() => limited.stats.connections === 0); expect(limited.stats.processBufferedBytes).toBe(0);
  });

  test.each(['bad-accept', 'bad-connection', 'protocol', 'extension'])('invalid handshake %s fails before SSE response', async (kind) => {
    const url = rawUpstream((socket, accept) => socket.write(handshake(kind === 'bad-accept' ? 'invalid' : accept,
      kind === 'bad-connection' ? 'keep-alive' : 'Upgrade', kind === 'protocol' ? 'Sec-WebSocket-Protocol: unsolicited\r\n' : kind === 'extension' ? 'Sec-WebSocket-Extensions: permessage-deflate\r\n' : '')));
    const gate = bridge(); expect((await request(gate, url)).status).toBe(502);
    await until(() => gate.stats.connections === 0); expect(gate.stats.handshakes).toBe(0);
  });

  test.each(['binary', 'json', 'type', 'error', 'truncated', 'oversize'])('%s cannot become a completed generation', async (kind) => {
    const observed: unknown[] = [];
    const up = upstream((socket) => {
      if (kind === 'binary') socket.send(Buffer.from('{}'));
      else if (kind === 'json') socket.send('invalid JSON');
      else if (kind === 'type') socket.send('{"type":"injected\\nline"}');
      else if (kind === 'error') send(socket, { type: 'error', message: 'fixture rejected' });
      else if (kind === 'oversize') send(socket, { type: 'response.output_text.delta', delta: 'x'.repeat(1000) });
      else { send(socket, { type: 'response.created' }); socket.close(1000, 'premature'); }
    });
    const gate = bridge(kind === 'oversize' ? { maxMessageBytes: 512 } : {});
    const response = await gate.requestResponses({url:up.url,headers:new Headers({Authorization:'Bearer fixture','OpenAI-Beta':'responses_websockets=2026-02-06'}),body:{model:'fixture',input:'hello'},
      signal:new AbortController().signal,onMessage(direction,message,outcome){if(direction==='upstream')observed.push({body:message.json(),outcome});}});
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    expect(observed).toEqual([]);
    await until(() => gate.stats.connections === 0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  test('upstream error JSON is observable as SSE and then the stream fails without completed', async () => {
    const event = { type: 'error', error: { code: 'fixture_error', message: 'provider refused' } };
    const up = upstream((socket) => { send(socket, event); send(socket, terminal()); }); const gate = bridge();
    const reader = (await request(gate, up.url)).body!.getReader();
    const first = await reader.read(); expect(new TextDecoder().decode(first.value)).toBe(sse(event));
    await expect(reader.read()).rejects.toThrow('error event');
    await until(() => gate.stats.connections === 0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  test('fragment and invalid control frames are rejected by the shared real ws parser', async () => {
    for (const frames of [Buffer.from([0x01, 1, 0x7b, 0x00, 1, 0x20, 0x80, 1, 0x7d]), Buffer.from([0x09, 0])]) {
      const url = rawUpstream((socket, accept) => { socket.write(handshake(accept)); socket.write(frames); });
      const gate = bridge({ maxFragments: 2 }); const response = await request(gate, url);
      expect(response.status).toBe(200); await expect(response.text()).rejects.toThrow();
      await until(() => gate.stats.connections === 0);
    }
  });

  test('handshake deadline, abort and pending handshake capacity free only after native close', async () => {
    const output = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const role = process.env.BUNGEE_ROLE;
    process.env.BUNGEE_ROLE = 'worker';
    cleanups.push(() => { output.mockRestore(); if (role === undefined) delete process.env.BUNGEE_ROLE; else process.env.BUNGEE_ROLE = role; });
    const url = rawUpstream(() => {}); const gate = bridge({ maxHandshakes: 1, handshakeTimeoutMs: 50 });
    const pending = request(gate, url); expect(gate.stats.handshakes).toBe(1);
    expect((await request(gate, url)).status).toBe(503);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({
      event: 'websocket_capacity_exceeded', level: 'warn', timestamp: expect.any(String),
      role: 'worker', pid: process.pid, operation: 'requestResponses', exceeded: ['handshakes'],
      connections: 1, maxConnections: null, handshakes: 1, maxHandshakes: 1,
    });
    expect((await pending).status).toBe(504); await until(() => gate.stats.connections === 0);
    const controller = new AbortController(); const cancelled = request(gate, url, controller); controller.abort();
    expect((await cancelled).status).toBe(499); await until(() => gate.stats.connections === 0);
    expect(gate.stats.handshakes).toBe(0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  test.each(['stream', 'signal', 'stop'])('%s cancellation closes the native socket and releases all resources', async (kind) => {
    const output = spyOn(process.stderr, 'write').mockImplementation(() => true);
    cleanups.push(() => output.mockRestore());
    const up = upstream((socket) => { send(socket, { type: 'response.created' }); });
    const gate = bridge({ maxConnections: 1 }); const controller = new AbortController();
    const response = await request(gate, up.url, controller); const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect((await request(gate, up.url)).status).toBe(503);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
      operation: 'requestResponses', exceeded: ['connections'], connections: 1, maxConnections: 1, handshakes: 0, maxHandshakes: null,
    });
    if (kind === 'stream') await reader.cancel();
    else if (kind === 'signal') { controller.abort(); await expect(reader.read()).rejects.toThrow('cancelled'); }
    else { const pending = reader.read().then(() => { throw new Error('Unexpected stream success'); }, (error: Error) => error); await gate.stop(); expect((await pending).message).toContain('restarting'); }
    await until(() => gate.stats.connections === 0 && up.closed.length === 1);
    expect(up.closed.length).toBe(1); expect(gate.stats.handshakes).toBe(0); expect(gate.stats.bufferedBytes).toBe(0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  test('unread SSE applies native pause, then pull resumes ordered frames without duplicates', async () => {
    const up = upstream((socket) => { for (let i = 0; i < 10; i++) send(socket, { type: 'response.output_text.delta', delta: 'x'.repeat(128 * 1024), index: i }); send(socket, terminal()); });
    const gate = bridge({ maxMessageBytes: 150 * 1024, maxBufferedBytes: 2 * 1024 * 1024, maxTotalBufferedBytes: 2 * 1024 * 1024 });
    const response = await request(gate, up.url); await until(() => up.received.length === 1); await delay(20);
    expect(gate.stats.bufferedBytes).toBe(0); // No pull: native receive is paused.
    const reader = response.body!.getReader(); const indexes: number[] = [];
    const first = await reader.read(); indexes.push(JSON.parse(new TextDecoder().decode(first.value).split('data: ')[1]!).index);
    await delay(20); expect(gate.stats.bufferedBytes).toBeLessThanOrEqual(gate.limits.maxBufferedBytes);
    for (;;) { const chunk = await reader.read(); if (chunk.done) break; const event = JSON.parse(new TextDecoder().decode(chunk.value).split('data: ')[1]!); if (event.index !== undefined) indexes.push(event.index); }
    expect(indexes).toEqual(Array.from({ length: 10 }, (_, i) => i));
    await until(() => gate.stats.connections === 0); expect(gate.stats.processBufferedBytes).toBe(0);
  });

  for (const count of [18, 40, 1024]) {
    test.each([false, true])(`${count} small messages preserve every event with paused consumer=%s`, async (paused) => {
      const events = Array.from({ length: count - 1 }, (_, index) => ({ type: 'response.output_text.delta', delta: 'x', index }));
      const expected = [...events, terminal()];
      const up = upstream((socket) => { for (const event of expected) send(socket, event); });
      const gate = bridge();
      const reader = (await request(gate, up.url)).body!.getReader();
      const chunks: string[] = [];
      const first = await reader.read(); expect(first.done).toBe(false);
      chunks.push(new TextDecoder().decode(first.value));
      if (paused) {
        // Deliberate consumer stall: already decoded frames must fit the byte budget.
        await delay(50);
        expect(gate.stats.bufferedBytes).toBeLessThanOrEqual(gate.limits.maxBufferedBytes);
      }
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; chunks.push(new TextDecoder().decode(chunk.value)); }
      expect(chunks).toEqual(expected.map(sse));
      await until(() => gate.stats.connections === 0);
      expect(gate.stats.handshakes).toBe(0); expect(gate.stats.bufferedBytes).toBe(0); expect(gate.stats.processBufferedBytes).toBe(0);
    });
  }

  test('already decoded same-packet frames obey SSE expansion and process receive budgets', async () => {
    const events = Array.from({ length: 3 }, () => ({ type: 'response.output_text.delta', delta: 'x'.repeat(320) }));
    const up = upstream((socket) => { for (const event of events) send(socket, event); });
    const gate = bridge({ maxMessageBytes: 512, maxBufferedBytes: 600, maxTotalBufferedBytes: 600 });
    const response = await request(gate, up.url); const reader = response.body!.getReader();
    await reader.read(); await delay(20);
    expect(gate.stats.bufferedBytes).toBeLessThanOrEqual(600);
    // The decoder may emit multiple messages from one native read after pause.
    await expect(reader.read()).rejects.toThrow(/session receive budget exceeded \(queuedMessages=\d+, queuedBytes=\d+, bufferedBytes=\d+, incomingBytes=\d+, limitBytes=600\)/);
    await until(() => gate.stats.connections === 0); expect(gate.stats.processBufferedBytes).toBe(0);
  });
  test('pending request JSON shares the process send budget across bridges', async () => {
    let attempts = 0;
    const url = rawUpstream(() => { attempts++; });
    const limits = { maxMessageBytes: 64, maxBufferedBytes: 100, maxTotalBufferedBytes: 100 };
    const first = bridge(limits); const second = bridge(limits); const controller = new AbortController();
    const pending = request(first, url, controller, { model: 'x' });
    expect(first.stats.processBufferedBytes).toBeGreaterThan(50);
    const rejection = await request(second, url, undefined, { model: 'x' });
    expect(rejection.status).toBe(503); expect(second.stats.connections).toBe(0); expect(second.stats.handshakes).toBe(0);
    await until(() => attempts === 1);
    controller.abort(); expect((await pending).status).toBe(499);
    await until(() => first.stats.connections === 0); expect(first.stats.processBufferedBytes).toBe(0);
  });

  test('SSE receive queues share process budgets across bridge instances', async () => {
    const up = upstream((socket) => {
      send(socket, { type: 'response.output_text.delta', delta: 'x'.repeat(320) });
      send(socket, { type: 'response.output_text.delta', delta: 'x'.repeat(320) });
    });
    const limits = { maxMessageBytes: 512, maxBufferedBytes: 900, maxTotalBufferedBytes: 900 };
    const first = bridge(limits); const second = bridge(limits); const third = bridge(limits);
    const firstReader = (await request(first, up.url)).body!.getReader(); await firstReader.read();
    await until(() => first.stats.bufferedBytes > 300);
    const secondReader = (await request(second, up.url)).body!.getReader(); await secondReader.read();
    await until(() => second.stats.bufferedBytes > 300);
    expect(first.stats.processBufferedBytes).toBeGreaterThan(700);
    await expect((await request(third, up.url)).text()).rejects.toThrow(/process receive budget exceeded \(queuedMessages=\d+, queuedBytes=\d+, bufferedBytes=\d+, incomingBytes=\d+, limitBytes=900\)/);
    await until(() => third.stats.connections === 0);
    await firstReader.cancel(); await secondReader.cancel();
    await until(() => first.stats.processBufferedBytes === 0);
  });

  test('stop cancels pending handshakes and terminates a peer that never acknowledges close', async () => {
    const stalled = rawUpstream(() => {}); const pendingBridge = bridge();
    const pending = request(pendingBridge, stalled); await pendingBridge.stop();
    expect((await pending).status).toBe(503); expect(pendingBridge.stats.connections).toBe(0);
    const unresponsive = rawUpstream((socket, accept) => { socket.write(handshake(accept)); socket.pause(); });
    const established = bridge({ closeTimeoutMs: 30 }); const response = await request(established, unresponsive);
    expect(response.status).toBe(200); await established.stop();
    await expect(response.text()).rejects.toThrow('restarting');
    expect(established.stats.connections).toBe(0); expect(established.stats.processBufferedBytes).toBe(0);
  });

  test('already aborted, invalid URL and oversized requests do not acquire connections', async () => {
    const gate = bridge({ maxMessageBytes: 128 }); const controller = new AbortController(); controller.abort();
    expect((await request(gate, new URL('ws://127.0.0.1:1'), controller)).status).toBe(499);
    expect((await request(gate, new URL('ftp://invalid'))).status).toBe(502);
    expect((await request(gate, new URL('ws://127.0.0.1:1'), undefined, { input: 'x'.repeat(128) })).status).toBe(413);
    expect(gate.stats.connections).toBe(0); expect(gate.stats.handshakes).toBe(0);
  });

});


test('default Responses transport sends a large request and receives a large event beyond the former 2 MiB cap', async () => {
  const input = 'input-'.repeat(900000);
  const event = { type: 'response.output_text.delta', delta: 'output-'.repeat(500000) };
  const up = upstream(socket => { send(socket, event); send(socket, terminal()); });
  const gate = bridge();
  const response = await request(gate, up.url, undefined, { model: 'fixture', input });
  expect(await response.text()).toBe(sse(event) + sse(terminal()));
  expect(up.received).toEqual([{ type: 'response.create', model: 'fixture', input }]);
  await until(() => gate.stats.connections === 0);
  expect(gate.stats.processBufferedBytes).toBe(0);
});

const openingOf = (id: string) => ({ type: 'response.created', response_id: id, response: { object: 'response', id, status: 'in_progress', output: [] } });
const completed = (id: string) => ({ type: 'response.completed', response_id: id,
  response: { object: 'response', id, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: id }] }] } });
const incomplete = (id: string, reason: string) => ({ type: 'response.incomplete', response_id: id,
  response: { object: 'response', id, status: 'incomplete', incomplete_details: { reason }, output: [] } });
const digestOf = (event: unknown) => createHash('sha256').update(JSON.stringify(event)).digest('hex');
const INTERRUPT = { type: 'response.interrupt', response_id: 'resp_2', mode: 'discard_partial_items' };

function rawFrames(onFrame: (opcode: number, payload: Buffer) => void): (data: Buffer) => void {
  let pending = Buffer.alloc(0);
  return data => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 2) {
      const opcode = pending[0]! & 0x0f;
      const marker = pending[1]! & 0x7f;
      expect(marker).not.toBe(127);
      expect(pending[1]! & 0x80).toBe(0x80);
      const offset = marker === 126 ? 4 : 2;
      if (pending.length < offset + 4) return;
      const length = marker === 126 ? pending.readUInt16BE(2) : marker;
      if (pending.length < offset + 4 + length) return;
      const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < length; i++) payload[i] = payload[i]! ^ pending[offset + i % 4]!;
      pending = pending.subarray(offset + 4 + length);
      onFrame(opcode, payload);
    }
  };
}

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function nativeFixture(gate: WebSocketBridge, url: URL) {
  const notifications: (import('../../../src/websocket/transport').UpstreamCloseInfo | undefined)[] = [];
  const connection = new NativeResponsesConnection(gate, info => notifications.push(info));
  const headers = new Headers({Authorization: 'Bearer fixture'});
  const signal = new AbortController().signal;
  const read = async (index: number, previousId?: string) => {
    const turnId = `turn-${index}`;
    const id = `resp_${index}`;
    const body = {model: 'fixture', input: 'test', ...(previousId ? {previous_response_id: previousId} : {})};
    const response = await connection.request({url, headers, signal, body}, 'scope', {
      connection, turnId, sourceModel: 'fixture', previousId,
      reference: previousId ? connection.reference(previousId, 'fixture') : undefined, inboundHeaders: headers,
    });
    expect(await response.text()).toBe(sse(openingOf(id)) + sse(completed(id)));
    return async () => {
      expect(connection.markHostCompleted(turnId)).toBe(true);
      await connection.finish(turnId, true, digestOf(completed(id)));
    };
  };
  return {connection, notifications, read};
}

test('idle keepalive can be disabled and requires a positive integer interval otherwise', () => {
  expect(bridge({keepaliveIntervalMs: null}).stats.connections).toBe(0);
  for (const keepaliveIntervalMs of [0, -1, 1.5, NaN]) {
    expect(() => bridge({keepaliveIntervalMs})).toThrow(/keepaliveIntervalMs/);
  }
});

for (const respond of [true, false]) test(`idle keepalive ${respond ? 'preserves a socket that answers ping' : 'invalidates a socket that misses pong'}`, async () => {
  let handshakes = 0;
  let pings = 0;
  const creates: unknown[] = [];
  const parsers = new WeakMap<object, (data: Buffer) => void>();
  const url = rawUpstream((socket, accept) => {
    handshakes++;
    socket.write(handshake(accept));
    parsers.set(socket, rawFrames((opcode, payload) => {
      if (opcode === 9) {
        pings++;
        if (respond) socket.write(serverFrame(10, payload));
      } else if (opcode === 1) {
        creates.push(JSON.parse(payload.toString()));
        const id = `resp_${creates.length}`;
        for (const event of [openingOf(id), completed(id)]) socket.write(serverFrame(1, Buffer.from(JSON.stringify(event))));
      } else {
        expect(opcode).toBe(8);
        socket.write(serverFrame(8, payload));
        socket.end();
      }
    }));
  }, (socket, data) => parsers.get(socket)!(data));
  const gate = bridge({keepaliveIntervalMs: 60});
  const {connection, notifications, read} = nativeFixture(gate, url);
  try {
    await (await read(1))();
    expect(connection.hasReference('resp_1')).toBe(true);
    if (respond) {
      await until(() => pings >= 2 || notifications.length > 0);
      expect(pings).toBeGreaterThanOrEqual(2);
      expect(notifications).toEqual([]);
      await (await read(2, 'resp_1'))();
      expect(handshakes).toBe(1);
      expect(creates[1]).toMatchObject({type: 'response.create', previous_response_id: 'resp_1'});
    } else {
      await until(() => notifications.length > 0);
      expect(pings).toBe(1);
      expect(notifications).toEqual([{code: 1001, reason: 'Upstream Responses keepalive timed out'}]);
      expect(connection.hasReference('resp_1')).toBe(false);
      await until(() => gate.stats.connections === 0);
      expect(creates).toHaveLength(1);
    }
  } finally { await connection.dispose(); }
  expect(gate.stats.connections).toBe(0);
  expect(gate.stats.processBufferedBytes).toBe(0);
});

test('idle Responses tails preserve valid continuation but invalidate unexpected generation data', async () => {
  const diagnostics: string[] = [];
  const stderr = spyOn(process.stderr, 'write').mockImplementation(data => { diagnostics.push(String(data)); return true; });
  let peer: Bun.ServerWebSocket<unknown> | undefined;
  let creates = 0;
  const up = upstream(socket => {
    peer = socket;
    const id = `resp_${++creates}`;
    send(socket, openingOf(id)); send(socket, completed(id));
  });
  const gate = bridge();
  const {connection, notifications, read} = nativeFixture(gate, up.url);
  const tails = () => diagnostics.filter(line => line.includes('websocket_responses_post_terminal_event')).map(line => JSON.parse(line));
  try {
    await (await read(1))();
    send(peer!, {type: 'responsesapi.websocket_timing', note: 'must-not-leak-tail'});
    send(peer!, {type: 'response.metadata', note: 'must-not-leak-tail'});
    send(peer!, {type: 'response.metadata', response_id: 'resp_1', note: 'must-not-leak-tail'});
    await until(() => tails().length >= 3);
    expect(tails().map(({eventType, ignored}) => [eventType, ignored])).toEqual([
      ['responsesapi.websocket_timing', true], ['response.metadata', true], ['response.metadata', true],
    ]);
    await (await read(2, 'resp_1'))();
    expect(up.headers).toHaveLength(1);
    expect(up.received[1]).toMatchObject({type: 'response.create', previous_response_id: 'resp_1'});
    send(peer!, {type: 'response.output_text.delta', response_id: 'resp_2', delta: 'must-not-leak-invalid'});
    await until(() => notifications.length > 0);
    expect(notifications).toEqual([{code: 1011, reason: 'Responses event after terminal'}]);
    expect(connection.hasReference('resp_2')).toBe(false);
    expect(tails().at(-1)).toMatchObject({eventType: 'response.output_text.delta', ignored: false});
    expect(diagnostics.join('')).not.toContain('must-not-leak-');
    await until(() => gate.stats.connections === 0);
  } finally { stderr.mockRestore(); await connection.dispose(); }
  expect(gate.stats.processBufferedBytes).toBe(0);
});

test('an upstream close frame invalidates continuation before TCP FIN confirms the close code', async () => {
  let acknowledged = false;
  let releaseFin: (() => void) | undefined;
  const peers = new Set<Socket>();
  // Keep the server's write half open after the client's FIN until the test releases it.
  const server = createServer({allowHalfOpen: true}, socket => {
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    releaseFin = () => socket.end();
    const parse = rawFrames((opcode, payload) => {
      if (opcode === 8) {
        expect(payload.readUInt16BE(0)).toBe(1012);
        acknowledged = true;
        return;
      }
      expect(opcode).toBe(1);
      expect(JSON.parse(payload.toString())).toMatchObject({type: 'response.create', model: 'fixture'});
      socket.write(Buffer.concat([
        ...[openingOf('resp_1'), completed('resp_1')].map(event => serverFrame(1, Buffer.from(JSON.stringify(event)))),
        serverFrame(8, Buffer.concat([Buffer.from([0x03, 0xf4]), Buffer.from('provider private detail')])),
      ]));
    });
    let headers: Buffer | undefined = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      if (!headers) { parse(data); return; }
      headers = Buffer.concat([headers, data]);
      const end = headers.indexOf('\r\n\r\n');
      if (end < 0) return;
      const key = /sec-websocket-key:\s*([^\r\n]+)/i.exec(headers.subarray(0, end).toString())?.[1];
      expect(key).toBeDefined();
      const accept = createHash('sha1').update(key! + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(handshake(accept));
      const remaining = headers.subarray(end + 4);
      headers = undefined;
      if (remaining.length) parse(remaining);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    for (const socket of peers) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local test listener');
  const url = new URL(`ws://127.0.0.1:${address.port}`);
  const gate = bridge({closeTimeoutMs: 1500});
  const {connection, notifications, read} = nativeFixture(gate, url);
  try {
    const finish = await read(1);
    await until(() => acknowledged);
    await finish();
    expect(notifications).toEqual([undefined]);
    expect(connection.hasReference('resp_1')).toBe(false);
    releaseFin!();
    await until(() => notifications.length >= 2 && gate.stats.connections === 0);
    expect(notifications).toEqual([undefined, {code: 1012, reason: 'Upstream Responses connection closed'}]);
    expect(gate.stats.processBufferedBytes).toBe(0);
  } finally { await connection.dispose(); }
});

/** Drives the persistent connection through scripted turns on one real upstream socket. */
test('a persistent Responses connection forwards interrupts and keeps references across unfinished terminals', async () => {
  let peer: Bun.ServerWebSocket<unknown> | undefined;
  // The upstream answers each create with an opening and otherwise only emits what the test asks for.
  const up = upstream((socket, data) => {
    peer = socket;
    const body = JSON.parse(String(data)) as { type: string; response_id?: string };
    if (body.type === 'response.create') {
      const creates = up.received.filter(event => (event as { type: string }).type === 'response.create').length;
      const id = `resp_${creates}`;
      send(socket, openingOf(id));
    }
  });
  const gate = bridge();
  const connection = new NativeResponsesConnection(gate);
  const headers = new Headers({ Authorization: 'Bearer fixture' });
  const signal = new AbortController().signal;
  const create = async (turnId: string, previousId?: string) => {
    // The hosted session resolves a continuation reference before dispatching a follow-up turn.
    const reference = previousId ? connection.reference(previousId, 'fixture') : undefined;
    expect(reference === undefined).toBe(previousId === undefined);
    const current: NativeResponsesTurn = { connection, turnId, sourceModel: 'fixture', previousId, reference, inboundHeaders: headers };
    const body = { model: 'fixture', input: turnId, ...(previousId ? { previous_response_id: previousId } : {}) };
    const response = await connection.request({ url: up.url, headers, signal, body }, 'scope', current);
    expect(response.status).toBe(200);
    return { current, response };
  };
  const settle = async (current: NativeResponsesTurn, response: Response, ...events: unknown[]) => {
    // The helper records a frame before the handler runs, so the peer may still be unassigned here.
    await until(() => peer !== undefined);
    for (const event of events) send(peer!, event as Record<string, unknown>);
    const text = await response.text();
    // The gateway marks a turn host-completed once its upstream stream ends cleanly.
    connection.markHostCompleted(current.turnId);
    return text;
  };
  try {
    // Turn 1 completes normally and registers a continuation reference.
    const first = await create('turn-1');
    const done = completed('resp_1');
    expect(await settle(first.current, first.response, done)).toBe(sse(openingOf('resp_1')) + sse(done));
    await connection.finish('turn-1', true, digestOf(done));
    expect(connection.hasReference('resp_1')).toBe(true);
    expect(gate.stats.connections).toBe(1);

    // Turn 2 is interrupted mid-stream: the frame reaches the provider, which ends it itself.
    const second = await create('turn-2');
    await until(() => up.received.length === 2);
    expect(connection.interrupt('turn-2', INTERRUPT)).toBe(true);
    await until(() => up.received.length === 3);
    expect(up.received[2]).toEqual(INTERRUPT);
    const accepted = { type: 'response.interrupt.accepted', response_id: 'resp_2' };
    const interrupted = incomplete('resp_2', 'interrupted');
    expect(await settle(second.current, second.response, accepted, interrupted)).toBe(sse(openingOf('resp_2')) + sse(accepted) + sse(interrupted));
    await connection.finish('turn-2', true, digestOf(interrupted));
    // An interrupted response is a valid continuation point, and earlier references survive it.
    expect(gate.stats.connections).toBe(1);
    expect(connection.hasReference('resp_2')).toBe(true);
    expect(connection.hasReference('resp_1')).toBe(true);

    // Turn 3 continues from the interrupted response on the same socket and stops for its own reason.
    const third = await create('turn-3', 'resp_2');
    await until(() => up.received.length === 4);
    expect(up.received[3]).toMatchObject({ type: 'response.create', previous_response_id: 'resp_2' });
    const unfinished = incomplete('resp_3', 'max_output_tokens');
    expect(await settle(third.current, third.response, unfinished)).toBe(sse(openingOf('resp_3')) + sse(unfinished));
    await connection.finish('turn-3', true, digestOf(unfinished));
    // The socket stays reusable, but an unrelated unfinished response is not continued from.
    expect(gate.stats.connections).toBe(1);
    expect(connection.hasReference('resp_3')).toBe(false);
    expect(connection.hasReference('resp_2')).toBe(true);

    // Turn 4 races the interrupt: its terminal event wins, so the acknowledgement arrives late.
    const late: Record<string, unknown>[] = [];
    const fourthTurn: NativeResponsesTurn = { connection, turnId: 'turn-4', sourceModel: 'fixture', previousId: 'resp_2',
      reference: connection.reference('resp_2', 'fixture'), inboundHeaders: headers };
    const fourth = await connection.request({ url: up.url, headers, signal, body: { model: 'fixture', input: 'turn-4', previous_response_id: 'resp_2' },
      onLateControl: event => late.push(event) }, 'scope', fourthTurn);
    await until(() => up.received.length === 5);
    expect(connection.interrupt('turn-4', { type: 'response.interrupt', response_id: 'resp_4', mode: 'discard_partial_items' })).toBe(true);
    await until(() => up.received.length === 6);
    const fourthDone = completed('resp_4');
    const lateFailed = { type: 'response.interrupt.failed', response_id: 'resp_4' };
    expect(await settle(fourthTurn, fourth, fourthDone, lateFailed)).toBe(sse(openingOf('resp_4')) + sse(fourthDone));
    expect(late).toEqual([lateFailed]);
    await connection.finish('turn-4', true, digestOf(fourthDone));
    // The late acknowledgement neither closed the socket nor revoked the completed reference.
    expect(gate.stats.connections).toBe(1);
    expect(connection.hasReference('resp_4')).toBe(true);

    // Turn 5 runs on the same socket; an acknowledgement left over from turn 4 cannot disturb it.
    const fifth = await create('turn-5', 'resp_4');
    await until(() => up.received.length === 7);
    send(peer!, lateFailed);
    const fifthDone = completed('resp_5');
    expect(await settle(fifth.current, fifth.response, fifthDone)).toBe(sse(openingOf('resp_5')) + sse(fifthDone));
    expect(late).toEqual([lateFailed]);
    await connection.finish('turn-5', true, digestOf(fifthDone));
    expect(gate.stats.connections).toBe(1);
  } finally { await connection.dispose(); }
  await until(() => gate.stats.connections === 0);
  expect(gate.stats.processBufferedBytes).toBe(0);
});

test('a one-shot Responses session forwards control frames registered for its generation', async () => {
  const up = upstream((socket, data) => {
    const body = JSON.parse(String(data)) as { type: string; response_id?: string };
    if (body.type === 'response.create') send(socket, openingOf('resp_one'));
    else {
      send(socket, { type: 'response.interrupt.accepted', response_id: body.response_id });
      send(socket, { type: 'response.cancelled', response_id: body.response_id,
        response: { object: 'response', id: body.response_id, status: 'cancelled', output: [] } });
    }
  });
  const gate = bridge();
  let control: ((payload: Record<string, unknown>) => boolean) | undefined;
  const releases: (boolean | undefined)[] = [];
  const wire: string[] = [];
  const response = await gate.requestResponses({ url: up.url, headers: new Headers({ Authorization: 'Bearer fixture' }),
    body: { model: 'fixture', input: 'hello' }, signal: new AbortController().signal,
    onControl: send => { if (send) control = send; else releases.push(send); },
    onMessage: (direction, message) => { if (direction === 'client') wire.push(JSON.stringify(message.json())); } });
  expect(response.status).toBe(200);
  await until(() => up.received.length === 1 && control !== undefined);
  expect(control!({ type: 'response.interrupt', response_id: 'resp_one', mode: 'discard_partial_items' })).toBe(true);
  await until(() => up.received.length === 2);
  expect(up.received[1]).toEqual({ type: 'response.interrupt', response_id: 'resp_one', mode: 'discard_partial_items' });
  expect(wire.map(value => JSON.parse(value))).toEqual([{ type: 'response.create', model: 'fixture', input: 'hello' },
    { type: 'response.interrupt', response_id: 'resp_one', mode: 'discard_partial_items' }]);
  const accepted = { type: 'response.interrupt.accepted', response_id: 'resp_one' };
  const cancelled = { type: 'response.cancelled', response_id: 'resp_one',
    response: { object: 'response', id: 'resp_one', status: 'cancelled', output: [] } };
  expect(await response.text()).toBe(sse(openingOf('resp_one')) + sse(accepted) + sse(cancelled));
  await until(() => releases.includes(undefined));
  expect(gate.stats.connections).toBe(0);
});

const CONNECTION_LIMIT = { type: 'error', status: 400,
  error: { type: 'invalid_request_error', code: 'websocket_connection_limit_reached',
    message: 'Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.' } };

test('a wrapped upstream error before response.created settles the turn instead of invalidating the connection', async () => {
  const observed: unknown[] = [];
  const rateLimits = { type: 'codex.rate_limits', rate_limits: { primary: { used_percent: 3 } } };
  const metadata = { type: 'codex.response.metadata', metadata: { model: 'fixture' } };
  let creates = 0;
  // Only the first turn opens; the provider rejects the next create before response.created.
  const up = upstream((socket, data) => {
    const body = JSON.parse(String(data)) as { type: string };
    if (body.type !== 'response.create') return;
    creates += 1;
    if (creates === 1) { send(socket, openingOf('resp_1')); send(socket, completed('resp_1')); return; }
    send(socket, rateLimits); send(socket, metadata); send(socket, CONNECTION_LIMIT);
  });
  const gate = bridge();
  const connection = new NativeResponsesConnection(gate);
  const headers = new Headers({ Authorization: 'Bearer fixture' });
  const signal = new AbortController().signal;
  const turnOf = (turnId: string): NativeResponsesTurn => ({ connection, turnId, sourceModel: 'fixture', inboundHeaders: headers });
  try {
    const firstTurn = turnOf('turn-1');
    const first = await connection.request({ url: up.url, headers, signal, body: { model: 'fixture', input: 'first' } }, 'scope', firstTurn);
    expect(await first.text()).toBe(sse(openingOf('resp_1')) + sse(completed('resp_1')));
    connection.markHostCompleted(firstTurn.turnId);
    await connection.finish(firstTurn.turnId, true, digestOf(completed('resp_1')));
    expect(connection.hasReference('resp_1')).toBe(true);

    const secondTurn = turnOf('turn-2');
    const second = await connection.request({ url: up.url, headers, signal, body: { model: 'fixture', input: 'second' },
      onMessage: (direction, message, outcome) => { if (direction === 'upstream') observed.push({ body: message.json(), outcome }); } }, 'scope', secondTurn);
    const reader = second.body!.getReader();
    const decoder = new TextDecoder();
    let frames = '';
    for (let index = 0; index < 3; index += 1) frames += decoder.decode((await reader.read()).value);
    expect(frames).toBe(sse(rateLimits) + sse(metadata) + sse(CONNECTION_LIMIT));
    // The provider's own frame reaches the consumer; only the following read reports the transport failure.
    await expect(reader.read()).rejects.toThrow('error event');
    expect(observed).toEqual([{ body: CONNECTION_LIMIT, outcome: 'failed' }]);
    await connection.finish(secondTurn.turnId, false);
  } finally { await connection.dispose(); }
  expect(creates).toBe(2);
  await until(() => gate.stats.connections === 0);
  expect(gate.stats.processBufferedBytes).toBe(0);
});
