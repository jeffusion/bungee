import { Database } from 'bun:sqlite';
import { initializeTokenStatsTestDatabase } from '../../../../packages/core/tests/helpers/token-stats-database';
import { createPluginStorageCapability } from '../../../../packages/core/src/plugin-storage';
import { SQLiteTokenStatsMetering } from '../../../token-stats/server/storage';
import { describe, expect, test } from 'bun:test';
import TokenMeteringPlugin from '../../server';
import { ResponsesWebSocketMetering } from '../../server/websocket';
import { createPluginHooks, type AttemptObservationEvent } from '../../../../packages/core/src/hooks';
import type { WebSocketObservationEvent } from '../../../../packages/core/src/gateway/websocket-contracts';
import type { PluginStorage } from '../../../../packages/core/src/plugin.types.ts';
import { PluginServiceHost, TOKEN_METERING_SERVICE_ID, type TokenMeteringService, type TokenMeteringResult } from '../../../../packages/core/src/plugin-services';

async function fixture(url = 'https://api.openai.com/v1/responses', onMeteringResult?: (result: TokenMeteringResult, clientModel?: string) => void) {
  const host = new PluginServiceHost();
  const provider = new TokenMeteringPlugin();
  await provider.init({ config: {}, storage: {} as PluginStorage, logger: { debug() {}, info() {}, warn() {}, error() {} }, services: host.createContext('token-metering') });
  host.markReady('token-metering');
  const hooks = createPluginHooks();
  provider.register(hooks);
  const services = host.createContext('stats', 'global', { 'token-metering': '^1.0.0' }); host.markReady('stats');
  const service = services.consume<TokenMeteringService>('token-metering', TOKEN_METERING_SERVICE_ID, 1);
  const results: TokenMeteringResult[] = [];
  if (!onMeteringResult) service.subscribe({ onResult: result => { results.push(result); } });
  const base = { connectionId: 'connection', keyId: 'trusted-key', routeId: 'route', upstreamId: 'upstream', upstreamUrl: url, servingRevision: 3, isActive: () => true, onMeteringResult };
  const send = async (phase: Record<string, unknown>) => { await hooks.onWebSocketObservation.promise({ ...base, ...phase } as WebSocketObservationEvent); await Promise.resolve(); };
  const client = (body: Record<string, unknown>) => send({ phase: 'message', direction: 'client', message: { kind: 'text', byteLength: 1, json: () => body } });
  const upstream = (body: Record<string, unknown>) => send({ phase: 'message', direction: 'upstream', message: { kind: 'text', byteLength: 1, json: () => body } });
  const create = (model = 'gpt-4o', stream_id?: string) => client({ type: 'response.create', model, stream_id, input: 'incremental private input' });
  const response = (id: string, type = 'response.created', usage?: Record<string, unknown>, stream_id?: string, model = 'gpt-4o') => upstream({ type, stream_id, response: { id, object: 'response', output: [], model, usage } });
  const close = () => send({ phase: 'close', code: 1000, reason: '', metrics: { durationMs: 1, clientMessages: 1, upstreamMessages: 1, clientBytes: 1, upstreamBytes: 1 } });
  await send({ phase: 'open' });
  return { provider, service, results, send, client, upstream, create, response, close };
}

