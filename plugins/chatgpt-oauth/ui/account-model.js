export const loginStates = Object.freeze({ pending: 'login.pending', polling: 'login.polling', exchanging: 'login.exchanging', committing: 'login.committing', success: 'login.success', failed: 'login.failed', cancelled: 'login.cancelled', expired: 'login.expired' });
export const accountStates = Object.freeze({ active: 'account.active', disabled: 'account.disabled', revoked: 'account.revoked', reauth_required: 'account.reauth_required' });
export const resourceStates = Object.freeze({ fresh: 'fresh', stale: 'stale', unavailable: 'unavailable' });
/** @param {unknown} state */
export const terminal = state => typeof state === 'string' && ['success', 'failed', 'cancelled', 'expired'].includes(state);
/** @param {unknown} value @param {string} kind */
export function verificationUrl(value, kind) {
  if (typeof value !== 'string' || value !== value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    const path = kind === 'device' ? '/codex/device' : kind === 'pkce' ? '/oauth/authorize' : kind === 'siwc' ? '/api/accounts/authorize' : null;
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== path || url.username || url.password || url.hash) return null;
    return url.href;
  } catch { return null; }
}
/** Validate and whitelist start data before it can become an active UI session.
 * @param {unknown} input @param {string} kind @param {number} [now] */
export function parseLoginStart(input, kind, now = Date.now()) {
  const value = record(input);
  if (!['device', 'pkce', 'siwc'].includes(kind) || typeof value.sessionId !== 'string' || !value.sessionId
    || value.sessionId !== value.sessionId.trim() || value.sessionId.length > 128 || /[\u0000-\u001f\u007f]/.test(value.sessionId)
    || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || value.expiresAt <= now
    || value.expiresAt > now + 30 * 60 * 1000) throw new Error('invalid_response');
  const base = { sessionId: value.sessionId, expiresAt: value.expiresAt };
  if (kind === 'device') {
    if (typeof value.userCode !== 'string' || !value.userCode || value.userCode !== value.userCode.trim()
      || value.userCode.length > 128 || /[\u0000-\u001f\u007f]/.test(value.userCode)) throw new Error('invalid_response');
    const verificationUri = verificationUrl(value.verificationUri, kind);
    if (!verificationUri) throw new Error('invalid_response');
    return { ...base, userCode: value.userCode, verificationUri };
  }
  const authorizationUrl = verificationUrl(value.authorizationUrl, kind);
  if (!authorizationUrl) throw new Error('invalid_response');
  return { ...base, authorizationUrl };
}
/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_response');
  return /** @type {Record<string, unknown>} */ (value);
}
function quotaCycle(plan) {
  const value = typeof plan === 'string' ? plan.trim().toLowerCase() : '';
  if (value === 'free') return 'month';
  if (value === 'plus' || value === 'pro') return 'week';
  return 'weekOrMonth';
}
/** @param {unknown} input @param {string} sessionId @param {string} [expectedKind] */
export function loginStatus(input, sessionId, expectedKind) {
  const value = record(input);
  if (value.sessionId !== sessionId || typeof value.state !== 'string' || !Object.hasOwn(loginStates, value.state)
    || typeof value.kind !== 'string' || !['device', 'pkce', 'siwc'].includes(value.kind) || (expectedKind !== undefined && value.kind !== expectedKind) || !Number.isFinite(value.expiresAt)) throw new Error('invalid_response');
  return value;
}
/** @param {unknown} input */
export function accountSummary(input) {
  const value = record(input);
  if (typeof value.id !== 'string' || typeof value.label !== 'string' || typeof value.status !== 'string' || !Object.hasOwn(accountStates, value.status)
    || typeof value.available !== 'boolean') throw new Error('invalid_response');
  const identity = value.identity === undefined ? {} : record(value.identity);
  const authType = value.authType === undefined ? 'codex' : value.authType;
  if (authType !== 'codex' && authType !== 'siwc') throw new Error('invalid_response');
  if (value.autoResetCredits !== undefined && typeof value.autoResetCredits !== 'boolean') throw new Error('invalid_response');
  const autoResetLeadMinutes = value.autoResetLeadMinutes === undefined ? 30 : value.autoResetLeadMinutes;
  const autoResetOnLowBalance = value.autoResetOnLowBalance === undefined ? false : value.autoResetOnLowBalance;
  const autoResetRemainingPercent = value.autoResetRemainingPercent === undefined ? 10 : value.autoResetRemainingPercent;
  if (!Number.isSafeInteger(autoResetLeadMinutes) || autoResetLeadMinutes < 1 || autoResetLeadMinutes > 10080
    || typeof autoResetOnLowBalance !== 'boolean'
    || !Number.isSafeInteger(autoResetRemainingPercent) || autoResetRemainingPercent < 0 || autoResetRemainingPercent > 100) throw new Error('invalid_response');
  let pendingAutoReset;
  if (value.pendingAutoReset !== undefined) {
    const pending = record(value.pendingAutoReset);
    const creditId = safeText(pending.creditId);
    const redeemRequestId = safeText(pending.redeemRequestId, 128);
    const expiresAt = safeEpoch(pending.expiresAt);
    if (!creditId || !redeemRequestId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(redeemRequestId)
      || pending.completed !== false) throw new Error('invalid_response');
    pendingAutoReset = { creditId, redeemRequestId, expiresAt };
  }
  const plan = typeof identity.planType === 'string' ? identity.planType : undefined;
  return { id: value.id, label: value.label, status: value.status, available: value.available, authType,
    autoResetCredits: authType === 'codex' && value.autoResetCredits === true,
    autoResetLeadMinutes, autoResetOnLowBalance: authType === 'codex' && autoResetOnLowBalance, autoResetRemainingPercent,
    pendingAutoReset: authType === 'codex' ? pendingAutoReset : undefined,
    expiresAt: Number.isFinite(value.expiresAt) ? value.expiresAt : undefined,
    email: typeof identity.email === 'string' ? identity.email : undefined,
    plan, quotaCycle: quotaCycle(plan) };
}
/** @param {{status: string}} account */
export const visibleInQuotaWidget = account => account.status !== 'disabled';
/** @param {{authType?: string, status: string}} account */
export const canQueryUsage = account => account.authType !== 'siwc' && account.status === 'active';
/** New accounts default to SIWC; reauthentication stays in its original family.
 * @param {{authType?: string}|undefined} [account] */
