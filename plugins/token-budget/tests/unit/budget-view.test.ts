import { describe, expect, test } from 'bun:test';
import {
  classifyAttemptStatus,
  deriveUsageOverallStatus,
  formatAttemptTimestamp,
  formatCostUsd,
  formatTokenCount,
  formatUsageAmount,
  ruleLimitToScaled,
  usageRatioPercent,
} from '../../ui/budget-view';

describe('budget usage presentation', () => {
  test('classifies complete, pending, cancelled, and unavailable usage states', () => {
    expect(classifyAttemptStatus({ status: 'settled', costStatus: 'known' }).kind).toBe('normal');
    expect(classifyAttemptStatus({ status: 'pending', costStatus: 'pending' }).kind).toBe('pending');
    expect(classifyAttemptStatus({ status: 'cancelled', costStatus: 'known' }).kind).toBe('cancelled');
    expect(classifyAttemptStatus({ status: 'settled', costStatus: 'unknown' })).toMatchObject({ kind: 'missing_cost', variant: 'standby' });
    expect(classifyAttemptStatus({ status: 'unknown', costStatus: 'known' })).toMatchObject({ kind: 'missing_tokens', variant: 'standby' });
    expect(classifyAttemptStatus({ status: 'unknown', costStatus: 'unknown' })).toMatchObject({ kind: 'missing_both', variant: 'standby' });
  });

  test('formats money and token counts without losing unknown values', () => {
    expect(formatCostUsd(1_250_000_000, 'en-US')).toBe('$1.25');
    expect(formatCostUsd(null)).toBe('—');
    expect(formatUsageAmount(1_250_000_000, 'usd', 'en-US')).toBe('$1.25');
    expect(formatUsageAmount(12345, 'tokens', 'en-US')).toBe('12,345');
    expect(formatTokenCount(12345, 'en-US')).toBe('12,345');
    expect(formatTokenCount(null)).toBe('—');
  });

  test('formats valid timestamps and rejects invalid dates', () => {
    expect(formatAttemptTimestamp(0, 'en-US')).toMatchObject({ iso: '1970-01-01T00:00:00.000Z' });
    expect(formatAttemptTimestamp(Number.NaN)).toBeNull();
    expect(formatAttemptTimestamp(undefined)).toBeNull();
  });

  test('clamps usage ratios and derives overall status by severity', () => {
    expect(usageRatioPercent(35, 100)).toBe(35);
    expect(usageRatioPercent(120, 100)).toBe(100);
    expect(usageRatioPercent(5, 0)).toBe(0);
    expect(deriveUsageOverallStatus(false, [{ status: 'unknown' }])).toBe('disabled');
    expect(deriveUsageOverallStatus(true, [{ status: 'active' }, { status: 'unknown' }])).toBe('unknown');
    expect(deriveUsageOverallStatus(true, [{ status: 'exhausted' }, { status: 'unknown' }])).toBe('unknown');
    expect(deriveUsageOverallStatus(true, [{ status: 'active' }, { status: 'exhausted' }])).toBe('exhausted');
    expect(deriveUsageOverallStatus(true, [])).toBe('active');
    expect(ruleLimitToScaled(1.25, 'usd')).toBe(1_250_000_000);
  });
});
