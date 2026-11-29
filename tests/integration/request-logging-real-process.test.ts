import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import WebSocket from '@bungee/ws-client';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import type { ChainDetail, LogEntry, LogQueryResult } from '../../packages/core/src/api/logs';
import type { ContentPart, ContentView } from '../../packages/core/src/gateway/request-log-contracts';
import { probeProcessIdentity } from '../../packages/core/src/master-runtime/process-identity';
import { createCodexRouterGatewayFixture, seedCodexRouterCatalog } from '../helpers/codex-router-gateway-fixture';
import {
  cleanupGatewayFixture, quarantinePortBlock, recordOwnedWorkers, releasePortBlock, requestJson,
  reservePortBlock, runtimeFailureSummary, spawnMaster, startTrackedGatewayMaster, stopOwnedMaster, waitForHealth, waitForManagementHealth, waitUntil,
  type GatewayFixture, type GatewayMasterStartupState, type OwnedMaster, type OwnedWorker, type PortLease,
} from '../helpers/gateway-runtime';

let fixture: GatewayFixture;
let lease: PortLease;
let master: OwnedMaster | undefined;
let upstream: ReturnType<typeof Bun.serve<string>>;
const startup: GatewayMasterStartupState = { attempted: false, errors: [] };
const sockets = new Set<WebSocket>();
const expectedDisconnectOperationCounts = new Map<string, number>();
const management = () => `http://127.0.0.1:${lease.base}`;
const proxy = () => `http://127.0.0.1:${lease.block.ports[1]}`;
const failurePlugin = 'request-logging-candidate-gate';
const hostedStreamPlugin = 'request-logging-stream-fixture';
const jsonHeaders = { 'content-type': 'application/json' };
const largeBodyBytes = 36 * 1024 * 1024;
const largeChunk = new TextEncoder().encode('x'.repeat(64 * 1024));
const encoder = new TextEncoder();
const largeArrayChunk = encoder.encode(`"${'x'.repeat(largeChunk.byteLength - 3)}",`);
const responseDeltas = Array.from({ length: 512 }, (_, sequence_number) => ({
  type: 'response.output_text.delta', sequence_number, output_index: 0, content_index: 0, delta: 'x',
}));
let finishHeldOperation: (() => void) | undefined;
let finishHeldResponse: (() => void) | undefined;
let receivedUnansweredCreate: (() => void) | undefined;
let retryRequests = 0;
const opaqueNativeModel = 'fixture-opaque-native-continuation';
const opaqueNativeMetadata = { type: 'codex.response.metadata', headers: { 'x-models-etag': 'fixture-opaque-models' } };
const opaqueNativeFrames: Array<{ socket: Bun.ServerWebSocket<string>; body: Record<string, unknown> }> = [];
const opaqueNativeOwners = new Map<string, Bun.ServerWebSocket<string>>();
const largeWebSocketBytes = 9 * 1024 * 1024;
const projectionInput = [{ role: 'user', content: [{ type: 'input_text', text: '用户问题' }] }];
const projectionRedactionMarker = 'fixture-not-a-credential';
const projectionAnswer = `可复制答案 Bearer ${projectionRedactionMarker}`;
const projectionOutput = [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: projectionAnswer }] },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二项' }] },
  { type: 'function_call', call_id: 'fixture-call', name: 'lookup', arguments: '{"city":"北京"}' },
];

function projectionEvents() {
  const response = { id: randomUUID(), object: 'response', model: 'projection', output: [] as unknown[] };
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '可复制答案 Bea' },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: `rer ${projectionRedactionMarker}` },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, text: projectionAnswer },
    { type: 'response.completed', response: { ...response, status: 'completed', output: projectionOutput } },
  ];
}

async function startMaster(inherited?: OwnedMaster, waitForReady: typeof waitForHealth | typeof waitForManagementHealth = waitForHealth) {
  try { master = await startTrackedGatewayMaster(startup, fixture, lease, inherited
    ? (currentFixture, currentLease, onSpawn) => spawnMaster(currentFixture, currentLease, owned => {
      owned.ingress = inherited.ingress;
      for (const [id, worker] of inherited.workers) owned.workers.set(id, worker);
      owned.workerInventoryComplete = inherited.workerInventoryComplete;
      onSpawn?.(owned);
    }) : spawnMaster); }
  catch (error) { master = startup.master ?? inherited; throw error; }
  await waitForReady(master, lease.base, fixture);
}

async function snapshot() {
  const result = await requestJson(`${management()}/api/config`, {}, fixture);
  expect(result.response.status).toBe(200);
  return result.body as { revision: number; config: ConfigurationAggregate };
}

async function waitForPublication(mutation: string, revision: number, state: 'converged' | 'degraded' = 'converged',
  targetFixture = fixture, targetMaster = master!, managementUrl = management()) {
  await waitUntil(async () => {
    const result = await requestJson(`${managementUrl}/api/config/operations/${mutation}`, {}, targetFixture);
    const operation = (result.body as { operation?: { state: string; committed_revision: number } }).operation;
    if (operation?.state !== state && ['converged', 'failed', 'degraded'].includes(operation?.state ?? '')) {
      throw new Error(`Log fixture publication did not reach ${state}: ${result.text}`);
    }
    return operation?.state === state && operation.committed_revision === revision;
  }, `request log fixture publication did not reach ${state}`, 35000);
  const runtime = await requestJson(`${managementUrl}/api/config/runtime`, {}, targetFixture);
  expect(runtime.response.status).toBe(200);
  const body = runtime.body as { workers: Parameters<typeof recordOwnedWorkers>[1]; publication: { serving_revision: number } };
  await recordOwnedWorkers(targetMaster, body.workers);
  return body.publication;
}

async function publish(revision: number, aggregate: ConfigurationAggregate) {
  const mutation = randomUUID();
  const result = await requestJson(`${management()}/api/config`, {
    method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({ expected_revision: revision, mutation_id: mutation, aggregate }),
  }, fixture);
  expect(result.response.status, result.text).toBe(202);
  return waitForPublication(mutation, revision + 1);
}

async function setCollection(action: 'enable' | 'disable', whileServing?: (revision: number) => Promise<void>) {
  const { revision } = await snapshot();
  const mutation = randomUUID();
  const result = await requestJson(`${management()}/api/plugins/request-logs/${action}`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ expected_revision: revision, mutation_id: mutation }),
  }, fixture);
  expect(result.response.status, result.text).toBe(202);
  await whileServing?.(revision + 1);
  expect(await waitForPublication(mutation, revision + 1)).toMatchObject({ serving_revision: revision + 1 });
  return revision + 1;
}

function sse(payload: unknown): Response {
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

async function queryLogs(path: string, groupBy?: 'chain', targetFixture = fixture, managementUrl = management(), scope: 'request' | 'connection' = 'request') {
  const query = new URLSearchParams({ path, scope, limit: '50', ...(groupBy ? { groupBy } : {}) });
  const result = await requestJson(`${managementUrl}/api/logs?${query}`, {}, targetFixture);
  expect(result.response.status).toBe(200);
  return (result.body as LogQueryResult).data;
}

function storedMainRequestIds(path: string, targetFixture = fixture): string[] {
  const db = new Database(targetFixture.accessDbPath, { readonly: true });
  try {
    return db.query<{ request_id: string }, [string]>(
      "SELECT request_id FROM access_logs WHERE path = ? AND main_request = 1 AND scope = 'request'",
    ).all(path).map(row => row.request_id);
  } finally { db.close(); }
}

async function chainDetail(requestId: string): Promise<ChainDetail> {
  const result = await requestJson(`${management()}/api/logs/chain/${requestId}`, {}, fixture);
  expect(result.response.status, result.text).toBe(200);
  return result.body as ChainDetail;
}

async function contentView(row: LogEntry, direction: 'input' | 'output') {
  const result = await requestJson(`${management()}/api/logs/${row.requestId}/content/${direction}`, {}, fixture);
  expect(result.response.status, result.text).toBe(200);
  return result.body as { view: ContentView; parts: ContentPart[] };
}

async function loadNative(row: LogEntry, direction: 'input' | 'output') {
  const native = row[direction].nativeRef;
  expect(native.state).toBe('available');
  if (native.state !== 'available') throw new Error(`Native ${direction} unavailable for ${row.requestId}`);
  return loadBody(native.ref);
}

async function loadBody(bodyId: string | undefined) {
  expect(bodyId).toBeString();
  const result = await requestJson(`${management()}/api/logs/body/${bodyId}`, {}, fixture);
  expect(result.response.status, result.text).toBe(200);
  expect(result.body).toMatchObject({ bodyId });
  return (result.body as { content: unknown }).content;
}

async function echoHttp(name: string, type = 'text/plain', body = '日志正文') {
  const path = `/plain/body/${name}`;
  const response = await fetch(`${proxy()}${path}`, { method: 'POST', headers: { 'content-type': type }, body });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe(type);
  expect(await response.text()).toBe(body);
  return path;
}

async function waitForHttpRecords(path: string, withBody = true) {
  let rows: LogQueryResult['data'] = [];
  await waitUntil(async () => {
    rows = await queryLogs(path);
    const complete = rows.length === 1 && rows[0]!.result.state !== 'running'
      && rows[0]!.transport.transportType === 'http' && rows[0]!.transport.outcome === 'completed'
      && (!withBody || rows[0]!.input.nativeRef.state === 'available' && rows[0]!.output.nativeRef.state === 'available');
    if (!complete) return false;
    const detail = await chainDetail(rows[0]!.requestId);
    return detail.attempts.some(attempt => !withBody || attempt.reqBodyId && attempt.respBodyId);
  }, `finished request log records missing for ${path}`, 12000);
  expect(rows[0]!.requestId).toBe(rows[0]!.accessId);
  return rows;
}

async function connect(path: string, publicUrl = proxy(), trackedSockets = sockets) {
  const socket = new WebSocket(`${publicUrl.replace('http:', 'ws:')}${path}`);
  trackedSockets.add(socket);
  socket.once('close', () => trackedSockets.delete(socket));
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { socket.terminate(); reject(new Error('WebSocket handshake deadline')); }, 5000);
    socket.once('open', () => { clearTimeout(timeout); resolve(); });
    socket.once('error', error => { clearTimeout(timeout); reject(error); });
  });
  return socket;
}

async function close(socket: WebSocket) {
  socket.close(1000);
  await waitUntil(() => socket.readyState === WebSocket.CLOSED, 'client did not close', 5000);
}