export const loginMethods = account => account === undefined ? ['siwc', 'device', 'pkce'] : account.authType === 'siwc' ? ['siwc'] : ['device', 'pkce'];
/** @param {unknown} input */
function usageWindow(input) {
  if (input === undefined || input === null) return undefined;
  const value = record(input);
  const usedPercent = Number.isFinite(value.usedPercent) ? value.usedPercent : undefined;
  const windowSeconds = Number.isFinite(value.windowSeconds) ? value.windowSeconds : undefined;
  const resetAt = Number.isFinite(value.resetAt) ? value.resetAt : undefined;
  if (usedPercent === undefined && windowSeconds === undefined && resetAt === undefined) return undefined;
  return { usedPercent, windowSeconds, resetAt };
}
/** @param {unknown} input */
function usageCredits(input) {
  if (input == null) return undefined;
  const { hasCredits, unlimited, balance, overageLimitReached } = record(input);
  if (typeof hasCredits !== 'boolean' || typeof unlimited !== 'boolean'
    || (balance !== undefined && (typeof balance !== 'number' || !Number.isFinite(balance)))
    || (overageLimitReached !== undefined && typeof overageLimitReached !== 'boolean')) throw new Error('invalid_response');
  return { hasCredits, unlimited, balance: balance === 0 ? 0 : balance, overageLimitReached };
}
/** @param {unknown} input */
function usageResource(input) {
  const value = record(input);
  if (typeof value.state !== 'string' || !Object.hasOwn(resourceStates, value.state)) throw new Error('invalid_response');
  const body = value.value !== undefined ? record(value.value)
    : value.availableCount !== undefined || value.primary !== undefined || value.secondary !== undefined || value.planType !== undefined || value.credits !== undefined ? value : undefined;
  return { state: value.state, value: body === undefined ? undefined : {
    availableCount: safeCount(body.availableCount), primary: usageWindow(body.primary), secondary: usageWindow(body.secondary), credits: usageCredits(body.credits),
  } };
}
const creditStatuses = new Set(['available', 'redeeming', 'redeemed', 'unknown']);
const resetOutcomes = new Set(['reset', 'already_redeemed', 'nothing_to_reset', 'no_credit']);
/** @param {unknown} value */
function safeCount(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid_response');
  return value;
}
/** @param {unknown} value @param {number} [max] */
function safeText(value, max = 512) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('invalid_response');
  return value;
}
/** @param {unknown} value */
function safeEpoch(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8640000000000000) throw new Error('invalid_response');
  return value;
}
/** @param {unknown} input */
function resetCreditsResource(input) {
  const value = record(input);
  if (typeof value.state !== 'string' || !Object.hasOwn(resourceStates, value.state)) throw new Error('invalid_response');
  let parsed;
  if (value.value !== undefined || value.availableCount !== undefined) {
    const body = value.value === undefined ? value : record(value.value);
    const availableCount = /** @type {number} */ (body.availableCount);
    if (!Number.isInteger(availableCount) || availableCount < 0) throw new Error('invalid_response');
    if (body.credits !== undefined && !Array.isArray(body.credits)) throw new Error('invalid_response');
    parsed = {
      availableCount,
      credits: (body.credits ?? []).map((detail) => {
        const item = record(detail);
        const creditId = typeof item.creditId === 'string' ? item.creditId : item.id;
        if (typeof creditId !== 'string' || !creditId || creditId !== creditId.trim() || creditId.length > 512 || /[\u0000-\u001f\u007f]/.test(creditId)
          || typeof item.status !== 'string' || !creditStatuses.has(item.status)) throw new Error('invalid_response');
        return { creditId, status: item.status,
          resetType: safeText(item.resetType, 128),
          grantedAt: safeEpoch(item.grantedAt),
          title: safeText(item.title), description: safeText(item.description),
          expiresAt: safeEpoch(item.expiresAt) };
      }),
    };
  }
  return { state: value.state, value: parsed };
}
/** Validate the normalized usage contract without exposing raw provider data to the UI. @param {unknown} input */
export function accountUsage(input) {
  const value = record(input);
  return { usage: usageResource(value.usage), resetCredits: resetCreditsResource(value.resetCredits) };
}
/** @param {number} value @param {string} [locale] */
export function formatCreditBalance(value, locale = 'en') {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value === 0 ? 0 : value);
}
/**
 * @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}|undefined} snapshot
 * @param {{authType?: string, status: string}} [account]
 * @param {boolean} [requestFailed]
 */
