import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { LogQueryService } from '../../../src/api/logs';
import { StatsHandler } from '../../../src/api/handlers/stats';
import { migrateAccessDatabase } from '../../../src/migrations/migration-manager';
import { AccessLogWriter, accessLogWriter } from '../../../src/logger/access-log-writer';
import { fileLogWriter, FileLogWriter } from '../../../src/logger/file-log-writer';
import { RequestLogger, requestLogNow } from '../../../src/logger/request-logger';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { observeRequestLogHttp, RequestLogSession } from '../../../src/gateway/request-log';
import { BodyProcessingError, BodySource } from '../../../src/gateway/body-service';
import { brotliCompressSync } from 'node:zlib';
import type { LogSemanticFact, RequestLogFactWriter, RequestLogRecords, RequestLogEvent, RequestLogObserver, RequestLogStreamBody } from '../../../src/gateway/request-log-contracts';
import { createWebSocketMessageView } from '../../../src/websocket/message';
import { flushBodyCaptures } from '../../../src/logger/body-capture';
import { generateWorkerTransportSecret, restoreWorkerTransportRequest } from '../../../src/config-worker/private-transport';
import { privateRequestHeaders } from '../../../src/public-listener/headers';
import { canStartRequestLogOperation, setWorkerAdmissionSession } from '../../../src/data-admission/worker';
import { responses } from '../../../../../plugins/request-logs/server/protocols/responses';

const originalAccessWrite = accessLogWriter.writeAttempt;
const originalFileWrite = fileLogWriter.write;

afterEach(() => {
  accessLogWriter.writeAttempt = originalAccessWrite;
  fileLogWriter.write = originalFileWrite;
});