beforeAll(async () => {
  fixture = await createCodexRouterGatewayFixture();
  const gatePath = join(fixture.pluginsPath, failurePlugin);
  await mkdir(gatePath);
  await writeFile(join(gatePath, 'manifest.json'), JSON.stringify({
    name: failurePlugin, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
    capabilities: ['hooks', 'dynamicRuntimeLoad'], runtimeScope: 'global', main: 'index.js',
    uiExtensionMode: 'none', engines: { bungee: '^6.0.0' },
  }));
  await writeFile(join(gatePath, 'index.js'), `export default class {
    static name = '${failurePlugin}'; static version = '1.0.0';
    bodyRequirements() { return { request: 'none' }; }
    init() { throw new Error('candidate gate rejected worker initialization'); }
    register() {}
  }`);
  const streamPluginPath = join(fixture.pluginsPath, hostedStreamPlugin);
  await mkdir(streamPluginPath);
  await writeFile(join(streamPluginPath, 'manifest.json'), JSON.stringify({
    name: hostedStreamPlugin, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
    capabilities: ['hooks', 'dynamicRuntimeLoad'], runtimeScope: 'scoped', main: 'index.js',
    uiExtensionMode: 'none', engines: { bungee: '^6.0.0' },
  }));
  await writeFile(join(streamPluginPath, 'index.js'), `export default class {
    static name = '${hostedStreamPlugin}'; static version = '1.0.0';
    bodyRequirements(context) { return { request: ['/chatgpt/stream-check/responses', '/chatgpt/disconnect/responses'].includes(context.url.pathname) ? 'json-read' : 'none' }; }
    register(hooks) {
      hooks.onInterceptRequest.tapPromise('${hostedStreamPlugin}', async context => {
        if (context.originalUrl.pathname === '/chatgpt/disconnect/responses') {
          const response = { id: crypto.randomUUID(), object: 'response', status: 'completed', model: context.body.model, output: [] };
          const stream = new ReadableStream({ start(controller) {
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\\n\\n'));
            controller.close();
          } });
          return { action: 'respond', response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) };
        }
        if (context.originalUrl.pathname !== '/chatgpt/stream-check/responses') return;
        const { input } = context.body;
        if (!['stream-terminal', 'stream-eof', 'stream-invalid-tail'].includes(input)) throw new Error('Unexpected stream fixture input');
        const response = { id: crypto.randomUUID(), object: 'response', status: 'in_progress', model: context.body.model, output: [] };
        const messages = [
          { type: 'response.created', response },
          { type: 'error', code: 'server_error', message: 'fixture intermediate error', param: null, sequence_number: 1 },
        ];
        if (input === 'stream-terminal') messages.push({ type: 'response.failed', response: { ...response, status: 'failed' } });
        if (input === 'stream-invalid-tail') messages.push(
          { type: 'response.completed', response: { ...response, status: 'completed' } },
          { type: 'response.output_text.delta', delta: 'late' },
        );
        const stream = messages.map(event => 'data: ' + JSON.stringify(event) + '\\n\\n').join('');
        return { action: 'respond', response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) };
      });
    }
  }`);
  lease = await reservePortBlock();
  upstream = Bun.serve<string>({
    hostname: '127.0.0.1', port: 0,
    idleTimeout: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (request.headers.get('upgrade') === 'websocket' && [
        '/responses', '/opaque-continuation/responses', '/drain/responses', '/body-check/responses', '/body-disabled/responses', '/replay-check/responses', '/echo', '/live',
        '/disconnect/responses', '/disconnect-before-terminal/responses', '/upstream-close/responses', '/owner-exit/responses', '/offline-owner-exit/responses',
      ].includes(path)) {
        if (server.upgrade(request, { data: path })) return;
      }
      if (path === '/events' && request.method === 'GET') return sse({ type: 'response.failed', custom: true });
      if (path === '/retry' && request.method === 'GET') {
        retryRequests++;
        return new Response(retryRequests === 1 ? 'retry this execution' : 'retry finished', { status: retryRequests === 1 ? 503 : 200 });
      }
      if (path === '/plain-payload/responses') {
        return new Response('data: {"type":"response.failed","custom":true}\n\nevent: error\ndata: {"error":{"message":"socket disconnected","code":"BROKER_UNAVAILABLE"}}\n\ndata: {"type":"error","message":"queue interrupted","sequence_number":2}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (path === '/stream-error') return sse({ type: 'error', code: 'server_error', message: 'fixture', param: null, sequence_number: 0 });
      if (path.startsWith('/sse-disconnect/')) {
        const status = path.endsWith('/success') ? 'completed' : path.endsWith('/failure') ? 'failed' : 'in_progress';
        const type = status === 'in_progress' ? 'response.created' : `response.${status}`;
        const payload = path.endsWith('/plain') ? { message: 'plain event' }
          : { type, response: { id: randomUUID(), object: 'response', status } };
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (path === '/hold') {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('data: before\n\n'));
          finishHeldResponse = () => { finishHeldResponse = undefined; controller.enqueue(encoder.encode('data: after\n\n')); controller.close(); };
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (path === '/hold/responses') {
        expect(request.method).toBe('POST');
        expect(await request.json()).toEqual({ model: 'owner-recovery', input: 'keep owner', stream: true });
        const response = { id: randomUUID(), object: 'response', model: 'owner-recovery', output: [] };
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.created', response: { ...response, status: 'in_progress' } })}\n\n`));
          finishHeldResponse = () => {
            finishHeldResponse = undefined;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { ...response, status: 'completed' } })}\n\n`));
            controller.close();
          };
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (path === '/http-500' && request.method === 'GET') return Response.json({ error: { message: 'complete HTTP failure' } }, { status: 500 });
      if (path.startsWith('/body/') && request.method === 'POST') {
        return new Response(request.body, { headers: { 'content-type': request.headers.get('content-type')! } });
      }
      if (path === '/large-json' || path === '/large-scalar' || path === '/large-over-limit') {
        let sent = 0;
        let opened = false;
        const array = path !== '/large-scalar';
        const bytes = path === '/large-over-limit' ? largeBodyBytes + largeChunk.byteLength : largeBodyBytes;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!opened) { opened = true; controller.enqueue(encoder.encode(array ? '{"data":[' : '{"data":"')); return; }
            if (sent === bytes) { controller.enqueue(encoder.encode(array ? '0]}' : '"}')); controller.close(); return; }
            sent += largeChunk.byteLength;
            controller.enqueue(array ? largeArrayChunk : largeChunk);
          },
        }, { highWaterMark: 0 }), { headers: jsonHeaders });
      }
      if (path === '/generate' || path === '/models/gemini-fixture:generateContent') {
        expect(request.method).toBe('POST');
        expect(await request.json()).toEqual({ contents: [{ role: 'user', parts: [{ text: 'Gemini问题' }] }] });
        return Response.json({ modelVersion: 'gemini-fixture', candidates: [
          { index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Gemini答案' }, { text: '内部思考', thought: true }, { functionCall: { name: 'lookup', args: { city: '北京' } } }] } },
          { index: 1, finishReason: 'STOP', content: { role: 'model', parts: [{ text: '备选答案' }] } },
        ] });
      }
      if (path === '/stream') {
        return sse({ modelVersion: 'gemini-fixture', candidates: [{ index: 0, finishReason: 'SAFETY' }] });
      }
      if (path === '/models/gemini-fixture:streamGenerateContent' && request.method === 'POST') {
        expect(new URL(request.url).searchParams.get('alt')).toBe('sse');
        expect(await request.json()).toEqual({ contents: [{ role: 'user', parts: [{ text: 'Gemini问题' }] }] });
        return sse({ modelVersion: 'gemini-fixture', candidates: [{ index: 0, finishReason: 'SAFETY', content: { role: 'model', parts: [{ text: '受限输出' }] } }] });
      }
      if (['/responses', '/aliased'].includes(path) && request.method === 'POST') {
        const body = await request.json() as { model: string; input?: unknown; stream?: boolean };
        if (body.model === 'projection') {
          expect(body).toEqual({ model: 'projection', input: projectionInput, stream: true });
          return new Response(projectionEvents().map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
        }
        if (body.model === 'org/native') {
          return Response.json({ error: { code: 'codex_router_generation_cancelled', message: 'Upstream fixture rejection' } }, { status: 422 });
        }
        const failed = body.model === 'fail';
        const status = failed ? 'failed' : 'completed';
        const response = { type: `response.${status}`, response: { id: randomUUID(), object: 'response', status, model: body.model, output: [] } };
        if (failed) {
          const opening = { type: 'response.created', response: { ...response.response, status: 'in_progress' } };
          const unrelated = { type: 'response.completed', response: { ...response.response, id: randomUUID(), status: 'completed' } };
          return new Response(Bun.gzipSync([opening, unrelated, response].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')), {
            headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
          });
        }
        return sse(response);
      }
      return new Response('Unexpected upstream route', { status: 404 });
    },
    websocket: { message(socket, raw) {
      if (socket.data === '/echo') { socket.send(raw); return; }
      const body = JSON.parse(String(raw));
      if (socket.data === '/opaque-continuation/responses') {
        opaqueNativeFrames.push({ socket, body });
        if (body.model !== opaqueNativeModel || body.store !== false
          || (body.previous_response_id && opaqueNativeOwners.get(body.previous_response_id) !== socket)) {
          socket.send(JSON.stringify({ type: 'error', error: { code: 'previous_response_not_found' } }));
          return;
        }
        const id = randomUUID();
        opaqueNativeOwners.set(id, socket);
        // Synthetic opaque reasoning deliberately cannot supply replayable conversation history.
        const response = { id, object: 'response', status: 'completed', model: body.model, store: false,
          output: [{ type: 'reasoning', id: randomUUID(), summary: [], encrypted_content: 'fixture-opaque-reasoning' }] };
        socket.send(JSON.stringify(opaqueNativeMetadata));
        socket.send(JSON.stringify({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }));
        socket.send(JSON.stringify({ type: 'response.completed', response }));
        return;
      }
      if (body.model === 'projection') {
        expect(body).toEqual({ type: 'response.create', model: 'projection', input: projectionInput });
        for (const event of projectionEvents()) socket.send(JSON.stringify(event));
        return;
      }
      if (socket.data === '/live') {
        const send = (message: object) => socket.send(new TextEncoder().encode(JSON.stringify(message)));
        if (body.setup) send({ setupComplete: {} });
        if (body.clientContent?.turnComplete) {
          send({ serverContent: { modelTurn: { role: 'model', parts: [{ text: '二进制答案' }] } } });
          send({ serverContent: { turnComplete: true } });
        }
        if (body.realtimeInput?.text?.endsWith('interrupt')) {
          send({ serverContent: { interrupted: true } });
          send({ serverContent: { turnComplete: true } });
        }
        return;
      }
      if (body.model === 'unbound-rejection' || body.model === 'default-rejection') {
        const code = body.model === 'default-rejection' ? 'previous_response_not_found' : 'invalid_request';
        socket.send(JSON.stringify({ type: 'error', stream_id: body.stream_id, error: { code } }));
        return;
      }
      if (body.model === 'replay-a') {
        socket.send(JSON.stringify({ type: 'error', stream_id: body.stream_id, error: { code: 'previous_response_not_found' } }));
        return;
      }
      if (body.model === 'replay-b') {
        const late = { id: randomUUID(), object: 'response', model: 'replay-a', output: [] };
        socket.send(JSON.stringify({ type: 'response.created', stream_id: body.stream_id, response: { ...late, status: 'in_progress' } }));
        socket.send(JSON.stringify({ type: 'response.completed', stream_id: body.stream_id, response: { ...late, status: 'completed' } }));
      }
      if (body.model === 'no-opening') {
        receivedUnansweredCreate?.();
        return;
      }
      const response = { id: randomUUID(), object: 'response', model: body.model, output: [],
        ...(body.model === 'large-lifecycle' ? { payload: body.input } : {}),
      };
      socket.send(JSON.stringify({ type: 'response.created', stream_id: body.stream_id, response: { ...response, status: 'in_progress' } }));
      if (body.model === 'unfinished') return;
      const terminal = JSON.stringify({ type: 'response.completed', stream_id: body.stream_id, response: { ...response, status: 'completed' } });
      if (socket.data === '/upstream-close/responses') {
        socket.send(terminal);
        socket.close(1011, 'fixture upstream failure');
        return;
      }
      if (body.model === 'held-operation') { finishHeldOperation = () => { finishHeldOperation = undefined; socket.send(terminal); }; return; }
      if (body.model === 'parallel' || body.model === 'success') {
        for (const delta of responseDeltas) socket.send(JSON.stringify(delta));
      }
      if (body.model === 'large-ws') {
        socket.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'x'.repeat(65536) }));
      }
      if (body.model === 'overlap-ws') socket.send(JSON.stringify(responseDeltas[0]));
      socket.send(terminal);
      socket.send(terminal);
    } },
  });
  await startMaster();
  await seedCodexRouterCatalog(fixture);
  const initial = await snapshot();
  expect(initial.config.plugin_activations).toContainEqual({ plugin_name: 'request-logs' });
  const errorTarget = randomUUID();
  const binding = (name: string, position: number, options?: object) => ({ id: randomUUID(), name, position, enabled: true, ...(options && { options }) });
  const routes = ['/codex/', '/chatgpt/', '/plain/', '/http-target/', '/gemini/'].map((path, position) => ({
    id: position === 3 ? errorTarget : randomUUID(), position, path, websocket: { enabled: position !== 3 },
    ...(position === 2 ? { retry: { enabled: true, max_retries: 1, retry_on: [503] } } : {}),
    path_rewrite: { [`^${path.slice(0, -1)}`]: '' },
    endpoints: [{ id: randomUUID(), position: 1, target: `http://127.0.0.1:${upstream.port}`, weight: 100, priority: 1, is_disabled: false, plugins: [] }],
    plugins: position === 1 ? [binding('codex-router', 1, { models: [{
      provider: 'lab', source: 'upstream-error', model: 'org/native',
      target: { type: 'route', id: errorTarget, protocol: 'responses' },
    }] }), binding(hostedStreamPlugin, 2)] : [],
  }));
  await publish(initial.revision, {
    plugin_activations: [...initial.config.plugin_activations, ...['models-dev', 'llm-protocol-adapter', 'codex-router', hostedStreamPlugin].map(plugin_name => ({ plugin_name }))],
    logical_configuration: { routes, plugins: [], services: [], logging: { body: { enabled: true, max_size: 65536, retention_days: 1 } } },
  });
}, 90000);

afterAll(async () => {
  for (const socket of sockets) socket.terminate();
  const errors: unknown[] = [...startup.errors];
  let stopped = false;
  let released = !startup.attempted;
  try { if (master) { await stopOwnedMaster(master); stopped = true; } } catch (error) { errors.push(error); }
  if (stopped) {
    // The logs API can hide extra rows, so inspect storage after its writers have exited.
    for (const [path, count] of expectedDisconnectOperationCounts) {
      try { expect(storedMainRequestIds(path), path).toHaveLength(count); }
      catch (error) { errors.push(error); }
    }
  }
  try { await upstream?.stop(true); } catch (error) { errors.push(error); }
  try { if (lease) { await releasePortBlock(lease); released = true; } } catch (error) { quarantinePortBlock(lease); errors.push(error); }
  if (fixture) {
    try {
      if (!await cleanupGatewayFixture(fixture, { startupAttempted: startup.attempted, master, shutdownVerified: stopped, portsVerifiedClosed: released })) {
        errors.push(new Error('Fixture cleanup could not verify process ownership'));
      }
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'request logging storage verification or fixture cleanup failed');
}, 45000);

test('ordinary HTTP records supported bodies and opaque WebSocket records only its connection and real handshake', async () => {
  const before = await requestJson(`${management()}/api/logs/stats`, {}, fixture);
  const plainWs = await connect('/plain/echo');
  const echo = new Promise<string>(resolve => plainWs.once('message', data => resolve(String(data))));
  plainWs.send('{"type":"response.create","model":"plain"}');
  expect(await echo).toContain('"type":"response.create"');
  await close(plainWs);
  let connections: LogEntry[] = [];
  await waitUntil(async () => {
    connections = await queryLogs('/plain/echo', undefined, fixture, management(), 'connection');
    return connections.length === 1 && connections[0]?.result.state === 'succeeded';
  }, 'opaque WebSocket connection was not recorded', 12000);
  const connection = connections[0]!;
  expect(connection).toMatchObject({ scope: 'connection', requestId: connection.accessId,
    connectionId: connection.accessId, status: null, transport: { transportType: 'websocket', closeCode: 1000 } });
  expect(connection.ownerId).not.toBe(connection.observationOwnerId);
  const handshake = (await chainDetail(connection.requestId)).attempts;
  expect(handshake).toEqual([expect.objectContaining({ scope: 'connection', recordKind: 'attempt',
    accessId: connection.requestId, parentRequestId: connection.requestId, attemptNumber: 1, status: 101 })]);
  expect(handshake[0]?.operationId).toBeUndefined();
  const defaultList = await requestJson(`${management()}/api/logs?path=/plain/echo`, {}, fixture);
  expect((defaultList.body as LogQueryResult).data).toEqual([expect.objectContaining({ requestId: connection.requestId, scope: 'connection' })]);
  expect(await queryLogs('/plain/echo')).toEqual([]);
  const after = await requestJson(`${management()}/api/logs/stats`, {}, fixture);
  expect((after.body as { totalRequests: number }).totalRequests).toBe((before.body as { totalRequests: number }).totalRequests);
  const plainSse = await fetch(`${proxy()}/plain/events`);
  expect(plainSse.status).toBe(200);
  expect(await plainSse.text()).toContain('"type":"response.failed"');
  const representations = [
    ['json', 'application/json', '{ "value": 1 }', { value: 1 }],
    ['vendor-json', 'application/vnd.fixture+json; charset=utf-8', '{ "value": 2 }', { value: 2 }],
    ['text', 'text/plain; charset=utf-8', '日志正文', '日志正文'],
    ['invalid-json', 'application/json', '{invalid', undefined],
    ['unknown-type', 'application/octet-stream', 'opaque body', undefined],
  ] as const;
  await Promise.all(representations.map(async ([name, type, body, content]) => {
    const path = await echoHttp(name, type, body);
    const rows = await waitForHttpRecords(path, content !== undefined);
    const row = rows[0]!;
    expect(rows).toHaveLength(1);
    expect(row.result).toEqual({ state: 'succeeded', basis: 'http', code: '200' });
    const detail = await chainDetail(row.requestId);
    expect(detail.chain.requestId).toBe(row.requestId);
    expect(detail.attempts.length).toBeGreaterThan(0);
    expect(detail.attempts.every(attempt => attempt.recordKind === 'attempt' && attempt.accessId === row.requestId)).toBe(true);
    if (content === undefined) {
      await waitUntil(async () => (await queryLogs(path))[0]?.output.nativeRef.state === 'unavailable', 'unsupported capture did not close', 12000);
      const stored = (await queryLogs(path))[0]!;
      for (const direction of ['input', 'output'] as const) {
        expect(stored[direction].capture.state).toBe('unavailable');
        expect(stored[direction].nativeRef.state).toBe('unavailable');
      }
    } else {
      expect(await loadNative(row, 'input')).toEqual(content);
      expect(await loadNative(row, 'output')).toEqual(content);
      const projected = await contentView(row, 'output');
      expect(projected.parts).toEqual([typeof content === 'string' ? { type: 'text', text: content } : { type: 'json', value: content }]);
      if (name === 'json' && row.output.nativeRef.state === 'available') {
        const file = join(fixture.root, 'logs', 'bodies', `${row.output.nativeRef.ref}.json`);
        await rename(file, `${file}.expired`);
        expect(await contentView(row, 'output')).toMatchObject({ view: { capture: { state: 'unavailable', reason: 'expired' },
          contentRef: { state: 'unavailable', reason: 'expired' }, nativeRef: { state: 'unavailable', reason: 'expired' } }, parts: [] });
        expect((await queryLogs(path))[0]!.result).toEqual(row.result);
      }
    }
  }));
  const plain = await waitForHttpRecords('/plain/events', false);
  expect(plain[0]).toMatchObject({ status: 200, result: { state: 'succeeded', basis: 'http' }, transport: { transportType: 'http', httpStatus: 200, outcome: 'completed' } });
  expect(plain[0]!.protocol).toBeUndefined();
  expect(plain[0]!.output.nativeRef.state).toBe('unavailable');
  const plainResponsesPath = '/codex/plain-payload/responses';
  const plainResponses = await fetch(`${proxy()}${plainResponsesPath}`, { method: 'POST' });
  expect(await plainResponses.text()).toContain('"custom":true');
  const unclaimed = (await waitForHttpRecords(plainResponsesPath, false))[0]!;
  expect(unclaimed.result).toMatchObject({ state: 'succeeded', basis: 'http' });
  expect(unclaimed.protocol).toBeUndefined();
  expect(await queryLogs('/plain/echo')).toEqual([]);
  expect(storedMainRequestIds('/plain/echo')).toEqual([]);
}, 45000);

test('HTTP SSE has one main record and WebSocket paths one record per identified client request', async () => {
  const failed = await fetch(`${proxy()}/codex/aliased`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fail', input: 'test', stream: true }),
  });
  expect(failed.status).toBe(200);
  expect(await failed.text()).toContain('response.failed');

  const errorPath = '/codex/stream-error';
  const error = await fetch(`${proxy()}${errorPath}`, { method: 'POST' });
  expect(await error.text()).toContain('server_error');
  const native = await connect('/codex/responses');
  const nativeEvents: Array<{ type: string }> = [];
  native.on('message', raw => nativeEvents.push(JSON.parse(String(raw))));
  const nativeRequest = { type: 'response.create', model: 'parallel', stream_id: 'parallel', input: [] };
  native.send(JSON.stringify(nativeRequest));
  await waitUntil(() => nativeEvents.filter(event => event.type === 'response.completed').length === 2, 'named stream did not finish', 5000);
  expect(nativeEvents.filter(event => event.type === 'response.output_text.delta')).toEqual(responseDeltas);
  for (const model of ['first', 'second', 'unfinished']) {
    const openings = nativeEvents.filter(event => event.type === 'response.created').length;
    native.send(JSON.stringify({ type: 'response.create', model, input: [] }));
    await waitUntil(() => nativeEvents.filter(event => event.type === 'response.created').length > openings,
      'request did not open before sending the next request on the same stream', 5000);
  }
  await waitUntil(() => nativeEvents.filter(event => event.type === 'response.created').length === 4,
    'known requests did not open', 5000);
  for (const model of ['default-rejection', 'unbound-rejection', 'ambiguous']) {
    native.send(JSON.stringify({ type: 'response.create', model, input: [] }));
  }
  await waitUntil(() => nativeEvents.filter(event => event.type === 'response.completed').length === 8
    && nativeEvents.filter(event => event.type === 'response.created').length === 5, 'raw frames did not reach the client', 5000);
  native.send(JSON.stringify({ type: 'response.create', model: 'unbound-rejection', stream_id: 'isolated', input: [] }));
  await waitUntil(() => nativeEvents.filter(event => event.type === 'error').length === 3, 'scoped error did not arrive', 5000);
  native.send(JSON.stringify({ type: 'response.create', model: 'recovered', stream_id: 'isolated', input: [] }));
  await waitUntil(() => nativeEvents.filter(event => event.type === 'response.completed').length === 10, 'scoped requests did not recover', 5000);
  await close(native);

  const managed = await connect('/chatgpt/responses');
  const managedEvents: Array<{ type: string }> = [];
  managed.on('message', raw => managedEvents.push(JSON.parse(String(raw))));
  const managedRequest = { type: 'response.create', model: 'success', input: [], client_metadata: { trace: 'client' } };
  managed.send(JSON.stringify(managedRequest));
  await waitUntil(() => managedEvents.some(event => event.type === 'response.completed'), 'managed generation did not complete', 5000);
  const managedDeltas = managedEvents.filter(event => event.type === 'response.output_text.delta');
  expect(managedDeltas.length).toBe(responseDeltas.length);
  expect(managedDeltas).toEqual(responseDeltas);
  managed.send(JSON.stringify({ type: 'response.create', input: [] }));
  await waitUntil(() => managedEvents.some(event => event.type === 'error'), 'managed local rejection did not arrive', 5000);
  managed.send(JSON.stringify({ type: 'response.create', model: 'upstream-error', input: [] }));
  await waitUntil(() => managedEvents.filter(event => event.type === 'error').length === 2, 'managed upstream rejection did not arrive', 5000);
  await close(managed);

  await waitUntil(async () => {
    const codex = await queryLogs('/codex/responses');
    const aliased = await queryLogs('/codex/aliased');
    const chatgpt = await queryLogs('/chatgpt/responses');
    expect(codex).toHaveLength(4);
    expect(codex.every(row => row.result.state !== 'running' && row.input.nativeRef.state === 'available')).toBe(true);
    const completed = codex.filter(row => row.result.state === 'succeeded');
    expect(completed).toHaveLength(3);
    expect(completed.filter(row => row.output.nativeRef.state === 'available')).toHaveLength(2);
    expect(completed.filter(row => row.output.nativeRef.state === 'unavailable' && row.output.contentRef.state === 'available')).toHaveLength(1);
    expect(codex.find(row => row.result.state === 'unconfirmed')).toMatchObject({
      output: { nativeRef: { state: 'unavailable', reason: 'ambiguous' } },
    });
    expect((await queryLogs(errorPath)).some(row => row.result.state === 'failed')).toBe(true);
    expect(aliased).toHaveLength(1);
    expect(aliased[0]).toMatchObject({ result: { state: 'failed', basis: 'protocol' }, transport: { outcome: 'completed' } });
    expect(aliased[0]!.output.nativeRef.state).toBe('available');
    expect(chatgpt).toHaveLength(3);
    expect(chatgpt.every(row => row.result.state !== 'running' && row.input.nativeRef.state === 'available'
      && (row.result.state === 'succeeded'
        ? row.output.nativeRef.state === 'unavailable' && row.output.contentRef.state === 'available'
        : row.output.nativeRef.state === 'available'))).toBe(true);
    return true;
  }, 'HTTP access or finished WebSocket operations were not flushed', 12000);

  const codex = await queryLogs('/codex/responses');
  const aliased = await queryLogs('/codex/aliased');
  const http = aliased[0]!;
  expect(http).toMatchObject({ requestId: http.accessId, status: 200, protocol: 'responses', operation: 'response.create', result: { state: 'failed', basis: 'protocol' }, transport: { outcome: 'completed', httpStatus: 200 } });
  expect(storedMainRequestIds('/codex/aliased')).toEqual([http.requestId]);
  const httpAttempts = (await chainDetail(http.requestId)).attempts;
  expect(httpAttempts.every(attempt => attempt.accessId === http.requestId && attempt.recordKind === 'attempt')).toBe(true);
  expect(await loadNative(http, 'output')).toEqual([
    { event: 'message', data: { type: 'response.created', response: { id: expect.any(String), object: 'response', status: 'in_progress', model: 'fail', output: [] } } },
    { event: 'message', data: { type: 'response.failed', response: { id: expect.any(String), object: 'response', status: 'failed', model: 'fail', output: [] } } },
  ]);
  const nativeOperations = codex;
  const nativeAccessId = nativeOperations[0]?.accessId;
  expect(nativeAccessId).toBeString();
  expect(nativeOperations.every(row => row.accessId === nativeAccessId && row.requestId !== nativeAccessId)).toBe(true);
  expect(storedMainRequestIds('/codex/responses')).toHaveLength(4);
  expect(new Set(nativeOperations.map(row => row.requestId)).size).toBe(4);
  expect(nativeOperations.filter(row => row.result.state === 'succeeded')).toHaveLength(3);
  expect(nativeOperations.every(row => row.status === null && row.transport.transportType === 'websocket' && row.transport.httpStatus === null)).toBe(true);
  const unfinished = nativeOperations.filter(row => row.result.state === 'unconfirmed');
  expect(unfinished).toHaveLength(1);
  expect(unfinished[0]!.result).toMatchObject({ state: 'unconfirmed', reason: expect.any(String) });
  expect(unfinished[0]!.output.nativeRef).toEqual({ state: 'unavailable', reason: 'ambiguous' });
  const nativeBodies = await Promise.all(nativeOperations.map(async row => ({
    row, request: (await loadNative(row, 'input') as unknown[])[0],
  })));
  const burst = nativeBodies.find(({ request }) => (request as { model?: string }).model === 'parallel');
  expect(burst?.request).toEqual(nativeRequest);
  expect(burst).toBeDefined();
  expect(burst!.row.output.nativeRef.state).toBe('unavailable');
  expect((await contentView(burst!.row, 'output')).parts).toEqual([
    { type: 'text', group: 'output/0/part/0', text: 'x'.repeat(responseDeltas.length) },
  ]);
  const codexChains = await queryLogs('/codex/responses', 'chain');
  expect(codexChains).toHaveLength(4);
  expect(codexChains.filter(row => row.result.state === 'succeeded')).toEqual(
    Array.from({ length: 3 }, () => expect.objectContaining({ method: 'GET', status: null, result: { state: 'succeeded', basis: 'protocol' } })),
  );
  expect((await queryLogs('/codex/aliased', 'chain')).find(row => row.requestId === http.requestId)).toMatchObject({
    status: 200, transport: { outcome: 'completed' }, protocol: 'responses', result: { state: 'failed', basis: 'protocol' },
  });

  const managedOperations = await queryLogs('/chatgpt/responses');
  const managedAccessId = managedOperations[0]?.accessId;
  expect(managedAccessId).toBeString();
  expect(storedMainRequestIds('/chatgpt/responses')).toHaveLength(3);
  expect(managedOperations.map(row => row.result.state).sort()).toEqual(['failed', 'failed', 'succeeded']);
  expect(managedOperations.every(row => row.observation === 'complete')).toBe(true);
  expect(managedOperations.every(row => row.accessId === managedAccessId && row.requestId !== managedAccessId
    && row.method === 'GET' && row.status === null && row.operation === 'response.create')).toBe(true);
  const completed = managedOperations.find(row => row.result.state === 'succeeded')!;
  expect(await loadNative(completed, 'input')).toEqual([managedRequest]);
  expect(completed.output.nativeRef.state).toBe('unavailable');
  expect((await contentView(completed, 'output')).parts).toEqual([
    { type: 'text', group: 'output/0/part/0', text: 'x'.repeat(responseDeltas.length) },
  ]);
  for (const failed of managedOperations.filter(row => row.result.state === 'failed')) {
    const [request] = await loadNative(failed, 'input') as Array<{ model?: string }>;
    const errorIndex = request!.model === 'upstream-error' ? 1 : 0;
    expect(await loadNative(failed, 'output')).toEqual([managedEvents.filter(event => event.type === 'error')[errorIndex]]);
    const attempts = (await chainDetail(failed.requestId)).attempts;
    if (request!.model === 'upstream-error') expect(attempts).toEqual([expect.objectContaining({ attemptNumber: 1 })]);
    else expect(attempts).toEqual([]);
  }
  expect(await queryLogs('/chatgpt/responses', 'chain')).toHaveLength(3);
  const exported = await requestJson(`${management()}/api/logs/export?format=json&groupBy=chain&scope=request&accessId=${managedAccessId}`, {}, fixture);
  expect(exported.response.status).toBe(200);
  expect((exported.body as LogQueryResult['data']).map(row => [row.requestId, row.result]).sort()).toEqual(managedOperations.map(row => [row.requestId, row.result]).sort());
}, 45000);

test('mixed /chatgpt native store:false continuation retains the actual upstream socket for opaque response IDs', async () => {
  const client = await connect('/chatgpt/opaque-continuation/responses');
  const events: any[] = [];
  client.on('message', raw => events.push(JSON.parse(String(raw))));
  const create = async (body: Record<string, unknown>) => {
    const start = events.length;
    const terminal = await new Promise<any>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        client.off('message', onMessage);
        client.off('error', onError);
        client.off('close', onClose);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onClose = () => onError(new Error('opaque native connection closed before terminal'));
      const onMessage = (raw: unknown) => {
        try {
          const event = JSON.parse(String(raw));
          if (['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type)) {
            cleanup();
            resolve(event);
          }
        } catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
      };
      const timer = setTimeout(() => onError(new Error('opaque native generation did not reach a terminal')), 5000);
      client.on('message', onMessage);
      client.once('error', onError);
      client.once('close', onClose);
      try { client.send(JSON.stringify(body)); }
      catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
    });
    expect(terminal.type).toBe('response.completed');
    const generation = events.slice(start);
    expect(generation[0]).toEqual(opaqueNativeMetadata);
    expect(generation[1]).toMatchObject({ type: 'response.created', response: { id: terminal.response.id } });
    expect(generation).toEqual([opaqueNativeMetadata, generation[1], terminal]);
    return terminal.response;
  };
  try {
    const firstRequest = { type: 'response.create', model: opaqueNativeModel, store: false, input: 'opaque first turn' };
    const first = await create(firstRequest);
    expect(first.output).toEqual([{ type: 'reasoning', id: expect.any(String), summary: [], encrypted_content: 'fixture-opaque-reasoning' }]);
    const secondRequest = { type: 'response.create', model: opaqueNativeModel, store: false,
      previous_response_id: first.id, input: 'opaque second turn' };
    const second = await create(secondRequest);
    expect(second.id).not.toBe(first.id);
    expect(events.filter(event => event.type === 'response.completed')).toHaveLength(2);
    expect(opaqueNativeFrames).toHaveLength(2);
    expect(opaqueNativeFrames[0]!.body).toEqual({ ...firstRequest, stream: true });
    expect(opaqueNativeFrames[1]!.body).toEqual({ ...secondRequest, stream: true });
    expect(opaqueNativeFrames[1]!.socket).toBe(opaqueNativeFrames[0]!.socket);
    expect(opaqueNativeOwners.get(first.id)).toBe(opaqueNativeFrames[1]!.socket);
    const thirdRequest = { type: 'response.create', model: opaqueNativeModel, store: false,
      previous_response_id: second.id, input: 'opaque third turn' };
    const third = await create(thirdRequest);
    expect(third.id).not.toBe(first.id);
    expect(third.id).not.toBe(second.id);
    expect(events.filter(event => event.type === 'response.completed')).toHaveLength(3);
    expect(opaqueNativeFrames).toHaveLength(3);
    expect(opaqueNativeFrames[0]!.body).toEqual({ ...firstRequest, stream: true });
    expect(opaqueNativeFrames[1]!.body).toEqual({ ...secondRequest, stream: true });
    expect(opaqueNativeFrames[2]!.body).toEqual({ ...thirdRequest, stream: true });
    expect(opaqueNativeFrames[2]!.socket).toBe(opaqueNativeFrames[1]!.socket);
    expect(opaqueNativeOwners.get(second.id)).toBe(opaqueNativeFrames[2]!.socket);
    const other = await connect('/chatgpt/opaque-continuation/responses');
    try {
      const otherEvents: any[] = [];
      other.on('message', raw => otherEvents.push(JSON.parse(String(raw))));
      other.send(JSON.stringify({ type: 'response.create', model: opaqueNativeModel, store: false,
        previous_response_id: third.id, input: 'opaque continuation from another client' }));
      await waitUntil(() => otherEvents.some(event =>
        ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type)),
      'cross-client opaque continuation did not reach a terminal', 5000);
      expect(otherEvents.find(event =>
        ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type))).toMatchObject({
        type: 'error', status: 422, error: { code: 'codex_router_history_missing_start_new_conversation' },
      });
      expect(opaqueNativeFrames).toHaveLength(3);
    } finally {
      await close(other);
    }
  } finally {
    await close(client);
    opaqueNativeOwners.clear();
    opaqueNativeFrames.length = 0;
  }
});