export function creditsPresentation(snapshot, account, requestFailed = false) {
  if (!snapshot || !('usage' in snapshot) || snapshot.usage.state === 'unavailable') return null;
  const credits = snapshot.usage.value?.credits;
  if (!credits) return null;
  const status = {
    stale: Boolean(requestFailed || (account && !canQueryUsage(account)) || snapshot.usage.state === 'stale'),
    overageLimitReached: Boolean(credits.overageLimitReached),
  };
  if (credits.unlimited) return { ...status, kind: 'unlimited', balance: undefined };
  if (credits.balance !== undefined) return { ...status, kind: credits.balance > 0 ? 'balance' : 'zero', balance: credits.balance };
  if (!credits.hasCredits) return { ...status, kind: 'zero', balance: 0 };
  return { ...status, kind: 'available', balance: undefined };
}
/** @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}} snapshot @param {boolean} [requestFailed] @param {number} [now] */
export function usageDisplayState(snapshot, requestFailed = false, now = Date.now()) {
  if (requestFailed) return 'usage' in snapshot && (snapshot.usage.value || snapshot.resetCredits.value) ? 'refreshFailed' : 'failed';
  if (!('usage' in snapshot)) return snapshot.state;
  if (snapshot.usage.state === 'stale') return 'stale';
  if (snapshot.usage.state === 'unavailable') return 'unavailable';
  const windows = [snapshot.usage.value?.primary, snapshot.usage.value?.secondary]
    .filter(window => typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent));
  if (!windows.length) return 'noWindows';
  const expired = windows.filter(window => typeof window.resetAt === 'number' && window.resetAt <= now).length;
  if (expired === windows.length) return 'expired';
  return expired ? 'partialExpired' : 'fresh';
}
/** @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}} snapshot @param {boolean} [requestFailed] */
export function resetCardDisplayState(snapshot, requestFailed = false) {
  if (requestFailed) return 'usage' in snapshot && snapshot.resetCredits.value ? 'refreshFailed' : 'failed';
  if (!('usage' in snapshot)) return snapshot.state;
  return snapshot.resetCredits.state === 'fresh' && !snapshot.resetCredits.value ? 'unavailable' : snapshot.resetCredits.state;
}
/** @param {unknown} input */
export function resetOutcome(input) {
  const value = record(input);
  if (typeof value.outcome !== 'string' || !resetOutcomes.has(value.outcome)) {
    if (value.outcome === 'reset_outcome_unknown') throw Object.assign(new Error('reset_outcome_unknown'), { code: 'reset_outcome_unknown' });
    throw new Error('invalid_response');
  }
  const windowsReset = value.windowsReset;
  if (typeof windowsReset !== 'number' || !Number.isSafeInteger(windowsReset) || windowsReset < 0) throw new Error('invalid_response');
  return { outcome: value.outcome, windowsReset };
}
/** @param {ReturnType<typeof resetOutcome>} result */
export function resetOutcomeToast(result) {
  if (result.outcome === 'reset') return result.windowsReset > 0
    ? { type: 'success', key: 'ui.toast.resetSuccessWithWindows', values: { count: result.windowsReset } }
    : { type: 'success', key: 'ui.toast.resetSuccess' };
  if (result.outcome === 'already_redeemed') return { type: 'info', key: 'ui.toast.resetAlreadyRedeemed' };
  if (result.outcome === 'nothing_to_reset') return { type: 'warning', key: 'ui.toast.resetNothingToReset' };
  return { type: 'warning', key: 'ui.toast.resetNoCredit' };
}
const errorCodes = new Set(['invalid_input', 'invalid_response', 'not_found', 'expired', 'cancelled', 'busy', 'login_failed',
  'reset_outcome_unknown', 'reset_in_progress', 'credits_unavailable', 'credit_unavailable', 'upstream_unavailable', 'request_cancelled',
  'disabled', 'revoked', 'reauth_required', 'identity_mismatch', 'invalid_identity', 'disposed', 'version_conflict']);