describe('Responses WebSocket metering through the shared service', () => {
  test('cancelled Responses settle once without TPS and release the connection for the next turn', async () => {
    const f = await fixture();
    try {
      const timed = (body: Record<string, unknown>, observedAtMonotonicMs: number) => f.send({ phase: 'message', direction: 'upstream',
        observedAtMonotonicMs, message: { kind: 'text', byteLength: 1, json: () => body } });
      await f.create('cancelled');
      await timed({ type: 'response.created', sequence_number: 0, response: { id: 'cancelled-id', object: 'response' } }, 10);
      await timed({ type: 'response.output_item.added', sequence_number: 1, item: { id: 'message-cancelled', type: 'message' } }, 80);
      await timed({ type: 'response.output_text.delta', sequence_number: 2, item_id: 'message-cancelled', delta: 'partial' }, 100);
      await f.upstream({ type: 'response.cancelled', response: { object: 'response', output: [] } });
      expect(f.results).toHaveLength(0);
      await f.response('cancelled-id', 'response.cancelled', { input_tokens: 1, output_tokens: 1 });
      await f.response('cancelled-id', 'response.completed', { input_tokens: 1, output_tokens: 1 });
      expect(f.results).toHaveLength(1);
      expect(f.results[0]).toMatchObject({ model: 'cancelled', outcome: 'aborted' });
      expect(f.results[0]?.generationDurationMs).toBeUndefined();
      expect(f.provider.activeAttempts).toBe(0);

      await f.create('next');
      await timed({ type: 'response.created', sequence_number: 0, response: { id: 'next-id', object: 'response' } }, 200);
      await timed({ type: 'response.output_text.delta', response_id: 'cancelled-id', delta: 'replay' }, 220);
      await timed({ type: 'response.output_text.delta', sequence_number: 2, item_id: 'message-cancelled', delta: 'partial' }, 230);
      await timed({ type: 'response.output_item.added', sequence_number: 1, item: { id: 'tool-next', type: 'custom_tool_call' } }, 240);
      await timed({ type: 'response.custom_tool_call_input.delta', sequence_number: 2, item_id: 'tool-next', delta: '{"ok":true}' }, 300);
      await timed({ type: 'response.completed', response: { id: 'next-id', object: 'response', output: [], usage: { input_tokens: 1, output_tokens: 4 } } }, 500);
      expect(f.results).toHaveLength(2);
      expect(f.results[1]).toMatchObject({ model: 'next', generationDurationMs: 200, generationOutput: { tokens: 4, source: 'official' } });
    } finally { await f.close(); await f.provider.onDestroy(); }
  });

  test('admission preserves the request model over upstream echoes and falls back to response model when omitted', async () => {
    const settlements: Array<{ result: TokenMeteringResult; clientModel?: string }> = [];
    const f = await fixture(undefined, (result, clientModel) => settlements.push({ result, clientModel }));
    await f.create('client-alias');
    await f.response('accounted', 'response.created', undefined, undefined, 'custom_openai/client-alias');
    for (let i = 0; i < 2; i++) {
      await f.response('accounted', 'response.completed', { input_tokens: 10, output_tokens: 5 }, undefined, 'custom_openai/client-alias');
    }
    await f.client({ type: 'response.create', previous_response_id: 'accounted', input: 'follow-up' });
    await f.response('follow-up', 'response.created', undefined, undefined, 'fallback-model');
    await f.response('follow-up', 'response.completed', { input_tokens: 4, output_tokens: 2 }, undefined, 'fallback-model');
    await f.create('unbound');
    await f.close();
    expect(settlements).toEqual([
      {
        clientModel: 'client-alias',
        result: expect.objectContaining({ model: 'client-alias', inputTokens: 10, outputTokens: 5, complete: true }),
      },
      {
        clientModel: undefined,
        result: expect.objectContaining({ model: 'fallback-model', inputTokens: 4, outputTokens: 2, complete: true }),
      },
    ]);
    await f.provider.onDestroy();
  });

  test.each([
    'https://api.openai.com/v1/responses',
    'https://chatgpt.com/backend-api/codex/responses',
    'https://llm.example.com/responses',
    'https://relay.example.com/custom/ws',
  ])('multiple turns have logical UUIDs and preserve official identity on %s', async url => {
    const f = await fixture(url);
    for (const id of ['first', 'second']) {
      await f.create(); await f.response(id);
      await f.response(id, 'response.completed', { input_tokens: 12, output_tokens: 3 });
    }
    await f.close();
    expect(f.results).toHaveLength(2);
    expect(new Set(f.results.map(result => result.requestId)).size).toBe(2);
    for (const result of f.results) {
      expect(result.requestId).toMatch(/^[\da-f-]{36}$/); expect(result.attemptId).toMatch(/^[\da-f-]{36}$/);
      expect(result).toMatchObject({ keyId: 'trusted-key', upstreamHost: new URL(url).host, pricingProvider: url, provider: 'openai', inputTokens: 12, outputTokens: 3, complete: true, observationIncomplete: false });
    }
    await f.provider.onDestroy();
  });

  test('interleaved stream IDs and the default FIFO bind model to the right logical request', async () => {
    const f = await fixture();
    await f.create('model-a', 'a'); await f.create('model-b', 'b');
    await f.upstream({ type: 'response.created', stream_id: 'b', response: { id: 'b', object: 'response', output: [] } });
    await f.upstream({ type: 'response.created', stream_id: 'a', response: { id: 'a', object: 'response', output: [] } });
    await f.upstream({ type: 'response.completed', response: { id: 'b', object: 'response', output: [], usage: { input_tokens: 2, output_tokens: 20 } } });
    await f.upstream({ type: 'response.completed', response: { id: 'a', object: 'response', output: [], usage: { input_tokens: 1, output_tokens: 10 } } });
    await f.create('fifo-first'); await f.create('fifo-second');
    for (const id of ['c', 'd']) {
      await f.upstream({ type: 'response.created', response: { id, object: 'response', output: [] } });
      await f.upstream({ type: 'response.completed', response: { id, object: 'response', output: [], usage: { input_tokens: 0, output_tokens: 0 } } });
    }
    expect(f.results.map(result => [result.model, result.inputTokens])).toEqual([['model-b', 2], ['model-a', 1], ['fifo-first', 0], ['fifo-second', 0]]);
    await f.provider.onDestroy();
  });

  test('duplicate terminals and disconnect never settle a completed response twice; server successors are independent', async () => {
    const f = await fixture(); await f.create(); await f.response('initial');
    for (let i = 0; i < 2; i++) await f.response('initial', 'response.completed', { input_tokens: 10, output_tokens: 2 });
    await f.response('successor'); await f.response('successor', 'response.completed', { input_tokens: 12, output_tokens: 4 });
    await f.close();
    expect(f.results).toHaveLength(2); expect(f.results.map(result => result.inputTokens)).toEqual([10, 12]);
    expect(f.results[0]!.requestId).not.toBe(f.results[1]!.requestId);
    await f.provider.onDestroy();
  });

  test('missing usage and output deltas do not invent complete context or zero counts', async () => {
    const f = await fixture(); await f.create(); await f.response('missing');
    await f.upstream({ type: 'response.output_text.delta', response_id: 'missing', delta: 'generated answer' });
    await f.response('missing', 'response.completed');
    expect(f.results[0]).toMatchObject({ inputTokens: undefined, outputTokens: undefined, inputSource: 'none', outputSource: 'none', complete: false, observationIncomplete: true });
    await f.provider.onDestroy();
  });

  test('partial official usage preserves only the observed side; positive zero and cache subsets are not added twice', async () => {
    const f = await fixture(); await f.create(); await f.response('partial');
    await f.response('partial', 'response.completed', { input_tokens: 8, input_tokens_details: { cached_tokens: 5 } });
    await f.create(); await f.response('zero');
    await f.response('zero', 'response.in_progress', { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } });
    await f.response('zero', 'response.completed', { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } });
    expect(f.results[0]).toMatchObject({ inputTokens: 8, outputTokens: undefined, cacheReadTokens: 5, inputSource: 'official', outputSource: 'none', complete: false });
    expect(f.results[1]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, complete: true });
    await f.provider.onDestroy();
  });

  test('intermediate usage does not prove complete final totals when the terminal usage is missing', async () => {
    const f = await fixture(); await f.create();
    await f.response('intermediate', 'response.in_progress', { input_tokens: 5, output_tokens: 1 });
    await f.response('intermediate', 'response.completed');
    expect(f.results[0]).toMatchObject({ inputTokens: 5, outputTokens: 1, observationIncomplete: true, complete: false, outcome: 'failed' });
    await f.provider.onDestroy();
  });

  test.each(['response.failed', 'response.incomplete'])('%s retains official counts but never becomes a completed settlement', async type => {
    const f = await fixture(); await f.create(); await f.response('failed');
    await f.response('failed', type, { input_tokens: 7, output_tokens: 1 });
    expect(f.results[0]).toMatchObject({ inputTokens: 7, outputTokens: 1, outcome: 'failed', complete: false });
    await f.close(); expect(f.results).toHaveLength(1); await f.provider.onDestroy();
  });

  test('disconnect settles pending creates and active unfinished responses as unknown, exactly once', async () => {
    const f = await fixture(); await f.create(); await f.response('active'); await f.create();
    await f.close(); await f.close();
    expect(f.results).toHaveLength(2);
    for (const result of f.results) expect(result).toMatchObject({ outcome: 'aborted', complete: false, observationIncomplete: true, inputTokens: undefined, outputTokens: undefined });
    expect(f.provider.activeAttempts).toBe(0); await f.provider.onDestroy();
  });

  test('observer incomplete ends admitted responses and prevents later false complete settlements', async () => {
    const f = await fixture(); await f.create(); await f.response('lost');
    await f.send({ phase: 'incomplete', reason: 'observer-timeout' });
    await f.response('lost', 'response.completed', { input_tokens: 100, output_tokens: 20 });
    await f.close();
    expect(f.results).toHaveLength(1); expect(f.results[0]).toMatchObject({ complete: false, observationIncomplete: true, inputTokens: undefined, outputTokens: undefined });
    await f.provider.onDestroy();
  });

  test('binary, unknown JSON and fake terminal envelopes do not create LLM records', async () => {
    const f = await fixture();
    await f.client({ type: 'business.action', input: 'ordinary' });
    await f.upstream({ type: 'response.completed', response: { id: 'fake', usage: { input_tokens: 99, output_tokens: 99 } } });
    await f.upstream({ type: 'response.output_text.delta', response_id: 'unknown', delta: 'ordinary' });
    await f.send({ phase: 'message', direction: 'upstream', message: { kind: 'binary', byteLength: 4, json: () => { throw new Error('binary must not parse'); } } });
    await f.close(); expect(f.results).toHaveLength(0); expect(f.provider.parsedResponses).toBe(0); await f.provider.onDestroy();
  });

  test('failed and slow report subscribers are isolated from healthy statistics', async () => {
    const f = await fixture(); let failures = 0; let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.service.subscribe({ onResult: () => gate });
    f.service.subscribe({ required: true, onResult: () => { throw new Error('subscriber failed'); }, onFailure: () => { failures++; } });
    await f.create(); await f.response('healthy', 'response.completed', { input_tokens: 1, output_tokens: 2 });
    expect(f.results).toHaveLength(1); expect(failures).toBe(1);
    release(); await f.close(); await f.provider.onDestroy();
  });

  test('pending capacity settles unfinished observations and disables the overflowing connection', async () => {
    const f = await fixture();
    for (let i = 0; i < 65; i++) await f.create();
    expect(f.results).toHaveLength(64);
    expect(f.results.every(result => result.observationIncomplete && !result.complete)).toBe(true);
    await f.create(); await f.response('late', 'response.completed', { input_tokens: 1, output_tokens: 1 });
    await f.close(); expect(f.results).toHaveLength(64); expect(f.provider.activeAttempts).toBe(0); await f.provider.onDestroy();
  });

  test('changed trusted metadata discards state instead of writing a different identity', async () => {
    const f = await fixture(); await f.create();
    await f.send({ phase: 'incomplete', reason: 'observer-error', keyId: 'other-key' });
    await f.close(); expect(f.results).toHaveLength(0); expect(f.provider.activeAttempts).toBe(0); await f.provider.onDestroy();
  });

  test('old terminal replay cannot consume a new pending create after recent cache rotation',async()=>{
    const f=await fixture();
    for(let i=0;i<257;i++)await f.response(`old-${i}`,'response.completed',{input_tokens:1,output_tokens:1});
    await f.create('pending-new');
    await f.response('old-0','response.completed',{input_tokens:1,output_tokens:1});
    await f.close();
    expect(new Set(f.results.map(result=>result.attemptId)).size).toBe(258);
    expect(f.results.filter(result=>result.outcome==='aborted')).toHaveLength(1);
    expect(f.results.at(-1)).toMatchObject({model:'pending-new',observationIncomplete:true});
    const db=new Database(':memory:');
    initializeTokenStatsTestDatabase(db);
    const storage=createPluginStorageCapability(db,'ws-replay-stats');
    try {
      const stats=new SQLiteTokenStatsMetering(storage.storage.observation!);
      for(const result of f.results)await stats.recordAttempt({attempt_id:result.attemptId,request_id:result.requestId,finished_at_ms:result.finishedAtMs,
        route_id:result.routeId,upstream_id:result.upstreamId,provider:result.provider,outcome:result.outcome,model:result.model ?? 'unknown',
        input_tokens:result.inputTokens ?? null,output_tokens:result.outputTokens ?? null,input_source:result.inputSource==='official'?'usage':'unknown',output_source:result.outputSource==='official'?'usage':'unknown',
        cache_read_tokens:result.cacheReadTokens ?? null,cache_write_tokens:result.cacheWriteTokens ?? null,cost_usd:null,observation_incomplete:result.observationIncomplete});
      expect(await storage.storage.observation!.withDatabase(database=>database.query('SELECT COUNT(*) AS count FROM token_stats_attempts').get())).toEqual({count:258});
      expect(await storage.storage.observation!.withDatabase(database=>database.query("SELECT COUNT(*) AS count FROM token_stats_attempts WHERE outcome='aborted' AND input_tokens IS NULL AND output_tokens IS NULL").get())).toEqual({count:1});
    } finally {storage.revoke();db.close();}
    await f.provider.onDestroy();
  });

  test('bounded recent terminal IDs rotate without disabling long-lived connection metering', async () => {
    const f = await fixture();
    for (let i = 0; i < 255; i++) await f.response(`finished-${i}`, 'response.completed', { input_tokens: 1, output_tokens: 1 });
    await f.create(); await f.response('unfinished');
    await f.response('last', 'response.completed', { input_tokens: 1, output_tokens: 1 });
    expect(f.results).toHaveLength(256);
    await f.response('next', 'response.completed', { input_tokens: 2, output_tokens: 2 });
    expect(f.results).toHaveLength(257);
    const first=f.results[0]!;
    await f.response('finished-0', 'response.completed', { input_tokens: 1, output_tokens: 1 });
    expect(f.results.at(-1)!.attemptId).toBe(first.attemptId);
    expect(f.results.at(-1)!.requestId).toBe(first.requestId);
    await f.close(); expect(f.results).toHaveLength(259);
    expect(f.results.at(-1)).toMatchObject({ complete:false,observationIncomplete:true });
    expect(f.provider.activeAttempts).toBe(0); await f.provider.onDestroy();
  });

  test('non-responses messages skip json parsing, idle connections evict via LRU, and active overflow warns', async () => {
    let jsonCalls = 0;
    const capacities: number[] = [];
    const emitted: AttemptObservationEvent[] = [];
    const helper = new ResponsesWebSocketMetering({
      hasDemand: () => true,
      prepareRequest() {},
      discardRequest() {},
      onCapacityReached: capacity => { capacities.push(capacity); },
      emit: async event => { emitted.push(event); },
    });
    const base = (connectionId: string) => ({
      connectionId, routeId: '/codex/', upstreamId: 'up', upstreamUrl: 'https://llm.example.com/responses', isActive: () => true,
    });
    // Non-responses text frame rejected by fast precheck never invokes json().
    await helper.observe({ ...base('noise'), phase: 'open' });
    await helper.observe({ ...base('noise'), phase: 'message', direction: 'client', message: {
      kind: 'text', byteLength: 12, mayContainJsonString: () => false, json: () => { jsonCalls++; return { type: 'ping' }; },
    } });
    expect(jsonCalls).toBe(0);
    // Completing >1024 sequential connections evicts idle entries instead of silently dropping new ones.
    for (let i = 0; i < 1030; i++) {
      const id = `idle-${i}`;
      await helper.observe({ ...base(id), phase: 'message', direction: 'client', message: {
        kind: 'text', byteLength: 1, json: () => ({ type: 'response.create', model: 'gpt-6.3-astra', input: 'hi' }),
      } });
      await helper.observe({ ...base(id), phase: 'message', direction: 'upstream', message: {
        kind: 'text', byteLength: 1, json: () => ({ type: 'response.created', response: { id: `r-${i}`, object: 'response', output: [], model: 'gpt-6.3-astra' } }),
      } });
      await helper.observe({ ...base(id), phase: 'message', direction: 'upstream', message: {
        kind: 'text', byteLength: 1, json: () => ({ type: 'response.completed', response: { id: `r-${i}`, object: 'response', output: [], model: 'gpt-6.3-astra', usage: { input_tokens: 1, output_tokens: 1 } } }),
      } });
    }
    expect(capacities).toEqual([]);
    expect(emitted.filter(event => event.phase === 'end')).toHaveLength(1030);
    // When all 1024 connections have active turns, overflow reports capacity instead of staying silent.
    for (let i = 0; i < 1025; i++) {
      await helper.observe({ ...base(`active-${i}`), phase: 'message', direction: 'client', message: {
        kind: 'text', byteLength: 1, json: () => ({ type: 'response.create', model: 'gpt-6.3-astra', input: 'hi' }),
      } });
    }
    expect(capacities).toEqual([1024]);
    helper.dispose();
  });
});

