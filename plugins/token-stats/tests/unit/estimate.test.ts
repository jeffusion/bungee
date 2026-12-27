import { expect, test } from 'bun:test';
import { calculateTokenStatsCost, resolveTokenStatsPricing, TokenStatsPricing } from '../../server/pricing';
import type { PricingProvider, PriceModelMapping } from '../../server/model-mappings';
import { rawCatalogService } from '../helpers/catalog-service';
import { normalizePrice } from '../../../models-dev/server/catalog';

const base = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 };
const tier = (size: number, extra = {}) => ({ input: 4, output: 15, cache_read: 0.2, cache_write: 5, tier: { type: 'context', size }, ...extra });
const cost = { ...base, tiers: [tier(272_000)], context_over_200k: { input: 100, output: 100 } };
const catalog = rawCatalogService({
  openai: { models: {
    'gpt-6.1-sol': { cost },
    base: { cost: base },
    incomplete: { cost: { input: 1 } },
    unsupported: { cost: { ...base, tiers: [{ tier: { type: 'unknown', size: 1 }, input: 9, output: 9 }] } },
    'missing-cache': { cost: { input: 2, output: 10, tiers: [tier(100, { cache_read: undefined, cache_write: undefined })] } },
    'inherited-cache': { cost: { ...base, tiers: [tier(100, { cache_read: undefined, cache_write: undefined })] } },
    zero: { cost: { input: 0, output: 0, tiers: [tier(100, { cache_read: 0, cache_write: 0 })] } },
  } },
  mirror: { models: { 'gpt-6.1-sol': { cost: { input: 100, output: 100 } } } },
});
const estimate = (model: string, inputTokens: number, cacheReadTokens = 0, outputTokens = 100, cacheWriteTokens = 0) =>
  calculateTokenStatsCost(catalog, { model, provider: 'https://chatgpt.com/backend-api/codex/responses', inputTokens, cacheReadTokens, outputTokens, cacheWriteTokens });

test('unmapped GPT prices use original lab rates and canonical tiers instead of legacy 200k', () => {
  for (const [input, cached, expected] of [
    [100_000, 80_000, 0.049], [199_999, 0, 0.400998], [200_000, 0, 0.401],
    [200_001, 0, 0.401002], [271_999, 270_000, 0.031998],
    [272_000, 270_000, 0.0635], [272_001, 270_000, 0.063504],
    [600_000, 0, 2.4015],
  ]) expect(estimate('gpt-6.1-sol', input!, cached!)).toBeCloseTo(expected!, 12);
});

test('valid tiers are sorted, legacy is exclusive, invalid bands fall back without rejecting usage', () => {
  expect(normalizePrice(cost)?.contextTiers.map(t => t.minimumInputTokens)).toEqual([272_000]);
  const sorted = normalizePrice({ ...base, tiers: [tier(300), tier(100, { input: 3 })] })!;
  expect(sorted.contextTiers.map(t => t.minimumInputTokens)).toEqual([100, 300]);
  const sortedService = rawCatalogService({ test: { models: { model: { cost: { ...base, tiers: [tier(300), tier(100, { input: 3 })] } } } } });
  for (const [input, expected] of [[99, 0.000198], [100, 0.0003], [299, 0.000897], [300, 0.0012]]) {
    expect(calculateTokenStatsCost(sortedService, { model: 'model', inputTokens: input, outputTokens: 0 })).toBeCloseTo(expected!, 12);
  }
  for (const tiers of [[tier(100), tier(100)], [tier(-1)], [tier(1.5)], [tier(100, { input: -1 })], [tier(100, { output: NaN })]]) {
    expect(normalizePrice({ ...base, tiers })?.contextTiers).toEqual([]);
    expect(normalizePrice({ ...base, tiers, context_over_200k: { input: 4, output: 15 } })?.contextTiers)
      .toMatchObject([{ minimumInputTokens: 200_001, input: 4 }]);
  }
  expect(estimate('unsupported', 500_000, 0, 0)).toBe(1);
});

test('cache prices prefer the selected band, then base, then selected input price, preserving zero', () => {
  expect(estimate('gpt-6.1-sol', 272_000, 250_000, 100, 10_000)).toBeCloseTo(0.1495, 12);
  expect(estimate('inherited-cache', 100, 80, 0, 10)).toBeCloseTo(0.000073, 12);
  expect(estimate('missing-cache', 100, 80, 0, 10)).toBeCloseTo(0.0004, 12);
  expect(estimate('zero', 100, 90, 0, 10)).toBe(0);
  expect(estimate('base', 0, 0, 0)).toBe(0);
});