/** Extract stable protocol codes, never display a server message or secret-bearing response.
 * @param {unknown} error */
export function errorCode(error) {
  if (!error || typeof error !== 'object') return 'unknown';
  const value = /** @type {{ body?: { error?: string | { code?: string }, code?: string }, code?: string, message?: string }} */ (error);
  const candidate = typeof value.body?.error === 'string' ? value.body.error : value.body?.error?.code ?? value.body?.code ?? value.code ?? value.message;
  return typeof candidate === 'string' && errorCodes.has(candidate) ? candidate : 'unknown';
}
/** Returns a translation key; protocol codes remain unchanged. @param {unknown} error */
export const errorText = error => `errors.${errorCode(error)}`;

/** @param {{usage?: ReturnType<typeof accountUsage>}} row */
export function creditCount(row) {
    if (!row.usage) return undefined;
    for (const state of ['fresh', 'stale']) {
      for (const section of [row.usage.resetCredits, row.usage.usage]) {
        if (section.state === state && section.value?.availableCount !== undefined) return section.value.availableCount;
      }
    }
    return undefined;
  }
/** @param {{account: ReturnType<typeof accountSummary>, usage?: ReturnType<typeof accountUsage>, error?: string}} row */
export function usageState(row, busy = false, notice = '') {
    if (row.account.status !== 'active') return 'unavailable';
    const hasSnapshot = !!(row.usage?.usage.value || row.usage?.resetCredits.value);
    if (row.error || (notice && notice !== 'ui.widgetPartialAccounts')) return hasSnapshot ? 'stale' : 'unavailable';
    if (!row.usage) return busy ? 'loading' : 'unavailable';
    if (!hasSnapshot) return 'unavailable';
    const { usage, resetCredits } = row.usage;
    if (usage.state === 'stale' || resetCredits.state === 'stale') return 'stale';
    if (usage.state === 'unavailable' && resetCredits.state === 'unavailable') return 'stale';
    const windows = /** @type {Array<{usedPercent?:unknown}>} */ ([usage.value?.primary, usage.value?.secondary].filter(Boolean));
    if (usage.state !== 'fresh' || resetCredits.state !== 'fresh' || !windows.length || windows.some(window => !(typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100)) || creditCount(row) === undefined) return 'partial';
    return 'fresh';
  }