test('Responses SSE terminal results survive client cancellation after the target event arrives', async () => {
  for (const [name, expected] of [
    ['success', 'succeeded'], ['failure', 'failed'], ['unfinished', 'cancelled'], ['plain', 'cancelled'],
  ] as const) {
    const path = `/codex/sse-disconnect/${name}`;
    const abort = new AbortController();
    const response = await fetch(`${proxy()}${path}`, { method: 'POST', signal: abort.signal });
    const reader = response.body!.getReader();
    try {
      expect(response.status).toBe(200);
      let received = '';
      let matched = false;
      const decoder = new TextDecoder();
      while (!matched) {
        const part = await reader.read();
        expect(part.done).toBe(false);
        received += decoder.decode(part.value, { stream: true });
        let boundary: number;
        while ((boundary = received.indexOf('\n\n')) !== -1) {
          const frame = received.slice(0, boundary);
          received = received.slice(boundary + 2);
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = JSON.parse(data);
          const status = name === 'success' ? 'completed' : name === 'failure' ? 'failed' : 'in_progress';
          expect(event).toEqual(name === 'plain' ? { message: 'plain event' }
            : { type: `response.${status === 'in_progress' ? 'created' : status}`,
              response: { id: expect.any(String), object: 'response', status } });
          matched = true;
        }
      }
    } finally {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
    await waitUntil(async () => {
      const rows = await queryLogs(path, 'chain');
      const access = rows[0];
      return rows.length === 1 && access?.result.state === expected && access.requestId === access.accessId
        && access.transport.transportType === 'http' && access.transport.outcome === 'cancelled'
        && access.transport.code === 'client_cancelled';
    }, `wrong result after client stopped SSE ${name}`, 12000);
    const row = (await queryLogs(path))[0]!;
    expect(row.result).toMatchObject({ state: expected, ...(name === 'success' ? { basis: 'protocol' } : {}) });
    if (name !== 'plain') expect(row).toMatchObject({ protocol: 'responses', requireTerminal: true });
    let attempts: ChainDetail['attempts'] = [];
    await waitUntil(async () => {
      attempts = (await chainDetail(row.requestId)).attempts;
      return attempts.length > 0 && attempts.every(attempt => attempt.transportOutcome !== undefined && attempt.transportOutcome !== 'pending');
    }, `physical SSE attempt did not finish for ${name}`, 12000);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      recordKind: 'attempt', accessId: row.accessId, attemptNumber: 1, status: 200,
      transportOutcome: 'cancelled', transportCode: 'client_cancelled',
    });
    expect(attempts[0]!.protocolOutcome).toBe(name === 'success' ? 'completed' : name === 'failure' ? 'failed' : undefined);
    if (name === 'success') {
      const db = new Database(fixture.accessDbPath, { readonly: true });
      try {
        expect(db.query("SELECT json_extract(facts,'$.semantic.candidate.state') AS candidate FROM request_log_facts WHERE request_id=?").get(row.requestId))
          .toEqual({ candidate: 'succeeded' });
      } finally { db.close(); }
    }
  }
}, 45000);

