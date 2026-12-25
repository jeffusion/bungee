import { initializeTokenStatsTestDatabase } from '../../../../packages/core/tests/helpers/token-stats-database';
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SQLitePluginStorage } from '../../../../packages/core/src/plugin-storage';
import type { ControlHostContext } from '../../../../packages/core/src/plugin-control/contracts';
import { PluginServiceHost } from '../../../../packages/core/src/plugin-services';
import { withTokenStatsMetering } from '../../server/storage';
import { TokenStatsPricing, calculateTokenStatsCost } from '../../server/pricing';
import { createControl } from '../../server/control';
import { PRICE_MODEL_MAPPINGS_KEY, PRICING_PROVIDERS_KEY, parsePriceModelMappings, parsePricingProviders, type CustomPriceModelMapping, type PricingProvider } from '../../server/model-mappings';
import { MODELS_DEV_CATALOG_SERVICE_ID } from '../../../models-dev/contract';
import { rawCatalogService } from '../helpers/catalog-service';

const catalog = {
  deepseek: { id: 'deepseek', name: 'DeepSeek', models: {
    'deepseek-v4-flash': { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', cost: { input: 1, output: 2, cache_read: 0.1 } },
    'missing-price': { id: 'missing-price', cost: { input: 1 } },
  } },
  zai: { id: 'zai', name: 'Z.AI', models: {
    'glm-5.3-flash': { id: 'glm-5.3-flash', name: 'GLM', cost: { input: 3, output: 4 } },
  } },
  zhipuai: { id: 'zhipuai', name: '智谱', models: {
    'glm-5.3-flash': { id: 'glm-5.3-flash', name: 'GLM', cost: { input: 5, output: 6 } },
  } },
  openrouter: { id: 'openrouter', name: 'OpenRouter', models: {
    'deepseek/deepseek-v4-flash': { id: 'deepseek/deepseek-v4-flash', name: 'Flash', cost: { input: 7, output: 8 } },
  } },
};
const service = rawCatalogService(catalog);
const mappings = [{ kind: 'catalog' as const, source: 'deepseek-ai/deepseek-v4-flash', provider: 'deepseek', model: 'deepseek-v4-flash' },
  { kind: 'catalog' as const, source: 'GLM-5.3-flash', provider: 'zhipuai', model: 'glm-5.3-flash' }];
const usage = { inputTokens: 1_000_000, outputTokens: 100_000 };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture(withCatalog = true) {
  const db = new Database(':memory:');
  initializeTokenStatsTestDatabase(db);
  const storage = withTokenStatsMetering(new SQLitePluginStorage(db, 'token-stats'));
  const host = new PluginServiceHost();
  const provider = host.createContext('models-dev');
  provider.publish(MODELS_DEV_CATALOG_SERVICE_ID, 1, rawCatalogService(catalog));
  host.markReady('models-dev');
  const controlHost: ControlHostContext = {
    storage, signal: new AbortController().signal, secretStore: {} as ControlHostContext['secretStore'],
    ...(withCatalog ? { services: host.createContext('token-stats', 'global', { 'models-dev': '^1.0.0' }) } : {}),
  };
  const control = createControl(controlHost);
  cleanups.push(() => db.close(), () => control.dispose());
  const invoke = (handler: string, method = 'GET', body?: unknown, query = '') => control.api.find(api => api.handler === handler)!.invoke({
    ...controlHost, requestSignal: new AbortController().signal,
    request: new Request(`http://localhost/pricing${query}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
  });
  return { db, storage, invoke, control };
}

test('exact aliases choose explicit provider prices, ignore host hints and never alter the input model', () => {
  const input = { model: mappings[0]!.source, provider: 'openai', ...usage, cacheReadTokens: 100_000 };
  expect(calculateTokenStatsCost(service, input)).toBeNull();
  expect(calculateTokenStatsCost(service, input, mappings)).toBeCloseTo(1.11, 10);
  expect(input.model).toBe('deepseek-ai/deepseek-v4-flash');
  expect(calculateTokenStatsCost(service, { model: 'GLM-5.3-flash', ...usage }, mappings)).toBeCloseTo(5.6, 10);
  // Without the alias the same id resolves ambiguously across providers -> unknown.
  expect(calculateTokenStatsCost(service, { model: 'glm-5.3-flash', ...usage })).toBeNull();
  expect(calculateTokenStatsCost(service, { model: 'GLM-5.3-FLASH', ...usage }, mappings)).toBeNull();
  expect(calculateTokenStatsCost(service, { model: 'deepseek:deepseek-v4-flash', ...usage })).toBeCloseTo(1.2, 10);
  expect(calculateTokenStatsCost(service, { model: 'deepseek-v4-flash', ...usage })).toBeCloseTo(1.2, 10);
  expect(calculateTokenStatsCost(service, { model: 'openrouter:deepseek/deepseek-v4-flash', ...usage })).toBeCloseTo(7.8, 10);
  expect(calculateTokenStatsCost(service, { model: 'deepseek/deepseek-v4-flash', ...usage })).toBeCloseTo(1.2, 10);
  const override = [{ kind: 'catalog' as const, source: 'deepseek-v4-flash', provider: 'zai', model: 'glm-5.3-flash' }];
  expect(calculateTokenStatsCost(service, { model: 'deepseek-v4-flash', ...usage }, override)).toBeCloseTo(3.4, 10);
  expect(calculateTokenStatsCost(service, { model: 'deepseek-v4-flash', ...usage }, [{ ...override[0]!, model: 'deleted' }])).toBeNull();
  expect(calculateTokenStatsCost(service, { model: 'deepseek-ai/deepseek-v4-flash', inputTokens: 10 }, mappings)).toBeNull();
});

test('mapping validation is bounded, exact, duplicate-safe and rejects malformed fields', () => {
  expect(parsePriceModelMappings(mappings)).toEqual(mappings);
  expect(parsePriceModelMappings([])).toEqual([]);
  for (const pricingProvider of ['custom:corp', 'catalog:deepseek']) {
    expect(parsePriceModelMappings([{ ...mappings[0], pricingProvider }])).toEqual([{ ...mappings[0], pricingProvider }]);
  }
  for (const pricingProvider of ['corp', 'other:corp', 'custom:', 'catalog:', 'custom:Corp']) {
    expect(() => parsePriceModelMappings([{ ...mappings[0], pricingProvider }])).toThrow('invalid_input');
  }
  for (const value of [null, {}, [null], [{}], [mappings[0], mappings[0]],
    [{ ...mappings[0], source: ' alias' }], [{ ...mappings[0], source: 'alias\n' }],
    [{ ...mappings[0], model: '' }], [{ ...mappings[0], provider: 3 }], [{ ...mappings[0], extra: true }],
    [{ ...mappings[0], source: 'x'.repeat(257) }], Array.from({ length: 501 }, (_, i) => ({ ...mappings[0], source: `a${i}` }))]) {
    expect(() => parsePriceModelMappings(value)).toThrow('invalid_input');
  }
  expect(parsePriceModelMappings([{ ...mappings[0]!, source: '__proto__' }])).toHaveLength(1);
  expect(calculateTokenStatsCost(service, { model: '__proto__', ...usage })).toBeNull();
  expect(calculateTokenStatsCost(service, { model: 'constructor:toString', ...usage })).toBeNull();
});

test('catalog service keeps every provider, including no-price models and slash IDs', () => {
  expect(service.status().providerCount).toBe(4);
  expect(service.status().modelCount).toBe(5);
  // A provider without any usable price still resolves to an explicit unknown.
  expect(service.resolveModel({ model: 'missing-price', pricingProvider: 'deepseek' })).toBeNull();
  expect(service.resolveModel({ model: 'deepseek/deepseek-v4-flash', pricingProvider: 'openrouter' })?.input).toBe(7);
  expect(service.modelOptions({ provider: 'deepseek' }).total).toBe(2);
});

test('control APIs validate mapping targets against the models-dev catalog', async () => {
  const f = fixture();
  const modelsResponse = await f.invoke('getPricingModels');
  expect(modelsResponse.status).toBe(200);
  const { models } = await modelsResponse.json();
  expect(models).toHaveLength(5);
  expect(models).toContainEqual({ provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash',
    price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: null, tiered: false, contextTiers: [] } });
  expect(models.find((item: { model: string }) => item.model === 'missing-price').price).toBeNull();
  for (const query of ['?pricedOnly=yes', '?pricedOnly=true&pricedOnly=false']) {
    const response = await f.invoke('getPricingModels', 'GET', undefined, query);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_input' });
  }
  const filtered = await f.invoke('getPricingModels', 'GET', undefined, '?provider=&pricedOnly=true');
  expect(filtered.status).toBe(200);
  const priced = await filtered.json();
  expect(priced.total).toBe(4);
  expect(priced.models.every((item: { price: unknown }) => item.price !== null)).toBe(true);
  expect(await (await f.invoke('getPricingMappings')).json()).toEqual({ mappings: [] });
  expect((await f.invoke('configurePricingMappings', 'PUT', mappings)).status).toBe(200);
  expect(await f.storage.get<typeof mappings>(PRICE_MODEL_MAPPINGS_KEY)).toEqual(mappings);
  for (const value of [[{ ...mappings[0], model: 'missing-price' }], [{ ...mappings[0], provider: 'unknown' }], [mappings[0], mappings[0]], [{}]]) {
    expect((await f.invoke('configurePricingMappings', 'PUT', value)).status).toBe(400);
    expect(await f.storage.get<typeof mappings>(PRICE_MODEL_MAPPINGS_KEY)).toEqual(mappings);
  }
  expect((await f.invoke('configurePricingMappings', 'PUT', [])).status).toBe(200);
  expect(await f.storage.get<typeof mappings>(PRICE_MODEL_MAPPINGS_KEY)).toEqual([]);
});

test('one pricing reader sees alias edits and removal without a catalog refresh; settlement is pinned', async () => {
  const pricing = new TokenStatsPricing(service);
  const recorded: number[] = [];
  const mappingsLoad = async () => mappings;
  pricing.setMappings(await mappingsLoad());
  expect(pricing.estimate({ model: mappings[0]!.source, ...usage })).toBeCloseTo(1.2, 10);
  expect(pricing.estimate({ model: mappings[0]!.source, provider: 'openai', ...usage })).toBeCloseTo(1.2, 10);
  pricing.setMappings([{ ...mappings[0]!, provider: 'zai', model: 'glm-5.3-flash' }]);
  expect(pricing.estimate({ model: mappings[0]!.source, ...usage })).toBeCloseTo(3.4, 10);
  pricing.setMappings([]);
  expect(pricing.estimate({ model: mappings[0]!.source, ...usage })).toBeNull();
  // A mapping read/parse failure must stay unknown, not fall back to another price.
  pricing.setMappings(undefined);
  expect(pricing.estimate({ model: 'deepseek-v4-flash', ...usage })).toBeNull();
  pricing.setMappings([]);
  expect(pricing.estimate({ model: 'deepseek-v4-flash', ...usage })).toBeCloseTo(1.2, 10);
  expect(recorded).toEqual([]);
});

test('raw malformed SQLite JSON and query errors are not treated as absent aliases', async () => {
  const f = fixture();
  await f.storage.set('pricing:model-mappings:v1', [{ source: 'legacy', provider: 'deepseek', model: 'deepseek-v4-flash' }]);
  const isolated = await f.invoke('getPricingMappings');
  expect(isolated.status).toBe(200);
  expect(await isolated.json()).toEqual({ mappings: [] });
  await f.storage.set(PRICE_MODEL_MAPPINGS_KEY, [{ kind: 'catalog', source: 'deepseek-v4-flash', provider: 'zai', model: 'glm-5.3-flash' }]);
  f.db.query('UPDATE plugin_storage SET value = ? WHERE plugin_name = ? AND key = ?').run('{broken', 'token-stats', PRICE_MODEL_MAPPINGS_KEY);
  expect((await f.invoke('getPricingMappings')).status).toBe(500);
  expect(f.db.query<{ value: string }, [string]>('SELECT value FROM plugin_storage WHERE key = ?').get(PRICE_MODEL_MAPPINGS_KEY)!.value).toBe('{broken');
  f.db.run('ALTER TABLE plugin_storage RENAME TO unavailable_storage');
  expect((await f.invoke('getPricingMappings')).status).toBe(500);
  f.db.run('ALTER TABLE unavailable_storage RENAME TO plugin_storage');
  await f.storage.set(PRICE_MODEL_MAPPINGS_KEY, mappings);
  expect(await (await f.invoke('getPricingMappings')).json()).toMatchObject({ mappings: [
    { ...mappings[0], resolved: { input: 1, output: 2 } }, { ...mappings[1], resolved: { input: 5, output: 6 } },
  ] });
});

test('edits and deletions validate only changed targets', async () => {
  const f = fixture();
  await f.storage.set(PRICE_MODEL_MAPPINGS_KEY, mappings);
  const mixed = [mappings[0]!, { ...mappings[1]!, provider: 'zai' }];
  expect((await f.invoke('configurePricingMappings', 'PUT', mixed)).status).toBe(200);
  expect((await f.invoke('configurePricingMappings', 'PUT', [mappings[0]!])).status).toBe(200);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...mappings[0]!, source: 'new-alias' }])).status).toBe(200);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...mappings[0]!, source: 'bad-alias', model: 'missing-price' }])).status).toBe(400);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...mappings[0]!, source: 'bad-provider', provider: 'unknown' }])).status).toBe(400);
  expect(await f.storage.get<typeof mappings>(PRICE_MODEL_MAPPINGS_KEY)).toEqual([{ ...mappings[0]!, source: 'new-alias' }]);
});


const custom: CustomPriceModelMapping = {
  kind: 'custom', source: 'deepseek-v4-flash', input: 2, output: 0, cacheRead: 0, cacheWrite: null,
};

test('custom price validation distinguishes missing rates and explicit zero', () => {
  expect(parsePriceModelMappings([{ source: 'alias', kind: 'custom', input: -0, output: 0 }])).toEqual([
    { source: 'alias', kind: 'custom', input: 0, output: 0, cacheRead: null, cacheWrite: null },
  ]);
  for (const invalid of [{ ...custom, kind: undefined }, { ...custom, input: -1 }, { ...custom, input: NaN },
    { ...custom, cacheWrite: 1_000_001 }, { ...custom, output: null }, { ...custom, model: 'other' }]) {
    expect(() => parsePriceModelMappings([invalid])).toThrow('invalid_input');
  }
});

test('custom rates override catalog estimation and price usage without a catalog', () => {
  const input = { ...usage, model: custom.source, cacheReadTokens: 250_000, cacheWriteTokens: 250_000 };
  expect(calculateTokenStatsCost(service, input, [custom])).toBe(1.5);
  expect(calculateTokenStatsCost(null, input, [custom])).toBe(1.5);
  expect(calculateTokenStatsCost(null, { ...input, model: custom.source.toUpperCase() }, [custom])).toBeNull();
});

test('global custom rules save without a catalog and preserve unchanged catalog rules', async () => {
  const f = fixture(false);
  const scoped = { ...custom, pricingProvider: 'catalog:deepseek' };
  await f.storage.set(PRICE_MODEL_MAPPINGS_KEY, [...mappings, scoped]);
  const payload = [...mappings, scoped, custom];
  const saved = await f.invoke('configurePricingMappings', 'PUT', payload);
  expect(saved.status).toBe(200);
  const view = await saved.json();
  expect(view).toMatchObject({ mappings: [{ ...mappings[0], resolved: null }, { ...mappings[1], resolved: null },
    { ...scoped, resolved: { input: 2 } }, { ...custom, resolved: { input: 2, output: 0, cacheRead: 0, cacheWrite: null } }] });
  expect(await (await f.invoke('getPricingMappings')).json()).toEqual(view);
  expect(await f.storage.get(PRICE_MODEL_MAPPINGS_KEY)).toEqual(payload);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...mappings[0], source: 'new' }])).status).toBe(503);
  expect((await f.invoke('configurePricingMappings', 'PUT', [...payload, { ...scoped, source: 'new' }])).status).toBe(503);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...scoped, input: 3 }])).status).toBe(503);
  expect(await f.storage.get(PRICE_MODEL_MAPPINGS_KEY)).toEqual(payload);
});

test('reports estimate missing costs from custom rules without catalog or history writes', async () => {
  const f = fixture(false);
  await f.storage.set(PRICE_MODEL_MAPPINGS_KEY, [custom]);
  await f.storage.metering!.recordAttempt({
    attempt_id: 'attempt', request_id: 'request', finished_at_ms: Date.now() - 1_000, route_id: 'route', upstream_id: 'upstream',
    provider: 'openai', outcome: 'completed', model: custom.source, input_tokens: 1_000_000, output_tokens: 100_000,
    input_source: 'usage', output_source: 'usage', cache_read_tokens: 250_000, cache_write_tokens: null,
    cost_usd: null, observation_incomplete: false,
  });
  const response = await f.invoke('getStats', 'GET', undefined, '?range=1h');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ estimatedCostUsd: 1.5 });
  expect(f.db.query('SELECT cost_usd FROM token_stats_attempts').get()).toEqual({ cost_usd: null });
});

test('custom pricing providers reject conflicts, cascade delete rules, isolate stats and support provider grouping', async () => {
  const f = fixture(true);
  const providers: PricingProvider[] = [
    { id: 'corp', name: '公司内部', match: { services: ['svc-corp'], hosts: ['LLM.CORP.INTERNAL:8443'] } },
  ];
  expect(parsePricingProviders(providers)).toEqual([
    { id: 'corp', name: '公司内部', match: { services: ['svc-corp'], hosts: ['llm.corp.internal:8443'] } },
  ]);
  expect(() => parsePricingProviders([
    providers[0]!,
    { id: 'other', name: 'Other', match: { services: ['svc-corp'] } },
  ])).toThrow('invalid_input');
  expect(() => parsePricingProviders([
    { id: 'bad', name: 'Bad', match: { hosts: ['https://llm.corp.internal/v1'] } },
  ])).toThrow('invalid_input');

  const putProviders = await f.invoke('configurePricingProviders', 'PUT', providers);
  expect(putProviders.status).toBe(200);
  expect((await putProviders.json()).providers[0].match.hosts).toEqual(['llm.corp.internal:8443']);

  const rules = [
    { source: 'deepseek-v4-flash', pricingProvider: 'custom:corp', kind: 'custom', input: 10, output: 20, cacheRead: null, cacheWrite: null },
    { ...custom, pricingProvider: 'catalog:deepseek', input: 4 },
    { source: 'deepseek-v4-flash', kind: 'custom', input: 1, output: 2, cacheRead: null, cacheWrite: null },
  ];
  expect((await f.invoke('configurePricingMappings', 'PUT', rules)).status).toBe(200);
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ source: 'x', pricingProvider: 'custom:missing', kind: 'custom', input: 1, output: 1, cacheRead: null, cacheWrite: null }])).status).toBe(400);

  expect((await f.invoke('configurePricingMappings', 'PUT', [...rules, { ...custom, pricingProvider: 'catalog:unknown' }])).status).toBe(400);

  const now = Date.now() - 1_000;
  await f.storage.metering!.recordAttempt({
    attempt_id: 'a-corp', request_id: 'r-corp', finished_at_ms: now, route_id: 'route', upstream_id: 'up-1',
    provider: 'openai', pricing_provider: 'custom:corp', outcome: 'completed', model: 'deepseek-v4-flash',
    input_tokens: 1_000_000, output_tokens: 0, input_source: 'usage', output_source: 'usage',
    cache_read_tokens: null, cache_write_tokens: null, key_id: 'key-alpha', cost_usd: null, observation_incomplete: false,
  });
  await f.storage.metering!.recordAttempt({
    attempt_id: 'a-corp-unpriced', request_id: 'r-corp-2', finished_at_ms: now, route_id: 'route', upstream_id: 'up-1',
    provider: 'openai', pricing_provider: 'custom:corp', outcome: 'completed', model: 'glm-5.3-flash',
    input_tokens: 1_000_000, output_tokens: 0, input_source: 'usage', output_source: 'usage',
    cache_read_tokens: null, cache_write_tokens: null, cost_usd: null, observation_incomplete: false,
  });
  await f.storage.metering!.recordAttempt({
    attempt_id: 'a-official', request_id: 'r-off', finished_at_ms: now, route_id: 'route', upstream_id: 'up-2',
    provider: 'openai', pricing_provider: 'catalog:deepseek', outcome: 'completed', model: 'deepseek-v4-flash',
    input_tokens: 1_000_000, output_tokens: 0, input_source: 'usage', output_source: 'usage',
    cache_read_tokens: null, cache_write_tokens: null, cost_usd: null, observation_incomplete: false,
  });

  // Model view splits same-name models by provider and isolates unpriced corp model.
  const modelStats = await (await f.invoke('getStats', 'GET', undefined, '?range=1h&groupBy=model')).json();
  expect(modelStats.estimatedCostUsd).toBeCloseTo(14, 6);
  expect(modelStats.data).toHaveLength(3);
  expect(modelStats.data.find((r: any) => r.dimension === 'deepseek-v4-flash' && r.pricingProvider === 'custom:corp')?.estimatedCostUsd).toBeCloseTo(10, 6);
  expect(modelStats.data.find((r: any) => r.dimension === 'deepseek-v4-flash' && r.pricingProvider === 'catalog:deepseek')?.estimatedCostUsd).toBeCloseTo(4, 6);
  expect(modelStats.data.find((r: any) => r.dimension === 'glm-5.3-flash' && r.pricingProvider === 'custom:corp')?.estimatedCostUsd).toBeNull();

  // Provider view aggregates per pricing_provider; filter isolates one provider.
  const providerStats = await (await f.invoke('getStats', 'GET', undefined, '?range=1h&groupBy=provider')).json();
  expect(providerStats.data.find((r: any) => r.dimension === 'custom:corp')?.estimatedCostUsd).toBeCloseTo(10, 6);
  expect(providerStats.data.find((r: any) => r.dimension === 'catalog:deepseek')?.estimatedCostUsd).toBeCloseTo(4, 6);
  const filtered = await (await f.invoke('getStats', 'GET', undefined, '?range=1h&groupBy=model&pricingProvider=custom%3Acorp')).json();
  expect(filtered.data).toHaveLength(2);
  expect(filtered.estimatedCostUsd).toBeCloseTo(10, 6);

  const trend = await (await f.invoke('getStats', 'GET', undefined, '?range=1d&timeZone=UTC&groupBy=provider-time')).json();
  expect(trend.groupBy).toBe('provider-time');
  expect(trend.bucketStarts).toContain(trend.data[0]?.bucketStartMs);
  expect(trend.data.find((row: any) => row.dimension === 'custom:corp')?.estimatedCostUsd).toBeCloseTo(10, 6);
  expect(trend.data.find((row: any) => row.dimension === 'catalog:deepseek')?.estimatedCostUsd).toBeCloseTo(4, 6);

  const keyStats = await (await f.invoke('getStats', 'GET', undefined, '?range=1h&groupBy=key')).json();
  expect(keyStats.data.find((row: any) => row.dimension === 'key-alpha')?.estimatedCostUsd).toBeCloseTo(10, 6);
  expect(keyStats.data.find((row: any) => row.dimension === '__unattributed__')?.estimatedCostUsd).toBeCloseTo(4, 6);
  const keyTrend = await (await f.invoke('getStats', 'GET', undefined, '?range=1d&timeZone=UTC&groupBy=key-time')).json();
  expect(keyTrend.groupBy).toBe('key-time');
  expect(keyTrend.bucketStarts).toContain(keyTrend.data[0]?.bucketStartMs);
  expect(keyTrend.data.find((row: any) => row.dimension === 'key-alpha')?.estimatedCostUsd).toBeCloseTo(10, 6);
  expect(keyTrend.data.find((row: any) => row.dimension === '__unattributed__')?.estimatedCostUsd).toBeCloseTo(4, 6);

  // Providers dropdown endpoint merges configured and observed catalog providers.
  const listed = await (await f.invoke('getStatsProviders')).json();
  expect(listed).toEqual({
    providers: [
      { id: 'custom:corp', kind: 'custom', name: '公司内部' },
      { id: 'catalog:deepseek', kind: 'catalog', name: 'DeepSeek' },
    ],
    hasUnassigned: false,
  });

  // Removing a custom provider preserves both directory and global rules.
  const deleted = await (await f.invoke('configurePricingProviders', 'PUT', [])).json();
  expect(deleted.providers).toEqual([]);
  expect(deleted.mappings).toMatchObject(rules.slice(1));
  expect(await f.storage.get(PRICING_PROVIDERS_KEY)).toEqual([]);
  const officialStats = () => f.invoke('getStats', 'GET', undefined, '?range=1h&pricingProvider=catalog%3Adeepseek');
  expect((await f.invoke('configurePricingMappings', 'PUT', [{ ...rules[2]!, input: 6 }])).status).toBe(200);
  expect(await (await officialStats()).json()).toMatchObject({ estimatedCostUsd: 6 });
  expect((await f.invoke('configurePricingMappings', 'PUT', [])).status).toBe(200);
  expect(await (await officialStats()).json()).toMatchObject({ estimatedCostUsd: 1 });
});