test('explicit mappings remain strict and automatic name normalization preserves caller values', () => {
  const input = { model: ' GPT-6.1-SOL-HIGH ', inputTokens: 100, outputTokens: 10 };
  expect(calculateTokenStatsCost(catalog, input)).toBeCloseTo(0.0003, 12);
  expect(input.model).toBe(' GPT-6.1-SOL-HIGH ');
  const usage = { model: 'gpt-6.1-sol', inputTokens: 100, outputTokens: 10 };
  expect(calculateTokenStatsCost(catalog, usage, [{ kind: 'catalog', source: 'gpt-6.1-sol', provider: 'mirror', model: 'gpt-6.1-sol' }])).toBeCloseTo(0.011, 12);
  expect(calculateTokenStatsCost(catalog, usage, [{ kind: 'catalog', source: 'gpt-6.1-sol', provider: 'mirror', model: 'absent' }])).toBeNull();
  expect(calculateTokenStatsCost(catalog, usage, [{ kind: 'catalog', source: 'gpt-6.1-sol', provider: 'openai', model: 'GPT-6.1-SOL' }])).toBeNull();
  const pricing = new TokenStatsPricing(catalog); pricing.setMappings(undefined);
  expect(pricing.estimate(usage)).toBeNull();
});

test('missing catalog prices and invalid token measurements remain unknown', () => {
  expect(estimate('incomplete', 100)).toBeNull();
  expect(estimate('absent', 100)).toBeNull();
  for (const input of [
    { inputTokens: -1, outputTokens: 0 }, { inputTokens: 1.5, outputTokens: 0 },
    { inputTokens: 10, outputTokens: NaN }, { inputTokens: 10, outputTokens: 0, cacheReadTokens: 11 },
    { inputTokens: 10, outputTokens: 0, cacheWriteTokens: -1 }, { inputTokens: 10 },
  ]) expect(calculateTokenStatsCost(catalog, { model: 'gpt-6.1-sol', ...input })).toBeNull();
});