test('Responses WS success survives client disconnect only after confirmed completion', async () => {
  for (const [path, type, model, code] of [
    ['/codex/disconnect/responses', 'response.completed', 'fixture', 1006],
    ['/chatgpt/disconnect/responses', 'response.completed', 'fixture', 1006],
    ['/codex/disconnect-before-terminal/responses', 'response.created', 'unfinished', 1006],
    ['/codex/upstream-close/responses', 'response.completed', 'fixture', 1011],
  ] as const) {
    const existingIds = new Set((await queryLogs(path)).map(row => row.requestId));
    const socket = await connect(path);
    const closed = new Promise<number>(resolve => socket.once('close', resolve));
    const terminal = new Promise<void>(resolve => {
      socket.on('message', raw => {
        if (JSON.parse(String(raw)).type !== type) return;
        resolve();
      });
    });
    socket.send(JSON.stringify({ type: 'response.create', model, input: [] }));
    await terminal;
    const completed = model !== 'unfinished';
    let operationId: string | undefined;
    if (code === 1006) {
      if (completed) {
        await waitUntil(async () => {
          const operations = (await queryLogs(path)).filter(row => !existingIds.has(row.requestId));
          if (operations.length !== 1) return false;
          operationId = operations[0]!.requestId;
          return true;
        }, `WS operation was not visible ${path}`, 12000);
        const db = new Database(fixture.accessDbPath, { readonly: true });
        try {
          await waitUntil(() => {
            const semantic = db.query<{ kind: string | null; candidate: string | null }, [string]>(
              "SELECT json_extract(facts,'$.semantic.kind') AS kind, json_extract(facts,'$.semantic.candidate.state') AS candidate FROM request_log_facts WHERE request_id=?"
            ).get(operationId!);
            return semantic?.kind === 'closed' && semantic.candidate === 'succeeded';
          }, `WS operation completion was not confirmed ${path}`, 12000);
        } finally { db.close(); }
      }
      socket.terminate();
    }
    await waitUntil(() => socket.readyState === WebSocket.CLOSED, `WS fixture did not close ${path}`, 5000);
    expect(await closed).toBe(code);
    await waitUntil(async () => {
      const rows = await queryLogs(path);
      const operation = rows[0];
      return rows.length === 1 && operation?.result.state === (completed ? 'succeeded' : 'unconfirmed')
        && (operationId === undefined || operation.requestId === operationId)
        && operation.status === null && operation.transport.transportType === 'websocket' && operation.transport.httpStatus === null;
    }, `wrong result after WS close ${path}`, 12000);
    expectedDisconnectOperationCounts.set(path, 1);
  }
  const path = '/codex/disconnect-before-terminal/responses';
  const socket = await connect(path);
  const firstTerminal = new Promise<void>(resolve => {
    socket.on('message', raw => {
      if (JSON.parse(String(raw)).type === 'response.completed') resolve();
    });
  });
  socket.send(JSON.stringify({ type: 'response.create', model: 'fixture', input: [] }));
  await firstTerminal;
  const unanswered = Promise.withResolvers<void>();
  receivedUnansweredCreate = unanswered.resolve;
  socket.send(JSON.stringify({ type: 'response.create', model: 'no-opening', input: [] }));
  await unanswered.promise;
  socket.terminate();
  await waitUntil(() => socket.readyState === WebSocket.CLOSED, 'client did not close after unanswered request', 5000);
  await waitUntil(async () => {
    const rows = await queryLogs(path);
    return rows.length === 2 && rows.some(row => row.result.state === 'succeeded' && row.result.basis === 'protocol')
      && rows.some(row => row.result.state === 'unconfirmed');
  }, 'the confirmed WebSocket operation lost its terminal result', 12000);
  expectedDisconnectOperationCounts.set(path, 2);
}, 45000);

