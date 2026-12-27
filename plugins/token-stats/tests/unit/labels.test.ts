import { expect, test } from 'bun:test';
import { buildTimeSeries, formatAxisTick, formatBucketRange, hasPriceableUsage, niceAxisMax, OTHER_MODEL } from '../../ui/labels';
import { groupByFromUrl, pricingQuickAddFromUrl, pricingQuickAddUrl, providerFilterOptions, rangeFromUrl, urlWithGroupBy, urlWithRange, urlWithoutPricingQuickAdd } from '../../ui/key-filter';

test('cost series retains free prices, excludes unknown costs, and totals visible groups', () => {
  const rows = [8, 4, 3, 2, 1, 0, null].map((estimatedCostUsd, index) => ({ dimension: String(index), bucketStartMs: 0, estimatedCostUsd }));
  const series = buildTimeSeries(rows, '1d', 3600000, 0, [0], 'cost');
  expect(series.buckets[0]?.total).toBe(18);
  expect(series.buckets[0]?.details.at(-1)).toEqual({ id: '5', tokens: 0 });
  const hidden = buildTimeSeries(rows, '1d', 3600000, 0, [0], 'cost', new Set(['0', OTHER_MODEL]));
  expect(hidden.buckets[0]?.details.map(row => row.id)).toEqual(['1', '2', '3']);
  expect(hidden.maxTokens).toBe(9);
});

test('provider filters show custom providers by name and mark only missing providers', () => {
  const options = providerFilterOptions([
    { id: 'corp', kind: 'custom', name: '公司内部' },
    { id: 'gone', kind: 'custom', name: '旧供应商', missing: true },
    { id: 'openai', kind: 'catalog', name: 'OpenAI' },
  ], false, '', { all: '全部', unassigned: '未归类', missing: '已删除' });
  expect(options.map(item => item.label)).toEqual(['全部', '公司内部', '旧供应商 (已删除)', 'OpenAI']);
});

test('statistics URLs preserve unrelated filters and pricing links round-trip model names', () => {
  const source = '/?range=month/#/unused';
  const path = '/?range=month#/extensions/token-stats/statistics?range=7d&keyId=k';
  expect(rangeFromUrl(source)).toBe('day');
  expect(rangeFromUrl(path)).toBe('7d');
  const updated = urlWithGroupBy(urlWithRange(path, 'day'), 'provider');
  expect(updated).toBe('/#/extensions/token-stats/statistics?keyId=k&groupBy=provider');
  expect(groupByFromUrl(updated)).toBe('provider');
  const link = pricingQuickAddUrl('token-stats', 'Corp/A + B', 'custom:corp');
  expect(pricingQuickAddFromUrl(link)).toEqual({ model: 'Corp/A + B', provider: 'custom:corp' });
  expect(pricingQuickAddFromUrl(pricingQuickAddUrl('token-stats', 'gpt', 'catalog:openai'))).toEqual({ model: 'gpt', provider: 'catalog:openai' });
  for (const provider of [null, '', '__unassigned__']) {
    expect(pricingQuickAddFromUrl(pricingQuickAddUrl('token-stats', 'gpt', provider))).toEqual({ model: 'gpt', provider: '' });
  }
  expect(urlWithoutPricingQuickAdd(`${link}&keep=1`)).toBe('/#/plugins/token-stats/pricing?keep=1');
});


test('axis ticks are integer-friendly and bucket ranges are concise', () => {
  const compact = (value: unknown) => value === 2000000 ? '2M' : value === 1000000 ? '1M' : String(value);
  expect(niceAxisMax(1_670_000, 'tokens')).toBe(2_000_000);
  expect(formatAxisTick(1_000_000, 'tokens', compact)).toBe('1M');
  expect(formatAxisTick(0, 'tokens', compact)).toBe('0');
  expect(niceAxisMax(1.81, 'cost')).toBe(2);
  expect(formatAxisTick(1, 'cost', compact)).toBe('$1');
  expect(formatBucketRange(Date.UTC(2026, 11, 24, 0), Date.UTC(2026, 11, 24, 1), 'en-US', 'UTC')).toContain('12/24');
});

test('hasPriceableUsage distinguishes failed or partial rows from complete token counts', () => {
  expect(hasPriceableUsage({ upstreamAttempts: 2, inputTokens: 0, outputTokens: 0, authorityBreakdown: { input: { none: 2 }, output: { none: 2 } } })).toBe(false);
  expect(hasPriceableUsage({ upstreamAttempts: 1, officialInputTokens: 100, officialOutputTokens: 0, authorityBreakdown: { input: { official: 1 }, output: { none: 1 } } })).toBe(false);
  expect(hasPriceableUsage({ upstreamAttempts: 1, officialInputTokens: 0, officialOutputTokens: 0, authorityBreakdown: { input: { official: 1 }, output: { official: 1 } } })).toBe(true);
  expect(hasPriceableUsage({ upstreamAttempts: 1, officialInputTokens: 100, officialOutputTokens: 20, authorityBreakdown: { input: { official: 1 }, output: { official: 1 } } })).toBe(true);
});
