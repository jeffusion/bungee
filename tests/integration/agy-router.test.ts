import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  cleanupGatewayFixture, createGatewayFixture, recordOwnedWorkers, releasePortBlock,
  requestJson, reservePortBlock, startTrackedGatewayMaster, stopOwnedMaster, waitForHealth, waitUntil,
  type GatewayMasterStartupState,
} from '../helpers/gateway-runtime';

const nativeId = 'gemini-4-neon-low';
const replacedId = 'gemini-4-neon-high';
const unavailableId = 'gemini-fixture-removed';
const chatId = 'agy-ext-chat-fixture';
const geminiId = 'agy-ext-gemini-fixture';
const googleBearer = 'Bearer fixture-google';
const upstreamBearer = 'Bearer fixture-upstream';
const catalog = {
  models: {
    [nativeId]: {
      displayName: 'Gemini Fixture', model: 'MODEL_PLACEHOLDER_M1200', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE', recommended: true, maxTokens: 131072, maxOutputTokens: 8192,
    },
    [replacedId]: {
      displayName: 'Gemini Fixture High', model: 'MODEL_PLACEHOLDER_M1201', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE', recommended: false, supportsImages: true, supportsThinking: true,
      maxTokens: 1048576, maxOutputTokens: 8192,
    },
  },
  groupedModels: {},
  agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [nativeId] }, { modelIds: [replacedId] }] }],
  defaultAgentModelId: replacedId,
};
const geminiEvent = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Gemini fixture stream' }] }, finishReason: 'STOP' }] };
const eventStream = (events: unknown[], done = false) => new Response(
  events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + (done ? 'data: [DONE]\n\n' : ''),
  { headers: { 'content-type': 'text/event-stream' } },
);