test('WebSocket body limits and ambiguous frames leave operation outcomes intact', async () => {
  const path = '/codex/body-check/responses';
  const socket = await connect(path);
  const received: Array<{ type: string; response?: { model: string } }> = [];
  socket.on('message', raw => received.push(JSON.parse(String(raw))));
  const create = (model: string, stream_id: string) => socket.send(JSON.stringify({
    type: 'response.create', model, stream_id, input: [],
    client_metadata: { authorization: 'fixture-private', trace: `bng_data_${'A'.repeat(43)} API_KEY="fixture private"` },
  }));
  const terminal = (model: string) => received.some(event => event.type === 'response.completed' && event.response?.model === model);
  create('large-ws', 'large');
  await waitUntil(() => terminal('large-ws'), 'large generation did not complete on the wire', 5000);
  socket.send(JSON.stringify({ type: 'response.create', model: 'large-lifecycle', stream_id: 'large-lifecycle',
    input: 'x'.repeat(largeWebSocketBytes) }));
  await waitUntil(() => terminal('large-lifecycle'), 'large lifecycle frame did not reach the client', 10000);
  expect(received.filter(event => event.response?.model === 'large-lifecycle').every(
    event => (event.response as { payload?: string }).payload?.length === largeWebSocketBytes,
  )).toBe(true);
  create('held-operation', 'held');
  await waitUntil(() => received.some(event => event.type === 'response.created' && event.response?.model === 'held-operation'),
    'first overlapping generation did not open', 5000);
  create('overlap-ws', 'other');
  await waitUntil(() => terminal('overlap-ws'), 'second overlapping generation did not complete on the wire', 5000);
  finishHeldOperation!();
  await waitUntil(() => terminal('held-operation'), 'first overlapping generation did not complete on the wire', 5000);
  create('unfinished', 'disconnect');
  await waitUntil(() => received.some(event => event.type === 'response.created' && event.response?.model === 'unfinished'),
    'disconnected generation did not open', 5000);
  await close(socket);

  await waitUntil(async () => {
    const operations = await queryLogs(path);
    return operations.length === 5 && operations.every(row => row.result.state !== 'running' && row.output.nativeRef.state !== 'pending');
  }, 'WebSocket capture failures were not recorded', 12000);
  for (const row of await queryLogs(path)) {
    if (row.input.nativeRef.state === 'unavailable') {
      expect(row.result).toMatchObject({ state: 'succeeded', basis: 'protocol' });
      expect(row.input.nativeRef).toEqual({ state: 'unavailable', reason: 'size_limit' });
      expect(row.output.nativeRef).toEqual({ state: 'unavailable', reason: 'size_limit' });
      continue;
    }
    const [request] = await loadNative(row, 'input') as Array<{ model: string }>;
    expect(request).toMatchObject({ client_metadata: { authorization: '[REDACTED]', trace: '[REDACTED] API_KEY=[REDACTED]' } });
    const disconnected = request!.model === 'unfinished';
    expect(row.result.state).toBe(disconnected ? 'unconfirmed' : 'succeeded');
    if (disconnected) expect(row.output.nativeRef.state).toBe('available');
    else expect(row.output.nativeRef).toEqual({ state: 'unavailable', reason: request!.model === 'large-ws' ? 'size_limit' : 'ambiguous' });
  }
  expect((await readdir(join(fixture.root, 'logs', 'bodies'), { recursive: true })).some(name => name.endsWith('.part'))).toBe(false);
}, 30000);

test('an uncorrelated error cannot bind a later request to a late opening on the same stream', async () => {
  const path = '/codex/replay-check/responses';
  const socket = await connect(path);
  const events: Array<{ type: string; response?: { model: string } }> = [];
  socket.on('message', raw => events.push(JSON.parse(String(raw))));
  const create = (model: string, stream_id: string) => socket.send(JSON.stringify({ type: 'response.create', model, stream_id, input: [] }));
  create('replay-a', 'reused');
  await waitUntil(() => events.some(event => event.type === 'error'), 'uncorrelated error did not reach the client', 5000);
  create('replay-b', 'reused');
  await waitUntil(() => ['replay-a', 'replay-b'].every(model => events.some(
    event => event.type === 'response.completed' && event.response?.model === model,
  )), 'both terminal messages did not reach the client', 5000);
  create('unambiguous', 'fresh');
  await waitUntil(() => events.some(event => event.type === 'response.completed' && event.response?.model === 'unambiguous'),
    'independent stream did not complete', 5000);
  await close(socket);
  await waitUntil(async () => {
    const rows = await queryLogs(path);
    return rows.length === 1 && rows[0]?.result.state === 'succeeded' && rows[0].input.nativeRef.state === 'available' && rows[0].output.nativeRef.state === 'available';
  }, 'confirmed operation did not appear in logs', 12000);
  const operations = await queryLogs(path);
  expect(await loadNative(operations[0]!, 'input')).toEqual([expect.objectContaining({ model: 'unambiguous' })]);
  expect(await loadNative(operations[0]!, 'output')).toEqual(events.filter(event => event.response?.model === 'unambiguous').slice(0, 2));
}, 30000);

test('hosted 200 SSE errors preserve all client messages through the final send', async () => {
  const path = '/chatgpt/stream-check/responses';
  const socket = await connect(path);
  const events: Array<{ type: string; error?: { code: string } }> = [];
  socket.on('message', raw => events.push(JSON.parse(String(raw))));
  const expected = [];
  try {
    for (const [input, tail] of [
      ['stream-terminal', ['response.failed']], ['stream-eof', ['error']], ['stream-invalid-tail', ['response.completed', 'error']],
    ] as const) {
      const start = events.length;
      const request = { type: 'response.create', model: 'stream-fixture', input };
      socket.send(JSON.stringify(request));
      await waitUntil(() => events.length >= start + 2 + tail.length, 'hosted stream did not send its last event', 5000);
      const frames = events.slice(start);
      expect(frames.map(frame => frame.type)).toEqual(['response.created', 'error', ...tail]);
      if (input !== 'stream-terminal') expect(frames.at(-1)?.error?.code).toBe('codex_router_generation_failed');
      expected.push({ request, frames });
    }
  } finally { await close(socket); }
  await waitUntil(async () => {
    const rows = await queryLogs(path);
    return rows.length === 3 && rows.every(row => row.input.nativeRef.state === 'available' && row.output.nativeRef.state === 'available' && row.result.state === 'failed');
  }, 'hosted SSE response arrays were not stored', 12000);
  const actual = await Promise.all((await queryLogs(path)).map(async row => ({
    request: (await loadNative(row, 'input') as unknown[])[0], frames: await loadNative(row, 'output'),
  })));
  expect(actual).toEqual(expect.arrayContaining(expected));
}, 30000);

test('disabling body capture keeps WebSocket operation results', async () => {
  const initial = await snapshot();
  const logging = { body: { enabled: false, max_size: 65536, retention_days: 1 } };
  await publish(initial.revision, {
    ...initial.config, logical_configuration: { ...initial.config.logical_configuration, logging },
  });
  try {
    const path = '/codex/body-disabled/responses';
    const socket = await connect(path);
    const events: Array<{ type: string }> = [];
    socket.on('message', raw => events.push(JSON.parse(String(raw))));
    socket.send(JSON.stringify({ type: 'response.create', model: 'body-disabled', input: [] }));
    await waitUntil(() => events.some(event => event.type === 'response.completed'), 'disabled capture affected the wire', 5000);
    await close(socket);
    await waitUntil(async () => {
      const rows = await queryLogs(path);
      return rows.length === 1 && rows[0]?.result.state === 'succeeded';
    }, 'operation result was missing when body capture was disabled', 12000);
    for (const row of await queryLogs(path)) for (const direction of ['input', 'output'] as const) {
      expect(row[direction]).toMatchObject({ capture: { state: 'unavailable', reason: 'capture_disabled' }, nativeRef: { state: 'unavailable', reason: 'capture_disabled' }, contentRef: { state: 'unavailable', reason: 'capture_disabled' } });
    }
  } finally {
    const current = await snapshot();
    await publish(current.revision, initial.config);
  }
}, 90000);

test('Gemini JSON, SSE and binary Live frames produce protocol outcomes without route bindings', async () => {
  for (const [path, operation, outcome] of [
    ['/gemini/generate', 'generateContent', 'succeeded'], ['/gemini/stream', 'streamGenerateContent', 'failed'],
    ['/gemini/models/gemini-fixture:generateContent', 'generateContent', 'succeeded'],
    ['/gemini/models/gemini-fixture:streamGenerateContent', 'streamGenerateContent', 'failed'],
  ] as const) {
    const response = await fetch(`${proxy()}${path}${path.endsWith(':streamGenerateContent') ? '?alt=sse' : ''}`, { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Gemini问题' }] }] }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('gemini-fixture');
    await waitUntil(async () => {
      const rows = await queryLogs(path);
      const native = path.endsWith(':streamGenerateContent') ? 'unavailable' : 'available';
      return rows.length === 1 && rows[0]!.result.state === outcome && rows[0]!.output.nativeRef.state === native
        && rows[0]!.input.contentRef.state !== 'pending' && rows[0]!.output.contentRef.state !== 'pending';
    }, `Gemini HTTP operation or body was not stored for ${path}`, 12000);
    const rows = await queryLogs(path);
    expect(rows[0]).toMatchObject({ requestId: rows[0]!.accessId, status: 200, transport: { outcome: 'completed', httpStatus: 200 }, protocol: 'gemini', operation, result: { state: outcome, basis: 'protocol' } });
    if (path.endsWith(':streamGenerateContent')) {
      expect(rows[0]!.output.nativeRef).toMatchObject({ state: 'unavailable' });
      expect((await contentView(rows[0]!, 'input')).parts).toEqual([expect.objectContaining({ type: 'text', text: 'Gemini问题' })]);
      expect((await contentView(rows[0]!, 'output')).parts).toEqual([{ type: 'text', group: 'candidate/0/part/0', text: '受限输出' }]);
    } else if (outcome === 'failed') {
      expect(await loadNative(rows[0]!, 'output')).toEqual([
        { event: 'message', data: { modelVersion: 'gemini-fixture', candidates: [{ index: 0, finishReason: 'SAFETY' }] } },
      ]);
    } else if (path.endsWith(':generateContent')) {
      expect((await contentView(rows[0]!, 'input')).parts).toEqual([expect.objectContaining({ type: 'text', text: 'Gemini问题' })]);
      const output = await contentView(rows[0]!, 'output');
      expect(output.view.projection).toBe('partial');
      expect(output.parts).toEqual([
        { type: 'text', group: 'candidate/0/part/0', text: 'Gemini答案' },
        { type: 'json', group: 'candidate/0/part/1/thought', value: { text: '内部思考', thought: true } },
        { type: 'json', group: 'candidate/0/part/2', value: { functionCall: { name: 'lookup', args: { city: '北京' } } } },
        { type: 'text', group: 'candidate/1/part/0', text: '备选答案' },
      ]);
    }
  }
  const path = '/gemini/live';
  const live = await connect(path);
  const messages: Array<{ setupComplete?: object; serverContent?: { turnComplete?: boolean } }> = [];
  const binaryFrames: boolean[] = [];
  live.on('message', (raw, binary) => { binaryFrames.push(binary); messages.push(JSON.parse(String(raw))); });
  live.send(JSON.stringify({ setup: { model: 'models/gemini-fixture' } }));
  await waitUntil(() => messages.some(message => message.setupComplete), 'Gemini Live setup was not acknowledged', 5000);
  live.send(JSON.stringify({ clientContent: { turns: [{ role: 'user', parts: [{ text: 'hello' }] }], turnComplete: true } }));
  await waitUntil(() => messages.filter(message => message.serverContent?.turnComplete).length === 1, 'Gemini Live turn did not finish', 5000);
  for (const text of ['Bearer-fixture Bea', 'rer fixture-not-a-credential interrupt']) live.send(JSON.stringify({ realtimeInput: { text } }));
  await waitUntil(() => messages.filter(message => message.serverContent?.turnComplete).length === 2, 'Gemini Live realtime turn did not finish', 5000);
  await close(live);
  expect(binaryFrames.length).toBeGreaterThan(0);
  expect(binaryFrames.every(Boolean)).toBe(true);
  await waitUntil(async () => {
    const rows = await queryLogs(path);
    return rows.length === 2 && rows.every(row => row.result.state !== 'running' && row.input.contentRef.state !== 'pending' && row.output.contentRef.state !== 'pending');
  }, 'Gemini Live operations were not stored', 12000);
  const rows = await queryLogs(path);
  const accessId = rows[0]?.accessId;
  expect(accessId).toBeString();
  expect(rows).toEqual(expect.arrayContaining(
    ['succeeded', 'cancelled'].map(state => expect.objectContaining({
      accessId, protocol: 'gemini', operation: 'bidiGenerateContent', result: expect.objectContaining({ state, basis: 'protocol' }),
    })),
  ));
  const succeeded = rows.find(row => row.result.state === 'succeeded')!;
  expect((await contentView(succeeded, 'input')).parts).toEqual([expect.objectContaining({ type: 'text', text: 'hello' })]);
  expect((await contentView(succeeded, 'output')).parts).toEqual([expect.objectContaining({ type: 'text', text: '二进制答案' })]);
  const cancelled = rows.find(row => row.result.state === 'cancelled')!;
  expect(cancelled.input.nativeRef.state).toBe('unavailable');
  expect((await contentView(cancelled, 'input')).parts).toEqual([
    { type: 'text', group: 'realtime/text', text: 'Bearer-fixture Bearer [REDACTED] interrupt' },
  ]);
}, 45000);

test('stores and serves JSON larger than the worker logging budget without changing the wire', async () => {
  const initial = await snapshot();
  const logging = { body: { enabled: true, max_size: largeBodyBytes + 12, retention_days: 1 } };
  await publish(initial.revision, {
    ...initial.config, logical_configuration: { ...initial.config.logical_configuration, logging },
  });
  try {
    async function expectBody(response: Response, prefix: string, bytes: number, suffix: string, part = largeChunk) {
      expect(response.status).toBe(200);
      const expected = createHash('sha256').update(prefix);
      for (let written = 0; written < bytes; written += part.byteLength) expected.update(part);
      expected.update(suffix);
      const actual = createHash('sha256');
      for await (const chunk of response.body!) actual.update(chunk);
      expect(actual.digest('hex')).toBe(expected.digest('hex'));
    }
    const path = '/plain/large-json';
    await expectBody(await fetch(`${proxy()}${path}`), '{"data":[', largeBodyBytes, '0]}', largeArrayChunk);
    let bodyId: string | undefined;
    await waitUntil(async () => {
      const native = (await queryLogs(path))[0]?.output.nativeRef;
      bodyId = native?.state === 'available' ? native.ref : undefined;
      if (native?.state === 'unavailable') throw new Error(`large JSON native capture unavailable: ${native.reason}`);
      return !!bodyId;
    }, 'large response was not stored', 12000);
    expect(bodyId).toEndWith('.stream');
    await waitUntil(async () => {
      const row = (await queryLogs(path))[0];
      return row?.result.state !== 'running' && row?.output.contentRef.state === 'available';
    }, 'large native JSON or its final request result was not committed', 12000);
    const large = (await queryLogs(path))[0]!;
    expect(large.output.contentRef).toEqual(large.output.nativeRef);
    expect(large.result).toMatchObject({ state: 'succeeded', basis: 'http' });
    await expectBody(await fetch(`${management()}/api/logs/body/${bodyId}`),
      `{"bodyId":${JSON.stringify(bodyId)},"content":{"data":[`, largeBodyBytes, '0]}}', largeArrayChunk);

    const scalarPath = '/plain/large-scalar';
    await expectBody(await fetch(`${proxy()}${scalarPath}`), '{"data":"', largeBodyBytes, '"}');
    await waitUntil(async () => {
      const row = (await queryLogs(scalarPath))[0];
      return row?.result.state === 'succeeded' && row.output.nativeRef.state === 'unavailable'
        && row.output.nativeRef.reason === 'buffer_capacity';
    }, 'large scalar exceeded the redaction budget but was not marked unavailable', 12000);

    const overPath = '/plain/large-over-limit';
    await expectBody(await fetch(`${proxy()}${overPath}`), '{"data":[', largeBodyBytes + largeChunk.byteLength, '0]}', largeArrayChunk);
    await waitUntil(async () => {
      const rows = await queryLogs(overPath);
      return rows.length === 1 && rows[0]!.result.state !== 'running'
        && rows[0]!.output.nativeRef.state === 'unavailable' && rows[0]!.output.nativeRef.reason === 'size_limit';
    }, 'over-limit capture or its final request result was not committed', 12000);
    expect((await queryLogs(overPath))[0]).toMatchObject({ result: { state: 'succeeded', basis: 'http' }, output: { capture: { state: 'unavailable' }, nativeRef: { state: 'unavailable', reason: 'size_limit' } } });
    const bodyFiles = await readdir(join(fixture.root, 'logs', 'bodies'), { recursive: true });
    expect(bodyFiles.some(name => name.endsWith('.part'))).toBe(false);
  } finally {
    const current = await snapshot();
    await publish(current.revision, initial.config);
  }
}, 90000);

test('real HTTP and WS Responses project copyable text without duplicating deltas or flattening tools', async () => {
  const path = '/codex/responses';
  const existing = new Set((await queryLogs(path)).map(row => row.requestId));
  const response = await fetch(`${proxy()}${path}`, { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ model: 'projection', input: projectionInput, stream: true }) });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(projectionAnswer);
  const socket = await connect(path);
  const terminal = new Promise<string>(resolve => socket.on('message', raw => {
    const message = String(raw);
    if (JSON.parse(message).type === 'response.completed') resolve(message);
  }));
  socket.send(JSON.stringify({ type: 'response.create', model: 'projection', input: projectionInput }));
  expect(await terminal).toContain(projectionAnswer);
  await close(socket);
  let projected: LogEntry[] = [];
  await waitUntil(async () => {
    projected = (await queryLogs(path)).filter(row => !existing.has(row.requestId));
    return projected.length === 2 && projected.every(row => row.result.state === 'succeeded'
      && row.input.contentRef.state === 'available' && row.output.contentRef.state === 'available');
  }, 'HTTP and WS canonical contents were not committed', 12000);
  expect(projected.map(row => row.transportType).sort()).toEqual(['http', 'websocket']);
  for (const row of projected) {
    expect((await contentView(row, 'input')).parts).toEqual([{ type: 'text', group: 'input/0/part/0', text: '用户问题' }]);
    const output = await contentView(row, 'output');
    expect(output.view.projection).toBe('partial');
    expect(output.view.nativeRef.state).toBe('unavailable');
    expect(output.parts).toEqual([
      { type: 'text', group: 'output/0/part/0', text: '可复制答案 Bearer [REDACTED]' },
      { type: 'text', group: 'output/1/part/0', text: '第二项' },
      { type: 'json', group: 'output/2', value: projectionOutput[2] },
    ]);
  }
}, 30000);