/**
 * Authoritative reset-credit count for a usage snapshot. Fresh data wins over stale; the
 * dedicated reset-credit resource wins over the usage resource's count. Undefined means
 * no count was ever received.
 * @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}} snapshot
 */
export function authoritativeCreditCount(snapshot) {
  if (!snapshot || !('usage' in snapshot)) return undefined;
  const sources = [
    [snapshot.resetCredits, 'fresh'], [snapshot.usage, 'fresh'],
    [snapshot.resetCredits, 'stale'], [snapshot.usage, 'stale'],
  ];
  for (const [section, state] of sources) {
    if (section.state === state && section.value?.availableCount !== undefined) return section.value.availableCount;
  }
  return undefined;
}
/**
 * Whether the count is last-known rather than current: the account is no longer eligible for
 * usage queries, or only stale data carries a count.
 * @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}} snapshot
 * @param {{status: string, authType?: string}} [account]
 */
export function creditCountIsStale(snapshot, account) {
  if (!snapshot || !('usage' in snapshot)) return false;
  if (account && !canQueryUsage(account) && (snapshot.usage.value || snapshot.resetCredits.value)) return true;
  if (snapshot.resetCredits.state === 'fresh' && snapshot.resetCredits.value?.availableCount !== undefined) return false;
  if (snapshot.usage.state === 'fresh' && snapshot.usage.value?.availableCount !== undefined) return false;
  if (snapshot.resetCredits.state === 'stale' && snapshot.resetCredits.value?.availableCount !== undefined) return true;
  return snapshot.usage.state === 'stale' && snapshot.usage.value?.availableCount !== undefined;
}
const attentionUsageStates = new Set(['failed', 'refreshFailed', 'stale', 'expired', 'partialExpired']);
/**
 * An account needs attention when it cannot serve, when an automatic reset is waiting for
 * explicit resolution, or when its quota data is degraded.
 * @param {ReturnType<typeof accountSummary>} account
 * @param {ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}} snapshot
 * @param {boolean} [requestFailed]
 * @param {boolean} [hasPendingReset]
 * @param {number} [now]
 */
export function accountNeedsAttention(account, snapshot, requestFailed = false, hasPendingReset = false, now = Date.now()) {
  if (!account || !account.available || account.status !== 'active') return true;
  if (hasPendingReset) return true;
  if (account.authType === 'siwc' || !canQueryUsage(account) || !snapshot || !('usage' in snapshot)) return false;
  if (attentionUsageStates.has(usageDisplayState(snapshot, requestFailed, now))) return true;
  return attentionUsageStates.has(resetCardDisplayState(snapshot, requestFailed));
}
/**
 * Telemetry for the account page header strip.
 * @param {ReturnType<typeof accountSummary>[]} accounts
 * @param {Record<string, ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}>} usageByAccount
 * @param {Record<string, boolean>} usageErrors
 * @param {Record<string, unknown>} pendingResetByAccount
 * @param {number} [now]
 */
