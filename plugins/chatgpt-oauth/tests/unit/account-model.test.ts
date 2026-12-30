import { describe, expect, test } from 'bun:test';
import { accountSummary, accountUsage, authoritativeCreditCount, creditCountIsStale, accountNeedsAttention,
  summarizeAccounts, filterAccounts, sortAccounts, resetOutcomeToast, creditsPresentation, formatCreditBalance, usageState,
  visibleInQuotaWidget } from '../../ui/account-model.js';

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

describe('point balance presentation', () => {
  const base = { hasCredits: true, unlimited: false };
  const snapshot = (credits?: unknown, state = 'fresh') => accountUsage({
    usage: { state, credits, primary: { usedPercent: 10, windowSeconds: 18000, resetAt: NOW + 3_600_000 } },
    resetCredits: { state: 'fresh', availableCount: 1, credits: [] },
  });

  test('validates the normalized contract in usage snapshots', () => {
    const wrapped = accountUsage({ usage: { state: 'fresh', value: { credits: { ...base, balance: -0 } } }, resetCredits: { state: 'unavailable' } });
    expect(wrapped.usage.value?.credits?.balance).toBe(0);
    for (const invalid of [[], { ...base, hasCredits: 1 }, { ...base, unlimited: null }, { ...base, balance: '2' }, { ...base, balance: Infinity }, { ...base, overageLimitReached: 'true' }]) {
      expect(() => snapshot(invalid)).toThrow('invalid_response');
    }
  });

  test('distinguishes finite, unlimited, zero, unknown amount and absent points', () => {
    for (const [credits, kind, balance, overageLimitReached] of [
      [{ ...base, balance: 120.84 }, 'balance', 120.84, false],
      [{ ...base, balance: 0 }, 'zero', 0, false],
      [{ ...base, hasCredits: false }, 'zero', 0, false],
      [{ ...base, unlimited: true, balance: 10 }, 'unlimited', undefined, false],
      [{ ...base, overageLimitReached: true }, 'available', undefined, true],
    ] as const) {
      expect(creditsPresentation(snapshot(credits), account())).toEqual({ kind, balance, overageLimitReached, stale: false });
    }
    expect(creditsPresentation(snapshot(), account())).toBeNull();
    expect(creditsPresentation(snapshot(null), account())).toBeNull();
    expect(creditsPresentation(snapshot(base, 'unavailable'), account())).toBeNull();
  });

  test('marks last-known balances on refresh failure, stale usage or ineligible accounts', () => {
    expect(creditsPresentation(snapshot(base), account(), true)?.stale).toBe(true);
    expect(creditsPresentation(snapshot(base, 'stale'), account())?.stale).toBe(true);
    expect(creditsPresentation(snapshot(base), account({ status: 'disabled' }))?.stale).toBe(true);
  });

  test('formats localized balances with up to two decimals and no negative zero', () => {
    expect(formatCreditBalance(1000, 'zh-CN')).toBe('1,000');
    expect(formatCreditBalance(120.846)).toBe('120.85');
    expect(formatCreditBalance(42.5)).toBe('42.5');
    expect(formatCreditBalance(1234.56, 'de-DE')).toBe('1.234,56');
    expect(formatCreditBalance(-0)).toBe('0');
  });

  test('point state does not change quota health or account attention', () => {
    for (const credits of [undefined, { ...base, balance: 0 }, { ...base, overageLimitReached: true }]) {
      const usage = snapshot(credits);
      expect(usageState({ account: account(), usage })).toBe('fresh');
      expect(accountNeedsAttention(account(), usage, false, false, NOW)).toBe(false);
    }
  });
});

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