test('helper checks the delivery lease after await and never retains request input', async () => {
  let active = true; const emitted: AttemptObservationEvent[] = []; const discarded: string[] = [];
  const helper = new ResponsesWebSocketMetering({ hasDemand: () => true, prepareRequest() {}, discardRequest: requestId => { discarded.push(requestId); }, emit: async event => { emitted.push(event); if (event.phase === 'request') active = false; } });
  const base = { connectionId: 'lease', routeId: 'route', upstreamId: 'upstream', upstreamUrl: 'https://api.openai.com/v1/responses', isActive: () => active };
  await helper.observe({ ...base, phase: 'open' });
  await helper.observe({ ...base, phase: 'message', direction: 'client', message: { kind: 'text', byteLength: 1, json: () => ({ type: 'response.create', model: 'gpt-4o', input: 'do not keep this input' }) } });
  expect(emitted.map(event => event.phase)).toEqual(['selected', 'request']);
  const request = emitted.find(event => event.phase === 'request');
  expect(request?.phase === 'request' && request.body).toEqual({ model: 'gpt-4o', stream: true });
  expect(request?.phase === 'request' && request.upstreamHost).toBe('api.openai.com');
  expect(discarded).toHaveLength(1); helper.dispose();
});

test('interleaved WS responses keep independent original timing even with overlapping intervals',async()=>{
  const f=await fixture();
  const timed=(body:Record<string,unknown>,observedAtMonotonicMs:number)=>f.send({phase:'message',direction:'upstream',observedAtMonotonicMs,message:{kind:'text',byteLength:1,json:()=>body}});
  await timed({type:'response.output_text.delta',delta:'orphan'},1);
  await f.create('a','a');await f.create('b','b');
  await timed({type:'response.created',stream_id:'a',response:{id:'a',object:'response',output:[]}},10);
  await timed({type:'response.output_text.delta',delta:'pending ambiguity'},11);
  await timed({type:'response.output_text.delta',stream_id:'b',delta:'pending only'},12);
  await timed({type:'response.created',stream_id:'b',response:{id:'b',object:'response',output:[]}},13);
  const ambiguous = { type: 'response.output_text.delta', item_id: 'ambiguous-item', delta: 'ambiguous' };
  await timed(ambiguous,20);
  await timed({type:'response.output_item.added',stream_id:'a',item:{id:'a-item',type:'message'}},25);
  await timed({type:'response.output_item.added',stream_id:'b',item:{id:'b-item',type:'function_call'}},26);
  await timed({type:'response.output_text.delta',stream_id:'a',response_id:'b',delta:'conflict'},30);
  await timed({type:'response.output_text.delta',stream_id:'a',response_id:null,delta:'invalid ID'},40);
  await timed({type:'response.output_text.delta',stream_id:'missing',delta:'unknown stream'},50);
  await timed({type:'response.function_call_arguments.delta',stream_id:'b',item_id:'b-item',delta:'{'},100);
  await timed({type:'response.completed',response:{id:'b',object:'response',output:[],usage:{input_tokens:1,output_tokens:2}}},300);
  await timed({type:'response.output_item.added',item:{id:'ambiguous-item',type:'message'}},310);
  await timed(ambiguous,320);
  await timed({type:'response.output_text.delta',response_id:'a',stream_id:'a',item_id:'ambiguous-item',delta:'explicit ownership'},350);
  await timed({type:'response.completed',response:{id:'a',object:'response',output:[],usage:{input_tokens:1,output_tokens:3}}},500);
  expect(f.results.map(result=>[result.model,result.generationDurationMs])).toEqual([['b',200],['a',150]]);
  await f.create();await timed({type:'response.completed',response:{id:'snapshot',object:'response',output:[{type:'message',content:[{type:'output_text',text:'only final'}]}],usage:{input_tokens:1,output_tokens:2}}},600);
  expect(f.results.at(-1)?.generationDurationMs).toBeUndefined();
  await f.close();await f.provider.onDestroy();
});