export function summarizeAccounts(accounts, usageByAccount, usageErrors, pendingResetByAccount, now = Date.now()) {
  const summary = { total: accounts.length, available: 0, attention: 0, codexCount: 0, siwcCount: 0,
    totalResetCredits: 0, hasCreditData: false, pendingResetCount: 0, autoResetActiveCount: 0 };
  for (const account of accounts) {
    if (account.authType === 'siwc') summary.siwcCount++;
    else {
      summary.codexCount++;
      if (account.autoResetCredits || account.autoResetOnLowBalance) summary.autoResetActiveCount++;
      const snapshot = usageByAccount[account.id];
      if (snapshot && account.status === 'active') {
        const count = authoritativeCreditCount(snapshot);
        if (count !== undefined) { summary.totalResetCredits += count; summary.hasCreditData = true; }
      }
    }
    const pending = pendingResetByAccount[account.id];
    if (pending) summary.pendingResetCount++;
    if (account.available) summary.available++;
    if (accountNeedsAttention(account, usageByAccount[account.id], !!usageErrors[account.id], !!pending, now)) summary.attention++;
  }
  return summary;
}
/**
 * Combine a free-text query with status and sign-in filters. The query matches label,
 * email and plan case-insensitively.
 * @param {ReturnType<typeof accountSummary>[]} accounts
 * @param {{query?: string, statusFilter?: 'all'|'available'|'attention'|'pending', authFilter?: 'all'|'codex'|'siwc'}} filters
 * @param {{usageByAccount: Record<string, ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}>,
 *   usageErrors: Record<string, boolean>, pendingResetByAccount: Record<string, unknown>, now?: number}} state
 */
export function filterAccounts(accounts, { query = '', statusFilter = 'all', authFilter = 'all' } = {}, state) {
  const needle = query.trim().toLowerCase();
  return accounts.filter(account => {
    if (authFilter !== 'all' && account.authType !== authFilter) return false;
    if (needle && ![account.label, account.email, account.plan].some(field => typeof field === 'string' && field.toLowerCase().includes(needle))) return false;
    if (statusFilter === 'all') return true;
    if (statusFilter === 'available') return account.available === true;
    if (statusFilter === 'pending') return Boolean(state?.pendingResetByAccount?.[account.id]);
    const needs = accountNeedsAttention(account, state?.usageByAccount?.[account.id], !!state?.usageErrors?.[account.id],
      !!state?.pendingResetByAccount?.[account.id], state?.now);
    return needs;
  });
}
/**
 * Sort accounts in operational triage order: pending resets first, then blocked/reauth
 * accounts, degraded available accounts, healthy available accounts ordered by highest
 * active window usage, disabled accounts, and finally revoked accounts.
 * @param {ReturnType<typeof accountSummary>[]} accounts
 * @param {{usageByAccount?: Record<string, ReturnType<typeof accountUsage>|{state:'loading'|'unavailable'}>,
 *   usageErrors?: Record<string, boolean>, pendingResetByAccount?: Record<string, unknown>, now?: number}} [state]
 */
export function sortAccounts(accounts, state = {}) {
  const now = state.now ?? Date.now();
  const usageByAccount = state.usageByAccount ?? {};
  const usageErrors = state.usageErrors ?? {};
  const pendingResetByAccount = state.pendingResetByAccount ?? {};
  const priorityOf = (/** @type {ReturnType<typeof accountSummary>} */ account) => {
    if (pendingResetByAccount[account.id]) return 0;
    if (!account.available && account.status !== 'disabled' && account.status !== 'revoked') return 1;
    if (account.status === 'disabled') return 4;
    if (account.status === 'revoked') return 5;
    const needs = accountNeedsAttention(account, usageByAccount[account.id], !!usageErrors[account.id], false, now);
    return account.available ? (needs ? 2 : 3) : 1;
  };
  const maxUsedPercentOf = (/** @type {ReturnType<typeof accountSummary>} */ account) => {
    const snapshot = usageByAccount[account.id];
    if (!snapshot || !('usage' in snapshot) || !snapshot.usage.value) return -1;
    let max = -1;
    for (const window of [snapshot.usage.value.primary, snapshot.usage.value.secondary]) {
      if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue;
      if (typeof window.resetAt === 'number' && window.resetAt <= now) continue;
      if (window.usedPercent > max) max = window.usedPercent;
    }
    return max;
  };
  return [...accounts].sort((a, b) => {
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    if (pa === 3) {
      const diff = maxUsedPercentOf(b) - maxUsedPercentOf(a);
      if (diff !== 0) return diff;
    }
    const labelDiff = (a.label ?? '').localeCompare(b.label ?? '', undefined, { sensitivity: 'base', numeric: true });
    if (labelDiff !== 0) return labelDiff;
    return (a.id ?? '').localeCompare(b.id ?? '');
  });
}
