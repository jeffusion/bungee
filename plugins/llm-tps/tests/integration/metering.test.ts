import { expect, test } from 'bun:test';
import { PluginServiceHost } from '../../../../packages/core/src/plugin-services';
import { createPluginHooks, type AttemptObservationEvent } from '../../../../packages/core/src/hooks';
import type { WebSocketObservationEvent } from '../../../../packages/core/src/gateway/websocket-contracts';
import TokenMeteringPlugin from '../../../token-metering/server';
import LlmTpsPlugin from '../../server';
import { createStorage } from '../helpers/context';

test('HTTP and WebSocket generation from multiple routes reach TPS storage globally without requiring complete accounting usage', async () => {
  const store = createStorage();
  const host = new PluginServiceHost();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const provider = new TokenMeteringPlugin();
  const tps = new LlmTpsPlugin();
  try {
    await provider.init({ config: {}, storage: store.storage, logger, services: host.createContext('token-metering') });
    host.markReady('token-metering');
    await tps.init({ config: {}, storage: store.storage, logger, scope: { type: 'global' },
      services: host.createContext('llm-tps', 'global', { 'token-metering': '^1.0.0' }) });
    host.markReady('llm-tps');
    const hooks = createPluginHooks();
    provider.register(hooks);
    const attempt = (routeId: string, id: string) => {
      const identity = { requestId: id, attemptId: `${id}-attempt`, routeId, upstreamId: `${id}-endpoint`, isActive: () => true };
      const http = (phase: Record<string, unknown>) => hooks.onAttemptObservation.promise({ ...identity, ...phase } as AttemptObservationEvent);
      return { http, async stream(host: string, tokens: number, duration: number) {
        await http({ phase: 'selected' });
        await http({ phase: 'request', upstreamHost: host, url: '/v1/chat/completions', body: { model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'answer' }] } });
        await http({ phase: 'response', status: 200, protocol: 'sse', observedAtMonotonicMs: 100, body: { choices: [{ index: 0, delta: { content: 'answer' } }] } });
        await http({ phase: 'response', status: 200, protocol: 'sse', observedAtMonotonicMs: 100 + duration,
          body: { choices: [{ index: 0, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: tokens } } });
        await http({ phase: 'end', sent: true, outcome: 'completed', observedAtMonotonicMs: 100 + duration });
        await http({ phase: 'request-end' });
      } };
    };
    await attempt('route-a', 'http-request').stream('shared.actual.test:8443', 100, 500);
    await attempt('route-b', 'http-request-b').stream('shared.actual.test:8443', 300, 500);

    const connection = { connectionId: 'ws', routeId: 'route-a', upstreamId: 'ws-endpoint',
      upstreamUrl: 'https://user:secret@ws.actual.test:9443/v1/responses?key=private#fragment', isActive: () => true };
    const ws = (phase: Record<string, unknown>) => hooks.onWebSocketObservation.promise({ ...connection, ...phase } as WebSocketObservationEvent);
    const message = (direction: 'client' | 'upstream', body: unknown, at: number) => ws({ phase: 'message', direction,
      observedAtMonotonicMs: at, message: { kind: 'text', byteLength: 1, json: () => body } });
    await ws({ phase: 'open' });
    for (const [id, usage] of [['official', { output_tokens: 10 }], ['estimated', undefined]] as const) {
      await message('client', { type: 'response.create', model: 'gpt-4o', input: 'question' }, 10);
      await message('upstream', { type: 'response.created', sequence_number: 0, response: { id, object: 'response', status: 'in_progress' } }, 20);
      await message('upstream', { type: 'response.output_item.added', output_index: 0, sequence_number: 1, item: { id: `msg-${id}`, type: 'message', role: 'assistant', content: [] } }, 40);
      await message('upstream', { type: 'response.output_text.delta', item_id: `msg-${id}`, output_index: 0, content_index: 0, sequence_number: 2, delta: 'generated answer' }, 100);
      await message('upstream', { type: 'response.completed', response: { id, object: 'response', status: 'completed', error: null, usage,
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'generated answer' }] }] } }, 600);
    }
    await provider.onDestroy();
    await tps.onDestroy();
    const stats = await store.adapter.queryStats({ range: '1h', asOfMs: Date.now() });
    expect(stats.total).toMatchObject({ sampleCount: 4, estimatedSampleCount: 1, generationDurationMs: 2000 });
    expect(stats.endpoints.find(endpoint => endpoint.upstreamHost === 'shared.actual.test:8443')).toMatchObject({ sampleCount: 2, tps: 400, outputTokens: 400, generationDurationMs: 1000 });
    expect(stats.endpoints.find(endpoint => endpoint.upstreamHost === 'ws.actual.test:9443')).toMatchObject({ sampleCount: 2, estimatedSampleCount: 1, generationDurationMs: 1000 });
    expect(JSON.stringify(stats)).not.toMatch(/secret|private|fragment|http-endpoint|ws-endpoint|http-request/);
    expect(stats.models).toHaveLength(1);
    expect(stats.models[0]).toMatchObject({ model: 'gpt-4o', sampleCount: 4, estimatedSampleCount: 1, generationDurationMs: 2000 });
    expect(stats.routes.map(row => [row.routeId, row.sampleCount, row.generationDurationMs])).toEqual([['route-b', 1, 500], ['route-a', 3, 1500]]);
    expect(await store.storage.get('reporting:incomplete')).toBeNull();
  } finally {
    await provider.onDestroy(); await tps.onDestroy(); store.close();
  }
});

