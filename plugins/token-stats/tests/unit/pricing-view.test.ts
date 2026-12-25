import { describe, expect, test } from 'bun:test';
import { formatContextThreshold, formatUsdPerMillion, parseRateInput, toEditableMappingPayload } from '../../ui/pricing-view';

describe('pricing settings view helpers', () => {
  test('formats null, zero, small rates and context thresholds', () => {
    expect(formatUsdPerMillion(null)).toBe('—');
    expect(formatUsdPerMillion(0)).toBe('$0');
    expect(formatUsdPerMillion(0.000001)).toBe('$0.000001');
    expect(formatUsdPerMillion(1.23456789, 'en-US')).toBe('$1.234568');
    expect(formatContextThreshold(200_000)).toBe('200K');
    expect(formatContextThreshold(1_000_000)).toBe('1M');
  });

  test('parses required and optional rates without confusing blank and zero', () => {
    expect(parseRateInput('', true)).toEqual({ ok: false, reason: 'required' });
    expect(parseRateInput('', false)).toEqual({ ok: true, value: null });
    expect(parseRateInput('0', true)).toEqual({ ok: true, value: 0 });
    expect(parseRateInput('-1', true)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseRateInput('1000001', true)).toEqual({ ok: false, reason: 'range' });
  });

  test('strips resolved display rates before saving', () => {
    expect(toEditableMappingPayload([{ source: 'x', kind: 'custom', input: 0, output: 2, cacheRead: null, cacheWrite: null,
      resolved: { input: 0, output: 2, cacheRead: null, cacheWrite: null } }])).toEqual([
      { source: 'x', kind: 'custom', input: 0, output: 2, cacheRead: null, cacheWrite: null },
    ]);
  });
});