test('a SQLite write lock does not block HTTP retries or lose their diagnostic records', async () => {
  const before = await requestJson(`${management()}/api/logs/stats`, {}, fixture);
  expect(before.response.status).toBe(200);
  const baseline = before.body as { totalRequests: number; requestCounts: { succeeded: number; failed: number } };
  retryRequests = 0;
  const locker = Bun.spawn([process.execPath, '-e', `
    import { Database } from 'bun:sqlite';
    const db = new Database(process.argv.at(-1), { readwrite: true });
    const guard = setTimeout(() => process.exit(2), 4000);
    try {
      db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
      console.log('locked');
      if ((await Bun.stdin.text()) !== 'commit') throw new Error('lock holder did not receive a commit request');
      db.exec('COMMIT');
    } finally {
      clearTimeout(guard);
      db.close(true);
    }
  `, fixture.accessDbPath], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(locker.stderr).text();
  const ready = locker.stdout.getReader();
  const message = new TextDecoder().decode((await ready.read()).value).trim();
  let requestFailure: unknown;
  try {
    if (message !== 'locked') throw new Error(`Lock holder did not start (exit ${await locker.exited}): ${await stderr}`);
    const response = await fetch(`${proxy()}/plain/retry`, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('retry finished');
  } catch (error) {
    requestFailure = error;
    throw error;
  } finally {
    ready.releaseLock();
    if (message === 'locked') {
      try {
        locker.stdin.write('commit');
        locker.stdin.end();
        expect(await locker.exited, await stderr).toBe(0);
      } catch (error) {
        await locker.exited;
        throw requestFailure ? new AggregateError([requestFailure, error], 'Request and SQLite lock cleanup failed') : error;
      }
    }
  }
  expect(retryRequests).toBe(2);
  const row = (await waitForHttpRecords('/plain/retry', false))[0]!;
  let detail: ChainDetail;
  await waitUntil(async () => {
    detail = await chainDetail(row.requestId);
    return detail.attempts.length === 2;
  }, 'retry attempts were not committed under the main request', 12000);
  expect(detail!.attempts.map(attempt => attempt.status).sort()).toEqual([200, 503]);
  expect(detail!.attempts.map(({status,requestType,attemptNumber})=>({status,requestType,attemptNumber})).sort((a,b)=>(a.attemptNumber??0)-(b.attemptNumber??0)))
    .toEqual([{status:503,requestType:'retry',attemptNumber:1},{status:200,requestType:'final',attemptNumber:2}]);
  expect(detail!.attempts.every(attempt => attempt.recordKind === 'attempt' && attempt.accessId === row.requestId && attempt.requestId !== row.requestId)).toBe(true);
  for (const attempt of detail!.attempts) expect(attempt.protocolOutcome).toBeUndefined();
  expect(detail!.chain.result).toEqual({ state: 'succeeded', basis: 'http', code: '200' });
  const ids = new Set([row.requestId, ...detail!.attempts.map(attempt => attempt.requestId)]);
  const directory = dirname(fixture.accessDbPath);
  const matchingFileEntries = async () => {
    const files = (await readdir(directory)).filter(name => /^access-\d{4}-\d{2}-\d{2}\.log$/.test(name));
    const contents = await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')));
    return contents.flatMap(content => content.trimEnd().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { requestId: string; status: number }))
      .filter(entry => ids.has(entry.requestId));
  };
  await waitUntil(async () => (await matchingFileEntries()).length >= ids.size, 'retry diagnostics were not written to JSONL', 12000);
  expect((await matchingFileEntries()).map(({ requestId, status }) => ({ requestId, status })).sort((a, b) => a.requestId.localeCompare(b.requestId)))
    .toEqual([row, ...detail!.attempts].map(({ requestId, status }) => ({ requestId, status })).sort((a, b) => a.requestId.localeCompare(b.requestId)));
  const exported = await requestJson(`${management()}/api/logs/export?format=json&path=/plain/retry&requestType=retry`, {}, fixture);
  expect(exported.response.status).toBe(200);
  expect(exported.body).toEqual([expect.objectContaining({ requestId: row.requestId, result: row.result })]);
  const after = await requestJson(`${management()}/api/logs/stats`, {}, fixture);
  expect(after.response.status).toBe(200);
  expect(after.body).toMatchObject({ totalRequests: baseline.totalRequests + 1,
    requestCounts: { succeeded: baseline.requestCounts.succeeded + 1, failed: baseline.requestCounts.failed } });

  const failed = await fetch(`${proxy()}/plain/http-500`);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: { message: 'complete HTTP failure' } });
  const failure = (await waitForHttpRecords('/plain/http-500', false))[0]!;
  expect(failure).toMatchObject({ result: { state: 'failed', basis: 'http' }, status: 500,
    transport: { transportType: 'http', httpStatus: 500, outcome: 'completed' } });
}, 30000);

test('master takeover preserves the live HTTP owner and completes the same running request', async () => {
  const path = '/codex/hold/responses';
  const response = await fetch(`${proxy()}${path}`, { method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ model: 'owner-recovery', input: 'keep owner', stream: true }) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('response.created');
  try {
    let running: LogEntry | undefined;
    await waitUntil(async () => {
      running = (await queryLogs(path))[0];
      return running?.result.state === 'running' && running.protocol === 'responses' && !!running.observationOwnerId;
    }, 'accepted HTTP request was not visible as running', 12000);
    expect(running!.requestId).toBe(running!.accessId);
    const previous = master!;
    const worker = previous.workers.get(running!.observationOwnerId!.split(':')[0]!);
    if (!worker?.identity || !previous.ingress?.identity) throw new Error('request owners were not captured by the process fixture');
    expect(running!.ownerId.split(':')[0]).toBe(previous.ingress.workerInstanceId);
    expect(running!.observationOwnerId!.split(':')[0]).toBe(worker.workerInstanceId);
    expect(await probeProcessIdentity(worker.identity)).toBe('exact');
    expect(await probeProcessIdentity(previous.ingress.identity)).toBe('exact');
    previous.child.kill('SIGKILL');
    await waitUntil(() => previous.child.exitCode !== null || previous.child.signalCode !== null, 'master did not exit after SIGKILL', 10000);
    expect(await probeProcessIdentity(worker.identity)).toBe('exact');
    expect(await probeProcessIdentity(previous.ingress.identity)).toBe('exact');
    await startMaster(previous);
    expect(await probeProcessIdentity(worker.identity)).toBe('exact');
    expect(master!.ingress?.workerInstanceId).toBe(previous.ingress.workerInstanceId);
    expect(await probeProcessIdentity(previous.ingress.identity)).toBe('exact');
    const adopted = await queryLogs(path);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ requestId: running!.requestId, ownerId: running!.ownerId,
      observationOwnerId: running!.observationOwnerId, result: { state: 'running' },
      transport: { transportType: 'http', httpStatus: 200, outcome: 'pending' } });
    finishHeldResponse!();
    let tail = '';
    const decoder = new TextDecoder();
    for (;;) { const part = await reader.read(); if (part.done) break; tail += decoder.decode(part.value, { stream: true }); }
    expect(tail).toContain('response.completed');
    await waitUntil(async () => {
      const rows = await queryLogs(path);
      return rows.length === 1 && rows[0]!.requestId === running!.requestId && rows[0]!.result.state === 'succeeded';
    }, 'adopted request did not complete under its original ID', 12000);
    expect((await queryLogs(path))[0]).toMatchObject({ ownerId: running!.ownerId, observationOwnerId: running!.observationOwnerId,
      transport: { httpStatus: 200, outcome: 'completed' }, result: { state: 'succeeded', basis: 'protocol' } });
  } finally { finishHeldResponse?.(); await reader.cancel().catch(() => undefined); }
}, 60000);

type OwnerExitEvidence = { stage: string; requestId?: string; ownerId?: string; worker?: OwnedWorker;
  beforeKill?: string; afterKill?: string; ingressProbe?: string };