test('agy-router adds and replaces models while preserving unbound Cloud Code traffic and isolating credentials', async () => {
  const nativeCalls: Array<{ path: string; body: string }> = [];
  const externalPaths: string[] = [];
  const native = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || request.headers.get('authorization') !== googleBearer) {
      return new Response('unexpected native authorization', { status: 401 });
    }
    nativeCalls.push({ path, body: await request.text() });
    if (path === '/v1internal:fetchUserInfo') return new Response('opaque fixture');
    if (path === '/v1internal:fetchAvailableModels') return Response.json(catalog, { headers: { etag: '"native-etag"' } });
    if (path === '/v1internal:listExperiments') return Response.json({ flags: [
      { name: 'use-aicode-mendel', boolValue: true }, { name: 'unrelated-experiment', boolValue: true },
    ] });
    if (path === '/v1internal:streamGenerateContent') return eventStream([{ response: geminiEvent }]);
    return new Response('unexpected native path', { status: 404 });
  } });
  const external = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url);
    externalPaths.push(url.pathname);
    if (request.method !== 'POST' || request.headers.get('authorization') !== upstreamBearer ||
        request.headers.has('x-goog-api-key') || request.headers.has('x-goog-visitor-id') || request.headers.has('cookie') ||
        url.searchParams.has('key')) return new Response('unexpected external authorization', { status: 401 });
    const body = await request.json() as Record<string, unknown>;
    if ('project' in body || 'request' in body || 'sessionId' in body || 'labels' in body) {
      return new Response('unexpected Cloud Code metadata', { status: 422 });
    }
    if (url.pathname === '/first/v1/chat/completions') {
      return eventStream([{ error: { message: 'First upstream fixture failure' } }]);
    }
    if (url.pathname === '/v1/chat/completions' &&
        (body.model === 'fixture-chat' || body.model === 'fixture-replacement') && body.stream === true && Array.isArray(body.messages)) {
      return eventStream([
        { choices: [{ index: 0, delta: { content: body.model + ' stream' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ], true);
    }
    if (url.pathname === '/v1beta/models/fixture-gemini:streamGenerateContent' && url.searchParams.get('alt') === 'sse' &&
        Array.isArray(body.contents)) return eventStream([geminiEvent]);
    return new Response('unexpected external request', { status: 422 });
  } });

  const startup: GatewayMasterStartupState = { attempted: false, errors: [] };
  let fixture: Awaited<ReturnType<typeof createGatewayFixture>> | undefined;
  let lease: Awaited<ReturnType<typeof reservePortBlock>> | undefined;
  try {
    fixture = await createGatewayFixture({ prefix: 'agy-router', plugins: ['agy-router', 'llm-protocol-adapter', 'models-dev'] });
    lease = await reservePortBlock();
    const master = await startTrackedGatewayMaster(startup, fixture, lease);
    await waitForHealth(master, lease.base, fixture);
    const management = 'http://127.0.0.1:' + lease.base;
    const proxy = 'http://127.0.0.1:' + lease.block.ports[1];
    const initial = (await requestJson(management + '/api/config', {}, fixture)).body as { revision: number };
    const serviceId = randomUUID();
    const routeId = randomUUID();
    const unavailableRouteId = randomUUID();
    const endpoint = (target: string) => ({ id: randomUUID(), position: 0, target, weight: 100, priority: 1, is_disabled: false, plugins: [] });
    const model = (identity: { alias: string } | { source: string }, label: string, name: string,
      protocol: 'chat_completions' | 'gemini_generate_content') =>
      ({ ...identity, label, model: name, contextWindow: 131072, target: protocol === 'chat_completions'
        ? { type: 'service', id: serviceId, protocol } : { type: 'route', id: routeId, protocol } });
    const externalEndpoint = { ...endpoint(external.url.origin), request: { headers: { add: { authorization: upstreamBearer } } } };
    const mutation = randomUUID();
    const result = await requestJson(management + '/api/config', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_revision: initial.revision, mutation_id: mutation, aggregate: {
        plugin_activations: [{ plugin_name: 'agy-router' }],
        logical_configuration: {
          plugins: [],
          services: [{ id: serviceId, position: 0, name: 'External fixture', plugins: [],
            failover: { enabled: true, retry_on_response: ['External model request failed'] }, endpoints: [
            { ...externalEndpoint, id: randomUUID(), target: external.url.origin + '/first', priority: 1 },
            { ...externalEndpoint, position: 1, priority: 2 },
          ] }],
          routes: [{ id: routeId, position: 0, path: '/gemini-target/', endpoints: [{ ...externalEndpoint, id: randomUUID() }],
            path_rewrite: { '^/gemini-target': '' }, plugins: [],
            rate_limit: { enabled: true, burst: 1, requests_per_second: 0.01, key_expression: '{{ "gemini" + url.search }}' } },
          { id: unavailableRouteId, position: 1, path: '/unavailable/', endpoints: [], plugins: [],
            direct_response: { enabled: true, status: 200 } },
          { id: randomUUID(), position: 2, path: '/', endpoints: [endpoint(native.url.origin)],
            rate_limit: { enabled: true, burst: 100, requests_per_second: 100, key_expression: '{{ headers.authorization }}' },
            plugins: [{ id: randomUUID(), position: 0, name: 'agy-router', enabled: true, options: { models: [
              model({ alias: 'chat-fixture' }, 'Bungee Chat Fixture', 'fixture-chat', 'chat_completions'),
              model({ alias: 'gemini-fixture' }, 'Bungee Gemini Fixture', 'fixture-gemini', 'gemini_generate_content'),
              { ...model({ source: replacedId }, 'Bungee Replacement Fixture', 'fixture-replacement', 'chat_completions'), provider: 'fixture',
                target: { type: 'route', id: routeId, protocol: 'chat_completions' } },
              { ...model({ source: unavailableId }, 'Unavailable Fixture', 'fixture-unavailable', 'chat_completions'),
                target: { type: 'route', id: unavailableRouteId, protocol: 'chat_completions' } },
            ] } }],
          }],
        },
      } }),
    }, fixture);
    expect(result.response.status).toBe(202);
    const readyFixture = fixture;
    await waitUntil(async () => {
      const value = (await requestJson(management + '/api/config/operations/' + mutation, {}, readyFixture)).body as { operation?: { state: string } };
      if (['failed', 'degraded'].includes(value.operation?.state ?? '')) throw new Error(JSON.stringify(value));
      return value.operation?.state === 'converged';
    }, 'AGY configuration did not converge', 30_000);
    const runtime = (await requestJson(management + '/api/config/runtime', {}, fixture)).body as {
      workers: Parameters<typeof recordOwnedWorkers>[1];
    };
    await recordOwnedWorkers(master, runtime.workers);

    const post = (path: string, body: string, extra = {}) => fetch(proxy + path, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: googleBearer, ...extra }, body,
      signal: AbortSignal.timeout(10_000) });
    const directory = await post('/v1internal:fetchAvailableModels', '{"project":"fake-project"}');
    expect(directory.status).toBe(200);
    expect(directory.headers.get('etag')).toBeNull();
    const published = await directory.json() as typeof catalog;
    expect(published).toMatchObject({
      models: { [replacedId]: {
        displayName: 'Bungee Replacement Fixture', model: catalog.models[replacedId].model,
        recommended: false, supportsImages: false, supportsThinking: false, maxTokens: 131072, maxOutputTokens: 131072,
      }, [chatId]: { displayName: 'Bungee Chat Fixture' },
        [geminiId]: { displayName: 'Bungee Gemini Fixture' } },
      defaultAgentModelId: replacedId,
    });
    expect(published.models[nativeId]).toEqual(catalog.models[nativeId]);
    expect(Object.keys(published.models)).toEqual([nativeId, replacedId, chatId, geminiId]);
    expect(published.agentModelSorts).toEqual([
      { displayName: 'Recommended', groups: [{ modelIds: [nativeId, chatId, geminiId] }, { modelIds: [replacedId] }] },
    ]);
    const flags = await post('/v1internal:listExperiments', '{}');
    expect(await flags.json()).toEqual({ flags: [
      { name: 'use-aicode-mendel', boolValue: false }, { name: 'unrelated-experiment', boolValue: true },
    ] });
    const opaque = await post('/v1internal:fetchUserInfo', 'opaque request bytes', { 'content-type': 'application/octet-stream' });
    expect(await opaque.text()).toBe('opaque fixture');
    expect(nativeCalls.at(-1)?.body).toBe('opaque request bytes');

    const input = { project: 'fake-project', request: {
      contents: [{ role: 'user', parts: [{ text: 'Synthetic hello' }] }],
      labels: { client: 'agy' }, sessionId: 'fake-session',
      systemInstruction: { role: 'user', parts: [{ text: 'Return a short answer' }] },
      generationConfig: { thinkingConfig: { includeThoughts: false, thinkingBudget: 0 } },
    } };
    const generationPath = '/v1internal:streamGenerateContent?alt=sse';
    const bytes = JSON.stringify({ ...input, model: nativeId }, null, 2) + '\n';
    const fromGoogle = await post(generationPath, bytes);
    expect(fromGoogle.status).toBe(200);
    expect(await fromGoogle.text()).toBe(await eventStream([{ response: geminiEvent }]).text());
    expect(nativeCalls.at(-1)).toEqual({ path: '/v1internal:streamGenerateContent', body: bytes });
    const extra = { 'x-goog-api-key': 'fixture-inbound-key', 'x-goog-visitor-id': 'fake-visitor', cookie: 'fixture=google' };
    for (const [id, answer] of [[chatId, 'fixture-chat stream'], [geminiId, 'Gemini fixture stream'], [replacedId, 'fixture-replacement stream']]) {
      const response = await post(generationPath + '&key=fixture-inbound-key', JSON.stringify({ ...input, model: id }), extra);
      const sse = await response.text();
      if (!response.ok) throw new Error(`AGY target returned ${response.status}: ${sse}`);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(sse).toContain(answer);
      expect(sse).toContain('"finishReason":"STOP"');
      expect(sse).toContain('data: {"response":');
      expect(sse).not.toContain('[DONE]');
    }
    expect(externalPaths).toEqual([
      '/first/v1/chat/completions', '/v1/chat/completions', '/v1beta/models/fixture-gemini:streamGenerateContent',
      '/v1/chat/completions',
    ]);
    const limited = await post(generationPath + '&key=unrelated', JSON.stringify({ ...input, model: geminiId }), extra);
    expect(limited.status).toBe(429);
    await limited.body?.cancel();
    const unknown = await post(generationPath, JSON.stringify({ ...input, model: 'agy-ext-missing' }));
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toEqual({ error: 'agy_router_unknown_model' });
    const unavailable = await post(generationPath, JSON.stringify({ ...input, model: unavailableId }), extra);
    expect(unavailable.status).toBe(422);
    expect(await unavailable.json()).toEqual({ error: 'dispatch_target_unavailable' });
    expect(nativeCalls).toHaveLength(4);
    expect(externalPaths).toHaveLength(4);
  } finally {
    try {
      if (startup.master) await stopOwnedMaster(startup.master);
      if (lease) await releasePortBlock(lease);
      if (fixture) await cleanupGatewayFixture(fixture, {
        startupAttempted: startup.attempted, master: startup.master, shutdownVerified: true, portsVerifiedClosed: true,
      });
    } finally {
      await Promise.all([native.stop(true), external.stop(true)]);
    }
  }
}, 90_000);
