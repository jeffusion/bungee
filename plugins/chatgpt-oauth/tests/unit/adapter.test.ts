import { ChatgptOauthAdapter, responseBodyFixture } from '../helpers/shared-body-fixture';
import { readFileSync } from 'node:fs';
import { describe, expect, spyOn, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { createPluginHooks, type MutableRequestContext, type RawResponseContext } from '../../../../packages/core/src/hooks';
import { ScopedPluginRegistry, setScopedPluginRegistry } from '../../../../packages/core/src/scoped-plugin-registry';
import { validatePluginOptions } from '../../../../packages/core/src/config-storage/plugin-schema';
import { ValidationContext } from '../../../../packages/core/src/config-storage/validation';
import { parsePluginManifestText } from '../../../../packages/core/src/plugin-manifest-catalog';
import { setBoundControlClientProvider } from '../../../../packages/core/src/config-worker/runtime-dependencies';
import { applyOutboundHeaderProfile, assertCredentialTarget, credentialPolicyFromProvider } from '../../../../packages/core/src/worker/request/credential';
import { setPluginRegistry } from '../../../../packages/core/src/worker/state/plugin-manager';
import { CHAT_COMPLETIONS_PATH, CODEX_COMPATIBILITY_VERSION, CODEX_MODELS_PATH, CODEX_MODELS_USER_AGENT, CODEX_RESPONSES_PATH, CODEX_RESPONSES_USER_AGENT, CODEX_SEARCH_PATH, MODELS_PATH, RESPONSES_PATH, SEARCH_PATH } from '../../server/adapter';
import ChatgptOauthPlugin from '../../server/index';
import { ModelMappingPlugin } from '../../../model-mapping/server';
import { prepareExternalRequest } from '../../../agy-router/server/protocol';

const responseStream = (body: string, status = 200, contentType = 'text/event-stream'): Response =>
  new Response(body, { status, headers: { 'content-type': contentType } });

const responseWithoutContentType = (body: string, status = 200): Response => new Response(body, { status });
const originalFetch = global.fetch;

const completionSse = [
  'data: {"type":"response.created","response":{"id":"r1","created_at":1,"model":"codex"}}\n\n',
  'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
  'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}\n\n',
  'data: [DONE]\n\n',
].join('');

const toolUsageSse = [
  'data: {"type":"response.created","response":{"id":"r3","created_at":1,"model":"codex"}}\n\n',
  'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{\\"q\\":1}"}}\n\n',
  'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{\\"q\\":1}"}],"usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}}}\n\n',
  'data: [DONE]\n\n',
].join('');

const nativeWebSearch = [
  'event: response.created\ndata: {"type":"response.created","response":{"id":"r2","model":"codex"}}\n\n',
  'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"search_1"}}\n\n',
  'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"web_search_call","id":"search_1"}]}}\n\n',
  'data: [DONE]\n\n',
].join('');

function request(path: string, stream: boolean, body: Record<string, unknown> = {}): MutableRequestContext {
  const defaults = path === RESPONSES_PATH || path === CODEX_RESPONSES_PATH
    ? { model: 'codex', stream }
    : { model: 'codex', messages: [{ role: 'user', content: 'hi' }], stream };
  return {
    method: 'POST', originalUrl: new URL(`http://localhost${path}`),
    url: new URL(`https://chatgpt.com${path}`), headers: {},
    body: { ...defaults, ...body },
    clientIP: '127.0.0.1', requestId: crypto.randomUUID(),
  };
}

function modelsRequest(): MutableRequestContext {
  return {
    method: 'GET', originalUrl: new URL(`http://localhost${MODELS_PATH}`),
    url: new URL(`https://chatgpt.com${MODELS_PATH}`), headers: {}, body: undefined,
    clientIP: '127.0.0.1', requestId: crypto.randomUUID(),
  };
}

function rawContext(context: MutableRequestContext, attemptId = 'attempt'): RawResponseContext {
  return {
    method: context.method, originalUrl: context.originalUrl, clientIP: context.clientIP,
    requestId: context.requestId, signal: new AbortController().signal, attemptId, responseOrigin: 'upstream',
  };
}

function completion(status: 'completed' | 'failed' | 'incomplete' | 'cancelled' = 'completed') {
  return Promise.resolve(status === 'completed' ? { status } : { status, code: `upstream_${status}` });
}

describe('ChatGPT OAuth adapter', () => {
  test('AGY accepts a converted Chat attempt but rejects a bare or subsequent path rewrite', async () => {
    const signal = new AbortController().signal;
    const { body, adapter } = prepareExternalRequest({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      { model: 'gpt-6.2-sol', protocol: 'chat_completions', effort: 'high', contextWindow: 131072 }, signal);
    const dispatch = createPluginHooks();
    adapter.register(dispatch);
    const validate = (ctx: MutableRequestContext) => dispatch.onValidateOutbound.promise({
      ...ctx, url: ctx.url.href, model: ctx.body.model, attemptId: ctx.requestId, signal,
    });
    for (const profile of ['codex', 'siwc'] as const) {
      const ctx = request(CHAT_COMPLETIONS_PATH, true, body);
      await validate(ctx);
      const provider = new ChatgptOauthAdapter(() => profile);
      provider.beforeRequest(ctx);
      provider.reconcileOutboundRequest(ctx);
      expect(ctx.body.reasoning.effort).toBe('high');
      expect(ctx.url.pathname).toBe(profile === 'codex' ? CODEX_RESPONSES_PATH : '/v1/responses');
      await validate(ctx);
      await expect(validate({ ...ctx, annotations: undefined })).rejects.toThrow('agy_router_target_protocol_mismatch');
      ctx.url.pathname = '/other/responses';
      await expect(validate(ctx)).rejects.toThrow('agy_router_target_protocol_mismatch');
      provider.endRequest(ctx.requestId);
    }
  });

  test('registered search hooks preserve the opaque request and JSON response across repeated passes', async () => {
    const plugin = new ChatgptOauthPlugin();
    const hooks = createPluginHooks();
    plugin.register(hooks);
    for (const path of [SEARCH_PATH, CODEX_SEARCH_PATH]) {
      const context = request(path, false);
      context.url.search = '?request=search';
      const body = Object.freeze({
        id: 'search-session', model: 'search-model',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the docs' }] }],
        commands: { open: [{ ref_id: 'https://www.keycloak.org/securing-apps/oidc-layers' }], response_length: 'short' },
        settings: { external_web_access: false, allowed_callers: ['direct'] }, max_output_tokens: 10000,
      });
      context.body = body;
      for (let pass = 0; pass < 3; pass++) {
        await hooks.onBeforeRequest.promise(context);
        expect(context.url.pathname).toBe(CODEX_SEARCH_PATH);
        expect(context.url.search).toBe('?request=search');
        expect(context.body).toBe(body);
        expect(plugin.bodyRequirements({ method: 'POST', url: context.url, requestId: context.requestId, stage: 'selected' }))
          .toEqual({ request: 'none' });
      }
      const provider = {
        response: new Response('{ "output": "Keycloak docs", "results": [], "encrypted_output": "opaque" }',
          { headers: { 'content-type': 'application/json' } }),
        completion: completion(),
      };
      const result = await hooks.onRawResponse.promise(provider, { ...rawContext(context), upstreamUrl: context.url.href });
      expect(result).toBe(provider);
      expect(result.response.bodyUsed).toBe(false);
      expect(await result.response.json()).toEqual({ output: 'Keycloak docs', results: [], encrypted_output: 'opaque' });
    }
  });

  test('search adaptation leaves SIWC, unsupported methods and prefixed or similar paths untouched', () => {
    for (const [origin, path, method] of [
      ['https://api.openai.com', SEARCH_PATH, 'POST'],
      ['https://api.openai.com', CODEX_SEARCH_PATH, 'POST'],
      ['https://chatgpt.com', SEARCH_PATH, 'GET'],
      ['https://chatgpt.com', '/codex/alpha/search', 'POST'],
      ['https://chatgpt.com', '/alpha/search/extra', 'POST'],
    ]) {
      const context = { ...request(path!, false), url: new URL(origin! + path!), method: method! };
      const body = context.body;
      const adapter = new ChatgptOauthAdapter();
      adapter.beforeRequest(context);
      adapter.reconcileOutboundRequest(context);
      expect(context.url.href).toBe(origin! + path!);
      expect(context.body).toBe(body);
    }
  });

  test('search credentials allow only Codex POST and use a JSON outbound profile', () => {
    const manifest = parsePluginManifestText(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const policy = credentialPolicyFromProvider(manifest, 'chatgpt-account', 'codex');
    const source = new URL('https://chatgpt.com');
    const target = new URL('https://chatgpt.com' + CODEX_SEARCH_PATH);
    const allowed = assertCredentialTarget(target, source, policy, 'POST');
    const headers = applyOutboundHeaderProfile(new Headers({
      'X-Codex-Turn-Metadata': 'turn-metadata', 'X-Codex-Routing-Hint': 'untrusted',
      'X-OpenAI-Internal-Codex-Responses-Lite': 'true', 'User-Agent': 'caller', Originator: 'caller',
      Authorization: 'Bearer caller', Cookie: 'caller-cookie',
    }), allowed.outboundHeaders!);
    expect(Object.fromEntries(headers)).toEqual({
      accept: 'application/json', 'content-type': 'application/json',
      'user-agent': CODEX_RESPONSES_USER_AGENT, originator: 'codex-tui', 'x-codex-turn-metadata': 'turn-metadata',
    });
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) expect(() => assertCredentialTarget(target, source, policy, method)).toThrow();
    for (const path of [SEARCH_PATH, CODEX_SEARCH_PATH + '/extra']) {
      expect(() => assertCredentialTarget(new URL(source.origin + path), source, policy, 'POST')).toThrow();
    }
    expect(() => assertCredentialTarget(new URL('https://other.example' + CODEX_SEARCH_PATH), source, policy, 'POST')).toThrow();
    expect(() => assertCredentialTarget(new URL('https://api.openai.com' + CODEX_SEARCH_PATH), new URL('https://api.openai.com'),
      credentialPolicyFromProvider(manifest, 'chatgpt-account', 'siwc'), 'POST')).toThrow();
  });

  const frameLimit = 256 * 1024;

  test('streams a single Responses event split across many input chunks', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = request(RESPONSES_PATH, true);
    adapter.beforeRequest(context);
    const payload = 'data: ' + JSON.stringify({ type: 'response.created', response: { id: 'large', metadata: { context: 'x'.repeat(128 * 1024) } } }) + '\n\n' + completionSse;
    const bytes = new TextEncoder().encode(payload);
    let offset = 0;
    const source = new ReadableStream<Uint8Array>({ pull(controller) {
      if (offset === bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.subarray(offset, offset + 16 * 1024));
      offset = Math.min(bytes.length, offset + 16 * 1024);
    } }, { highWaterMark: 0 });
    const response = new Response(source, { headers: { 'content-type': 'text/event-stream' } });
    const raw = rawContext(context);
    const fixture = responseBodyFixture(response, raw, frameLimit);
    try {
      const result = await adapter.rawResponse({ response, completion: completion() }, { ...raw, bodyHandle: fixture.handle });
      const reader = result.response.body!.getReader();
      let sawLargeEvent = false;
      let sawCompleted = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = new TextDecoder().decode(value);
        sawLargeEvent ||= text.length > 128 * 1024;
        sawCompleted ||= text.includes('response.completed');
      }
      expect(sawLargeEvent).toBe(true);
      expect(sawCompleted).toBe(true);
      await expect(result.completion).resolves.toEqual({ status: 'completed' });
    } finally { fixture.source.dispose(); }
  });

  test('does not cap cumulative SSE bytes for streaming or nonstream conversion', async () => {
    const event = new TextEncoder().encode('data: ' + JSON.stringify({ type: 'response.created', response: { metadata: { context: 'x'.repeat(64 * 1024) } } }) + '\n\n');
    for (const streaming of [true, false]) {
      const adapter = new ChatgptOauthAdapter();
      const context = request(RESPONSES_PATH, streaming);
      adapter.beforeRequest(context);
      let emitted = 0;
      const source = new ReadableStream<Uint8Array>({ pull(controller) {
        if (emitted++ < 9) controller.enqueue(event);
        else { controller.enqueue(new TextEncoder().encode(completionSse)); controller.close(); }
      } }, { highWaterMark: 0 });
      const response = new Response(source, { headers: { 'content-type': 'text/event-stream' } });
      const raw = rawContext(context);
      const fixture = responseBodyFixture(response, raw, frameLimit);
      try {
        const result = await adapter.rawResponse({ response, completion: completion() }, { ...raw, bodyHandle: fixture.handle });
        expect(result.response.status).toBe(200);
        const reader = result.response.body!.getReader();
        let receivedBytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          receivedBytes += chunk.value.byteLength;
        }
        expect(event.byteLength * 9).toBeGreaterThan(2 * frameLimit);
        if (streaming) expect(receivedBytes).toBeGreaterThan(2 * frameLimit);
        await expect(result.completion).resolves.toEqual({ status: 'completed' });
      } finally { fixture.source.dispose(); }
    }
  });

  test('rejects a single SSE line over the host frame limit and reports the HTTP-200 stream failure', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = request(RESPONSES_PATH, true);
    adapter.beforeRequest(context);
    const source = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(':'.repeat(frameLimit + 1)));
      controller.close();
    } });
    const response = new Response(source, { headers: { 'content-type': 'text/event-stream' } });
    const raw = rawContext(context);
    const fixture = responseBodyFixture(response, raw, frameLimit);
    try {
      const result = await adapter.rawResponse({ response, completion: completion() }, { ...raw, bodyHandle: fixture.handle });
      expect(result.response.status).toBe(200);
      await expect(result.response.text()).rejects.toMatchObject({ kind: 'body_limit', message: 'Codex response exceeded the host body limit' });
      await expect(result.completion).resolves.toEqual({ status: 'failed', code: 'body_limit' });
    } finally { fixture.source.dispose(); }
  });

  test('manifest declares the ChatGPT endpoint provider and profile injection selects the upstream protocol', async () => {
    const manifest = parsePluginManifestText(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    expect(manifest.engines.bungee).toBe('^6.0.0');
    expect(manifest.configSchema).toEqual([]);
    for (const asset of ['AccountsPage.svelte', 'account-model.js']) {
      expect(Bun.file(new URL(`../../ui/${asset}`, import.meta.url)).size).toBeGreaterThan(0);
    }
    for (const asset of ['index.html', 'accounts.css', 'accounts.js']) expect(await Bun.file(new URL(`../../ui/${asset}`, import.meta.url)).exists()).toBe(false);
    expect(manifest.builtin).toBe(true);
    expect(manifest.uiExtensionMode).toBe('native-static');
    expect(manifest.capabilities).toContain('nativeWidgetsStatic');
    expect(manifest.capabilities).not.toContain('sandboxUiExtension');
    expect(manifest.ui?.components).toContainEqual({ name: 'ChatgptAccountsPage', entry: 'ui/AccountsPage.svelte' });
    expect(manifest.contributes?.navigation).toContainEqual({ label: 'ui.accountsPageTitle', path: '/accounts',
      component: 'ChatgptAccountsPage', layout: 'standalone', target: 'header', icon: 'manage_accounts' });
    expect(manifest.contributes?.nativeSettingsComponent).toBeUndefined();
    expect(manifest.contributes?.settings).toBeUndefined();
    const provider = manifest.contributes?.endpointProviders?.[0];
    expect(provider).toMatchObject({
      id: 'chatgpt-account', managePath: '/accounts', listEndpoints: 'listProviderEndpoints',
    });
    expect(Object.keys(provider?.profiles ?? {}).sort()).toEqual(['codex', 'siwc']);
    expect(provider?.profiles.codex.origin).toBe('https://chatgpt.com');
    expect(provider?.profiles.siwc.origin).toBe('https://api.openai.com');
    expect(provider?.profiles.codex.credentialPolicy.allowedHeaderNames)
      .toEqual(['Authorization', 'Chatgpt-Account-Id']);
    expect(provider?.profiles.siwc.credentialPolicy.allowedHeaderNames)
      .toEqual(['Authorization']);

    const siwcPlugin = new ChatgptOauthPlugin();
    siwcPlugin.init({ endpointProvider: { provider: 'chatgpt-account', profile: 'siwc', ref: 'a' } } as any);
    const siwcHooks = createPluginHooks();
    siwcPlugin.register(siwcHooks);
    const siwcContext = request(RESPONSES_PATH, true, { input: 'hi' });
    siwcContext.url = new URL(`https://api.openai.com${RESPONSES_PATH}`);
    await siwcHooks.onBeforeRequest.promise(siwcContext);
    expect(siwcContext.url.pathname).toBe('/v1/responses');
    expect(siwcContext.headers['user-agent']).toBe('Bungee/5.11.0');

    const codexPlugin = new ChatgptOauthPlugin();
    codexPlugin.init({ endpointProvider: { provider: 'chatgpt-account', profile: 'codex', ref: 'b' } } as any);
    const codexHooks = createPluginHooks();
    codexPlugin.register(codexHooks);
    const codexContext = request(RESPONSES_PATH, true, { input: 'hi' });
    codexContext.url = new URL(`https://chatgpt.com${RESPONSES_PATH}`);
    await codexHooks.onBeforeRequest.promise(codexContext);
    expect(codexContext.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(codexContext.headers['user-agent']).toBe(CODEX_RESPONSES_USER_AGENT);
  });

  test('adapts Chat Completions and native Responses requests independently', () => {
    const adapter = new ChatgptOauthAdapter();
    const chat = request(CHAT_COMPLETIONS_PATH, true, { stream_options: { include_usage: true } });
    adapter.beforeRequest(chat);
    expect(chat.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(chat.body).toMatchObject({ stream: true, store: false, input: [{ role: 'user' }] });
    expect(chat.headers).toMatchObject({
      accept: 'text/event-stream',
      'content-type': 'application/json',
      'user-agent': CODEX_RESPONSES_USER_AGENT,
      originator: 'codex-tui',
    });

    const native = request(RESPONSES_PATH, false, { input: 'hi', tools: [{ type: 'web_search_preview' }] });
    adapter.beforeRequest(native);
    expect(native.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(native.headers).toMatchObject({
      accept: 'text/event-stream',
      'content-type': 'application/json',
      'user-agent': CODEX_RESPONSES_USER_AGENT,
      originator: 'codex-tui',
    });
    expect(native.body).toMatchObject({ stream: true, store: false, input: [{ content: [{ type: 'input_text', text: 'hi' }] }] });
    expect(native.body.instructions).toBe('');
    expect(native.body).toMatchObject({ tools: [{ type: 'web_search' }] });
    expect(native.body).not.toMatchObject({ messages: expect.anything() });

    const codexNative = request(CODEX_RESPONSES_PATH, true, { input: 'hi' });
    adapter.beforeRequest(codexNative);
    expect(codexNative.body).toMatchObject({ input: 'hi' });
  });

  test('Lite header and metadata force serial tool calls across all request entry points', () => {
    const adapter = new ChatgptOauthAdapter();
    const paths = [CHAT_COMPLETIONS_PATH, RESPONSES_PATH, CODEX_RESPONSES_PATH];
    for (const path of paths) {
      for (const [headerName, headerValue] of [
        ['X-OpenAI-Internal-Codex-Responses-Lite', 'TRUE'],
        ['x-openai-internal-codex-responses-lite', ' true '],
      ]) {
        const context = request(path, true, { parallel_tool_calls: true });
        context.headers = { [headerName]: headerValue };
        const originalBody = context.body;
        adapter.beforeRequest(context);
        expect(context.body.parallel_tool_calls).toBe(false);
        expect(context.headers[headerName]).toBe(headerValue);
        if (path === CODEX_RESPONSES_PATH) {
          expect(originalBody.parallel_tool_calls).toBe(true);
        }
      }
    }

    for (const path of paths) {
      const context = request(path, true, {
        parallel_tool_calls: true,
        client_metadata: { ws_request_header_x_openai_internal_codex_responses_lite: ' True ' },
      });
      adapter.beforeRequest(context);
      expect(context.body.parallel_tool_calls).toBe(false);
      expect(context.body.client_metadata.ws_request_header_x_openai_internal_codex_responses_lite).toBe(' True ');
    }

    const metadataFalse = request(RESPONSES_PATH, true, {
      parallel_tool_calls: false,
      client_metadata: { ws_request_header_x_openai_internal_codex_responses_lite: false },
    });
    adapter.beforeRequest(metadataFalse);
    expect(metadataFalse.body.parallel_tool_calls).toBe(true);

    const nonLiteNative = request(CODEX_RESPONSES_PATH, true, { parallel_tool_calls: true });
    const originalNativeBody = nonLiteNative.body;
    adapter.beforeRequest(nonLiteNative);
    expect(nonLiteNative.body).toBe(originalNativeBody);
    expect(nonLiteNative.body.parallel_tool_calls).toBe(true);
    expect(nonLiteNative.headers['x-openai-internal-codex-responses-lite']).toBeUndefined();
  });

  test('Lite reconciliation follows the current later stage-200 hook and retains its header in the profile', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const profile = manifest.contributes.endpointProviders[0].profiles.codex.credentialPolicy.allowedRequests
      .find((item: any) => item.pathname === CODEX_RESPONSES_PATH).outboundHeaders;
    for (const path of [CHAT_COMPLETIONS_PATH, RESPONSES_PATH, CODEX_RESPONSES_PATH]) {
      const hooks = createPluginHooks();
      new ChatgptOauthPlugin().register(hooks);
      hooks.onBeforeRequest.tap({ name: 'later-body-rewriter', stage: 200 }, (context) => {
        if (context.url.pathname === CODEX_RESPONSES_PATH) context.body.parallel_tool_calls = true;
        return context;
      });
      const context = request(path, true, { parallel_tool_calls: true, input: 'lite request' });
      context.headers = { 'X-OpenAI-Internal-Codex-Responses-Lite': ' true ' };

      const outbound = await hooks.onBeforeRequest.promise(context);
      const outboundHeaders = applyOutboundHeaderProfile(new Headers(outbound.headers), profile);
      expect(outbound.body.parallel_tool_calls).toBe(false);
      expect(outboundHeaders.get('x-openai-internal-codex-responses-lite')).toBe('true');
    }
  });

  test('sets a fresh routing hint from the final Responses body for both entry points', () => {
    const adapter = new ChatgptOauthAdapter();
    const chat = request(CHAT_COMPLETIONS_PATH, true, { model: 'chat-model', service_tier: 'priority' });
    chat.headers = { 'X-Codex-Routing-Hint': 'stale=untrusted', 'x-codex-routing-hint': 'also-stale' };
    adapter.beforeRequest(chat);
    expect(chat.body.model).toBe('chat-model');
    expect(chat.body.service_tier).toBe('priority');
    expect(chat.headers['x-codex-routing-hint']).toBe('model=chat-model;tier=priority');
    expect(Object.keys(chat.headers).filter((key) => key.toLowerCase() === 'x-codex-routing-hint')).toEqual(['x-codex-routing-hint']);

    const responses = request(RESPONSES_PATH, false, { model: 'responses-model', service_tier: 'priority' });
    responses.headers = { 'X-Codex-Routing-Hint': 'model=attacker-model' };
    adapter.beforeRequest(responses);
    expect(responses.body.model).toBe('responses-model');
    expect(responses.headers['x-codex-routing-hint']).toBe('model=responses-model;tier=priority');

    const noTier = request(RESPONSES_PATH, false, { model: 'tierless-model', service_tier: 'auto' });
    adapter.beforeRequest(noTier);
    expect(noTier.body.service_tier).toBeUndefined();
    expect(noTier.headers['x-codex-routing-hint']).toBe('model=tierless-model');
  });

  test('removes stale hints when the final model is missing or unsafe', () => {
    for (const model of [undefined, 'bad\r\nInjected: yes', 'bad\u0000model']) {
      const context = request(RESPONSES_PATH, false, { model });
      context.headers = { 'X-Codex-Routing-Hint': 'stale' };
      new ChatgptOauthAdapter().beforeRequest(context);
      expect(Object.keys(context.headers).some((key) => key.toLowerCase() === 'x-codex-routing-hint')).toBe(false);
    }
  });

  test('sanitizes native Codex Responses hints without changing its body, URL, or other headers', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const profile = manifest.contributes.endpointProviders[0].profiles.codex.credentialPolicy.allowedRequests
      .find((item: any) => item.pathname === CODEX_RESPONSES_PATH).outboundHeaders;
    const context = request(CODEX_RESPONSES_PATH, true, {
      model: 'native-model', service_tier: 'auto', input: 'unchanged',
    });
    context.headers = {
      'X-Codex-Routing-Hint': 'model=stale-one',
      'x-codex-routing-hint': 'model=stale-two;tier=priority',
      'X-Trace-Id': 'trace-1',
      Accept: 'application/json',
    };
    const originalUrl = context.url.href;
    const originalBody = context.body;

    expect(new ChatgptOauthAdapter().beforeRequest(context)).toBe(context);
    expect(context.url.href).toBe(originalUrl);
    expect(context.body).toBe(originalBody);
    expect(context.body).toEqual({ model: 'native-model', stream: true, service_tier: 'auto', input: 'unchanged' });
    expect(context.headers['X-Trace-Id']).toBe('trace-1');
    expect(context.headers.Accept).toBe('application/json');
    expect(Object.keys(context.headers).filter((key) => key.toLowerCase() === 'x-codex-routing-hint'))
      .toEqual(['x-codex-routing-hint']);
    expect(context.headers['x-codex-routing-hint']).toBe('model=native-model');

    const finalHeaders = applyOutboundHeaderProfile(new Headers(context.headers), profile);
    expect(finalHeaders.get('user-agent')).toBe(CODEX_RESPONSES_USER_AGENT);
    expect(finalHeaders.get('x-codex-routing-hint')).toBe('model=native-model');

    for (const body of [
      { model: 'bad\r\nInjected: yes', service_tier: 'priority' },
      { model: undefined, service_tier: 'priority' },
    ]) {
      const invalid = request(CODEX_RESPONSES_PATH, true, body);
      invalid.headers = { 'X-Codex-Routing-Hint': 'model=stale;tier=priority' };
      new ChatgptOauthAdapter().beforeRequest(invalid);
      expect(Object.keys(invalid.headers).some((key) => key.toLowerCase() === 'x-codex-routing-hint')).toBe(false);
      expect(applyOutboundHeaderProfile(new Headers(invalid.headers), profile).has('x-codex-routing-hint')).toBe(false);
    }
  });

  test('late routing-hint tap tracks model mapping after the OAuth conversion tap', async () => {
    const hooks = createPluginHooks();
    new ChatgptOauthPlugin().register(hooks);
    new ModelMappingPlugin({ modelMappings: { 'client-model': 'mapped-model' } }).register(hooks);
    const context = request(CHAT_COMPLETIONS_PATH, true, {
      model: 'client-model', service_tier: 'priority',
    });
    context.headers = { 'X-Codex-Routing-Hint': 'model=malicious-client;tier=priority' };

    const result = await hooks.onBeforeRequest.promise(context);

    expect(result.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(result.body.model).toBe('mapped-model');
    expect(result.body.service_tier).toBe('priority');
    expect(result.headers['x-codex-routing-hint']).toBe('model=mapped-model;tier=priority');
    expect(Object.keys(result.headers).filter((key) => key.toLowerCase() === 'x-codex-routing-hint'))
      .toEqual(['x-codex-routing-hint']);

    const native = request(CODEX_RESPONSES_PATH, true, {
      model: 'client-model', service_tier: 'priority', input: 'native-input',
    });
    native.headers = { 'X-Codex-Routing-Hint': 'model=malicious-native;tier=priority' };
    const nativeResult = await hooks.onBeforeRequest.promise(native);
    expect(nativeResult.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(nativeResult.body).toMatchObject({ model: 'mapped-model', service_tier: 'priority', input: 'native-input' });
    expect(nativeResult.headers['x-codex-routing-hint']).toBe('model=mapped-model;tier=priority');
  });

  test('Chat stream and native non-stream keep their client protocol', async () => {
    const adapter = new ChatgptOauthAdapter();
    const chat = request(CHAT_COMPLETIONS_PATH, true);
    adapter.beforeRequest(chat);
    const chatResult = await adapter.rawResponse({ response: responseStream(completionSse), completion: completion() }, rawContext(chat));
    expect(await chatResult.response.text()).toContain('"content":"ok"');

    const native = request(RESPONSES_PATH, false);
    adapter.beforeRequest(native);
    const nativeResult = await adapter.rawResponse({ response: responseStream(nativeWebSearch), completion: completion() }, rawContext(native));
    expect(await nativeResult.response.json()).toMatchObject({ status: 'completed', output: [{ type: 'web_search_call' }] });

    const nativeStream = request(RESPONSES_PATH, true, { input: 'search' });
    adapter.beforeRequest(nativeStream);
    const nativeStreamResult = await adapter.rawResponse({ response: responseStream(nativeWebSearch), completion: completion() }, rawContext(nativeStream));
    const nativeStreamText = await nativeStreamResult.response.text();
    expect(nativeStreamText).toContain('response.output_item.added');
    expect(nativeStreamText).not.toContain('chat.completion');
  });

  test('allows missing Content-Type only for ChatGPT Codex Responses SSE', async () => {
    const nonStream = request(RESPONSES_PATH, false);
    const adapter = new ChatgptOauthAdapter();
    adapter.beforeRequest(nonStream);
    const nonStreamResult = await adapter.rawResponse({
      response: responseWithoutContentType(completionSse), completion: completion(),
    }, rawContext(nonStream));
    expect(nonStreamResult.response.status).toBe(200);
    expect(await nonStreamResult.response.json()).toMatchObject({ status: 'completed' });
    await expect(nonStreamResult.completion).resolves.toMatchObject({ status: 'completed' });

    const stream = request(RESPONSES_PATH, true);
    adapter.beforeRequest(stream);
    const streamResult = await adapter.rawResponse({
      response: responseWithoutContentType(completionSse), completion: completion(),
    }, rawContext(stream));
    expect(streamResult.response.status).toBe(200);
    expect(streamResult.response.headers.get('content-type')).toBe('text/event-stream');
    const streamBody = await streamResult.response.text();
    expect(streamBody).toContain('response.created');
    expect(streamBody).toContain('response.completed');
    expect(streamBody).toContain('[DONE]');
    await expect(streamResult.completion).resolves.toMatchObject({ status: 'completed' });
  });

  test('missing Content-Type still requires valid SSE and does not leak malformed bodies', async () => {
    const invalidBody = 'data: {bad-json}\n\n';
    const adapter = new ChatgptOauthAdapter();

    const nonStream = request(RESPONSES_PATH, false);
    adapter.beforeRequest(nonStream);
    const nonStreamResult = await adapter.rawResponse({
      response: responseWithoutContentType(invalidBody), completion: completion(),
    }, rawContext(nonStream));
    expect(nonStreamResult.response.status).toBe(502);
    expect(await nonStreamResult.response.text()).not.toContain('bad-json');
    await expect(nonStreamResult.completion).resolves.toEqual({ status: 'failed', code: 'invalid_sse' });

    const stream = request(RESPONSES_PATH, true);
    adapter.beforeRequest(stream);
    const streamResult = await adapter.rawResponse({
      response: responseWithoutContentType(invalidBody), completion: completion(),
    }, rawContext(stream));
    await expect(streamResult.response.text()).rejects.toBeDefined();
    await expect(streamResult.completion).resolves.toEqual({ status: 'failed', code: 'invalid_sse' });
  });

  test('rejects explicit non-SSE Content-Type values and drains the upstream body', async () => {
    for (const contentType of ['application/json', 'text/plain', '', 'text/event-streamish']) {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads++;
          controller.enqueue(new TextEncoder().encode('secret-invalid-content-type'));
          controller.close();
        },
      });
      const context = request(RESPONSES_PATH, false);
      const adapter = new ChatgptOauthAdapter();
      adapter.beforeRequest(context);
      const result = await adapter.rawResponse({
        response: new Response(body, { headers: { 'content-type': contentType } }), completion: completion(),
      }, rawContext(context));
      expect(result.response.status).toBe(502);
      expect(await result.response.text()).not.toContain('secret-invalid-content-type');
      await expect(result.completion).resolves.toEqual({ status: 'failed', code: 'invalid_content_type' });
      expect(reads).toBe(1);
    }
  });

  test('Chat non-stream preserves tool calls and usage', async () => {
    const adapter = new ChatgptOauthAdapter();
    const chat = request(CHAT_COMPLETIONS_PATH, false);
    adapter.beforeRequest(chat);
    const context = rawContext(chat);
    const result = await adapter.rawResponse({ response: responseStream(toolUsageSse), completion: completion() }, context);
    expect(context.responseOrigin).toBe('upstream');
    await expect(result.completion).resolves.toEqual({ status: 'completed' });
    expect(await result.response.json()).toMatchObject({
      choices: [{ message: { tool_calls: [{ function: { name: 'lookup' } }] } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });

  test('joins upstream and protocol completion, including incomplete and EOF', async () => {
    const adapter = new ChatgptOauthAdapter();
    const incomplete = request(CHAT_COMPLETIONS_PATH, false);
    adapter.beforeRequest(incomplete);
    const incompleteBody = 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[]}}\n\n';
    const incompleteResult = await adapter.rawResponse({ response: responseStream(incompleteBody), completion: completion() }, rawContext(incomplete));
    await incompleteResult.response.text();
    await expect(incompleteResult.completion).resolves.toMatchObject({ status: 'incomplete' });

    const failed = request(CHAT_COMPLETIONS_PATH, true);
    adapter.beforeRequest(failed);
    const failedResult = await adapter.rawResponse({ response: responseStream('data: {"type":"response.output_text.delta","delta":"x"}\n\n'), completion: completion() }, rawContext(failed));
    await expect(failedResult.response.text()).rejects.toBeDefined();
    await expect(failedResult.completion).resolves.toMatchObject({ status: 'failed' });

    const upstreamFailed = request(CHAT_COMPLETIONS_PATH, false);
    adapter.beforeRequest(upstreamFailed);
    const upstreamFailedResult = await adapter.rawResponse({ response: responseStream(completionSse), completion: completion('failed') }, rawContext(upstreamFailed));
    await upstreamFailedResult.response.text();
    await expect(upstreamFailedResult.completion).resolves.toMatchObject({ status: 'failed' });
  });

  test('non-2xx errors are sanitized, bounded, and retain retry-after/status', async () => {
    for (const headers of [
      { 'content-type': 'application/json', 'retry-after': '7' },
      { 'retry-after': '7' },
    ] as Record<string, string>[]) {
      const adapter = new ChatgptOauthAdapter();
      let consumed = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) { consumed++; controller.enqueue(new TextEncoder().encode('secret-429-marker')); controller.close(); },
      });
      const context = request(CHAT_COMPLETIONS_PATH, false);
      adapter.beforeRequest(context);
      const provider = new Response(body, { status: 429, headers });
      const result = await adapter.rawResponse({ response: provider, completion: completion() }, rawContext(context));
      const text = await result.response.text();
      expect(result.response.status).toBe(429);
      expect(result.response.headers.get('retry-after')).toBe('7');
      expect(text).not.toContain('secret-429-marker');
      expect(text).not.toContain('429');
      expect(consumed).toBe(1);
      await expect(result.completion).resolves.toMatchObject({ status: 'failed' });
    }
  });

  test('models use the managed upstream response and expose only real listed models', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = modelsRequest();
    adapter.beforeRequest(context);
    expect(context.url.toString()).toBe(`https://chatgpt.com${CODEX_MODELS_PATH}?client_version=${encodeURIComponent(CODEX_COMPATIBILITY_VERSION)}`);
    expect(context.method).toBe('GET');
    expect(context.body).toBeUndefined();
    expect(context.headers).toMatchObject({ accept: 'application/json', 'user-agent': CODEX_MODELS_USER_AGENT, originator: 'codex_cli_rs' });
    expect(context.headers['x-codex-routing-hint']).toBeUndefined();

    const provider = new Response(JSON.stringify({ models: [
      { slug: 'visible', visibility: 'list', supported_in_api: true },
      { slug: 'hidden', visibility: 'hide', supported_in_api: true },
      { slug: 'not-api', visibility: 'list', supported_in_api: false },
    ] }), { headers: { 'content-type': 'application/json' } });
    const result = await adapter.rawResponse({ response: provider, completion: completion() }, rawContext(context));
    expect(await result.response.json()).toEqual({
      object: 'list', data: [{ id: 'visible', object: 'model', owned_by: 'openai' }],
    });
  });

  test('models without Content-Type remain invalid', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = modelsRequest();
    adapter.beforeRequest(context);
    const responseContext = rawContext(context);
    const result = await adapter.rawResponse({
      response: responseWithoutContentType(JSON.stringify({ models: [] })), completion: completion(),
    }, responseContext);
    expect(responseContext.responseOrigin).toBe('gateway');
    expect(result.response.status).toBe(502);
    expect(await result.response.text()).not.toContain('models');
    await expect(result.completion).resolves.toEqual({ status: 'failed', code: 'invalid_content_type' });
  });

  test('models preserve upstream ETags and pass bodyless 304 responses through unchanged', async () => {
    const adapter = new ChatgptOauthAdapter();
    const initial = modelsRequest(); adapter.beforeRequest(initial);
    const response = await adapter.rawResponse({response: Response.json({models: []}, {headers: {etag: 'W/"models"'}}), completion: completion()}, rawContext(initial));
    expect(response.response.headers.get('etag')).toBe('W/"models"');
    expect(await response.response.json()).toEqual({object: 'list', data: []});
    const refresh = modelsRequest(); adapter.beforeRequest(refresh);
    const original = {response: new Response(null, {status: 304, headers: {etag: 'W/"models"'}}), completion: completion()};
    const result = await adapter.rawResponse(original, {...rawContext(refresh), bodyHandle: undefined});
    expect(result).toBe(original); expect(result.response.body).toBeNull();
  });

  test('models preserve an official empty result and sanitize malformed responses', async () => {
    const empty = new ChatgptOauthAdapter();
    const emptyContext = modelsRequest();
    empty.beforeRequest(emptyContext);
    const emptyResult = await empty.rawResponse({
      response: new Response(JSON.stringify({ models: [] }), { headers: { 'content-type': 'application/json' } }),
      completion: completion(),
    }, rawContext(emptyContext));
    expect(await emptyResult.response.json()).toEqual({ object: 'list', data: [] });
    await expect(emptyResult.completion).resolves.toMatchObject({ status: 'completed' });

    for (const response of [
      new Response('{bad', { headers: { 'content-type': 'application/json' } }),
      new Response(JSON.stringify({ models: [] }), { headers: { 'content-type': 'text/plain' } }),
    ]) {
      const adapter = new ChatgptOauthAdapter();
      const context = modelsRequest();
      adapter.beforeRequest(context);
      const result = await adapter.rawResponse({ response, completion: completion() }, rawContext(context));
      expect(result.response.status).toBe(502);
      expect(await result.response.text()).not.toContain('bad');
      await expect(result.completion).resolves.toMatchObject({ status: 'failed' });
    }
  });

  test('models use the plugin compatibility version without a UI version field', () => {
    const context = modelsRequest();
    new ChatgptOauthAdapter().beforeRequest(context);
    expect(context.url.searchParams.get('client_version')).toBe(CODEX_COMPATIBILITY_VERSION);
  });

  test('applies the session intersection without inventing a session', () => {
    const explicit = request(RESPONSES_PATH, false, { input: 'hi', prompt_cache_key: 'derived-session' });
    explicit.headers = { 'Session-Id': 'explicit-session', 'User-Agent': 'attacker', Originator: 'attacker' };
    new ChatgptOauthAdapter().beforeRequest(explicit);
    expect(explicit.headers['session-id']).toBe('explicit-session');
    expect(explicit.body.prompt_cache_key).toBe('derived-session');
    expect(explicit.headers['user-agent']).toBe(CODEX_RESPONSES_USER_AGENT);
    expect(explicit.headers.originator).toBe('codex-tui');

    const derived = request(CHAT_COMPLETIONS_PATH, true, { prompt_cache_key: 'chat-session' });
    new ChatgptOauthAdapter().beforeRequest(derived);
    expect(derived.body.prompt_cache_key).toBe('chat-session');
    expect(derived.headers['session-id']).toBe('chat-session');

    const absent = request(RESPONSES_PATH, false, { prompt_cache_key: '\r\ninvalid' });
    new ChatgptOauthAdapter().beforeRequest(absent);
    expect(absent.headers['session-id']).toBeUndefined();
    expect(absent.body.prompt_cache_key).toBe('\r\ninvalid');

    const none = request(RESPONSES_PATH, false);
    new ChatgptOauthAdapter().beforeRequest(none);
    expect(none.headers['session-id']).toBeUndefined();
  });

  test('manifest profile keeps the Responses UA separate from the Models compatibility version', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const requests = manifest.contributes.endpointProviders[0].profiles.codex.credentialPolicy.allowedRequests;
    const models = requests.find((item: any) => item.pathname === CODEX_MODELS_PATH).outboundHeaders;
    const responses = requests.find((item: any) => item.pathname === CODEX_RESPONSES_PATH).outboundHeaders;
    expect(models.passthrough).toEqual(['If-None-Match']);
    expect(responses.passthrough).toEqual([
      'Version', 'X-Codex-Beta-Features', 'X-Codex-Turn-Metadata', 'X-Client-Request-Id',
      'X-Codex-Window-Id', 'Thread-Id', 'Session-Id', 'X-Codex-Routing-Hint',
      'X-OpenAI-Internal-Codex-Responses-Lite',
    ]);
    expect(models.set).toEqual({ Accept: 'application/json', 'User-Agent': CODEX_MODELS_USER_AGENT, Originator: 'codex_cli_rs' });
    expect(responses.set).toEqual({
      Accept: 'text/event-stream', 'Content-Type': 'application/json',
      'User-Agent': CODEX_RESPONSES_USER_AGENT,
      Originator: 'codex-tui',
    });
    expect(models.set['User-Agent']).toContain(`codex_cli_rs/${CODEX_COMPATIBILITY_VERSION}`);
  });

  test('manifest outbound profile preserves the adapter routing hint and overrides its UA', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const responsePolicy = manifest.contributes.endpointProviders[0].profiles.codex.credentialPolicy.allowedRequests
      .find((item: any) => item.pathname === CODEX_RESPONSES_PATH);
    const profile = responsePolicy.outboundHeaders;
    expect(profile.passthrough).toContain('X-Codex-Routing-Hint');

    const context = request(RESPONSES_PATH, false, { model: 'final-model', service_tier: 'priority' });
    context.headers = { 'X-Codex-Routing-Hint': 'model=stale-client-model' };
    const adapted = new ChatgptOauthAdapter().beforeRequest(context);
    const finalHeaders = applyOutboundHeaderProfile(new Headers(adapted.headers), profile);

    expect(finalHeaders.get('user-agent')).toBe(CODEX_RESPONSES_USER_AGENT);
    expect(finalHeaders.get('x-codex-routing-hint')).toBe('model=final-model;tier=priority');
    expect(finalHeaders.get('x-codex-routing-hint')).not.toContain('stale-client-model');
  });

  test('missing Content-Type is not permitted for another origin or by a stale attempt state', async () => {
    const adapter = new ChatgptOauthAdapter();
    const allowed = { ...request(RESPONSES_PATH, false), requestId: 'reused-request' };
    adapter.beforeRequest(allowed);

    const denied = { ...request(RESPONSES_PATH, false), requestId: allowed.requestId };
    denied.url = new URL(`https://other.example${RESPONSES_PATH}`);
    adapter.beforeRequest(denied);
    const result = await adapter.rawResponse({
      response: responseWithoutContentType(completionSse), completion: completion(),
    }, rawContext(denied));
    expect(result.response.status).toBe(502);
    expect(await result.response.text()).not.toContain('response.completed');
    await expect(result.completion).resolves.toEqual({ status: 'failed', code: 'invalid_content_type' });
  });

  test('preserves a validated Responses terminal when its reader is cancelled before EOF', async () => {
    for (const terminal of ['completed', 'incomplete'] as const) {
      const adapter = new ChatgptOauthAdapter();
      const context = request(RESPONSES_PATH, true);
      adapter.beforeRequest(context);
      const source = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: `response.${terminal}`, response: {
          status: terminal, output: [], ...(terminal === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        } })}\n\n`));
      } });
      const result = await adapter.rawResponse({ response: new Response(source, { headers: { 'content-type': 'text/event-stream' } }), completion: completion() }, rawContext(context));
      const reader = result.response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(`response.${terminal}`);
      await reader.cancel('client stops after terminal');
      await expect(result.completion).resolves.toMatchObject({ status: terminal });
    }
  });

  test('native Responses preserves the interrupted frame and reports protocol cancellation', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = request(CODEX_RESPONSES_PATH, true);
    adapter.beforeRequest(context);
    const event = { type: 'response.incomplete', response: { status: 'incomplete', output: [], incomplete_details: { reason: 'interrupted' } } };
    const proofs: Array<Parameters<NonNullable<RawResponseContext['reportUpstreamProtocol']>>[0]> = [];
    const result = await adapter.rawResponse({ response: responseStream(`data: ${JSON.stringify(event)}\n\n`), completion: completion() }, {
      ...rawContext(context), upstreamUrl: context.url.href, reportUpstreamProtocol: proof => proofs.push(proof),
    });
    const wire = await result.response.text();
    expect(JSON.parse(wire.split('\n').find(line => line.startsWith('data: '))!.slice(6))).toEqual(event);
    await expect(result.completion).resolves.toEqual({ status: 'cancelled', code: 'interrupted' });
    expect(proofs).toEqual([{ kind: 'terminal', outcome: 'cancelled', code: 'interrupted' }]);
  });

  test('cancelled body completion wins without waiting for an upstream completion', async () => {
    const adapter = new ChatgptOauthAdapter();
    const context = request(CHAT_COMPLETIONS_PATH, true);
    adapter.beforeRequest(context);
    const upstreamCompletion = new Promise<{ status: 'completed' }>(() => {});
    const source = new ReadableStream<Uint8Array>({});
    const result = await adapter.rawResponse({
      response: new Response(source, { headers: { 'content-type': 'text/event-stream' } }),
      completion: upstreamCompletion,
    }, rawContext(context));
    const reader = result.response.body!.getReader();
    const pendingRead = reader.read();
    await reader.cancel('client_cancelled');
    await pendingRead.catch(() => undefined);
    const completionResult = await Promise.race([
      result.completion,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('completion timeout')), 20)),
    ]);
    expect(completionResult).toEqual({ status: 'cancelled' });
  });

  test('content-type failure drains the original body and returns no sensitive error cause', async () => {
    const adapter = new ChatgptOauthAdapter();
    let cancelled = 0;
    const reading = Promise.withResolvers<void>();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode('secret'));
        } else {
          reading.resolve();
        }
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    const context = request(CHAT_COMPLETIONS_PATH, false);
    adapter.beforeRequest(context);
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const result = await adapter.rawResponse({ response: new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } }), completion: completion() }, rawContext(context));
      let settled = false;
      const pending = result.completion.finally(() => { settled = true; });
      await reading.promise;
      expect(timeout).toHaveBeenCalledWith(1000);
      expect(settled).toBe(false);
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      expect(await result.response.text()).not.toContain('secret');
      await expect(pending).resolves.toMatchObject({ status: 'failed' });
      expect(cancelled).toBe(1);
    } finally {
      timeout.mockRestore();
    }
  });

  test('downstream cancellation aborts a pending reader exactly once', async () => {
    const adapter = new ChatgptOauthAdapter();
    let cancelled = 0;
    const source = new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
    const context = request(CHAT_COMPLETIONS_PATH, true);
    adapter.beforeRequest(context);
    const result = await adapter.rawResponse({ response: new Response(source, { headers: { 'content-type': 'text/event-stream' } }), completion: completion() }, rawContext(context));
    const reader = result.response.body!.getReader();
    const pending = reader.read();
    await reader.cancel('client_cancelled');
    await pending.catch(() => undefined);
    expect(cancelled).toBe(1);
    await expect(result.completion).resolves.toMatchObject({ status: 'cancelled' });
  });

  test('old attempt completion cannot clear a replacement state or adapt twice', async () => {
    const adapter = new ChatgptOauthAdapter();
    const first = request(CHAT_COMPLETIONS_PATH, false);
    const second = { ...request(CHAT_COMPLETIONS_PATH, false), requestId: first.requestId };
    adapter.beforeRequest(first);
    let releaseFirst!: () => void;
    const firstCompletion = new Promise<{ status: 'completed' }>((resolve) => { releaseFirst = () => resolve({ status: 'completed' }); });
    const firstResult = await adapter.rawResponse({ response: responseStream(completionSse), completion: firstCompletion }, rawContext(first, 'old'));
    adapter.beforeRequest(second);
    const secondProvider = responseStream(completionSse);
    const secondResult = await adapter.rawResponse({ response: secondProvider, completion: completion() }, rawContext(second, 'new'));
    expect(await firstResult.response.json()).toMatchObject({ choices: expect.any(Array) });
    expect(await secondResult.response.json()).toMatchObject({ choices: expect.any(Array) });
    expect((await adapter.rawResponse({ response: secondProvider, completion: completion() }, rawContext(second, 'new'))).response).toBe(secondProvider);
    releaseFirst();
  });

  test('real default plugin registration uses raw response contract only', async () => {
    const hooks = createPluginHooks();
    const plugin = new ChatgptOauthPlugin();
    plugin.register(hooks);
    const context = request(CHAT_COMPLETIONS_PATH, true);
    const transformed = await hooks.onBeforeRequest.promise(context);
    expect(transformed.url.pathname).toBe(CODEX_RESPONSES_PATH);
    expect(hooks.onRawResponse.hasCallbacks()).toBe(true);
    expect(hooks.onStreamChunk.hasCallbacks()).toBe(false);
  });

  test('registered finally ends the request conversion frame before reuse',async()=>{
    const hooks=createPluginHooks();new ChatgptOauthPlugin().register(hooks);
    const context=request(CHAT_COMPLETIONS_PATH,false);await hooks.onBeforeRequest.promise(context);
    await hooks.onFinally.promise({...context,success:false,latencyMs:1});
    const response=responseStream(completionSse);
    const result=await hooks.onRawResponse.promise({response,completion:completion()}, {...rawContext(context),upstreamUrl:undefined});
    expect(result.response).toBe(response);expect(await result.response.text()).toContain('response.completed');
  });

});