describe('RequestLogSession facts and observation barriers', () => {
  test.each([
    [{ closeCode: 1000, closedBy: 'client' }, 'cancelled', 'websocket_client_closed'],
    [{ closeCode: 1006, clientDisconnected: true }, 'cancelled', 'websocket_client_disconnected'],
    [{ closeCode: 1011 }, 'failed', 'websocket_closed_1011'],
    [{ closeCode: 1000 }, 'unknown', undefined],
  ] as const)('settles unfinished passthrough attempts on close (%j)', async (close, outcome, code) => {
    const context = { method: 'GET', path: '/responses', transportType: 'websocket' } as const;
    const attempts: AccessLogEntry[] = [];
    const session = new RequestLogSession(responses.websocket!(context)!, context, 'connection', '/responses',
      { captureBody: false, accessLogWriter: factWriter(entry => attempts.push(entry)) }, undefined, undefined,
      { requestId: 'connection', ownerId: 'worker:boot', observationOwnerId: 'worker:boot' });
    const create = createWebSocketMessageView(JSON.stringify({ type: 'response.create', model: 'fixture', input: 'hello' }));
    session.prepareWebSocket({ kind: 'websocket', direction: 'client', message: create });
    session.dispatchWebSocket(create, 'dispatching', 'wss://upstream/responses');
    const opening = session.prepareWebSocket({ kind: 'websocket', direction: 'upstream', message: createWebSocketMessageView(
      JSON.stringify({ type: 'response.created', response: { object: 'response', id: 'response', status: 'in_progress' } })) });
    expect(opening).toBeDefined();
    await session.observeWebSocket(opening!, () => true);
    expect(attempts.at(-1)?.transportOutcome).toBe('unknown');
    session.close('complete', close);
    expect(attempts.at(-1)?.transportOutcome).toBe(outcome);
    expect(attempts.at(-1)?.transportCode).toBe(code);
    expect(attempts.at(-1)?.protocolOutcome).toBeUndefined();
  });
  test('keeps HTTP and WebSocket attempts in the wall-clock stats window while timing them monotonically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bungee-req-log-clock-'));
    const db = new Database(join(dir, 'access.db'));
    let writer: AccessLogWriter | undefined;
    const startedAt = Math.ceil(performance.timeOrigin);
    let wallNow = startedAt;
    let perfNow = startedAt - performance.timeOrigin + 500;
    const wall = spyOn(Date, 'now').mockImplementation(() => wallNow);
    const monotonic = spyOn(performance, 'now').mockImplementation(() => perfNow);
    try {
      migrateAccessDatabase(db);
      writer = new AccessLogWriter(db);
      const query = new LogQueryService(db);
      const http = 'http://127.0.0.1:9000';
      const ws = 'wss://upstream/responses';
      const logger = new RequestLogger(new Request('http://localhost/drift'), undefined, { accessLogWriter: writer });
      logger.recordUpstreamResponse(200);
      logger.beginTransport(200, { routePath: '/drift', upstream: http });
      wallNow -= 100;
      perfNow += 15;
      logger.updateTransportOutcome('completed');
      await logger.complete(200, { routePath: '/drift', upstream: http });

      wallNow = startedAt;
      const context = { method: 'GET', path: '/responses', transportType: 'websocket' } as const;
      const session = new RequestLogSession(responses.websocket!(context)!, context, 'connection', '/responses',
        { captureBody: false, accessLogWriter: writer }, undefined, undefined,
        { requestId: 'connection', ownerId: 'worker:boot', observationOwnerId: 'worker:boot' });
      const create = createWebSocketMessageView(JSON.stringify({ type: 'response.create', model: 'fixture', input: 'hello' }));
      session.prepareWebSocket({ kind: 'websocket', direction: 'client', message: create });
      session.dispatchWebSocket(create, 'dispatching', ws);
      const opening = session.prepareWebSocket({ kind: 'websocket', direction: 'upstream', message: createWebSocketMessageView(
        JSON.stringify({ type: 'response.created', response: { object: 'response', id: 'response', status: 'in_progress' } })) });
      if (!opening) throw new Error('expected WebSocket operation to open');
      await session.observeWebSocket(opening, () => true);
      perfNow += 10;
      session.close();
      await writer.flush();

      expect(await query.getUnifiedUpstreamStats(0, Date.now(), 'all')).toEqual([]);
      wallNow += 20;
      const expectedUpstreams = [
        expect.objectContaining({ upstream: http, totalRequests: 1 }),
        expect.objectContaining({ upstream: ws, totalRequests: 1 }),
      ];
      expect(await query.getUnifiedUpstreamStats(0, Date.now(), 'all')).toEqual(expectedUpstreams);
      const dashboard = await new StatsHandler(query).getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'));
      expect(await dashboard.json()).toMatchObject({ upstreams: expectedUpstreams });
      const attempts = db.query("SELECT path,timestamp,duration,processing_steps FROM access_logs WHERE record_kind='attempt' ORDER BY path").all() as
        { path: string; timestamp: number; duration: number; processing_steps: string }[];
      expect(attempts).toMatchObject([
        { path: '/drift', timestamp: startedAt, duration: 15 },
        { path: '/responses', timestamp: startedAt, duration: 10 },
      ]);
      expect(JSON.parse(attempts[0]!.processing_steps)).toContainEqual({
        step: 'forward_preparation', timestamp: startedAt + 15, duration: 15,
      });
      expect(JSON.parse(attempts[1]!.processing_steps)).toContainEqual({
        step: 'websocket_dispatch', timestamp: startedAt, detail: { outcome: 'dispatching' },
      });
      const wsChains = await query.queryChains({ scope: 'request', transportType: 'websocket' });
      expect(wsChains.data).toMatchObject([{ path: '/responses', routePath: '/responses', upstream: ws }]);
    } finally {
      monotonic.mockRestore();
      wall.mockRestore();
      try {
        if (writer) await writer.close();
        else db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('delayed WS identification binds a payload-free dispatch token even with capture disabled', async () => {
    const attempts: any[] = [];
    const mains: any[] = [];
    const transport: any[] = [];
    const files: any[] = [];
    const semantics: any[] = [];
    const observer = responses.websocket!({method:'GET',path:'/responses',transportType:'websocket'})!;
    let token: object | undefined;
    const prepare = observer.prepareWebSocket!;
    observer.prepareWebSocket = (event, bodies) => {
      if (event.direction === 'client') token = event.requestToken;
      return prepare(event, bodies);
    };
    const session = new RequestLogSession(observer, {method:'GET',path:'/responses',transportType:'websocket'},
      'connection', '/responses', {captureBody:false, accessLogWriter:{...factWriter(entry => attempts.push(structuredClone(entry))),
        beginRequest(entry) { mains.push(entry); }, patchTransport(patch) { transport.push(patch); },writeSemantic(fact) { semantics.push(fact); }},
        fileLogWriter:{write(entry) { files.push(entry); }}}, undefined, undefined,
      {requestId:'connection',ownerId:'worker:boot',observationOwnerId:'worker:boot'});
    const create = createWebSocketMessageView(JSON.stringify({type:'response.create',model:'fixture',input:'hello'}));
    expect(session.prepareWebSocket({kind:'websocket',direction:'client',message:create})).toBeUndefined();
    expect(token).toEqual({});
    expect(token).not.toBe(create);
    session.dispatchWebSocket(create, 'dispatching', 'wss://upstream/responses');
    session.dispatchWebSocket(create, 'queued', 'wss://upstream/responses');
    expect(attempts).toEqual([]);
    expect(transport).toEqual([]);
    const opening = session.prepareWebSocket({kind:'websocket',direction:'upstream',message:createWebSocketMessageView(
      JSON.stringify({type:'response.created',response:{object:'response',id:'response',status:'in_progress'}}))});
    expect(opening).toBeDefined();
    await session.observeWebSocket(opening!, () => true);
    expect(mains).toHaveLength(1);
    expect(attempts.at(-1)).toMatchObject({operationId:mains[0].requestId,accessId:'connection',attemptNumber:1,
      transportType:'websocket',status:null,transportOutcome:'unknown'});
    expect(attempts.at(-1).protocolOutcome).toBeUndefined();
    session.dispatchWebSocket(create, 'failed', 'wss://upstream/responses');
    expect(attempts.at(-1)).toMatchObject({transportOutcome:'failed',transportCode:'websocket_send_failed'});
    expect(attempts.at(-1).protocolOutcome).toBeUndefined();
    const hostMetadata = session.createExecutionMetadataReceiver(mains[0].requestId);
    hostMetadata({settled:true,responseOrigin:'gateway',executionCause:{kind:'rejected',code:'host_rejected'}});
    const gatewayFailure = session.prepareWebSocket({kind:'websocket',direction:'upstream',hostedErrorOutcome:'failed',
      message:createWebSocketMessageView(JSON.stringify({type:'response.failed',response:{object:'response',id:'response',status:'failed'}}))});
    if (gatewayFailure) await session.observeWebSocket(gatewayFailure, () => true);
    session.close();
    expect(semantics.at(-1)).toMatchObject({kind:'closed',executionCause:{kind:'rejected',code:'host_rejected'}});
    expect(semantics.at(-1).candidate).toBeUndefined();
    expect(attempts.at(-1).protocolOutcome).toBeUndefined();
    session.close();
    expect(new Set(attempts.map(entry => entry.requestId)).size).toBe(1);
    expect(files).toHaveLength(1);
    const count = attempts.length;
    session.dispatchWebSocket(create, 'queued', 'wss://upstream/responses');
    expect(attempts).toHaveLength(count);
    const dropped = new RequestLogSession(responses.websocket({method:'GET',path:'/responses',transportType:'websocket'})!,
      {method:'GET',path:'/responses',transportType:'websocket'},
      'dropped', '/responses', {captureBody:false,accessLogWriter:factWriter(entry => attempts.push(entry))}, undefined, undefined,
      {requestId:'dropped',ownerId:'worker:boot',observationOwnerId:'worker:boot'});
    dropped.prepareWebSocket({kind:'websocket',direction:'client',message:create});
    dropped.dispatchWebSocket(create, 'dropped', 'wss://upstream/responses');
    const droppedOpening = dropped.prepareWebSocket({kind:'websocket',direction:'upstream',message:createWebSocketMessageView(
      JSON.stringify({type:'response.created',response:{object:'response',id:'dropped-response',status:'in_progress'}}))});
    await dropped.observeWebSocket(droppedOpening!, () => true);
    dropped.close();
    expect(attempts).toHaveLength(count);
  });

  function fixture(transportType: 'http' | 'websocket', hosted = false, observer: RequestLogObserver = { observe() {} },
    acceptsOperations?: ConstructorParameters<typeof RequestLogSession>[5]) {
    const semantic: LogSemanticFact[] = [];
    const init: Parameters<RequestLogFactWriter['beginRequest']>[0][] = [];
    const transport: Parameters<RequestLogFactWriter['patchTransport']>[0][] = [];
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    const writer = { ...factWriter(), beginRequest(value: typeof init[number]) { init.push(value); },
      writeSemantic(value: LogSemanticFact) { semantic.push(value); if (value.kind === 'closed') resolveClosed(); },
      patchTransport(value: typeof transport[number]) { transport.push(value); } };
    const binding = { requestId: 'access', ownerId: 'ingress:boot', observationOwnerId: 'worker:boot' };
    if (transportType === 'websocket') binding.ownerId = binding.observationOwnerId;
    const session = new RequestLogSession(observer, { method: 'POST', path: '/responses', transportType,
      webSocketMode: hosted ? 'responses' : undefined }, 'access', '/responses', { accessLogWriter: writer }, acceptsOperations, undefined, binding);
    let messageSequence = 0;
    const event = (timestamp: number, disposition: { settled?: true; hostedErrorOutcome?: 'failed' | 'cancelled' } = {}): RequestLogEvent => ({
      kind: 'websocket', direction: 'upstream', message: createWebSocketMessageView('{}'), timestamp, messageSequence: ++messageSequence,
      relatedOperationId: 'operation', ...disposition,
    });
    return { session, semantic, init, transport, event, closed };
  }

  test.each([false, true])('SSE drains the matching wire cancellation but not an observer cancellation (observer cancelled=%s)', async cancelObserver => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let firstReceived!: () => void;
    const received = new Promise<void>(resolve => { firstReceived = resolve; });
    const client = new AbortController();
    const consumer = new AbortController();
    const seen: string[] = [];
    const { session, semantic, closed } = fixture('http', false, { async observe(event) {
      if (event.kind !== 'http') throw new Error('expected HTTP observation');
      for await (const frame of event.body.events({ id: 'controlled-request-log', signal: consumer.signal })) {
        seen.push(frame.data);
        if (seen.length === 1) { firstReceived(); await gate; }
      }
    } });
    const source = new BodySource(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: first\n\ndata: second\n\n'));
    } }), 1024);
    const response = observeRequestLogHttp(new Response(source.take(), { headers: { 'content-type': 'text/event-stream' } }),
      session, 'access', client.signal, 1024, { responseOrigin: 'upstream' });
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      await received;
      const wireError = new BodyProcessingError(408, 'body_consumer_cancelled');
      client.abort(wireError);
      await reader.cancel(wireError);
      if (cancelObserver) consumer.abort(wireError);
      release();
      await closed;
      expect(seen).toEqual(cancelObserver ? ['first'] : ['first', 'second']);
      expect(semantic).toEqual([expect.objectContaining({ kind: 'closed', observation: cancelObserver ? 'lost' : 'complete' })]);
      const ended = semantic[0];
      if (ended?.kind !== 'closed') throw new Error('expected closed observation');
      expect(ended.claim).toBeUndefined();
      expect(ended.candidate).toBeUndefined();
    } finally {
      release();
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      source.dispose();
    }
  });

  test('HTTP claims its access row once and waits for the observer, not internal body completion', async () => {
    const { session, semantic, init } = fixture('http');
    session.createExecutionMetadataReceiver('access')({settled:true,responseOrigin:'upstream'});
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const http = { kind: 'http', responseOrigin: 'upstream', status: 200, contentType: 'application/json', body: {}, signal: new AbortController().signal } as RequestLogEvent;
    const observing = session.observe(http, () => true, async records => {
      const id = await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      expect(id).toBe('access');
      expect(await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true })).toBeUndefined();
      session.markBoundary(123);
      records.finish(id!, { state: 'succeeded' });
      await gate;
    });
    session.close();
    expect(semantic.filter(fact => fact.kind === 'closed')).toHaveLength(0);
    release();
    await observing;
    await flushBodyCaptures();
    expect(init).toEqual([]);
    expect(semantic).toEqual([
      expect.objectContaining({ kind: 'claim', requestId: 'access' }),
      expect.objectContaining({ kind: 'closed', requestId: 'access', observation: 'complete',
        candidate: { state: 'succeeded', basis: 'protocol', code: undefined, observedAt: 123 } }),
    ]);
  });

  test('SSE and finite HTTP keep a completed observation when the owner cleans up after wire EOF', async () => {
    // Streamed SSE: the optional observer is still draining buffered frames when the wire ends.
    let release!: () => void;let firstReceived!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const received = new Promise<void>(resolve => { firstReceived = resolve; });
    const seen: string[] = [];
    const sse = fixture('http', false, { async observe(event) {
      if (event.kind !== 'http') throw new Error('expected HTTP observation');
      for await (const frame of event.body.events({ id: 'eof-cleanup-log' })) {
        seen.push(frame.data);
        if (seen.length === 1) { firstReceived(); await gate; }
      }
    } });
    const client = new AbortController();
    const streamed = new BodySource(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: first\n\ndata: second\n\n'));
      controller.close();
    } }), 1024);
    const response = observeRequestLogHttp(new Response(streamed.take(), { headers: { 'content-type': 'text/event-stream' } }),
      sse.session, 'access', client.signal, 1024, { responseOrigin: 'upstream' });
    try {
      expect(await new Response(response.body).text()).toBe('data: first\n\ndata: second\n\n');
      await received;
      await streamed.cancelReading('attempt cleanup');
      release();
      await sse.closed;
      expect(seen).toEqual(['first', 'second']);
      expect(sse.semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'complete' });
    } finally { release(); streamed.dispose(); }

    // Finite JSON: the client disconnects immediately after the last byte left the gateway.
    let parsed: unknown;
    const finite = fixture('http', false, { async observe(event, records) {
      if (event.kind !== 'http') throw new Error('expected HTTP observation');
      const id = await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      parsed = await event.body.json();
      records.finish(id!, { state: 'succeeded' });
    } });
    const leaving = new AbortController();
    const buffered = new BodySource(new Response('{"status":"completed"}').body!, 1024);
    const finiteResponse = observeRequestLogHttp(new Response(buffered.take(), { headers: { 'content-type': 'application/json' } }),
      finite.session, 'access', leaving.signal, 1024, { responseOrigin: 'upstream' });
    try {
      expect(await new Response(finiteResponse.body).text()).toBe('{"status":"completed"}');
      leaving.abort();
      await buffered.cancelReading('attempt cleanup');
      await finite.closed;
      expect(parsed).toEqual({ status: 'completed' });
      expect(finite.semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'complete',
        candidate: expect.objectContaining({ state: 'succeeded', basis: 'protocol' }) });
    } finally { buffered.dispose(); }

    // Brotli: a passthrough br body must be decodable by the optional observer.
    const wire = new Uint8Array(brotliCompressSync(new TextEncoder().encode('{"status":"completed"}')));
    let brotliParsed: unknown;
    const compressed = fixture('http', false, { async observe(event, records) {
      if (event.kind !== 'http') throw new Error('expected HTTP observation');
      const id = await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      brotliParsed = await event.body.json();
      records.finish(id!, { state: 'succeeded' });
    } });
    const brotliResponse = observeRequestLogHttp(new Response(wire, { headers: { 'content-type': 'application/json', 'content-encoding': 'br' } }),
      compressed.session, 'access', new AbortController().signal, 1024, { responseOrigin: 'upstream' });
    expect(new Uint8Array(await new Response(brotliResponse.body).arrayBuffer())).toEqual(wire);
    await compressed.closed;
    expect(brotliParsed).toEqual({ status: 'completed' });
    expect(compressed.semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'complete',
      candidate: expect.objectContaining({ state: 'succeeded', basis: 'protocol' }) });
  });

  test('unclaimed HTTP explicitly closes as not applicable', () => {
    const { session, semantic, init } = fixture('http');
    session.close();
    session.close('lost');
    expect(init).toEqual([]);
    expect(semantic).toEqual([expect.objectContaining({ kind: 'closed', observation: 'complete' })]);
    const ended = semantic[0];
    if (ended?.kind !== 'closed') throw new Error('expected closed observation');
    expect(ended.claim).toBeUndefined();
    expect(ended.candidate).toBeUndefined();
  });

  test.each([true, false])('lost diagnostic snapshots only the matching delivery (matching=%s)', async matching => {
    const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
    const clock = spyOn(performance, 'now').mockReturnValue(10);
    const controller = new AbortController();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const { session } = fixture('websocket', true, { observe() {} }, async (_reject, trace) => {
      trace?.('signal-created', controller.signal);
      clock.mockReturnValue(20);
      trace?.('rpc-fetch-begin');
      await gate;
      return true;
    });
    const message = createWebSocketMessageView('{}');
    let observing: void | Promise<void>;
    try {
      observing = session.observe({ kind: 'websocket', direction: 'client', message, timestamp: 10,
        relatedOperationId: 'operation' }, () => true, async records => {
        await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      });
      expect(diagnostic).not.toHaveBeenCalled();
      controller.abort();
      clock.mockReturnValue(30);
      session.close('lost', { observationCause: 'observer-timeout',
        observationDetail: { source: 'hook', phase: 'message', direction: 'client', queueDepth: 0, elapsedMs: 283 },
        observationMessage: matching ? message : createWebSocketMessageView('{}') });
      const snapshot = JSON.parse(diagnostic.mock.calls[0]![0] as string);
      if (matching) expect(snapshot.delivery).toEqual({ stage: 'rpc-fetch-begin', elapsedMs: 20,
        stagesMs: { 'delivery-enter': 0, 'start-enter': 0, 'admission-begin': 0, 'signal-created': 0, 'rpc-fetch-begin': 10 },
        signalAborted: true });
      else expect(snapshot.delivery).toBeUndefined();
      finish();
      await observing;
      expect(diagnostic).toHaveBeenCalledTimes(1);
    } finally { finish(); diagnostic.mockRestore(); clock.mockRestore(); }
  });

  test('late WS metadata keeps receipt time and the original lost boundary', () => {
    let now = 1000;
    const wall = spyOn(Date, 'now').mockImplementation(() => now);
    const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { session, semantic, init } = fixture('websocket', true);
      now = 1100;
      const metadata = session.createExecutionMetadataReceiver('operation', now);
      metadata({ settled: false, responseOrigin: 'upstream' });
      expect(init).toEqual([]);
      expect(diagnostic).not.toHaveBeenCalled();
      now = 1300;
      session.close('lost', { observationCause: 'buffer-limit' });
      session.close('lost', { observationCause: 'observer-error' });
      expect(init).toEqual([]);
      now = 2500;
      metadata({ settled: true, responseOrigin: 'upstream' });
      expect(init).toHaveLength(1);
      expect(init[0]?.startedAt).toBe(1100);
      expect(semantic).toHaveLength(1);
      expect(semantic[0]).toMatchObject({ kind: 'closed', observation: 'lost', observationEndedAt: 1300 });
      const closed = semantic[0];
      if (closed?.kind !== 'closed') throw new Error('expected closed observation');
      expect(closed.candidate).toBeUndefined();
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
        event: 'request_log_websocket_observation_lost', connectionId: 'access', reason: 'buffer-limit',
      }));
    } finally {
      wall.mockRestore();
      diagnostic.mockRestore();
    }
  });

  test('hosted observation refuses to recover when abandonment returns a rejected promise', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let abandons = 0;
    const unsupported = async () => { abandons++; throw new Error('invalid async cleanup'); };
    const { session, semantic } = fixture('websocket', true, {
      abandonWebSocketOperation: unsupported as unknown as () => undefined,
      observe() {},
      prepareWebSocket: () => async records => {
        await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      },
    }, async () => { await gate; return true; });
    session.createExecutionMetadataReceiver('operation')({ settled: true, responseOrigin: 'upstream' });
    const message = session.prepareWebSocket({ kind: 'websocket', direction: 'client',
      relatedOperationId: 'operation', message: createWebSocketMessageView('{}') })!;
    let active = true;
    const observing = session.observeWebSocket(message, () => active);
    try {
      active = false;
      expect(session.recoverWebSocketOperation(message, {source:'hook', phase:'message', direction:'client', queueDepth:0})).toBe(false);
      expect(abandons).toBe(1);
      expect(semantic).toEqual([]);
    } finally {
      release();
      await observing;
      session.close();
    }
  });

  test.each(['ingress-false', 'rpc-timeout', 'rpc-error'] as const)('hosted admission refusal reports a lost observation instead of a fabricated terminal (%s)', async reason => {
    let calls = 0;
    setWorkerAdmissionSession({ admission: async () => undefined, requestLogActive: async () => {
      calls++;
      if (reason === 'rpc-timeout') throw new DOMException('private RPC timeout', 'TimeoutError');
      if (reason === 'rpc-error') throw new Error('private RPC failure');
      return false;
    } });
    const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
    const lines = () => diagnostic.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line) as { event: string; reason?: string; operationId?: string; delivery?: unknown });
    try {
      const client = () => ({ kind: 'websocket' as const, direction: 'client' as const,
        relatedOperationId: 'operation', message: createWebSocketMessageView('{}'), timestamp: 10 });
      const observer = { observe() {}, abandonWebSocketOperation() {} };
      const attempt = (session: RequestLogSession) => session.observe(client(), () => true, async records => {
        expect(await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true })).toBeUndefined();
      });
      // An early metadata snapshot must not create the record the refusal suppresses.
      {
        const { session, semantic, init } = fixture('websocket', true, observer, canStartRequestLogOperation);
        const metadata = session.createExecutionMetadataReceiver('operation');
        metadata({ settled: false, responseOrigin: 'upstream' });
        const started = calls;
        await attempt(session);
        expect(calls - started).toBe(1);
        expect(session.webSocketOperationActive('operation')()).toBe(false);
        if (reason === 'ingress-false') {
          // The log is disabled: the operation was never observed, so nothing may be published later.
          metadata({ settled: true, responseOrigin: 'upstream' });
          expect(init).toEqual([]);
          expect(semantic).toEqual([]);
          expect(lines()).toEqual([]);
        } else {
          // The RPC refusal is a lost observation, whether or not the late snapshot arrives.
          expect(semantic).toEqual([]);
          metadata({ settled: true, responseOrigin: 'upstream' });
          expect(semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'lost' });
          expect((semantic.at(-1) as { candidate?: unknown }).candidate).toBeUndefined();
          const lost = lines().find(line => line.event === 'request_log_websocket_observation_lost');
          expect(lost).toMatchObject({ reason, operationId: 'operation' });
          expect(lost!.delivery).toMatchObject({ stage: 'admission-end' });
          expect(lines().some(line => line.event === 'request_log_websocket_closed_evidence_snapshot')).toBe(false);
        }
        session.close();
      }
      // An already published record must still be closed as lost rather than left running.
      {
        const { session, semantic } = fixture('websocket', true, observer, canStartRequestLogOperation);
        session.createExecutionMetadataReceiver('operation')({ settled: true, responseOrigin: 'upstream' });
        const started = calls;
        await attempt(session);
        expect(calls - started).toBe(1);
        expect(session.webSocketOperationActive('operation')()).toBe(false);
        expect(semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'lost' });
        expect((semantic.at(-1) as { candidate?: unknown }).candidate).toBeUndefined();
        expect(lines().some(line => line.event === 'request_log_websocket_closed_evidence_snapshot')).toBe(false);
        session.close();
      }
    } finally {
      diagnostic.mockRestore();
      setWorkerAdmissionSession(null);
    }
  });

  test('published hosted metadata gate is a once-only snapshot, not a final failure', async () => {
    const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { session, semantic, event } = fixture('websocket', true);
      const metadata = session.createExecutionMetadataReceiver('operation');
      metadata({ settled: false, responseOrigin: 'upstream' });
      await session.observe(event(10), () => true, async records => {
        await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      });
      await session.observe(event(20), () => true, records => records.finish('operation', { state: 'succeeded' }));
      await session.observe(event(30, { settled: true }), () => true, () => {});
      expect(diagnostic).not.toHaveBeenCalled();
      session.close();
      expect(semantic.at(-1)).toMatchObject({ kind: 'closed', observation: 'complete', candidate: undefined });
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(JSON.parse(diagnostic.mock.calls[0]![0] as string)).toMatchObject({
        event: 'request_log_websocket_closed_evidence_snapshot', claim: 'present', candidate: 'withheld',
        metadataSettled: false, hostSettled: true,
      });
      metadata({ settled: true, responseOrigin: 'upstream' });
      expect(semantic.at(-1)).toMatchObject({ kind: 'closed', candidate: { state: 'succeeded' } });
      expect(diagnostic).toHaveBeenCalledTimes(1);
    } finally { diagnostic.mockRestore(); }
  });

  test('gateway settlement needs a real local terminal and its output sequence', async () => {
    const absent = fixture('websocket', true);
    absent.session.createExecutionMetadataReceiver('operation')({settled:true,responseOrigin:'gateway'});
    await absent.session.observe(absent.event(10), () => true, async records => {
      await records.start({protocol:'fixture',operation:'local',requireTerminal:true});
    });
    await absent.session.observe(absent.event(20,{settled:true}), () => true, () => {});
    const withoutTerminal = absent.semantic.at(-1);
    if(withoutTerminal?.kind!=='closed')throw new Error('expected closed operation');
    expect(withoutTerminal.candidate).toBeUndefined();
    expect(withoutTerminal.claim?.requireTerminal).toBe(true);
    absent.session.close();

    const local = fixture('websocket', true);
    const metadata = local.session.createExecutionMetadataReceiver('operation');
    metadata({settled:false,responseOrigin:'gateway'});
    await local.session.observe(local.event(10), () => true, async records => {
      await records.start({protocol:'fixture',operation:'local',requireTerminal:true});
    });
    await local.session.observe(local.event(20), () => true, records => records.finish('operation',{state:'succeeded'}));
    await local.session.observe(local.event(30,{settled:true}), () => true, () => {});
    expect(local.semantic.filter(fact=>fact.kind==='closed')).toEqual([]);
    metadata({settled:true,responseOrigin:'gateway'});
    expect(local.semantic.at(-1)).toMatchObject({kind:'closed',requiredOutputSequence:2,
      candidate:{state:'succeeded',basis:'gateway',observedAt:20}});
    expect(local.transport).toEqual([]);
    const count = local.semantic.length;
    metadata({settled:true,responseOrigin:'gateway',executionCause:{kind:'rejected',code:'late_cleanup'}});
    expect(local.semantic).toHaveLength(count);
    local.session.close();
  });

  test('synthetic upstream success cannot satisfy a terminal claim or replace a real failure', async () => {
    const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const synthetic = fixture('websocket',true);
      const metadata = synthetic.session.createExecutionMetadataReceiver('operation');
      metadata({settled:false,responseOrigin:'upstream',syntheticTerminal:true});
      await synthetic.session.observe(synthetic.event(10), () => true, async records => {
        await records.start({protocol:'fixture',operation:'response',requireTerminal:true});
      });
      await synthetic.session.observe(synthetic.event(20), () => true, records => records.finish('operation',{state:'succeeded'}));
      await synthetic.session.observe(synthetic.event(30,{settled:true}), () => true, () => {});
      synthetic.session.close();
      const initial = synthetic.semantic.at(-1);
      if(initial?.kind!=='closed')throw new Error('expected closed observation');
      expect(initial.claim?.requireTerminal).toBe(true);
      expect(initial.candidate).toBeUndefined();
      metadata({settled:true,responseOrigin:'upstream',syntheticTerminal:true});
      const final = synthetic.semantic.at(-1);
      if(final?.kind!=='closed')throw new Error('expected closed observation');
      expect(final.revision).toBeGreaterThan(initial.revision);
      expect(final.candidate).toBeUndefined();
      expect(final.requiredOutputSequence).toBe(2);
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(JSON.parse(diagnostic.mock.calls[0]![0] as string)).toEqual({
        event: 'request_log_websocket_closed_evidence_snapshot', connectionId: 'access', operationId: 'operation',
        claim: 'present', candidate: 'synthetic-suppressed', startRejection: 'unknown', finishWithoutResultSeen: false,
        hostSettled: true, metadataSettled: false, executionSource: 'upstream',
      });
    } finally { diagnostic.mockRestore(); }

    const failed = fixture('websocket',true);
    const failureMetadata = failed.session.createExecutionMetadataReceiver('operation');
    failureMetadata({settled:false,responseOrigin:'upstream'});
    await failed.session.observe(failed.event(10), () => true, async records => {
      await records.start({protocol:'fixture',operation:'response',requireTerminal:true});
    });
    await failed.session.observe(failed.event(20), () => true, records => records.finish('operation',{state:'failed',code:'provider_failed'}));
    failureMetadata({settled:false,responseOrigin:'upstream',syntheticTerminal:true});
    await failed.session.observe(failed.event(30), () => true, records => records.finish('operation',{state:'succeeded'}));
    await failed.session.observe(failed.event(40,{settled:true}), () => true, () => {});
    failed.session.close();
    const before = failed.semantic.at(-1);
    if(before?.kind!=='closed')throw new Error('expected closed observation');
    failureMetadata({settled:true,responseOrigin:'upstream',syntheticTerminal:true});
    const after = failed.semantic.at(-1);
    if(after?.kind!=='closed')throw new Error('expected closed observation');
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.claim?.requireTerminal).toBe(true);
    expect(after.candidate).toMatchObject({state:'failed',basis:'protocol',code:'provider_failed'});
    const count = failed.semantic.length;
    failureMetadata({settled:true,responseOrigin:'gateway'});
    expect(failed.semantic).toHaveLength(count);
  });

  test.each([false, true])('hosted WS retains the original candidate until settled (gateway rejection=%s)', async rejection => {
    const { session, semantic, init, transport, event } = fixture('websocket', true);
    let records!: RequestLogRecords;
    await session.observe(event(10), () => true, async value => {
      records = value;
      await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
    });
    const hostMetadata = session.createExecutionMetadataReceiver('operation');
    hostMetadata({settled:false,responseOrigin:'upstream'});
    await session.observe(event(20), () => true, value => value.finish('operation', { state: 'succeeded' }));
    expect(semantic.filter(fact => fact.kind === 'closed')).toHaveLength(0);
    if (rejection) await session.observe(event(30, { hostedErrorOutcome: 'failed' }), () => true,
      value => value.finish('operation', { state: 'failed' }));
    hostMetadata({settled:true,responseOrigin:rejection?'gateway':'upstream',
      executionCause:rejection?{kind:'rejected',code:'host_rejected'}:undefined});
    await session.observe(event(40, { settled: true }), () => true, value => value.finish('operation'));
    expect(init).toHaveLength(1);
    const ended = semantic.at(-1);
    if (ended?.kind !== 'closed') throw new Error('expected closed operation');
    expect(ended).toMatchObject({ kind: 'closed', observation: 'complete', requiredOutputSequence: rejection ? 3 : 2 });
    if (rejection) {
      expect(ended.candidate).toEqual({state:'succeeded',basis:'protocol',code:undefined,observedAt:20});
      expect(semantic.at(-1)).toMatchObject({executionCause:{kind:'rejected',code:'host_rejected'}});
    } else expect(ended.candidate).toEqual({state:'succeeded',basis:'protocol',code:undefined,observedAt:20});
    expect(transport).toEqual([]);
    const count = semantic.length;
    records.finish('operation', { state: 'succeeded' });
    session.close();
    expect(semantic).toHaveLength(count);
  });

  test('lost observation drains without promoting a candidate missing host settlement', async () => {
    const { session, semantic, event } = fixture('websocket', true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const observing = session.observe(event(20), () => true, async records => {
      await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true });
      await gate;
      records.finish('operation', { state: 'succeeded' });
    });
    session.close('lost');
    expect(semantic.filter(fact => fact.kind === 'closed')).toHaveLength(0);
    release();
    await observing;
    await flushBodyCaptures();
    const ended = semantic.at(-1);
    if (ended?.kind !== 'closed') throw new Error('expected closed operation');
    expect(ended).toMatchObject({ kind: 'closed', observation: 'lost', requiredOutputSequence: 1 });
    expect(ended.candidate).toBeUndefined();
  });

  test('passthrough WS requires the output sequence only for the operation identified by that message', async () => {
    const { session, init, semantic, transport } = fixture('websocket');
    const message = createWebSocketMessageView('{}');
    const event = { kind: 'websocket' as const, direction: 'client' as const, message, timestamp: 10 };
    const ids: string[] = [];
    for (let index = 0; index < 2; index++) await session.observe(event, () => true, async records => {
      ids.push((await records.start({ protocol: 'responses', operation: 'response.create', requireTerminal: true }))!);
    });
    await session.observe({ ...event, direction: 'upstream', timestamp: 20, messageSequence: 7, relatedOperationId: ids[0] }, () => true,
      records => records.finish(ids[0]!, { state: 'succeeded' }));
    expect(init).toHaveLength(2);
    expect(transport).toEqual([]);
    expect(semantic.filter(fact => fact.kind === 'closed')).toEqual([expect.objectContaining({ requestId: ids[0], requiredOutputSequence: 7, candidate: { state: 'succeeded', basis: 'protocol', code: undefined, observedAt: 20 } })]);
    session.close();
    expect(semantic.at(-1)).toMatchObject({ kind: 'closed', requestId: ids[1], observation: 'complete' });
    expect(semantic.at(-1)).not.toHaveProperty('result');
    const ended = semantic.at(-1);
    if (ended?.kind !== 'closed') throw new Error('expected closed operation');
    expect(ended.requiredOutputSequence).toBeUndefined();
  });
});

