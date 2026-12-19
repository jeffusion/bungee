import { describe, expect, test } from 'bun:test';
import { accountSummary, accountUsage, authoritativeCreditCount, creditCountIsStale, accountNeedsAttention,
  summarizeAccounts, filterAccounts } from '../../ui/account-model.js';

const NOW = 1_700_000_000_000;

function account(overrides: Record<string, unknown> = {}) {
  const { email, plan, ...rest } = overrides;
  return accountSummary({ id: 'a', label: 'Team', status: 'active', available: true, ...rest,
    ...(email !== undefined || plan !== undefined ? { identity: { email, planType: plan } } : {}) });
}
function usage({ usageState = 'fresh', creditsState = 'fresh', count, primaryResetAt = NOW + 3_600_000, creditCount }: {
  usageState?: 'fresh' | 'stale' | 'unavailable'; creditsState?: 'fresh' | 'stale' | 'unavailable';
  count?: number; primaryResetAt?: number; creditCount?: number; } = {}) {
  return accountUsage({
    usage: { state: usageState, value: { availableCount: count, primary: { usedPercent: 10, windowSeconds: 18000, resetAt: primaryResetAt } } },
    resetCredits: { state: creditsState, value: creditCount === undefined ? undefined : { availableCount: creditCount, credits: [] } },
  });
}

describe('authoritativeCreditCount', () => {
  test('prefers fresh data over stale, and within a freshness the reset-credit resource wins', () => {
    expect(authoritativeCreditCount({ state: 'loading' })).toBeUndefined();
    expect(authoritativeCreditCount({ state: 'unavailable' })).toBeUndefined();
    expect(authoritativeCreditCount(usage({ creditsState: 'stale', creditCount: 2, count: 5 }))).toBe(5);
    expect(authoritativeCreditCount(usage({ creditsState: 'unavailable', count: 5 }))).toBe(5);
    expect(authoritativeCreditCount(usage({ creditCount: 2, count: 5 }))).toBe(2);
    expect(authoritativeCreditCount(usage({ creditsState: 'stale', creditCount: 2, usageState: 'stale', count: 5 }))).toBe(2);
    expect(authoritativeCreditCount(usage({ creditsState: 'unavailable', usageState: 'stale', count: 4 }))).toBe(4);
    expect(authoritativeCreditCount(usage({ creditsState: 'unavailable', usageState: 'unavailable' }))).toBeUndefined();
  });
  test('marks last-known counts stale when fresh data is absent or the account is ineligible', () => {
    const ineligible = account({ status: 'disabled', available: false });
    expect(creditCountIsStale(usage({ creditCount: 1 }), ineligible)).toBe(true);
    expect(creditCountIsStale(usage({ creditsState: 'unavailable', usageState: 'stale', count: 1 }))).toBe(true);
    expect(creditCountIsStale(usage({ creditCount: 1 }))).toBe(false);
    expect(creditCountIsStale({ state: 'unavailable' })).toBe(false);
  });
});

describe('accountNeedsAttention', () => {
  test('unavailable, inactive and pending-reset accounts always need attention', () => {
    expect(accountNeedsAttention(account({ available: false, status: 'active' }), usage())).toBe(true);
    expect(accountNeedsAttention(account({ status: 'disabled', available: false }), usage())).toBe(true);
    expect(accountNeedsAttention(account(), usage(), false, true)).toBe(true);
  });
  test('degraded codex quota data needs attention, healthy data does not', () => {
    expect(accountNeedsAttention(account(), usage(), true)).toBe(true);
    expect(accountNeedsAttention(account(), usage({ primaryResetAt: NOW - 1 }), false, false, NOW)).toBe(true);
    expect(accountNeedsAttention(account(), usage({ usageState: 'stale' }), false, false, NOW)).toBe(true);
    expect(accountNeedsAttention(account(), usage({ creditsState: 'unavailable' }), false, false, NOW)).toBe(false);
    expect(accountNeedsAttention(account(), usage(), false, false, NOW)).toBe(false);
  });
  test('siwc accounts never report quota degradation', () => {
    const siwc = account({ authType: 'siwc' });
    expect(accountNeedsAttention(siwc, { state: 'unavailable' }, true, false, NOW)).toBe(false);
    expect(accountNeedsAttention({ ...siwc, available: false }, { state: 'unavailable' })).toBe(true);
  });
});

describe('summarizeAccounts', () => {
  test('aggregates availability, sign-in mix, credits and automation policies', () => {
    const accounts = [
      account({ id: 'ok', autoResetCredits: true }),
      account({ id: 'pending', autoResetOnLowBalance: true }),
      account({ id: 'siwc', authType: 'siwc' }),
      account({ id: 'off', status: 'disabled', available: false, autoResetCredits: true }),
    ];
    const summary = summarizeAccounts(accounts, {
      ok: usage({ creditCount: 2 }), pending: usage({ creditCount: 1 }), off: usage({ creditCount: 7 }),
    }, {}, { pending: { creditId: 'c' } }, NOW);
    // Disabled accounts keep their policy configuration but contribute no credits.
    expect(summary).toEqual({ total: 4, available: 3, attention: 2, codexCount: 3, siwcCount: 1,
      totalResetCredits: 3, hasCreditData: true, pendingResetCount: 1, autoResetActiveCount: 3 });
  });
  test('reports no credit data when no active codex account returned a count', () => {
    const summary = summarizeAccounts([account(), account({ authType: 'siwc' })], { a: { state: 'unavailable' } }, {}, {}, NOW);
    expect(summary.hasCreditData).toBe(false);
    expect(summary.totalResetCredits).toBe(0);
    expect(summary.attention).toBe(0);
  });
});

describe('filterAccounts', () => {
  const accounts = [
    account({ id: '1', label: 'Team A', email: 'a@x.io', plan: 'pro' }),
    account({ id: '2', label: 'Broken', status: 'disabled', available: false }),
    account({ id: '3', label: 'ChatGPT Plus', email: 'c@x.io', plan: 'plus', authType: 'siwc' }),
  ];
  const state = { usageByAccount: { 1: usage(), 3: { state: 'unavailable' } }, usageErrors: {}, pendingResetByAccount: {}, now: NOW };
  test('matches label, email and plan case-insensitively', () => {
    expect(filterAccounts(accounts, { query: 'team' }, state).map(a => a.id)).toEqual(['1']);
    expect(filterAccounts(accounts, { query: 'C@X' }, state).map(a => a.id)).toEqual(['3']);
    expect(filterAccounts(accounts, { query: ' plus ' }, state).map(a => a.id)).toEqual(['3']);
    expect(filterAccounts(accounts, { query: 'nope' }, state)).toEqual([]);
  });
  test('combines status and sign-in filters with the query', () => {
    expect(filterAccounts(accounts, { statusFilter: 'attention' }, state).map(a => a.id)).toEqual(['2']);
    expect(filterAccounts(accounts, { statusFilter: 'available' }, state).map(a => a.id).sort()).toEqual(['1', '3']);
    expect(filterAccounts(accounts, { authFilter: 'siwc' }, state).map(a => a.id)).toEqual(['3']);
    expect(filterAccounts(accounts, { authFilter: 'codex', statusFilter: 'available' }, state).map(a => a.id)).toEqual(['1']);
    expect(filterAccounts(accounts, { authFilter: 'siwc', statusFilter: 'attention' }, state)).toEqual([]);
    expect(filterAccounts(accounts, {}, state)).toHaveLength(3);
  });
});