test('the quota widget hides only disabled accounts, regardless of sign-in type or availability', () => {
  expect(visibleInQuotaWidget(account({ status: 'disabled', available: false }))).toBe(false);
  expect(visibleInQuotaWidget(account({ status: 'disabled', available: false, authType: 'siwc' }))).toBe(false);
  expect(visibleInQuotaWidget(account())).toBe(true);
  expect(visibleInQuotaWidget(account({ authType: 'siwc' }))).toBe(true);
  expect(visibleInQuotaWidget(account({ status: 'reauth_required', available: false }))).toBe(true);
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
  test('keeps available filter aligned with summary.available even when available accounts need attention', () => {
    const mixed = [
      account({ id: 'ok', label: 'Healthy', email: 'ok@x.io' }),
      account({ id: 'degraded', label: 'Degraded', available: true }),
      account({ id: 'pending', label: 'Pending', available: true }),
      account({ id: 'disabled', label: 'Disabled', status: 'disabled', available: false }),
    ];
    const mixedState = {
      usageByAccount: { ok: usage(), degraded: usage() },
      usageErrors: { degraded: true },
      pendingResetByAccount: { pending: { creditId: 'c', redeemRequestId: 'r', unknown: true } },
      now: NOW,
    };
    const summary = summarizeAccounts(mixed, mixedState.usageByAccount, mixedState.usageErrors, mixedState.pendingResetByAccount, NOW);
    expect(summary.available).toBe(3);
    expect(summary.attention).toBe(3);
    expect(filterAccounts(mixed, { statusFilter: 'available' }, mixedState)).toHaveLength(summary.available);
    expect(filterAccounts(mixed, { statusFilter: 'available' }, mixedState).map(a => a.id).sort()).toEqual(['degraded', 'ok', 'pending']);
    expect(filterAccounts(mixed, { statusFilter: 'attention' }, mixedState)).toHaveLength(summary.attention);
    expect(filterAccounts(mixed, { statusFilter: 'pending' }, mixedState).map(a => a.id)).toEqual(['pending']);
  });
});

describe('resetOutcomeToast', () => {
  test('maps each definitive consume outcome to accurate user feedback', () => {
    expect(resetOutcomeToast({ outcome: 'reset', windowsReset: 2 })).toEqual({
      type: 'success', key: 'ui.toast.resetSuccessWithWindows', values: { count: 2 },
    });
    expect(resetOutcomeToast({ outcome: 'reset', windowsReset: 0 })).toEqual({
      type: 'success', key: 'ui.toast.resetSuccess',
    });
    expect(resetOutcomeToast({ outcome: 'already_redeemed', windowsReset: 0 })).toEqual({
      type: 'info', key: 'ui.toast.resetAlreadyRedeemed',
    });
    expect(resetOutcomeToast({ outcome: 'nothing_to_reset', windowsReset: 0 })).toEqual({
      type: 'warning', key: 'ui.toast.resetNothingToReset',
    });
    expect(resetOutcomeToast({ outcome: 'no_credit', windowsReset: 0 })).toEqual({
      type: 'warning', key: 'ui.toast.resetNoCredit',
    });
  });
});

describe('sortAccounts', () => {
  test('orders by operational triage priority and highest active usage among healthy accounts', () => {
    const highUsage = accountUsage({
      usage: { state: 'fresh', value: { availableCount: 0, primary: { usedPercent: 85, windowSeconds: 18000, resetAt: NOW + 3_600_000 } } },
      resetCredits: { state: 'fresh', value: { availableCount: 0, credits: [] } },
    });
    const lowUsage = accountUsage({
      usage: { state: 'fresh', value: { availableCount: 0, primary: { usedPercent: 20, windowSeconds: 18000, resetAt: NOW + 3_600_000 } } },
      resetCredits: { state: 'fresh', value: { availableCount: 0, credits: [] } },
    });
    const noUsage = accountUsage({
      usage: { state: 'fresh', value: { primary: undefined, secondary: undefined } },
      resetCredits: { state: 'unavailable', value: undefined },
    });
    const list = [
      account({ id: 'revoked', label: 'A revoked', status: 'revoked', available: false }),
      account({ id: 'disabled', label: 'B disabled', status: 'disabled', available: false }),
      account({ id: 'none', label: 'C no usage', available: true }),
      account({ id: 'low', label: 'D low', available: true }),
      account({ id: 'high', label: 'E high', available: true }),
      account({ id: 'degraded', label: 'F degraded', available: true }),
      account({ id: 'reauth', label: 'G reauth', status: 'reauth_required', available: false }),
      account({ id: 'pending', label: 'H pending', available: true }),
    ];
    const sorted = sortAccounts(list, {
      usageByAccount: { none: noUsage, low: lowUsage, high: highUsage, degraded: usage() },
      usageErrors: { degraded: true },
      pendingResetByAccount: { pending: { creditId: 'c', redeemRequestId: 'r', unknown: true } },
      now: NOW,
    });
    expect(sorted.map(a => a.id)).toEqual(['pending', 'reauth', 'degraded', 'high', 'low', 'none', 'disabled', 'revoked']);
    expect(list.map(a => a.id)).toEqual(['revoked', 'disabled', 'none', 'low', 'high', 'degraded', 'reauth', 'pending']);
  });
});