test('custom pricing providers match by priority, isolate missing rules and attribute catalog providers', () => {
  const providers: PricingProvider[] = [
    { id: 'ep-override', name: 'Endpoint', match: { endpoints: ['ep-1'] } },
    { id: 'svc-outer', name: 'Outer Service', match: { services: ['svc-outer'] } },
    { id: 'svc-corp', name: 'Corp Service', match: { services: ['svc-1'] } },
    { id: 'route-corp', name: 'Corp Route', match: { routes: ['route-1'] } },
    { id: 'host-corp', name: 'Corp Host', match: { hosts: ['llm.corp.internal'] } },
  ];
  const rules: PriceModelMapping[] = [
    { source: 'gpt-6.1-sol', pricingProvider: 'custom:ep-override', kind: 'custom', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    { source: 'gpt-6.1-sol', pricingProvider: 'custom:svc-outer', kind: 'custom', input: 8, output: 8, cacheRead: null, cacheWrite: null },
    { source: 'gpt-6.1-sol', pricingProvider: 'custom:svc-corp', kind: 'custom', input: 2, output: 4, cacheRead: 0.5, cacheWrite: null },
    { source: 'gpt-6.1-sol', pricingProvider: 'custom:route-corp', kind: 'custom', input: 3, output: 6, cacheRead: null, cacheWrite: null },
    { source: 'gpt-6.1-sol', pricingProvider: 'custom:host-corp', kind: 'custom', input: 5, output: 5, cacheRead: null, cacheWrite: null },
    { source: 'gpt-6.1-sol', kind: 'custom', input: 10, output: 20, cacheRead: null, cacheWrite: null },
  ];
  const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  // endpoint > service (innermost first) > route > host
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', upstreamId: 'ep-1', serviceIds: ['svc-outer', 'svc-1'], routeId: 'route-1', upstreamHost: 'llm.corp.internal:8443', ...tokens }, rules, providers))
    .toEqual({ cost: 2, pricingProvider: 'custom:ep-override' });
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', serviceIds: ['svc-outer', 'svc-1'], routeId: 'route-1', upstreamHost: 'llm.corp.internal:8443', ...tokens }, rules, providers))
    .toEqual({ cost: 6, pricingProvider: 'custom:svc-corp' });
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', serviceIds: ['svc-outer', 'svc-unmatched'], routeId: 'route-1', upstreamHost: 'llm.corp.internal:8443', ...tokens }, rules, providers))
    .toEqual({ cost: 16, pricingProvider: 'custom:svc-outer' });
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', routeId: 'route-1', upstreamHost: 'llm.corp.internal:8443', ...tokens }, rules, providers))
    .toEqual({ cost: 9, pricingProvider: 'custom:route-corp' });
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', upstreamHost: 'llm.corp.internal:8443', ...tokens }, rules, providers))
    .toEqual({ cost: 10, pricingProvider: 'custom:host-corp' });
  // Strict isolation: matched custom provider with unconfigured model stays unknown (null), never falls back to global or catalog.
  expect(resolveTokenStatsPricing(catalog, { model: 'base', serviceIds: ['svc-1'], ...tokens }, rules, providers))
    .toEqual({ cost: null, pricingProvider: 'custom:svc-corp' });
  // Unmatched traffic uses global rule or catalog, attributing catalog provider when known.
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', provider: 'openai', ...tokens }, rules, providers))
    .toEqual({ cost: 30, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, { model: 'base', ...tokens }, rules, providers))
    .toEqual({ cost: 12, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, { model: 'unlisted-model', ...tokens }, rules, providers))
    .toEqual({ cost: null, pricingProvider: null });
  // Provider read failure keeps pricing fail-closed.
  const pricing = new TokenStatsPricing(catalog);
  pricing.setMappings(rules);
  pricing.setProviders(undefined);
  expect(pricing.resolve({ model: 'gpt-6.1-sol', ...tokens })).toEqual({ cost: null, pricingProvider: null });
});


test('catalog scope wins for the detected provider without isolating its other models', () => {
  const usage = { model: 'gpt-6.1-sol', inputTokens: 1_000_000, outputTokens: 0 };
  const global: PriceModelMapping = { source: usage.model, kind: 'custom', input: 20, output: 0, cacheRead: null, cacheWrite: null };
  const scoped: PriceModelMapping = { ...global, pricingProvider: 'catalog:openai', input: 7 };
  const resolve = (provider: string, model = usage.model) => resolveTokenStatsPricing(catalog, { ...usage, provider, model }, [global, scoped]);
  expect(resolve('openai')).toEqual({ cost: 7, pricingProvider: 'catalog:openai' });
  expect(resolve('mirror')).toEqual({ cost: 20, pricingProvider: 'catalog:mirror' });
  expect(resolve('openai', 'base')).toEqual({ cost: 2, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, usage, [scoped])).toEqual({ cost: 7, pricingProvider: 'catalog:openai' });
  const invalid: PriceModelMapping = { source: usage.model, pricingProvider: 'catalog:openai', kind: 'catalog', provider: 'openai', model: 'deleted' };
  expect(resolveTokenStatsPricing(catalog, { ...usage, provider: 'openai' }, [global, invalid])).toEqual({ cost: null, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, { ...usage, provider: 'openai', routeId: 'custom' }, [global, scoped], [
    { id: 'corp', name: 'Corporate', match: { routes: ['custom'] } },
  ])).toEqual({ cost: null, pricingProvider: 'custom:corp' });
});

test('directory supplements honor exact ownership before approximate prices', () => {
  const rule = (source: string, pricingProvider = 'catalog:openai'): PriceModelMapping =>
    ({ source, pricingProvider, kind: 'custom', input: 7, output: 0, cacheRead: null, cacheWrite: null });
  const usage = { inputTokens: 1_000_000, outputTokens: 0 };
  const model = 'gpt-6.2-sol';
  const alias: PriceModelMapping = { source: model, pricingProvider: 'catalog:openai', kind: 'catalog', provider: 'mirror', model: 'gpt-6.1-sol' };
  expect(resolveTokenStatsPricing(catalog, { model, ...usage }, [alias])).toEqual({ cost: 100, pricingProvider: 'catalog:openai' });
  for (const service of [catalog, null]) {
    expect(resolveTokenStatsPricing(service, { model, ...usage }, [rule(model)])).toEqual({ cost: 7, pricingProvider: 'catalog:openai' });
  }
  expect(resolveTokenStatsPricing(null, { model, ...usage }, [alias])).toEqual({ cost: null, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, { model, ...usage }, [{ ...alias, model: 'missing' }])).toEqual({ cost: null, pricingProvider: 'catalog:openai' });
  expect(resolveTokenStatsPricing(catalog, { model, provider: 'unknown-vendor', ...usage }, [rule(model)])).toEqual({ cost: null, pricingProvider: null });
  expect(resolveTokenStatsPricing(catalog, { model: 'gpt-6.1-sol', ...usage }, [rule('gpt-6.1-sol', 'catalog:anthropic')])).toEqual({ cost: 4, pricingProvider: 'catalog:openai' });
  const variant = 'gpt-6.1-sol-high';
  expect(resolveTokenStatsPricing(catalog, { model: variant, ...usage }, [rule(variant)])).toEqual({ cost: 7, pricingProvider: 'catalog:openai' });
  for (const [source, owner] of [['mirror:plan', 'mirror'], ['mirror/plan', 'mirror'], ['o1-plan', 'openai'], [model, 'openai'], ['claude-plan', 'anthropic'], ['gemini-plan', 'google'], ['grok-plan', 'xai']]) {
    expect(resolveTokenStatsPricing(null, { model: source, ...usage }, [rule(source!, 'catalog:other'), rule(source!, `catalog:${owner}`)])).toEqual({ cost: 7, pricingProvider: `catalog:${owner}` });
  }
  expect(resolveTokenStatsPricing(null, { model: 'shared', ...usage }, [rule('shared'), rule('shared', 'catalog:mirror')])).toEqual({ cost: null, pricingProvider: null });
  expect(resolveTokenStatsPricing(null, { model: model.toUpperCase(), ...usage }, [rule(model)])).toEqual({ cost: null, pricingProvider: null });
});

test('rule mappings reuse custom prices without leaking scope or falling back', () => {
  const mappings: PriceModelMapping[] = [
    { kind: 'custom', pricingProvider: 'custom:corp', source: 'model-a', input: 2, output: 8, cacheRead: null, cacheWrite: null },
    { kind: 'rule', pricingProvider: 'custom:corp', source: 'model-b', targetProvider: 'custom:corp', targetModel: 'model-a' },
    { kind: 'rule', pricingProvider: 'custom:other', source: 'model-c', targetProvider: 'custom:corp', targetModel: 'model-a' },
    { kind: 'rule', source: 'model-d', targetProvider: 'custom:corp', targetModel: 'model-a' },
    { kind: 'rule', source: 'missing', targetProvider: 'custom:corp', targetModel: 'nope' },
  ];
  expect(calculateTokenStatsCost(null, { model: 'model-b', provider: 'https://corp.test', inputTokens: 1_000_000, outputTokens: 0 }, mappings, [{ id: 'corp', name: 'Corp', match: { hosts: ['corp.test'] } }])).toBe(2);
  expect(resolveTokenStatsPricing(null, { model: 'model-c', provider: 'https://other.test', inputTokens: 1_000_000, outputTokens: 0 }, mappings, [{ id: 'other', name: 'Other', match: { hosts: ['other.test'] } }])).toMatchObject({ cost: 2, pricingProvider: 'custom:other' });
  expect(resolveTokenStatsPricing(null, { model: 'model-d', inputTokens: 1_000_000, outputTokens: 0 }, mappings)).toMatchObject({ cost: 2, pricingProvider: null });
  expect(calculateTokenStatsCost(null, { model: 'missing', inputTokens: 1_000_000, outputTokens: 0 }, mappings)).toBeNull();
});

test('catalog supplement references preserve attribution and never traverse another reference', () => {
  const source = 'gpt-6.2-sol-2026-04';
  const pricingProvider = 'catalog:openai';
  const base: PriceModelMapping = { kind: 'custom', source: 'gpt-6.2-sol', pricingProvider, input: 7, output: 0, cacheRead: null, cacheWrite: null };
  const alias = { kind: 'catalog', source, pricingProvider, provider: 'openai', model: base.source } as const;
  const input = { model: source, inputTokens: 1_000_000, outputTokens: 0 };
  for (const service of [catalog, null]) {
    expect(resolveTokenStatsPricing(service, input, [base, alias])).toEqual({ cost: 7, pricingProvider });
  }
  const directoryAlias = { ...alias, model: 'base' };
  const override = { ...base, source: 'base', input: 9 };
  const chain: PriceModelMapping = { kind: 'rule', source: 'base', pricingProvider, targetModel: 'gpt-6.1-sol' };
  for (const [rules, cost] of [[[], 2], [[override], 9], [[], 2], [[chain], null]] as const) {
    expect(resolveTokenStatsPricing(catalog, input, [directoryAlias, ...rules])).toEqual({ cost, pricingProvider });
  }
});