function factWriter(writeAttempt: NonNullable<import('../../../src/logger/request-logger').RequestLoggerDependencies['accessLogWriter']>['writeAttempt'] = () => {}) {
  return { beginRequest() {}, bindObservation() {}, writeSemantic() {}, patchTransport() {}, patchContent() {}, patchMetadata() {}, endOwner() {}, writeAttempt };
}

describe('RequestLogger.complete', () => {
  test('operation attempts require real execution and native WS never records shim status or headers', async () => {
    const attempts: any[] = [];
    const files: any[] = [];
    const headers: unknown[] = [];
    const mains: unknown[] = [];
    const dependencies = {captureBody:false,ownerId:'worker:boot',
      accessLogWriter:{...factWriter(entry => attempts.push(structuredClone(entry))),beginRequest(value: unknown) { mains.push(value); }},
      fileLogWriter:{write(entry: any) { files.push(entry); }},
      headerStorage:{async save(...args: any[]) { headers.push(args); return 'headers'; }}};
    const options = {accessId:'connection',operationId:'operation',executionRequired:true,attemptNumber:1};
    const request = new Request('http://localhost/responses',{method:'POST'});
    const rejected = new RequestLogger(request, options, dependencies);
    await rejected.complete(422);
    expect(attempts).toEqual([]);
    expect(files).toEqual([]);
    const native = new RequestLogger(request, options, dependencies);
    native.configureExecutionTransport('websocket');
    native.setOriginalRequestHeaders({'content-type':'application/json'});
    native.setRequestHeaders({'content-type':'application/json'});
    native.setResponseHeaders({'content-type':'text/event-stream'});
    native.beginExecution('websocket');
    const wait = native.startPhase('upstream_response_wait');
    const cleanup = native.startPhase('attempt_cleanup');
    expect(native.transitionPhase(wait, 'response_processing')).toBeUndefined();
    native.endPhase(cleanup);
    native.recordUpstreamResponse(200);
    expect(native.getUpstreamResponse()).toBeUndefined();
    await native.complete(200);
    expect(attempts.at(-1)).toMatchObject({operationId:'operation',accessId:'connection',transportType:'websocket',method:'WS',status:null});
    expect(attempts.at(-1).protocolOutcome).toBeUndefined();
    expect(headers).toEqual([]);
    expect(mains).toEqual([]);
    expect(files).toHaveLength(1);
    const known = new RequestLogger(request, options, dependencies);
    known.beginExecution('websocket');
    known.recordWebSocketProtocol('incomplete');
    await known.complete(200,{protocolOutcome:'completed'});
    expect(attempts.at(-1)).toMatchObject({transportType:'websocket',status:null,protocolOutcome:'incomplete'});
    const cancelled = new RequestLogger(request, options, dependencies);
    cancelled.beginExecution('websocket');
    cancelled.recordWebSocketProtocol('cancelled', 'interrupted');
    await cancelled.complete(200, { protocolOutcome: 'completed' });
    expect(attempts.at(-1)).toMatchObject({ status: null, protocolOutcome: 'cancelled', protocolCode: 'interrupted' });
    expect(attempts.at(-1)?.errorMessage).toBeUndefined();
    expect(files.at(-1)).toMatchObject({ protocolOutcome: 'cancelled', protocolCode: 'interrupted' });
    const handshake = new RequestLogger(request, options, dependencies);
    handshake.beginExecution('websocket');
    handshake.recordUpstreamResponse(401);
    handshake.recordWebSocketProtocol('failed', '401');
    expect(handshake.getUpstreamResponse()).toEqual({ attemptId: handshake.getRequestId(), httpStatus: 401 });
    await handshake.complete(499, { protocolOutcome: 'cancelled' });
    expect(attempts.at(-1)).toMatchObject({ status: 401, protocolOutcome: 'failed', protocolCode: '401' });
    const http = new RequestLogger(request, {...options,attemptNumber:2}, dependencies);
    http.beginExecution('http');
    http.recordUpstreamResponse(502);
    await http.complete(503);
    expect(attempts.at(-1)).toMatchObject({operationId:'operation',transportType:'http',method:'POST',status:502});
    expect(http.getUpstreamResponse()).toEqual({attemptId:http.getRequestId(),httpStatus:502});
    const revisions = attempts.filter(entry => entry.requestId === http.getRequestId());
    const initialRevision = revisions.at(-1).revision;
    http.addStep('attempt_cleanup_error');
    expect(attempts.at(-1).revision).toBe(initialRevision + 1);
    expect(revisions.at(-1).revision).toBe(initialRevision);
    expect(attempts.at(-1).scope).toBe('request');
    const failed = new RequestLogger(request, {...options,attemptNumber:3}, dependencies);
    failed.beginExecution('http');
    failed.recordExecutionCause({kind:'timeout',code:'first_response_timeout'});
    failed.recordExecutionCause({kind:'transport_error',code:'attempt_cleanup_failed'});
    await failed.complete(504);
    expect(failed.getExecutionCause()).toEqual({kind:'timeout',code:'first_response_timeout'});
    expect(failed.getUpstreamResponse()).toBeUndefined();
    expect(attempts.at(-1).status).toBeNull();
    expect(attempts.at(-1).protocolOutcome).toBeUndefined();
    const beforeEof = new RequestLogger(request, undefined, dependencies);
    await beforeEof.complete(200);
    const earlyAbort = new AbortController();
    earlyAbort.abort();
    beforeEof.recordRequestAbort(earlyAbort.signal);
    expect(beforeEof.getExecutionCause()).toEqual({kind:'cancelled',source:'unknown',code:'request_aborted'});
    const afterEof = new RequestLogger(request, undefined, dependencies);
    afterEof.updateUpstreamTransportOutcome('completed');
    afterEof.beginTransport(200);
    const lateAbort = new AbortController();
    lateAbort.abort();
    afterEof.recordRequestAbort(lateAbort.signal);
    afterEof.recordExecutionCause({kind:'transport_error',code:'attempt_cleanup_failed'});
    expect(afterEof.getExecutionCause()).toBeUndefined();
    afterEof.updateTransportOutcome('cancelled', 'client_cancelled');
    afterEof.recordRequestAbort(lateAbort.signal);
    expect(afterEof.getExecutionCause()).toBeUndefined();
  });

  test('phase boundaries keep wall-clock anchors and stale completion cannot close cleanup', async () => {
    let now = 10;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const wall = spyOn(Date, 'now').mockReturnValue(9000);
    const entries: any[] = [];
    const files: any[] = [];
    try {
      const logger = new RequestLogger(new Request('http://localhost/phases'), undefined, {
        accessLogWriter: factWriter(entry => { entries.push(structuredClone(entry)); }),
        fileLogWriter: { write(entry) { files.push(entry); } },
      });
      now = 15;
      const wait = logger.startPhase('upstream_response_wait');
      wall.mockReturnValue(1);
      now = 25;
      const response = logger.startPhase('response_processing');
      logger.endPhase(wait);
      now = 30;
      await logger.complete(200);
      now = 32;
      const cleanup = logger.startPhase('attempt_cleanup');
      logger.endPhase(response);
      now = 34;
      await logger.complete(200);
      expect(logger.getSteps().at(-1)?.step).toBe('response_processing');
      now = 37;
      logger.endPhase(cleanup);
      logger.endPhase(cleanup);
      expect(logger.getSteps()).toEqual([
        {step:'forward_preparation', timestamp:9005, duration:5},
        {step:'upstream_response_wait', timestamp:9015, duration:10},
        {step:'response_processing', timestamp:9020, duration:5},
        {step:'attempt_cleanup', timestamp:9027, duration:5},
      ]);
      expect(entries.at(-1).timestamp).toBe(9000);
      expect(entries.at(-1).duration).toBe(20);
      expect(entries.at(-1).processingSteps).toEqual(logger.getSteps());
      expect(files).toHaveLength(1);
      now = 40;
      logger.measureStepSync('sync_measure', () => { now = 45; }, () => {
        now = 60;
        return {get value() { now = 70; return 'detail'; }};
      });
      now = 80;
      await logger.measureStep('async_measure', async () => { now = 85; }, () => {
        now = 100;
        return {get value() { now = 110; return 'detail'; }};
      });
      expect(logger.getSteps().slice(-2)).toEqual([
        {step:'sync_measure',timestamp:9035,duration:5,detail:{value:'detail'}},
        {step:'async_measure',timestamp:9075,duration:5,detail:{value:'detail'}},
      ]);
      let failSave = true;
      now = 120;
      const retry = new RequestLogger(new Request('http://localhost/persist-retry'), undefined, {
        accessLogWriter: factWriter(entry => { entries.push(structuredClone(entry)); }),
        fileLogWriter: { write(entry) { files.push(entry); } },
        headerStorage: { async save() { if (failSave) { failSave = false; throw new Error('save failed'); } return 'headers'; } },
      });
      retry.setResponseHeaders({'content-type':'text/plain'});
      now = 125;
      await expect(retry.complete(200)).rejects.toThrow('save failed');
      now = 130;
      const retryCleanup = retry.startPhase('attempt_cleanup');
      now = 135;
      await retry.complete(200);
      expect(retry.getSteps().map(step => step.step)).toEqual(['forward_preparation']);
      now = 140;
      retry.endPhase(retryCleanup);
      expect(retry.getSteps().at(-1)).toEqual({step:'attempt_cleanup',timestamp:21,duration:10});
      expect(entries.at(-1).timestamp).toBe(1);
      expect(entries.at(-1).duration).toBe(5);
      expect(files).toHaveLength(2);
    } finally { clock.mockRestore(); wall.mockRestore(); }
  });

  test('explicit phase boundaries preserve action timing, detail snapshots and token identity', () => {
    let now = 10;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const wall = spyOn(Date, 'now').mockReturnValue(5000);
    const at = (offset: number) => performance.timeOrigin + offset;
    try {
      const logger = new RequestLogger(new Request('http://localhost/phases'), undefined, null);
      now = 35;
      const response = logger.startPhase('response_processing', at(15));
      const plugin = logger.startPhase('plugin_response', at(20));
      const detail = { count: 1, plugins: ['example'] };
      logger.endPhase(plugin, at(25), detail);
      detail.plugins.push('later');
      const continuation = logger.startPhase('response_processing', at(25));
      logger.endPhase(response, at(27));
      logger.endPhase(plugin, at(28));
      logger.endPhase(continuation, at(30));
      expect(logger.getSteps()).toEqual([
        { step: 'forward_preparation', timestamp: 5005, duration: 5 },
        { step: 'response_processing', timestamp: 5010, duration: 5 },
        { step: 'plugin_response', timestamp: 5015, duration: 5, detail: { count: 1, plugins: ['example'] } },
        { step: 'response_processing', timestamp: 5020, duration: 5 },
      ]);
    } finally { clock.mockRestore(); wall.mockRestore(); }
  });

  test('ending a failed hook phase leaves no enclosing phase to close', () => {
    let now = 10;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const wall = spyOn(Date, 'now').mockReturnValue(5000);
    const at = (offset: number) => performance.timeOrigin + offset;
    try {
      const outbound = new RequestLogger(new Request('http://localhost/phases'), undefined, null);
      const inbound = new RequestLogger(new Request('http://localhost/phases'), undefined, null);
      const beforeRequest = outbound.startPhase('plugin_before_request', at(15));
      outbound.endPhase(beforeRequest, at(20));
      now = 25;
      outbound.endPhase();
      expect(outbound.getSteps()).toEqual([
        { step: 'forward_preparation', timestamp: 5005, duration: 5 },
        { step: 'plugin_before_request', timestamp: 5010, duration: 5 },
      ]);

      inbound.startPhase('response_processing', at(15));
      const response = inbound.startPhase('plugin_response', at(20));
      inbound.endPhase(response, at(25));
      inbound.endPhase();
      inbound.addStepWithDuration('plugin_error', at(25), at(30));
      expect(inbound.getSteps()).toMatchObject([
        { step: 'forward_preparation', timestamp: 5005, duration: 5 },
        { step: 'response_processing', timestamp: 5010, duration: 5 },
        { step: 'plugin_response', timestamp: 5015, duration: 5 },
        { step: 'plugin_error', timestamp: 5020, duration: 5 },
      ]);
    } finally { clock.mockRestore(); wall.mockRestore(); }
  });

  test('root publishes preparation before transport and attempts cannot replace main steps', async () => {
    const ownerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const observationOwnerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    const secret = generateWorkerTransportSecret();
    const original = new Request('http://localhost/phases');
    const restored = restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {
      headers: privateRequestHeaders(original, secret, undefined, {requestId,
        principal:{domain:'anonymous',keyId:'',credentialVersion:0}, requestLog:{ownerId,observationOwnerId}}),
    }), secret);
    if (!restored.ok) throw new Error('signed fixture rejected');
    const patches: Parameters<RequestLogFactWriter['patchMetadata']>[0][] = [];
    const entries: any[] = [];
    const files: any[] = [];
    const dependencies = {ownerId:observationOwnerId,
      fileLogWriter:{write(entry: any) { files.push(structuredClone(entry)); }},
      accessLogWriter:{...factWriter(entry => { entries.push(structuredClone(entry)); }),
      patchMetadata(patch: typeof patches[number]) { patches.push(structuredClone(patch)); }}};
    let now = 10;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    const wall = spyOn(Date, 'now').mockReturnValue(5000);
    try {
    const root = new RequestLogger(restored.request, {accessId:requestId}, dependencies);
    const preparation = root.startRequestPreparation();
    root.addStep('route');
    now = 20;
    root.endPhase(preparation);
    expect(patches.at(-1)?.metadata.processingSteps?.map(step => step.step)).toEqual(['route','request_preparation']);
    await root.complete(200);
    now = 30;
    const coordination = root.startPhase('failover_coordination');
    expect(root.startRequestPreparation()).toBe(preparation);
    now = 35;
    root.endPhase(preparation);
    expect(root.getSteps().map(step => step.step)).toEqual(['route','request_preparation']);
    const count = patches.length;
    const attempt = new RequestLogger(restored.request, {accessId:requestId,attemptNumber:1}, dependencies);
    attempt.beginTransport(200);
    attempt.addStep('upstream_selected');
    attempt.startPhase('upstream_response_wait');
    await attempt.complete(200);
    const cleanup = attempt.startPhase('attempt_cleanup');
    attempt.endPhase(cleanup);
    expect(patches.slice(count).every(patch => !('processingSteps' in patch.metadata))).toBe(true);
    expect(attempt.getSteps().some(step => step.step === 'request_preparation' || step.step === 'route')).toBe(false);
    now = 40;
    root.endPhase(coordination);
    now = 45;
    const finalization = root.startPhase('request_finalization');
    root.endPhase(preparation);
    now = 50;
    root.endPhase(finalization);
    expect(patches.at(-1)?.metadata.processingSteps).toEqual(root.getSteps());
    expect(root.getSteps().slice(-2)).toEqual([
      {step:'failover_coordination',timestamp:5030,duration:10},
      {step:'request_finalization',timestamp:5040,duration:5},
    ]);
    const rootEntries = entries.filter(entry => entry.requestId === root.getRequestId());
    expect(rootEntries).toEqual([]);
    expect(files.filter(entry => entry.requestId === root.getRequestId())).toEqual([]);
    } finally { clock.mockRestore(); wall.mockRestore(); }
  });

  test.each([false, true])('native storage failure preserves valid canonical content (source failure=%s)', async sourceFailure => {
    const ownerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const observationOwnerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    const secret = generateWorkerTransportSecret();
    const original = new Request('http://localhost/content');
    const restored = restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {
      headers: privateRequestHeaders(original, secret, undefined, { requestId, principal: { domain: 'anonymous', keyId: '', credentialVersion: 0 },
        requestLog: { ownerId, observationOwnerId } }),
    }), secret);
    if (!restored.ok) throw new Error('signed fixture rejected');
    const patches: Parameters<RequestLogFactWriter['patchContent']>[0][] = [];
    const stored = new Map<string, string>();
    const logger = new RequestLogger(restored.request, { accessId: requestId }, {
      ownerId: observationOwnerId, accessLogWriter: { ...factWriter(), patchContent(patch) { patches.push(patch); } },
      bodyStorage: { async save() { throw new Error('native disk failure'); },
        async saveStream(id, chunks) {
          let text = '';
          for await (const chunk of chunks) text += chunk;
          if (!id.includes('-canonical-')) throw new Error('native disk failure');
          stored.set(id, text);
          return id;
        } },
      bodyParser: () => ({ async *stream(body: RequestLogStreamBody) {
        for await (const _ of body.textChunks()) { /* consume the real source */ }
        body.project('input', [{ mode: 'append', part: { type: 'text', text: 'retained' } }], 'complete');
        yield '{}';
        if (sourceFailure) throw new Error('parser failed after valid part');
      } }),
    });
    const observed = logger.observeBody('wire', 'original-request', new Headers(), { enabled: true, max_size: 4096 });
    expect(await new Response(observed).text()).toBe('wire');
    await flushBodyCaptures();
    const content = patches.at(-1)!.content;
    expect(content).toMatchObject({ capture: { state: 'available' }, nativeRef: { state: 'unavailable', reason: sourceFailure ? 'capture_failed' : 'storage_failed' },
      contentRef: { state: 'available' }, projection: sourceFailure ? 'partial' : 'complete' });
    if (content.contentRef?.state !== 'available') throw new Error('canonical content unavailable');
    expect(JSON.parse(stored.get(content.contentRef.ref)!)).toEqual([{ mode: 'append', part: { type: 'text', text: 'retained' } }]);
  });

  test('late header references patch only metadata for the signed main identity and require the actual local worker owner', async () => {
    const ownerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const observationOwnerId = `${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    const secret = generateWorkerTransportSecret();
    const original = new Request('http://localhost/metadata');
    const restored = restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {
      headers: privateRequestHeaders(original, secret, undefined, { requestId, principal: { domain: 'anonymous', keyId: '', credentialVersion: 0 },
        requestLog: { ownerId, observationOwnerId } }),
    }), secret);
    if (!restored.ok) throw new Error('signed fixture rejected');
    const patches: Parameters<RequestLogFactWriter['patchMetadata']>[0][] = [];
    const diagnostics: unknown[] = [];
    let save!: (value: string) => void;
    const header = new Promise<string>(resolve => { save = resolve; });
    const logging = { ownerId: observationOwnerId, accessLogWriter: { ...factWriter(entry => { diagnostics.push(entry); }),
      patchMetadata(patch: typeof patches[number]) { patches.push(patch); } }, headerStorage: { save: () => header } };
    const logger = new RequestLogger(restored.request, { accessId: requestId }, logging);
    logger.setResponseHeaders({ 'content-type': 'application/json' });
    logger.beginTransport(200);
    const completing = logger.complete(200, { upstream: 'https://actual.example', transformer: 'responses', errorMessage: 'Specific upstream error' });
    expect(patches).toHaveLength(1);
    expect(patches[0]!.metadata.respHeaderId).toBeUndefined();
    save('response-header');
    await completing;
    expect(patches.at(-1)).toMatchObject({ requestId, ownerId, observationOwnerId,
      metadata: { upstream: 'https://actual.example', transformer: 'responses', respHeaderId: 'response-header' } });
    expect(patches.at(-1)).not.toHaveProperty('result');
    logger.updateProtocolOutcome('failed', false, 'stream_failed');
    expect(patches.at(-1)!.metadata.errorMessage).toBe('Specific upstream error');
    expect(diagnostics.at(-1)).toMatchObject({ errorMessage: 'Specific upstream error', protocolOutcome: 'failed', protocolCode: 'stream_failed' });
    expect(diagnostics.at(-1)).toMatchObject({ recordKind: 'attempt', accessId: requestId });
    expect(logger.getRequestId()).not.toBe(requestId);
    const count = patches.length;
    const wrongOwner = new RequestLogger(restored.request, { accessId: requestId }, { ...logging, ownerId });
    wrongOwner.beginTransport(200);
    await wrongOwner.complete(200);
    expect(patches).toHaveLength(count);
  });

  test('snapshots service-backed processing details before their request owner is revoked', async () => {
    const entries: any[]=[];
    const logger=new RequestLogger(new Request('http://localhost/snapshot'),undefined,{
      accessLogWriter:factWriter(entry => { entries.push(entry); }),
      fileLogWriter:{async write(){}},
    });
    let revoked=false;
    const detail={get diagnostics(){if(revoked)throw new Error('revoked');return [{param:'tools[0]',reason:'mapped'}];}};
    logger.addStep('conversion',detail);
    const startedAt = requestLogNow();
    logger.addStepWithDuration('validation',startedAt,startedAt + 1,detail);
    logger.addSteps([{step:'prepared',detail,timestamp:startedAt + 1}]);
    revoked=true;
    await logger.complete(200);
    expect(JSON.parse(JSON.stringify(entries[0])).processingSteps.filter((step:any)=>['conversion','validation','prepared'].includes(step.step)))
      .toHaveLength(3);
  });
  test.each(['failed', 'incomplete'] as const)('retains early %s diagnostics when replacing an in-progress record', async outcome => {
    const entries: Record<string, any>[] = [];
    const files: Record<string, any>[] = [];
    const logger = new RequestLogger(new Request('http://localhost/early-diagnostic'), undefined, {
      accessLogWriter: factWriter(entry => { entries.push(entry); }),
      fileLogWriter: { async write(entry) { files.push(structuredClone(entry)); } },
    });
    logger.beginTransport(200);
    logger.updateProtocolOutcome(outcome, false, 'body_limit');
    logger.updateTransportOutcome('failed', 'stream_read_failed');
    await logger.complete(200, { protocolOutcome: outcome, protocolCode: 'body_limit', success: false });
    const errorMessage = `Response stream ${outcome} (body_limit)`;
    expect(entries.at(-1)).toMatchObject({ transportOutcome: 'failed', transportCode: 'stream_read_failed', errorMessage });
    expect(files).toEqual([expect.objectContaining({ errorMessage })]);
  });
  for (const requestType of ['final', 'recovery'] as const) for (const phase of ['before-begin', 'pending', 'before-metadata']) {
    test(`serializes one terminal JSONL record even at the 100-row flush boundary: ${requestType}/${phase}`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'bungee-file-transport-'));
      const sink = new FileLogWriter(root);
      try {
        for (let index = 0; index < 99; index++) await sink.write({ requestId: `warm-${index}`, timestamp: 0,
          recordKind: 'attempt', scope: 'request', revision: 1, method: 'GET', path: '/warm', status: 200, duration: 0 });
        const logger = new RequestLogger(new Request('http://localhost/file-transport'), { requestType }, {
          accessLogWriter: factWriter(),
          fileLogWriter: sink,
        });
        logger.deferFileLogUntilTransportObserved();
        if (phase === 'before-begin') await logger.complete(200);
        logger.beginTransport(200);
        if (phase === 'pending') await logger.complete(200);
        logger.updateTransportOutcome('completed');
        await logger.complete(200);
        await sink.flush();
        const rows = readFileSync(join(root, readdirSync(root)[0]), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows.filter(row => row.path === '/file-transport')).toEqual([expect.objectContaining({ transportOutcome: 'completed' })]);
        expect(rows).toHaveLength(100);
      } finally { await sink.close(); rmSync(root, { recursive: true, force: true }); }
    });
  }
  test('unreturned attempts release deferred file records when superseded or the handler throws', async () => {
    for (const requestType of ['retry', 'final'] as const) {
      const rows: Record<string, any>[] = [];
      const logger = new RequestLogger(new Request('http://localhost/not-returned'), { requestType }, {
        accessLogWriter: factWriter(),
        fileLogWriter: { async write(entry) { rows.push(JSON.parse(JSON.stringify(entry))); } },
      });
      logger.deferFileLogUntilTransportObserved();
      logger.updateUpstreamTransportOutcome('cancelled', 'client_cancelled');
      await logger.complete(503);
      expect(rows).toHaveLength(0);
      logger.releaseUnreturnedTransportFileLog();
      await logger.complete(503);
      logger.releaseUnreturnedTransportFileLog();
      expect(rows).toEqual([expect.objectContaining({ transportOutcome: 'cancelled', transportCode: 'client_cancelled' })]);
    }
  });
  test('final byte observation stays diagnostic and cannot be overwritten by delayed upstream completion', async () => {
    const updates: unknown[] = [];
    const entries: unknown[] = [];
    const logger = new RequestLogger(new Request('http://localhost/observed'), undefined, {
      accessLogWriter: { ...factWriter(entry => { entries.push(entry); }), patchTransport(patch) { updates.push(patch); } },
      fileLogWriter: { async write() {} },
    });
    logger.updateUpstreamTransportOutcome('completed');
    logger.beginTransport(200);
    logger.updateTransportOutcome('cancelled', 'client_cancelled');
    logger.updateUpstreamTransportOutcome('completed');
    await logger.complete(200);
    expect(updates).toEqual([]);
    expect(entries.at(-1)).toMatchObject({ recordKind: 'attempt', transportOutcome: 'cancelled', transportCode: 'client_cancelled' });
  });
  test('records why body storage skipped an oversized original request without affecting success', async () => {
    let entry: Record<string, any> | undefined;
    const logger = new RequestLogger(new Request('http://localhost/oversized-log'), undefined, {
      accessLogWriter: factWriter(value => { entry = value; }),
      fileLogWriter: { async write() {} },
      bodyStorage: {
        async save() { return null; },
        getConfig() { return { enabled: true, maxSize: 4, retentionDays: 1 }; },
      },
    });
    logger.setOriginalRequestBody('ééé');
    logger.recordUpstreamResponse(200);
    await logger.complete(200, { success: true });
    expect(entry).toMatchObject({ status: 200, recordKind: 'attempt' });
    expect(entry).not.toHaveProperty('success');
    expect(entry?.processingSteps).toContainEqual(expect.objectContaining({
      step: 'body_recording_skipped', detail: { type: 'original-request', reason: 'size_limit', bytes: 6, maxBytes: 4 },
    }));
  });

  test('reuses one in-flight completion and enqueues once', async () => {
    const accessWrite = spyOn(accessLogWriter, 'writeAttempt').mockImplementation(() => undefined);
    let resolveFileWrite!: () => void;
    const fileWrite = spyOn(fileLogWriter, 'write').mockImplementation(() => new Promise<void>((resolve) => {
      resolveFileWrite = resolve;
    }));
    const logger = new RequestLogger(new Request('http://localhost/concurrent'), undefined, { accessLogWriter, fileLogWriter });

    const first = logger.complete(200);
    const second = logger.complete(200);
    expect(first).toBe(second);
    expect(accessWrite).toHaveBeenCalledTimes(1);
    expect(fileWrite).toHaveBeenCalledTimes(1);

    resolveFileWrite();
    await first;
  });

  test('retries a rejected file write without duplicating the access-log enqueue', async () => {
    const accessWrite = spyOn(accessLogWriter, 'writeAttempt').mockImplementation(() => undefined);
    let attempts = 0;
    const fileWrite = spyOn(fileLogWriter, 'write').mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary file write failure');
    });
    const logger = new RequestLogger(new Request('http://localhost/file-retry'), undefined, { accessLogWriter, fileLogWriter });

    await expect(logger.complete(200)).rejects.toThrow('temporary file write failure');
    await logger.complete(200);
    await logger.complete(200);

    expect(accessWrite).toHaveBeenCalledTimes(1);
    expect(fileWrite).toHaveBeenCalledTimes(2);
  });
});