async function ownerExitFailure(error: unknown, evidence: OwnerExitEvidence, targetFixture = fixture, managementUrl = management()): Promise<Error> {
  const snapshot: Record<string, unknown> = { ...evidence, evidenceRoot: targetFixture.root, failureCapturedAt: Date.now(), sampling: 'after_failure',
    crossDatabaseSnapshot: false, fenceTimestamp: 'event_time_not_commit_time' };
  snapshot.logDbReadStartedAt = Date.now();
  try {
    const db = new Database(targetFixture.accessDbPath, { readonly: true });
    try {
      db.exec('PRAGMA busy_timeout=500');
      db.transaction(() => {
      snapshot.request = db.query(`SELECT settled,owner_pending,deadline,
        json_extract(facts,'$.binding') AS binding,
        json_extract(facts,'$.semantic.kind') AS semantic_kind,
        json_extract(facts,'$.semantic.observation') AS observation,
        json_extract(facts,'$.semantic.observationEndedAt') AS observation_ended_at,
        json_extract(facts,'$.semantic.claim') AS claim,
        json_extract(facts,'$.semantic.candidate') AS candidate,
        json_extract(facts,'$.transport') AS transport,
        json_extract(facts,'$.result') AS result
        FROM request_log_facts WHERE request_id=?`).get(evidence.requestId ?? '');
      snapshot.fence = db.query('SELECT owner_id,ended_at,reason FROM request_log_owner_ends WHERE owner_id=?').get(evidence.ownerId ?? '');
      }).deferred();
    } finally { db.close(); }
  } catch (failure) { snapshot.logDbError = String(failure); }
  finally { snapshot.logDbReadEndedAt = Date.now(); }
  snapshot.configDbReadStartedAt = Date.now();
  try {
    const db = new Database(targetFixture.configDbPath, { readonly: true });
    try {
      db.exec('PRAGMA busy_timeout=500');
      db.transaction(() => {
      const id = evidence.worker?.workerInstanceId ?? '';
      snapshot.launch = db.query(`SELECT worker_instance_id,master_generation,worker_slot,registered_at
        FROM configuration_worker_launch_intents WHERE worker_instance_id=?`).get(id);
      snapshot.launchFacts = db.query(`SELECT kind,recorded_at FROM configuration_worker_launch_facts
        WHERE worker_instance_id=? ORDER BY recorded_at DESC LIMIT 16`).all(id);
      snapshot.operation = db.query(`SELECT mutation_id,committed_revision,state,result_status,error_code
        FROM configuration_operations WHERE mutation_id IN
        (SELECT allocation_mutation_id FROM configuration_worker_launch_intents WHERE worker_instance_id=?)`).all(id);
      snapshot.latestRecovery = db.query(`SELECT recovery_id,source_mutation_id,target_revision,state,
        attempt_count,max_attempts,next_retry_at,final_reason_code
        FROM configuration_recoveries ORDER BY recovery_sequence DESC LIMIT 1`).get();
      }).deferred();
    } finally { db.close(); }
  } catch (failure) { snapshot.configDbError = String(failure); }
  finally { snapshot.configDbReadEndedAt = Date.now(); }
  try {
    const response = await fetch(`${managementUrl}/api/config/runtime`, { signal: AbortSignal.timeout(500) });
    snapshot.runtime = { status: response.status, ...runtimeFailureSummary(await response.json()) };
  } catch (failure) { snapshot.runtimeError = String(failure); }
  return new Error(`ownerExit=${JSON.stringify(snapshot)}; ${String(error)}`, { cause: error });
}

test('master recovery fences the exact WebSocket owner that died while the master was offline', async () => {
  const localFixture = await createCodexRouterGatewayFixture();
  const localStartup: GatewayMasterStartupState = { attempted: false, errors: [] };
  const localSockets = new Set<WebSocket>();
  let localLease: PortLease | undefined;
  let localMaster: OwnedMaster | undefined;
  let managementUrl = '';
  let shutdownAttempted = false;
  let stopped = false;
  let released = false;
  let failure: unknown;
  const cleanupErrors: unknown[] = [];
  const path = '/codex/offline-owner-exit/responses';
  const readLogs = () => queryLogs(path, undefined, localFixture, managementUrl);
  const evidence: OwnerExitEvidence & { survivor?: OwnedWorker; survivorBeforeKill?: string; survivorAfterKill?: string } = { stage: 'local serving setup' };
  try {
  localLease = await reservePortBlock();
  managementUrl = `http://127.0.0.1:${localLease.base}`;
  localMaster = await startTrackedGatewayMaster(localStartup, localFixture, localLease);
  await waitForHealth(localMaster, localLease.base, localFixture);
  await seedCodexRouterCatalog(localFixture);
  const initial = await requestJson(`${managementUrl}/api/config`, {}, localFixture);
  expect(initial.response.status).toBe(200);
  const current = initial.body as { revision: number; config: ConfigurationAggregate };
  expect(current.config.plugin_activations).toContainEqual({ plugin_name: 'request-logs' });
  const mutation = randomUUID();
  const publication = await requestJson(`${managementUrl}/api/config`, {
    method: 'PUT', headers: jsonHeaders,
    body: JSON.stringify({ expected_revision: current.revision, mutation_id: mutation, aggregate: {
      ...current.config,
      plugin_activations: [...current.config.plugin_activations,
        ...['models-dev', 'llm-protocol-adapter'].map(plugin_name => ({ plugin_name }))],
      logical_configuration: { routes: [{ id: randomUUID(), position: 1, path: '/codex/',
        websocket: { enabled: true }, path_rewrite: { '^/codex': '' }, plugins: [],
        endpoints: [{ id: randomUUID(), position: 1, target: `http://127.0.0.1:${upstream.port}`,
          weight: 100, priority: 1, is_disabled: false, plugins: [] }] }],
        plugins: [], services: [], logging: { body: { enabled: true, max_size: 65536, retention_days: 1 } } },
    } }),
  }, localFixture);
  expect(publication.response.status, publication.text).toBe(202);
  expect(await waitForPublication(mutation, current.revision + 1, 'converged', localFixture, localMaster, managementUrl))
    .toMatchObject({ serving_complete: true, serving_revision: current.revision + 1 });
  evidence.stage = 'opening';
  const socket = await connect(path, `http://127.0.0.1:${localLease.block.ports[1]}`, localSockets);
  const opening = new Promise<void>(resolve => socket.on('message', raw => {
    if (JSON.parse(String(raw)).type === 'response.created') resolve();
  }));
  socket.send(JSON.stringify({ type: 'response.create', model: 'held-operation', stream_id: 'offline-owner', input: [] }));
  await opening;
  let running: LogEntry | undefined;
  evidence.stage = 'running visibility';
  await waitUntil(async () => {
    running = (await readLogs())[0];
    evidence.requestId = running?.requestId; evidence.ownerId = running?.observationOwnerId;
    return running?.result.state === 'running' && !!running.observationOwnerId && running.ownerId !== running.observationOwnerId;
  }, 'offline-death operation was not visible as running', 12000);
  const previous = localMaster;
  evidence.stage = 'current serving cohort identities';
  const inventory = await requestJson(`${managementUrl}/api/config/runtime`, {}, localFixture);
  expect(inventory.response.status).toBe(200);
  const currentWorkers = (inventory.body as { workers: Array<Parameters<typeof recordOwnedWorkers>[1][number]
    & { publication?: { mutation_id: string } | null }> }).workers;
  expect(currentWorkers).toHaveLength(2);
  expect(currentWorkers.every(item => item.publication?.mutation_id === mutation)).toBe(true);
  expect(currentWorkers.some(item => item.worker_instance_id === running!.observationOwnerId!.split(':')[0])).toBe(true);
  await recordOwnedWorkers(previous, currentWorkers);
  const worker = previous.workers.get(running!.observationOwnerId!.split(':')[0]!);
  const survivorId = currentWorkers.find(item => item.worker_instance_id !== worker?.workerInstanceId)!.worker_instance_id;
  const survivor = previous.workers.get(survivorId);
  evidence.survivor = survivor;
  evidence.worker = worker;
  if (!worker?.identity || !survivor?.identity || !previous.ingress?.identity) throw new Error('request owner identities were not captured');
  evidence.stage = 'master kill';
  evidence.beforeKill = await probeProcessIdentity(worker.identity);
  expect(evidence.beforeKill).toBe('exact');
  previous.child.kill('SIGKILL');
  await waitUntil(() => previous.child.exitCode !== null || previous.child.signalCode !== null, 'master did not exit before worker kill', 10000);
  evidence.stage = 'worker kill while offline';
  evidence.beforeKill = await probeProcessIdentity(worker.identity);
  expect(evidence.beforeKill).toBe('exact');
  process.kill(worker.pid, 'SIGKILL');
  await waitUntil(async () => {
    const proof = await probeProcessIdentity(worker.identity!);
    evidence.afterKill = proof;
    return proof === 'dead' || proof === 'mismatch';
  }, 'offline operation owner did not exit', 10000);
  evidence.ingressProbe = await probeProcessIdentity(previous.ingress.identity);
  expect(evidence.ingressProbe).toBe('exact');
  evidence.stage = 'master restart readiness';
  localMaster = await startTrackedGatewayMaster(localStartup, localFixture, localLease,
    (targetFixture, targetLease, onSpawn) => spawnMaster(targetFixture, targetLease, owned => {
      owned.ingress = previous.ingress;
      for (const [id, held] of previous.workers) owned.workers.set(id, held);
      owned.workerInventoryComplete = previous.workerInventoryComplete;
      onSpawn?.(owned);
    }));
  await waitForManagementHealth(localMaster, localLease.base, localFixture);
  evidence.stage = 'owner fence settlement';
  await waitUntil(async () => (await readLogs())[0]?.result.state === 'unconfirmed', 'recovered exact owner death did not settle the operation', 12000);
  const ended = (await readLogs())[0]!;
  expect(ended).toMatchObject({requestId:running!.requestId,ownerId:running!.ownerId,
    observationOwnerId:running!.observationOwnerId,result:{state:'unconfirmed',reason:'owner_ended'},observation:'lost'});
  expect(typeof ended.observationEndedAt).toBe('number');
  for(const direction of ['input','output'] as const){
    expect(ended[direction].capture.state).not.toBe('pending');
    expect(ended[direction].nativeRef.state).not.toBe('pending');
    expect(ended[direction].contentRef.state).not.toBe('pending');
  }
  const db = new Database(localFixture.accessDbPath, {readonly:true});
  try {
    expect(db.query('SELECT owner_id,reason,ended_at FROM request_log_owner_ends WHERE owner_id=?').get(running!.observationOwnerId))
      .toEqual({owner_id:running!.observationOwnerId,reason:'process_exit',ended_at:ended.observationEndedAt});
  } finally {db.close();}
  evidence.stage = 'late terminal and client close';
  finishHeldOperation!();
  await waitUntil(() => socket.readyState === WebSocket.CLOSED, 'offline worker death did not close its client', 5000);
  expect(await readLogs()).toEqual([ended]);
  expect(storedMainRequestIds(path, localFixture)).toEqual([running!.requestId]);
  evidence.stage = 'management-only unadopted cohort';
  const recovery = await requestJson(`${managementUrl}/api/config/runtime`, {}, localFixture);
  expect(recovery.response.status).toBe(200);
  const recoveryRuntime = recovery.body as { workers: unknown[]; publication: { serving_complete: boolean } };
  expect(recoveryRuntime.workers).toEqual([]);
  expect(recoveryRuntime.publication.serving_complete).toBe(false);
  evidence.stage = 'unadopted survivor kill before publication';
  evidence.survivorBeforeKill = await probeProcessIdentity(survivor.identity);
  expect(evidence.survivorBeforeKill).toBe('exact');
  process.kill(survivor.pid, 'SIGKILL');
  await waitUntil(async () => {
    const proof = await probeProcessIdentity(survivor.identity!);
    evidence.survivorAfterKill = proof;
    return proof === 'dead' || proof === 'mismatch';
  }, 'unadopted survivor did not exit', 10000);
  evidence.stage = 'management-only master normal shutdown';
  shutdownAttempted = true;
  await stopOwnedMaster(localMaster);
  stopped = true;
  } catch (error) {
    localMaster = localStartup.master ?? localMaster;
    failure = await ownerExitFailure(error, evidence, localFixture, managementUrl);
  } finally {
    for (const socket of localSockets) socket.terminate();
    if (localMaster && !shutdownAttempted) {
      shutdownAttempted = true;
      try { await stopOwnedMaster(localMaster); stopped = true; } catch (error) { cleanupErrors.push(error); }
    }
    if (localLease) {
      if (localStartup.attempted && !stopped) quarantinePortBlock(localLease);
      else {
        try { await releasePortBlock(localLease); released = true; }
        catch (error) { quarantinePortBlock(localLease); cleanupErrors.push(error); }
      }
    }
    if (failure === undefined && cleanupErrors.length === 0) {
      try {
        if (!await cleanupGatewayFixture(localFixture, { startupAttempted: localStartup.attempted,
          master: localMaster, shutdownVerified: stopped, portsVerifiedClosed: released })) {
          cleanupErrors.push(new Error('offline fixture cleanup could not verify process ownership'));
        }
      } catch (error) { cleanupErrors.push(error); }
    }
  }
  if (cleanupErrors.length) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...cleanupErrors],
    `offline owner fixture cleanup failed; evidenceRoot=${localFixture.root}`);
  if (failure !== undefined) throw failure;
}, 60000);