test.each([
  [{ output_tokens: 10 }, 'official', 10],
  [undefined, 'estimated', undefined],
] as const)('complete WS generation is independent of missing input or output usage %#', async (usage, source, tokens) => {
  const f = await fixture();
  const timed = (body: Record<string, unknown>, observedAtMonotonicMs: number) => f.send({ phase: 'message', direction: 'upstream',
    observedAtMonotonicMs, message: { kind: 'text', byteLength: 1, json: () => body } });
  try {
    await f.create(); await f.response('measured');
    await timed({ type: 'response.output_text.delta', response_id: 'measured', delta: 'generated answer' }, 100);
    await timed({ type: 'response.completed', response: { id: 'measured', object: 'response', status: 'completed', error: null,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'generated answer' }] }], usage } }, 600);
    expect(f.results).toHaveLength(1);
    const result = f.results[0]!;
    expect(result).toMatchObject({ outcome: 'failed', observationIncomplete: true, inputTokens: undefined,
      complete: false, generationDurationMs: 500, generationOutput: { source } });
    if (tokens !== undefined) expect(result.generationOutput?.tokens).toBe(tokens);
    else {
      expect(result.generationOutput!.tokens).toBeGreaterThan(0);
      expect(result.outputTokens).toBeUndefined();
      expect(result.outputSource).toBe('none');
    }
  } finally { await f.close(); await f.provider.onDestroy(); }
});

test('intermediate WS official usage is not mistaken for final generation output', async () => {
  const f = await fixture();
  const timed = (body: Record<string, unknown>, observedAtMonotonicMs: number) => f.send({ phase: 'message', direction: 'upstream',
    observedAtMonotonicMs, message: { kind: 'text', byteLength: 1, json: () => body } });
  try {
    await f.create(); await f.response('intermediate-measurement');
    await timed({ type: 'response.output_text.delta', response_id: 'intermediate-measurement', delta: 'a complete generated answer with several tokens' }, 100);
    await f.response('intermediate-measurement', 'response.in_progress', { input_tokens: 5, output_tokens: 1 });
    await timed({ type: 'response.completed', response: { id: 'intermediate-measurement', object: 'response', error: null,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'a complete generated answer with several tokens' }] }] } }, 600);
    expect(f.results[0]).toMatchObject({ outcome: 'failed', observationIncomplete: true, outputTokens: 1,
      outputSource: 'official', generationDurationMs: 500, generationOutput: { source: 'estimated' } });
    expect(f.results[0]!.generationOutput!.tokens).toBeGreaterThan(1);
  } finally { await f.close(); await f.provider.onDestroy(); }
});