test('Gemini v1internal relay streams produce TPS samples keyed by wrapped model and upstream host', async () => {
  const store = createStorage();
  const host = new PluginServiceHost();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const provider = new TokenMeteringPlugin();
  const tps = new LlmTpsPlugin();
  try {
    await provider.init({ config: {}, storage: store.storage, logger, services: host.createContext('token-metering') });
    host.markReady('token-metering');
    await tps.init({ config: {}, storage: store.storage, logger, scope: { type: 'global' },
      services: host.createContext('llm-tps', 'global', { 'token-metering': '^1.0.0' }) });
    host.markReady('llm-tps');
    const hooks = createPluginHooks();
    provider.register(hooks);
    const identity = { requestId: 'gemini-request', attemptId: 'gemini-attempt', routeId: 'route-gemini', upstreamId: 'gemini-endpoint', isActive: () => true };
    const gemini = (phase: Record<string, unknown>) => hooks.onAttemptObservation.promise({ ...identity, ...phase } as AttemptObservationEvent);
    await gemini({ phase: 'selected' });
    await gemini({ phase: 'request', upstreamHost: 'cloudcode-pa.googleapis.com:443', url: '/agy/v1internal:streamGenerateContent',
      body: { model: 'gemini-4-neon-high', request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } } });
    await gemini({ phase: 'response', status: 200, protocol: 'sse', observedAtMonotonicMs: 100,
      body: { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'thinking', thought: true }] }, finishReason: 'FINISH_REASON_UNSPECIFIED' }] } } });
    await gemini({ phase: 'response', status: 200, protocol: 'sse', observedAtMonotonicMs: 600,
      body: { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 10 } } } });
    await gemini({ phase: 'end', sent: true, outcome: 'completed', observedAtMonotonicMs: 700 });
    await gemini({ phase: 'request-end' });
    await provider.onDestroy();
    await tps.onDestroy();
    const stats = await store.adapter.queryStats({ range: '1h', asOfMs: Date.now() });
    expect(stats.total).toMatchObject({ sampleCount: 1, estimatedSampleCount: 0, generationDurationMs: 500, outputTokens: 50 });
    expect(stats.endpoints).toEqual([expect.objectContaining({ upstreamHost: 'cloudcode-pa.googleapis.com:443', sampleCount: 1, tps: 100 })]);
    expect(stats.models).toEqual([expect.objectContaining({ model: 'gemini-4-neon-high', sampleCount: 1, outputTokens: 50, generationDurationMs: 500 })]);
    expect(stats.routes).toEqual([expect.objectContaining({ routeId: 'route-gemini', sampleCount: 1, outputTokens: 50, generationDurationMs: 500, tps: 100 })]);
  } finally {
    await provider.onDestroy(); await tps.onDestroy(); store.close();
  }
});