test('collection follows the serving revision and historical query and export survive disable and restart', async () => {
  let failed = false;
  let failure: unknown;
  try {
  const historicalPath = await echoHttp('historical');
  let historicalRows = await waitForHttpRecords(historicalPath);
  const historicalId = historicalRows[0]!.requestId;
  await waitUntil(async () => {
    const rows = await queryLogs(historicalPath);
    const row = rows.find(entry => entry.requestId === historicalId);
    if (rows.length !== 1 || !row || row.result.state !== 'succeeded' || row.result.basis !== 'http'
      || row.transport.transportType !== 'http' || row.transport.outcome !== 'completed'
      || !(['input', 'output'] as const).every(direction => row[direction].capture.state === 'available'
        && row[direction].nativeRef.state === 'available' && row[direction].contentRef.state === 'available'
        && row[direction].projection === 'complete')
      || ![row.originalReqHeaderId, row.reqHeaderId, row.respHeaderId].every(ref => typeof ref === 'string' && ref.length > 0)
      || row.transformedPath !== '/body/historical'
      || !row.processingSteps?.some(step => step.step === 'request_finalization'
        && typeof step.duration === 'number' && Number.isFinite(step.duration) && step.duration >= 0)) return false;
    historicalRows = [row];
    return true;
  }, 'historical HTTP content and metadata projections did not complete', 12000);
  const drainPath = '/codex/drain/responses';
  const drainingSocket = await connect(drainPath);
  const drainEvents: Array<{ type: string; response?: { model: string } }> = [];
  drainingSocket.on('message', raw => drainEvents.push(JSON.parse(String(raw))));
  drainingSocket.send(JSON.stringify({ type: 'response.create', model: 'held-operation', input: [] }));
  const heldHttp = await fetch(`${proxy()}/plain/hold`, { signal: AbortSignal.timeout(25000) });
  expect(heldHttp.status).toBe(200);
  const heldReader = heldHttp.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await heldReader.read()).value)).toContain('before');
  let disabledRevision: number;
  let heldHttpId!: string;
  let heldWsId!: string;
  try {
    await waitUntil(async () => {
      const ws = (await queryLogs(drainPath))[0];
      const http = (await queryLogs('/plain/hold'))[0];
      if (ws?.result.state !== 'running' || http?.result.state !== 'running') return false;
      heldHttpId = http.requestId;
      heldWsId = ws.requestId;
      expect(http.requestId).toBe(http.accessId);
      expect(http.transport).toMatchObject({ transportType: 'http', outcome: 'pending', httpStatus: 200 });
      return true;
    }, 'held HTTP and WS requests were not visible as running', 10000);
    disabledRevision = await setCollection('disable', async revision => {
      let lastRuntime: unknown;
      let lastPollError: string | undefined;
      let operationId: string | undefined;
      try {
        await waitUntil(async () => {
          const readStartedAt = Date.now();
          try {
            const result = await requestJson(`${management()}/api/config/runtime`, {}, fixture);
            const body = result.body as { revision?: number; workers?: Array<{ pid?: number; worker_instance_id?: string;
              boot_nonce?: string; slot?: number; revision?: number; content_hash?: string; plugin_catalog_hash?: string }>;
              publication?: { serving_revision?: number; serving_complete?: boolean; operation?: { operation_id?: string } } };
            operationId = body.publication?.operation?.operation_id;
            lastRuntime = { readStartedAt, readEndedAt: Date.now(), status: result.response.status,
              targetRevision: revision, ...runtimeFailureSummary(body), workers: body.workers?.map(worker => {
                const tracked = worker.worker_instance_id ? master?.workers.get(worker.worker_instance_id) : undefined;
                return { pid: worker.pid, worker_instance_id: worker.worker_instance_id, boot_nonce: worker.boot_nonce,
                  slot: worker.slot, revision: worker.revision, content_hash: worker.content_hash,
                  plugin_catalog_hash: worker.plugin_catalog_hash,
                  trackedPidAndInstanceMatch: tracked !== undefined && tracked.pid === worker.pid
                    && tracked.identity?.processInstanceId === worker.worker_instance_id };
              }) };
            return body.publication?.serving_revision === revision;
          } catch (error) { lastPollError = String(error); throw error; }
        }, 'disabled revision did not become active while requests were held', 12000);
      } catch (error) {
        const evidence: Record<string, unknown> = { failureCapturedAt: Date.now(), targetRevision: revision,
          lastRuntime, lastPollError, operationSampling: 'after_failure_not_deadline_snapshot' };
        if (operationId) {
          evidence.operationReadStartedAt = Date.now();
          try {
            const response = await fetch(`${management()}/api/config/operations/${encodeURIComponent(operationId)}`, {
              signal: AbortSignal.timeout(500),
            });
            const state = await response.json() as import('../../packages/core/src/config-storage').ConfigurationOperationState;
            evidence.operation = { status: response.status, mutation_id: state.operation?.mutation_id,
              committed_revision: state.operation?.committed_revision, state: state.operation?.state,
              prepare_started: state.operation?.prepare_started, error_code: state.operation?.error_code,
              workers: state.workers?.map(worker => ({ worker_slot: worker.worker_slot, state: worker.state,
                target_revision: worker.target_revision, applied_revision: worker.applied_revision, attempt_no: worker.attempt_no })) };
          } catch (failure) { evidence.operationReadError = String(failure); }
          finally { evidence.operationReadEndedAt = Date.now(); }
        }
        throw new Error(`cutover=${JSON.stringify(evidence)}; ${String(error)}`, { cause: error });
      }
      expect((await queryLogs('/plain/hold'))[0]).toMatchObject({ requestId: heldHttpId, result: { state: 'running' }, transport: { outcome: 'pending' } });
      expect((await queryLogs(drainPath))[0]).toMatchObject({ requestId: heldWsId, result: { state: 'running' } });
      finishHeldOperation!();
      drainingSocket.send(JSON.stringify({ type: 'response.create', model: 'after-cutover', input: [] }));
      await waitUntil(() => ['held-operation', 'after-cutover'].every(model =>
        drainEvents.some(event => event.type === 'response.completed' && event.response?.model === model)),
      'old connection did not receive its terminal frames after cutover', 3000);
      finishHeldResponse!();
      expect(decoder.decode((await heldReader.read()).value)).toContain('after');
      expect((await heldReader.read()).done).toBe(true);
      await close(drainingSocket);
    });
  } finally {
    if (drainingSocket.readyState === WebSocket.OPEN) drainingSocket.terminate();
    await heldReader.cancel();
  }
  const drainedRows = await queryLogs(drainPath);
  expect(drainedRows).toEqual([
    expect.objectContaining({ requestId: heldWsId!, result: { state: 'succeeded', basis: 'protocol' } }),
  ]);
  expect((await waitForHttpRecords('/plain/hold', false))[0])
    .toMatchObject({ requestId: heldHttpId!, result: { state: 'succeeded', basis: 'http' }, transport: { outcome: 'completed' } });
  const disabledPath = await echoHttp('disabled');
  const codexBefore = await queryLogs('/codex/responses');
  const disabledSse = await fetch(`${proxy()}/codex/responses`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify({ model: 'disabled', input: 'test', stream: true }),
  });
  expect(disabledSse.status).toBe(200);
  expect(await disabledSse.text()).toContain('response.completed');
  await stopOwnedMaster(master!);
  const dailyLog = join(fixture.root, 'logs', `access-${new Date().toISOString().slice(0, 10)}.log`);
  await rename(dailyLog, `${dailyLog}.saved`);
  await mkdir(dailyLog);
  await startMaster();
  const restarted = await snapshot();
  expect(restarted.revision).toBe(disabledRevision);
  expect(restarted.config.plugin_activations).not.toContainEqual({ plugin_name: 'request-logs' });
  const restartedPath = await echoHttp('restarted');
  expect(await queryLogs(historicalPath)).toEqual(historicalRows);
  expect(await loadNative(historicalRows[0]!, 'output')).toBe('日志正文');
  expect(await queryLogs('/codex/responses')).toEqual(codexBefore);
  const exported = await requestJson(`${management()}/api/logs/export?format=csv&path=${historicalPath}`, {}, fixture);
  expect(exported.response.status).toBe(200);
  expect(exported.response.headers.get('content-type')).toContain('text/csv');
  for (const row of historicalRows) expect(exported.text).toContain(row.requestId);

  await setCollection('enable');
  await waitForHttpRecords(await echoHttp('resumed'));
  expect(await queryLogs(disabledPath)).toEqual([]);
  expect(await queryLogs(restartedPath)).toEqual([]);

  const enabled = await snapshot();
  const mutation = randomUUID();
  const aggregate: ConfigurationAggregate = {
    plugin_activations: [...enabled.config.plugin_activations.filter(({ plugin_name }) => plugin_name !== 'request-logs'), { plugin_name: failurePlugin }],
    logical_configuration: { ...enabled.config.logical_configuration, plugins: [
      { id: randomUUID(), position: 1, name: failurePlugin, enabled: true },
    ] },
  };
  const rejected = await fetch(`${management()}/api/config`, {
    method: 'PUT', headers: jsonHeaders, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ expected_revision: enabled.revision, mutation_id: mutation, aggregate }),
  });
  expect(rejected.status).toBe(503);
  expect(await rejected.json()).toEqual({ error: 'control_readiness_failed' });
  const operation = await requestJson(`${management()}/api/config/operations/${mutation}`, {}, fixture);
  expect(operation.response.status, operation.text).toBe(404);
  expect(await snapshot()).toEqual(enabled);
  const runtime = await requestJson(`${management()}/api/config/runtime`, {}, fixture);
  expect(runtime.response.status, runtime.text).toBe(200);
  expect(runtime.body).toMatchObject({ publication: { serving_revision: enabled.revision, serving_complete: true } });
  await waitForHttpRecords(await echoHttp('after-failed-publication'));
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    if (failed) {
      try {
        const current = await snapshot();
        const revision = current.config.plugin_activations.some(({ plugin_name }) => plugin_name === 'request-logs')
          ? current.revision : await setCollection('enable');
        await waitUntil(async () => {
          const runtime = await requestJson(`${management()}/api/config/runtime`, {}, fixture);
          expect(runtime.response.status, runtime.text).toBe(200);
          const publication = (runtime.body as { publication?: { serving_revision?: number; serving_complete?: boolean } }).publication;
          return publication?.serving_revision === revision && publication.serving_complete === true;
        }, 'collection recovery serving revision did not converge', 12000);
      } catch (recoveryError) {
        throw new AggregateError([failure, recoveryError], 'collection test failed and shared collection state could not be restored');
      }
    }
  }
}, 120000);

test('an exact worker exit leaves its nonterminal operation unconfirmed after a late upstream terminal', async () => {
  const evidence: OwnerExitEvidence = { stage: 'opening' };
  try {
  const enabled = await snapshot();
  expect(enabled.config.plugin_activations).toContainEqual({ plugin_name: 'request-logs' });
  await waitUntil(async () => {
    const runtime = await requestJson(`${management()}/api/config/runtime`, {}, fixture);
    expect(runtime.response.status, runtime.text).toBe(200);
    const publication = (runtime.body as { publication?: { serving_revision?: number; serving_complete?: boolean } }).publication;
    return publication?.serving_revision === enabled.revision && publication.serving_complete === true;
  }, 'enabled collection serving revision did not converge before owner exit', 12000);
  const path = '/codex/owner-exit/responses';
  const socket = await connect(path);
  const opening = new Promise<void>(resolve => socket.on('message', raw => {
    if (JSON.parse(String(raw)).type === 'response.created') resolve();
  }));
  socket.send(JSON.stringify({ type: 'response.create', model: 'held-operation', stream_id: 'owner-exit', input: [] }));
  await opening;
  let running: LogEntry | undefined;
  evidence.stage = 'running visibility';
  await waitUntil(async () => {
    running = (await queryLogs(path))[0];
    evidence.requestId = running?.requestId; evidence.ownerId = running?.observationOwnerId;
    return running?.result.state === 'running' && !!running.observationOwnerId;
  }, 'accepted WS operation was not visible as running', 12000);
  expect(running!.ownerId.split(':')[0]).toBe(master!.ingress!.workerInstanceId);
  expect(running!.ownerId).not.toBe(running!.observationOwnerId);
  const inventory = await requestJson(`${management()}/api/config/runtime`, {}, fixture);
  expect(inventory.response.status).toBe(200);
  const executingWorker = (inventory.body as { workers: Array<{ pid: number; worker_instance_id: string; boot_nonce: string }> })
    .workers.find(worker => `${worker.worker_instance_id}:${worker.boot_nonce}` === running!.observationOwnerId);
  if (!executingWorker) throw new Error('exact operation observation owner was not found in the runtime inventory');
  const worker = master!.workers.get(executingWorker.worker_instance_id);
  evidence.worker = worker;
  if (!worker?.identity) throw new Error('operation owner was not captured by the process fixture');
  expect(worker.pid).toBe(executingWorker.pid);
  evidence.stage = 'worker kill';
  evidence.beforeKill = await probeProcessIdentity(worker.identity);
  expect(evidence.beforeKill).toBe('exact');
  process.kill(worker.pid, 'SIGKILL');
  await waitUntil(async () => {
    const identity = await probeProcessIdentity(worker.identity!);
    evidence.afterKill = identity;
    return identity === 'dead' || identity === 'mismatch';
  }, 'exact operation owner did not exit', 10000);
  if (!master!.ingress?.identity) throw new Error('ingress identity was not captured by the process fixture');
  evidence.ingressProbe = await probeProcessIdentity(master!.ingress.identity);
  expect(evidence.ingressProbe).toBe('exact');
  evidence.stage = 'owner fence settlement';
  await waitUntil(async () => (await queryLogs(path))[0]?.result.state === 'unconfirmed', 'owner exit did not settle the request as unconfirmed', 12000);
  const ended = (await queryLogs(path))[0]!;
  expect(ended).toMatchObject({ requestId: running!.requestId, accessId: running!.accessId,
    ownerId: running!.ownerId, observationOwnerId: running!.observationOwnerId,
    result: { state: 'unconfirmed', reason: 'owner_ended' } });
  const db = new Database(fixture.accessDbPath, { readonly: true });
  try {
    expect(db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM request_log_owner_ends WHERE owner_id = ?').get(running!.observationOwnerId!))
      .toEqual({ count: 1 });
  } finally { db.close(); }
  evidence.stage = 'late terminal and client close';
  finishHeldOperation!();
  await waitUntil(() => socket.readyState === WebSocket.CLOSED, 'client connection survived its exact worker exit', 5000);
  expect(await queryLogs(path)).toEqual([ended]);
  } catch (error) { throw await ownerExitFailure(error, evidence); }
}, 30000);
