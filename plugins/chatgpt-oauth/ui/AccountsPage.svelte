<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { push } from 'svelte-spa-router';
  import { requestPluginControl } from '$api/client';
  import { getConfigSnapshot } from '$api/config';
  import { providerResourceReferences } from '$api/endpoint-providers';
  import { PanelCard, KpiCard, BEmptyState, LoadingIndicator, IndustrialDialog, IndustrialToggle, SystemAlertBar, BSegmentedControl, StatusDot } from '$components/industrial';
  import { NumberInput } from '$components/ui/number-input';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { toast } from '$stores/toast';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Plus from 'lucide-svelte/icons/plus';
  import Search from 'lucide-svelte/icons/search';
  import X from 'lucide-svelte/icons/x';
  import Check from 'lucide-svelte/icons/check';
  import Pencil from 'lucide-svelte/icons/pencil';
  import Power from 'lucide-svelte/icons/power';
  import PowerOff from 'lucide-svelte/icons/power-off';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import UserRoundPlus from 'lucide-svelte/icons/user-round-plus';
  import { copyToClipboard } from '$utils/clipboard';
  import { _, locale } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { loginStates, terminal, verificationUrl, loginStatus, parseLoginStart, accountSummary, accountUsage, usageDisplayState,
    resetCardDisplayState, resetOutcome, resetOutcomeToast, errorText, errorCode, canQueryUsage, loginMethods,
    authoritativeCreditCount, creditCountIsStale, creditsPresentation, formatCreditBalance, accountNeedsAttention, summarizeAccounts, filterAccounts, sortAccounts } from './account-model.js';
  import AccountCard from './AccountCard.svelte';
  import AccountLoginDialog from './AccountLoginDialog.svelte';

  type Account = ReturnType<typeof accountSummary>;
  type AccountUsage = ReturnType<typeof accountUsage>;
  type Credit = NonNullable<AccountUsage['resetCredits']['value']>['credits'][number];
  type UsageSnapshot = AccountUsage | { state: 'loading' | 'unavailable'; error?: boolean };
  type PendingReset = { credit: Credit; creditId: string; redeemRequestId: string; unknown: true; automatic?: boolean };
  type Session = { sessionId: string; expiresAt: number; userCode?: string; verificationUri?: string; authorizationUrl?: string };
  type StatusFilter = 'all' | 'available' | 'attention' | 'pending';
  type AuthFilter = 'all' | 'codex' | 'siwc';
  const pluginName = 'chatgpt-oauth';
  const id = $props.id();
  const t = (key: string, values: Record<string, string | number> = {}) => $isLoading ? '' : getPluginText(key, pluginName, (key, options) => $_(key, { ...options, values }));
  const dateText = (value: number) => new Date(value).toLocaleString($locale ?? 'en');
  const lifetime = new AbortController();
  const control = <T,>(method: 'GET' | 'POST', path: string, body?: unknown) => requestPluginControl<T>(pluginName, path, method, body, lifetime.signal);

  function readFilterParams(href: string) {
    const url = new URL(href, 'http://localhost');
    const hashQuery = url.hash.includes('?') ? url.hash.slice(url.hash.indexOf('?') + 1) : '';
    const hashParams = new URLSearchParams(hashQuery);
    const q = hashParams.get('q') ?? url.searchParams.get('q') ?? '';
    const statusRaw = hashParams.get('status') ?? url.searchParams.get('status') ?? 'all';
    const authRaw = hashParams.get('auth') ?? url.searchParams.get('auth') ?? 'all';
    const status: StatusFilter = statusRaw === 'available' || statusRaw === 'attention' || statusRaw === 'pending' ? statusRaw : 'all';
    const auth: AuthFilter = authRaw === 'codex' || authRaw === 'siwc' ? authRaw : 'all';
    return { q, status, auth };
  }
  function urlWithFilterParams(href: string, nextQuery: string, nextStatus: StatusFilter, nextAuth: AuthFilter): string {
    const url = new URL(href, 'http://localhost');
    url.searchParams.delete('q');
    url.searchParams.delete('status');
    url.searchParams.delete('auth');
    const entries: [string, string][] = [];
    if (nextQuery.trim()) entries.push(['q', nextQuery]);
    if (nextStatus !== 'all') entries.push(['status', nextStatus]);
    if (nextAuth !== 'all') entries.push(['auth', nextAuth]);
    if (url.hash.startsWith('#/')) {
      const [path, query = ''] = url.hash.slice(1).split('?');
      const params = new URLSearchParams(query);
      params.delete('q');
      params.delete('status');
      params.delete('auth');
      for (const [key, value] of entries) params.set(key, value);
      url.hash = `${path}${params.size ? `?${params}` : ''}`;
    } else {
      for (const [key, value] of entries) url.searchParams.set(key, value);
    }
    return `${url.pathname}${url.search}${url.hash}`;
  }

  const initialFilters = typeof window === 'undefined' ? { q: '', status: 'all' as StatusFilter, auth: 'all' as AuthFilter } : readFilterParams(window.location.href);

  let accounts = $state<Account[]>([]), refreshing = $state(false), notice = $state('');
  let accountRefreshGeneration = 0;
  let query = $state(initialFilters.q), statusFilter = $state<StatusFilter>(initialFilters.status), authFilter = $state<AuthFilter>(initialFilters.auth);
  let loginOpen = $state(false), kind = $state('siwc'), reauthRef = $state<string | undefined>();
  let session = $state.raw<Session | null>(null), status = $state(''), callback = $state(''), loginNotice = $state('');
  let starting = $state(false), submitting = $state(false), cancelling = $state(false), polling = $state(false);
  let pollGeneration = 0, pollingGeneration: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let action = $state(''), actionAccount = $state<Account | null>(null), actionOpen = $state(false);
  let actionBusy = $state(false), label = $state(''), actionNotice = $state(''), referenceNotice = $state('');
  let autoResetLeadEnabled = $state(false), autoResetLeadMinutes = $state(30);
  let autoResetLowBalanceEnabled = $state(false), autoResetRemainingPercent = $state(10);
  let references = $state<(ReturnType<typeof providerResourceReferences> & { revision: number }) | null>(null);
  let referenceGeneration = 0;
  let referenceCounts = $state<Record<string, { services: number; routes: number }> | null>(null);
  let referenceCountsGeneration = 0;
  let usageByAccount = $state<Record<string, UsageSnapshot>>({});
  let usageGeneration = $state<Record<string, number>>({});
  let usageRefreshing = $state<Record<string, boolean>>({});
  let usageErrors = $state<Record<string, boolean>>({});
  let clock = $state(Date.now());
  let usageTimer: ReturnType<typeof setInterval> | undefined;
  let resetOpen = $state(false), resetAccount = $state<Account | null>(null), resetCredit = $state<Credit | null>(null);
  let resetRequestId = $state(''), resetBusy = $state(false), resetNotice = $state('');
  let pendingResetByAccount = $state<Record<string, PendingReset>>({});

  let active = $derived(session !== null && !terminal(status));
  let methods = $derived(loginMethods(reauthRef ? accounts.find(account => account.id === reauthRef) : undefined));
  let url = $derived(active ? verificationUrl(session?.verificationUri ?? session?.authorizationUrl, kind) : null);
  let summary = $derived(summarizeAccounts(accounts, usageByAccount, usageErrors, pendingResetByAccount, clock));
  let authOptions = $derived($isLoading ? [] : [
    { value: 'all', label: t('ui.filterAuthAll') },
    { value: 'codex', label: t('ui.filterAuthCodex'), count: summary.codexCount },
    { value: 'siwc', label: t('ui.filterAuthSiwc'), count: summary.siwcCount },
  ]);
  let filtered = $derived($isLoading ? [] : sortAccounts(
    filterAccounts(accounts, { query, statusFilter, authFilter }, { usageByAccount, usageErrors, pendingResetByAccount, now: clock }),
    { usageByAccount, usageErrors, pendingResetByAccount, now: clock },
  ));
  let filtersActive = $derived(!!query.trim() || statusFilter !== 'all' || authFilter !== 'all');
  let mixedAuth = $derived(summary.codexCount > 0 && summary.siwcCount > 0);
  let statusOptions = $derived($isLoading ? [] : [
    { value: 'all', label: t('ui.filterStatusAll'), count: summary.total },
    { value: 'available', label: t('ui.filterStatusAvailable'), count: summary.available },
    { value: 'attention', label: t('ui.filterStatusAttention'), count: summary.attention },
    ...(summary.pendingResetCount > 0 || statusFilter === 'pending'
      ? [{ value: 'pending', label: t('ui.filterStatusPending'), count: summary.pendingResetCount }] : []),
  ]);
  let accountsWithCredits = $derived(accounts.filter(account => {
    if (account.authType === 'siwc' || account.status !== 'active') return false;
    const snapshot = usageByAccount[account.id];
    return !!snapshot && authoritativeCreditCount(snapshot) !== undefined;
  }).length);
  let nearExpiryArmedCount = $derived(accounts.filter(account => account.authType !== 'siwc' && account.autoResetCredits).length);
  let lowBalanceArmedCount = $derived(accounts.filter(account => account.authType !== 'siwc' && account.autoResetOnLowBalance).length);
  const actionTitles: Record<string, string> = { rename: 'ui.renameTitle', disable: 'ui.disableTitle', enable: 'ui.enableTitle', delete: 'ui.deleteTitle', references: 'ui.referencesTitle', 'auto-reset': 'ui.autoResetSettingsTitle' };
  const actionIcons: Record<string, typeof Check> = { rename: Pencil, disable: PowerOff, enable: Power, delete: Trash2, references: Check, 'auto-reset': Check };
  const actionToastKeys: Record<string, string> = { rename: 'ui.toast.renamed', disable: 'ui.toast.disabled', enable: 'ui.toast.enabled', delete: 'ui.toast.deleted', 'auto-reset': 'ui.toast.autoResetSaved' };

  function eligibleForUsage(account: Account) { return canQueryUsage(account); }
  function usageFor(account: Account): UsageSnapshot { return usageByAccount[account.id] ?? { state: 'loading' }; }
  function usageStatus(account: Account) {
    if (!eligibleForUsage(account)) return 'skipped';
    return usageDisplayState(usageFor(account), !!usageErrors[account.id], clock);
  }
  function resetCardStatus(account: Account) {
    const snapshot = usageFor(account);
    return !eligibleForUsage(account) && 'usage' in snapshot && (snapshot.usage.value || snapshot.resetCredits.value)
      ? 'stale' : resetCardDisplayState(snapshot, !!usageErrors[account.id]);
  }
  function relativeTime(value: number) {
    void clock;
    const seconds = Math.round((value - Date.now()) / 1000);
    const absolute = Math.abs(seconds);
    const divisor = absolute < 60 ? 1 : absolute < 3600 ? 60 : absolute < 86400 ? 3600 : 86400;
    const unit = divisor === 1 ? 'second' : divisor === 60 ? 'minute' : divisor === 3600 ? 'hour' : 'day';
    return new Intl.RelativeTimeFormat($locale ?? 'en', { numeric: 'auto' }).format(Math.round(seconds / divisor), unit);
  }
  function resetTime(value: unknown) { return typeof value === 'number' && Number.isFinite(value) ? `${dateText(value)} · ${relativeTime(value)}` : ''; }
  function sortedCredits(account: Account) {
    const snapshot = usageFor(account);
    if (!('resetCredits' in snapshot) || !snapshot.resetCredits.value) return [];
    return [...snapshot.resetCredits.value.credits].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  }
  function formatWindow(seconds: unknown) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
    return `${Math.round(seconds / 86400)}d`;
  }
  function windowLabel(seconds: unknown) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return t('ui.usageWindow');
    if (seconds === 18000) return t('ui.fiveHourLimit');
    if (seconds === 604800) return t('ui.weekLimit');
    if (seconds % 86400 === 0) return t('ui.dayLimit', { count: seconds / 86400 });
    if (seconds % 3600 === 0) return t('ui.hourLimit', { count: seconds / 3600 });
    return t('ui.usageWindow');
  }
  function resetTypeLabel(resetType: unknown) { return t(resetType === 'codex_rate_limits' ? 'ui.codexRateLimitReset' : 'ui.genericRateLimitReset'); }
  function pendingReset(account: Account) { return pendingResetByAccount[account.id]; }
  function unknownResetError(code: string) { return code === 'reset_outcome_unknown' || code === 'reset_in_progress'; }
  function nextUsageGeneration(accountRef: string) {
    const generation = (usageGeneration[accountRef] ?? 0) + 1;
    usageGeneration[accountRef] = generation;
    return generation;
  }
  function isCurrentUsage(accountRef: string, generation: number) { return usageGeneration[accountRef] === generation; }
  async function loadUsage(account: Account, generation: number) {
    if (!eligibleForUsage(account)) return;
    try {
      const response = accountUsage(await control('GET', `/accounts/usage?accountRef=${encodeURIComponent(account.id)}`));
      if (isCurrentUsage(account.id, generation)) {
        usageByAccount[account.id] = response;
        usageErrors[account.id] = false;
      }
    } catch {
      if (isCurrentUsage(account.id, generation)) {
        usageErrors[account.id] = true;
        const previous = usageByAccount[account.id];
        if (!previous || !('usage' in previous)) usageByAccount[account.id] = { state: 'unavailable', error: true };
        else usageByAccount[account.id] = {
          usage: { ...previous.usage, state: previous.usage.state === 'fresh' ? 'stale' : previous.usage.state },
          resetCredits: { ...previous.resetCredits, state: previous.resetCredits.state === 'fresh' ? 'stale' : previous.resetCredits.state },
        };
      }
    } finally {
      if (isCurrentUsage(account.id, generation)) usageRefreshing[account.id] = false;
    }
  }
  async function refreshUsage(account: Account, manual = false) {
    if (!eligibleForUsage(account)) return;
    const generation = nextUsageGeneration(account.id);
    usageRefreshing[account.id] = true;
    usageErrors[account.id] = false;
    if (!usageByAccount[account.id]) usageByAccount[account.id] = { state: 'loading' };
    await loadUsage(account, generation);
    if (manual && isCurrentUsage(account.id, generation) && usageErrors[account.id]) {
      toast.show(t('ui.usageRefreshFailed'), 'error');
    }
  }
  async function refreshUsages(nextAccounts: Account[], refreshGeneration: number) {
    if (refreshGeneration !== accountRefreshGeneration) return;
    const generations = new Map<string, number>();
    nextAccounts.forEach(account => {
      if (!eligibleForUsage(account)) {
        usageRefreshing[account.id] = false;
        if (!usageByAccount[account.id]) usageByAccount[account.id] = { state: 'unavailable' };
      } else {
        generations.set(account.id, nextUsageGeneration(account.id));
        usageErrors[account.id] = false;
        usageRefreshing[account.id] = true;
        if (!usageByAccount[account.id]) usageByAccount[account.id] = { state: 'loading' };
      }
    });
    const eligible = nextAccounts.filter(eligibleForUsage);
    let cursor = 0;
    const worker = async () => { while (refreshGeneration === accountRefreshGeneration && cursor < eligible.length) { const account = eligible[cursor++]; await loadUsage(account, generations.get(account.id)!); } };
    await Promise.all(Array.from({ length: Math.min(4, eligible.length) }, worker));
  }
  async function loadReferenceCounts(nextAccounts: Account[]) {
    const generation = ++referenceCountsGeneration;
    try {
      const snapshot = await getConfigSnapshot();
      if (generation !== referenceCountsGeneration || lifetime.signal.aborted) return;
      const next: Record<string, { services: number; routes: number }> = {};
      for (const account of nextAccounts) {
        const refs = providerResourceReferences(snapshot.config.logical_configuration, pluginName, account.id);
        next[account.id] = { services: refs.services.length, routes: refs.routes.length };
      }
      referenceCounts = next;
    } catch {
      if (generation === referenceCountsGeneration && !lifetime.signal.aborted) referenceCounts = null;
    }
  }
  async function refreshAccounts(manual = false) {
    const generation = ++accountRefreshGeneration;
    refreshing = true; notice = '';
    try {
      const response = await control<{ accounts: unknown[] }>('GET', '/accounts');
      if (!Array.isArray(response.accounts)) throw new Error('invalid_response');
      if (generation !== accountRefreshGeneration) return;
      accounts = response.accounts.map(accountSummary);
      for (const account of accounts) {
        const pending = account.pendingAutoReset;
        if (pending) pendingResetByAccount[account.id] = { ...pending, unknown: true, automatic: true,
          credit: { creditId: pending.creditId, status: 'unknown', expiresAt: pending.expiresAt } };
        else if (pendingResetByAccount[account.id]?.automatic) delete pendingResetByAccount[account.id];
      }
      void loadReferenceCounts(accounts);
      await refreshUsages(accounts, generation);
    } catch (error) {
      if (!lifetime.signal.aborted && generation === accountRefreshGeneration) {
        notice = errorText(error);
        if (manual) toast.show(t(notice), 'error');
      }
    } finally { if (generation === accountRefreshGeneration) refreshing = false; }
  }
  function openLogin(accountRef?: string) {
    loginOpen = true;
    // Read the session itself; a derived value may not have flushed after a close/open event.
    if ((session !== null && !terminal(status)) || starting) {
      if (reauthRef !== accountRef) loginNotice = 'ui.otherSession';
      return;
    }
    invalidatePolling(); session = null; status = ''; callback = ''; loginNotice = ''; reauthRef = accountRef;
    kind = loginMethods(accountRef ? accounts.find(account => account.id === accountRef) : undefined)[0];
  }
  function clearSecrets() {
    callback = '';
    if (session) session = { sessionId: session.sessionId, expiresAt: session.expiresAt };
  }
  async function pollStatus() {
    if (!session) return;
    const generation = pollGeneration;
    if (pollingGeneration === generation) return;
    clearTimeout(timer); timer = undefined; const current = session.sessionId; pollingGeneration = generation; polling = true;
    try {
      const next = loginStatus(await control('GET', `/login/status?sessionId=${encodeURIComponent(current)}`), current, kind);
      if (generation !== pollGeneration || session?.sessionId !== current || lifetime.signal.aborted) return;
      const firstSuccess = status !== 'success' && next.state === 'success';
      status = String(next.state); loginNotice = '';
      if (terminal(status)) clearSecrets();
      if (firstSuccess) {
        loginOpen = false;
        toast.show(t('ui.toast.loginSuccess'), 'success');
        void refreshAccounts();
      }
    } catch (error) {
      if (!lifetime.signal.aborted && session?.sessionId === current) {
        loginNotice = errorText(error);
        if (['not_found', 'expired'].includes(errorCode(error))) clearSession();
      }
    } finally {
      if (pollingGeneration === generation) { pollingGeneration = undefined; polling = false; }
    }
    if (generation === pollGeneration && !lifetime.signal.aborted && session?.sessionId === current && !terminal(status)) {
      timer = setTimeout(() => { if (generation === pollGeneration && session?.sessionId === current) void pollStatus(); }, 2000);
    }
  }
  async function startLogin() {
    if (starting || (session !== null && !terminal(status))) return;
    starting = true; loginNotice = '';
    try {
      const started = parseLoginStart(await control('POST', `/login/${kind}`, reauthRef ? { accountRef: reauthRef } : {}), kind);
      if (lifetime.signal.aborted) return;
      invalidatePolling();
      session = started; status = ''; await pollStatus();
    } catch (error) { if (!lifetime.signal.aborted) loginNotice = errorText(error); }
    finally { starting = false; }
  }
  async function cancelLogin() {
    if (!session || !active || status === 'committing' || cancelling) return;
    cancelling = true; callback = '';
    try {
      const response = await control<{ cancelled: boolean }>('POST', '/login/cancel', { sessionId: session.sessionId });
      await pollStatus();
      if (response.cancelled) toast.show(t('ui.toast.loginCancelled'), 'info');
      if (!response.cancelled && session && !terminal(status)) loginNotice = 'ui.cancelUnconfirmed';
    } catch (error) { loginNotice = errorText(error); }
    finally { cancelling = false; }
  }
  async function submitCallback(event: SubmitEvent) {
    event.preventDefault();
    if (!session || submitting || status !== 'pending') return;
    let callbackUrl = callback.trim(); callback = '';
    if (!callbackUrl) return;
    submitting = true;
    try {
      const request = control('POST', '/login/callback', { sessionId: session.sessionId, callbackUrl });
      callbackUrl = ''; // Never persist callback material in storage, navigation, or service drafts.
      await request; await pollStatus();
    } catch (error) { await pollStatus(); loginNotice = errorText(error); }
    finally { callbackUrl = ''; submitting = false; }
  }
  async function copy(value: string) {
    const ok = await copyToClipboard(value);
    toast.show(t(ok ? 'ui.copied' : 'ui.copyFailed'), ok ? 'success' : 'error');
  }
  async function openAction(value: string, account: Account) {
    if (actionBusy) return;
    const generation = ++referenceGeneration;
    action = value; actionAccount = account; label = account.label; actionNotice = ''; references = null; referenceNotice = ''; actionOpen = true;
    if (value === 'auto-reset') {
      autoResetLeadEnabled = account.autoResetCredits;
      autoResetLeadMinutes = account.autoResetLeadMinutes;
      autoResetLowBalanceEnabled = account.autoResetOnLowBalance;
      autoResetRemainingPercent = account.autoResetRemainingPercent;
      return;
    }
    if (value === 'rename') return;
    referenceNotice = 'ui.referencesLoading';
    try {
      const snapshot = await getConfigSnapshot();
      const refs = providerResourceReferences(snapshot.config.logical_configuration, pluginName, account.id);
      if (generation !== referenceGeneration) return;
      references = { ...refs, revision: snapshot.revision }; referenceNotice = '';
    } catch { if (generation === referenceGeneration) referenceNotice = 'ui.referencesFailed'; }
  }
  function canReset(account: Account, credit: Credit) {
    const snapshot = usageFor(account);
    return eligibleForUsage(account) && account.available && 'usage' in snapshot && snapshot.resetCredits.state === 'fresh'
      && !!snapshot.resetCredits.value && snapshot.resetCredits.value.availableCount > 0 && credit.status === 'available';
  }
  function openReset(account: Account, credit: Credit) {
    if (!canReset(account, credit)) return;
    const pending = pendingResetByAccount[account.id];
    const sameCredit = pending?.creditId === credit.creditId;
    resetAccount = account; resetCredit = sameCredit && pending ? pending.credit : credit;
    resetRequestId = sameCredit ? pending.redeemRequestId : crypto.randomUUID();
    resetNotice = sameCredit ? 'errors.reset_outcome_unknown' : '';
    resetOpen = true;
  }
  function openPendingReset(account: Account) {
    const pending = pendingReset(account);
    if (!pending) return;
    resetAccount = account; resetCredit = pending.credit; resetRequestId = pending.redeemRequestId;
    resetNotice = 'errors.reset_outcome_unknown'; resetOpen = true;
  }
  async function confirmReset(event: SubmitEvent) {
    event.preventDefault();
    if (!resetAccount || !eligibleForUsage(resetAccount) || !resetCredit || resetBusy || !resetRequestId) return;
    resetBusy = true; resetNotice = '';
    try {
      const result = resetOutcome(await control('POST', '/accounts/usage/reset', {
        accountRef: resetAccount.id, redeemRequestId: resetRequestId, creditId: resetCredit.creditId,
      }));
      delete pendingResetByAccount[resetAccount.id];
      resetOpen = false;
      const feedback = resetOutcomeToast(result);
      toast.show(t(feedback.key, feedback.values), feedback.type);
      void refreshUsage(resetAccount);
    } catch (error) {
      const code = errorCode(error);
      if (unknownResetError(code)) {
        resetNotice = `errors.${code}`;
        toast.show(t(`errors.${code}`), 'warning');
        if (code === 'reset_outcome_unknown') pendingResetByAccount[resetAccount.id] = { credit: { ...resetCredit }, creditId: resetCredit.creditId, redeemRequestId: resetRequestId, unknown: true };
        await refreshUsage(resetAccount);
      } else resetNotice = errorText(error);
    } finally { resetBusy = false; }
  }
  async function confirmAction(event: SubmitEvent) {
    event.preventDefault();
    if (!actionAccount || actionBusy || action === 'references' || (action === 'auto-reset' && actionAccount.authType === 'siwc')) return;
    if (action === 'rename' && !label.trim()) { actionNotice = 'ui.nameRequired'; return; }
    if (action === 'auto-reset' && (!Number.isSafeInteger(autoResetLeadMinutes) || autoResetLeadMinutes < 1 || autoResetLeadMinutes > 10080
      || !Number.isSafeInteger(autoResetRemainingPercent) || autoResetRemainingPercent < 0 || autoResetRemainingPercent > 100)) {
      actionNotice = 'ui.invalidNumber'; return;
    }
    actionBusy = true;
    const generation = referenceGeneration;
    const completedAction = action;
    try {
      await control('POST', `/accounts/${completedAction}`, { accountRef: actionAccount.id, ...(completedAction === 'rename' ? { label: label.trim() } : {}),
        ...(completedAction === 'auto-reset' ? { enabled: autoResetLeadEnabled, leadMinutes: autoResetLeadMinutes,
          lowBalanceEnabled: autoResetLowBalanceEnabled, remainingPercent: autoResetRemainingPercent } : {}) });
      if (generation === referenceGeneration) actionOpen = false;
      const toastKey = actionToastKeys[completedAction];
      if (toastKey) toast.show(t(toastKey), 'success');
      await refreshAccounts();
    } catch (error) { actionNotice = errorText(error); }
    finally { actionBusy = false; }
  }
  async function openReference(kind: 'service' | 'route', name: string) {
    actionOpen = false; loginOpen = false; clearSecrets();
    await tick();
    if (!lifetime.signal.aborted) void push(kind === 'service' ? `/services/edit/${encodeURIComponent(name)}` : `/routes/edit/${encodeURIComponent(name)}`);
  }
  function resetFilters() { query = ''; statusFilter = 'all'; authFilter = 'all'; }
  function toggleStatusFilter(next: StatusFilter) { statusFilter = statusFilter === next ? 'all' : next; }
  function toggleAuthFilter(next: AuthFilter) { authFilter = authFilter === next ? 'all' : next; }
  function syncFromUrl() {
    if (typeof window === 'undefined') return;
    const parsed = readFilterParams(window.location.href);
    query = parsed.q;
    statusFilter = parsed.status;
    authFilter = parsed.auth;
  }
  function invalidatePolling() { pollGeneration += 1; clearTimeout(timer); timer = undefined; }
  function clearSession() { invalidatePolling(); clearSecrets(); session = null; status = ''; }
  function onLoginOpenChange(open: boolean) { if (!open) callback = ''; }
  $effect(() => {
    const nextQuery = query;
    const nextStatus = statusFilter;
    const nextAuth = authFilter;
    if (typeof window === 'undefined') return;
    const nextUrl = urlWithFilterParams(window.location.href, nextQuery, nextStatus, nextAuth);
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  });
  onMount(() => {
    void refreshAccounts();
    const handleHistorySync = () => syncFromUrl();
    window.addEventListener('hashchange', handleHistorySync);
    window.addEventListener('popstate', handleHistorySync);
    usageTimer = setInterval(() => { clock = Date.now(); }, 30000);
    return () => {
      window.removeEventListener('hashchange', handleHistorySync);
      window.removeEventListener('popstate', handleHistorySync);
      lifetime.abort();
      referenceCountsGeneration += 1;
      clearSession();
      if (usageTimer) clearInterval(usageTimer);
    };
  });
</script>

<svelte:window onpagehide={clearSession} />

<div class="nx-page space-y-5 py-5 pb-8" data-testid="chatgpt-accounts-page">
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="min-w-0 space-y-1">
      <div class="flex items-center gap-3">
        <span class="nx-stripe shrink-0" aria-hidden="true"></span>
        <div class="flex min-w-0 flex-col gap-0.5 leading-tight">
          <p class="nx-label">// {t('ui.pageSection')}</p>
          <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{t('ui.accountsPageTitle')}</h1>
        </div>
      </div>
      <p class="pl-4 text-sm text-zinc-400">{t('plugin.description')}</p>
    </div>
    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <Button variant="secondary" pending={refreshing} onclick={() => refreshAccounts(true)}>
        {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refresh')}
      </Button>
      <Button onclick={() => openLogin()} data-testid="accounts-add">
        {#snippet icon()}<Plus class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.addAccount')}
      </Button>
    </div>
  </header>

  {#snippet telemetryAuthBody()}
    <div class="auth-mix-row flex w-full flex-wrap items-baseline gap-x-4 gap-y-1">
      {#if mixedAuth}
        <button type="button" aria-pressed={authFilter === 'codex'} onclick={() => toggleAuthFilter('codex')}
          class="inline-flex items-baseline gap-1.5 bg-transparent p-0 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {authFilter === 'codex' ? 'text-nexus-300 underline decoration-nexus-500 underline-offset-4' : 'text-zinc-50'}">
          <span class="auth-mix-metric nx-metric">{summary.codexCount}</span>
          <span class="auth-mix-unit nx-label text-zinc-400">CODEX</span>
        </button>
        <button type="button" aria-pressed={authFilter === 'siwc'} onclick={() => toggleAuthFilter('siwc')}
          class="inline-flex items-baseline gap-1.5 bg-transparent p-0 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {authFilter === 'siwc' ? 'text-nexus-300 underline decoration-nexus-500 underline-offset-4' : 'text-zinc-50'}">
          <span class="auth-mix-metric nx-metric">{summary.siwcCount}</span>
          <span class="auth-mix-unit nx-label text-zinc-400">CHATGPT</span>
        </button>
      {:else}
        <span class="inline-flex items-baseline gap-1.5 text-zinc-50">
          <span class="auth-mix-metric nx-metric">{summary.codexCount}</span>
          <span class="auth-mix-unit nx-label text-zinc-400">CODEX</span>
        </span>
        <span class="inline-flex items-baseline gap-1.5 text-zinc-50">
          <span class="auth-mix-metric nx-metric">{summary.siwcCount}</span>
          <span class="auth-mix-unit nx-label text-zinc-400">CHATGPT</span>
        </span>
      {/if}
    </div>
  {/snippet}

  <section class="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label={t('ui.telemetry.regionLabel')} data-testid="chatgpt-telemetry">
    <KpiCard fillHeight reserveFooter class="min-w-0 [container-type:inline-size]"
      label={t('ui.telemetry.available')}
      value={summary.available}
      unit={summary.total ? `/${summary.total}` : ''}
      tone={summary.available ? 'ok' : summary.total ? 'warn' : 'auto'}
      stripe={summary.attention ? 'amber' : summary.available ? 'emerald' : 'zinc'}
      data-testid="telemetry-available">
      {#snippet foot()}
        {#if summary.attention > 0}
          <button type="button" aria-pressed={statusFilter === 'attention'} onclick={() => toggleStatusFilter('attention')}
            class="inline-flex max-w-full items-center gap-1.5 truncate bg-transparent p-0 text-left text-xs text-amber-300 transition-colors hover:text-amber-200 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {statusFilter === 'attention' ? 'underline decoration-nexus-500 underline-offset-2' : ''}">
            <StatusDot status="warn" />
            <span class="truncate">{t('ui.telemetry.availableAttention', { count: summary.attention })}</span>
          </button>
        {:else}
          <span class="inline-flex max-w-full items-center gap-1.5 truncate text-xs text-zinc-400">
            <StatusDot status={summary.available ? 'ok' : 'idle'} />
            <span class="truncate">{t('ui.telemetry.availableClean')}</span>
          </span>
        {/if}
      {/snippet}
    </KpiCard>

    <KpiCard fillHeight reserveFooter class="min-w-0 [container-type:inline-size]"
      label={t('ui.telemetry.authMix')}
      stripe="orange"
      data-testid="telemetry-auth-mix">
      {@render telemetryAuthBody()}
      {#snippet foot()}
        <div class="truncate text-xs text-zinc-400" title={summary.total === 0 ? t('ui.telemetry.noAccounts') : summary.codexCount > 0 ? t('ui.telemetry.codexSupportsUsage', { count: summary.codexCount }) : t('ui.telemetry.siwcOnlyUsage')}>
          {summary.total === 0 ? t('ui.telemetry.noAccounts') : summary.codexCount > 0 ? t('ui.telemetry.codexSupportsUsage', { count: summary.codexCount }) : t('ui.telemetry.siwcOnlyUsage')}
        </div>
      {/snippet}
    </KpiCard>

    <KpiCard fillHeight reserveFooter class="min-w-0 [container-type:inline-size]"
      label={t('ui.telemetry.resetCredits')}
      value={summary.hasCreditData ? summary.totalResetCredits : '—'}
      unit={summary.hasCreditData ? t('ui.telemetry.cardsUnit') : ''}
      stripe={summary.pendingResetCount ? 'amber' : 'orange'}
      data-testid="telemetry-credits">
      {#snippet foot()}
        {#if summary.pendingResetCount > 0}
          <button type="button" aria-pressed={statusFilter === 'pending'} onclick={() => toggleStatusFilter('pending')}
            class="inline-flex max-w-full items-center gap-1.5 truncate bg-transparent p-0 text-left text-xs text-amber-300 transition-colors hover:text-amber-200 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {statusFilter === 'pending' ? 'underline decoration-nexus-500 underline-offset-2' : ''}">
            <StatusDot status="warn" />
            <span class="truncate">{t('ui.telemetry.resetCreditsPending', { count: summary.pendingResetCount })}</span>
          </button>
        {:else}
          <div class="truncate text-xs text-zinc-400" title={summary.codexCount > 0 ? t('ui.telemetry.creditAccounts', { active: accountsWithCredits, total: summary.codexCount }) : t('ui.telemetry.creditNoCodex')}>
            {summary.codexCount > 0 ? t('ui.telemetry.creditAccounts', { active: accountsWithCredits, total: summary.codexCount }) : t('ui.telemetry.creditNoCodex')}
          </div>
        {/if}
      {/snippet}
    </KpiCard>

    <KpiCard fillHeight reserveFooter class="min-w-0 [container-type:inline-size]"
      label={t('ui.telemetry.autoReset')}
      value={summary.autoResetActiveCount}
      unit={summary.codexCount ? `/${summary.codexCount}` : ''}
      stripe="orange"
      data-testid="telemetry-auto-reset">
      {#snippet foot()}
        <div class="truncate text-xs text-zinc-400" title={summary.codexCount > 0 ? t('ui.telemetry.autoResetBreakdown', { near: nearExpiryArmedCount, low: lowBalanceArmedCount }) : t('ui.telemetry.autoResetCodexOnly')}>
          {summary.codexCount > 0 ? t('ui.telemetry.autoResetBreakdown', { near: nearExpiryArmedCount, low: lowBalanceArmedCount }) : t('ui.telemetry.autoResetCodexOnly')}
        </div>
      {/snippet}
    </KpiCard>
  </section>

  {#if notice}
    <div role="alert" data-testid="accounts-error">
      <SystemAlertBar tone="danger" title={t(notice)}>
        <div slot="action"><Button variant="outline" size="sm" pending={refreshing} onclick={() => refreshAccounts(true)}>{#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refresh')}</Button></div>
      </SystemAlertBar>
    </div>
  {/if}

  {#if refreshing && !accounts.length}
    <PanelCard title={t('ui.accountsPageTitle')} corners={false} variant="flat"><LoadingIndicator label={t('ui.accountsLoading')} height="sm" /></PanelCard>
  {:else if !accounts.length}
    <PanelCard headless corners={false} variant="flat" stripe="zinc" flush>
      <BEmptyState
        framed={false}
        title={t('ui.emptyAccountsTitle')}
        description={t(notice ? 'ui.accountsFailed' : 'ui.noAccounts')}
      >
        {#snippet icon()}<UserRoundPlus class="h-5 w-5" aria-hidden="true" />{/snippet}
        {#snippet actions()}
          <Button onclick={notice ? refreshAccounts : () => openLogin()}>
            {#snippet icon()}{#if notice}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{:else}<Plus class="h-3.5 w-3.5" aria-hidden="true" />{/if}{/snippet}
            {t(notice ? 'ui.refresh' : 'ui.addAccount')}
          </Button>
        {/snippet}
      </BEmptyState>
    </PanelCard>
  {:else}
    <div class="flex flex-wrap items-center gap-2" role="group" aria-label={t('ui.searchPlaceholder')} data-testid="accounts-filters">
      <div class="relative min-w-0 flex-[1_1_16rem] sm:max-w-xs">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
        <Input size="sm" type="text" bind:value={query} aria-label={t('ui.searchPlaceholder')} placeholder={t('ui.searchPlaceholder')} class="pl-8 pr-7" data-testid="accounts-search" />
        {#if query}<button type="button" class="absolute right-1 top-1/2 -translate-y-1/2 p-1 text-zinc-400 transition-colors hover:text-zinc-200 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" aria-label={t('ui.clearFilter')} title={t('ui.clearFilter')} onclick={() => { query = ''; }}><X class="h-3.5 w-3.5" aria-hidden="true" /></button>{/if}
      </div>
      <BSegmentedControl options={statusOptions} bind:value={statusFilter} size="sm" ariaLabel={t('ui.filterStatusAll')} class="max-w-full shrink-0 overflow-x-auto" />
      {#if mixedAuth}<BSegmentedControl options={authOptions} bind:value={authFilter} size="sm" ariaLabel={t('ui.filterAuthAll')} class="max-w-full shrink-0 overflow-x-auto" />{/if}
      {#if filtersActive}
        <span class="inline-flex h-control-sm items-center px-1 font-mono text-xs tabular-nums text-zinc-400" data-testid="accounts-filter-count">{filtered.length} / {accounts.length}</span>
        <Button variant="ghost" size="sm" onclick={resetFilters}>{#snippet icon()}<X class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.resetFilters')}</Button>
      {/if}
    </div>

    {#if !filtered.length}
      <PanelCard headless corners={false} variant="flat" stripe="zinc" flush>
        <BEmptyState
          framed={false}
          size="sm"
          title={t('ui.filterEmptyTitle')}
          description={t('ui.filterEmptyHelp')}
        >
          {#snippet actions()}
            <Button variant="ghost" size="sm" onclick={resetFilters}>{t('ui.resetFilters')}</Button>
          {/snippet}
        </BEmptyState>
      </PanelCard>
    {:else}
      <div class="grid grid-cols-1 items-start gap-4 md:grid-cols-[repeat(auto-fill,minmax(min(100%,420px),1fr))]" data-testid="chatgpt-accounts-grid">
        {#each filtered as account (account.id)}
          {@const snapshot = usageFor(account)}
          {@const status = usageStatus(account)}
          {@const creditStatus = resetCardStatus(account)}
          {@const credits = sortedCredits(account)}
          {@const pending = pendingReset(account)}
          {@const count = authoritativeCreditCount(snapshot)}
          {@const staleCount = creditCountIsStale(snapshot, account)}
          {@const points = creditsPresentation(snapshot, account, !!usageErrors[account.id])}
          {@const needs = accountNeedsAttention(account, snapshot, !!usageErrors[account.id], !!pending, clock)}
          <div class="flex flex-col" data-testid="account-card" data-attention={needs ? 'true' : 'false'}>
            <AccountCard {account} {snapshot} {status} {creditStatus} {credits} {pending} {count} {staleCount} {clock} {points}
              formatPoints={(value: number) => formatCreditBalance(value, $locale ?? 'en')}
              referencesSummary={referenceCounts?.[account.id] ?? null}
              usageRefreshing={!!usageRefreshing[account.id]} actionBusy={actionBusy} {t} {dateText} {resetTime} {formatWindow} {windowLabel} {resetTypeLabel}
              onRefreshUsage={() => { if (!usageRefreshing[account.id]) void refreshUsage(account, true); }}
              onOpenReset={credit => openReset(account, credit)} onOpenPendingReset={() => openPendingReset(account)}
              onOpenAction={openAction} onOpenLogin={openLogin} />
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<AccountLoginDialog bind:open={loginOpen} {id} bind:kind bind:callback {methods} {session} {status} {url} {active} {starting} {submitting} {cancelling} {polling} notice={loginNotice}
  accountLabel={accounts.find(account => account.id === reauthRef)?.label ?? t('ui.account')} isReauth={reauthRef !== undefined} busy={starting || submitting || cancelling}
  {t} {dateText} onOpenChange={onLoginOpenChange} onStart={startLogin} onCancel={cancelLogin} onPoll={pollStatus} onSubmitCallback={submitCallback} onCopy={copy} />

{#snippet actionIcon(Icon: typeof Check)}
  <Icon class="h-3.5 w-3.5" aria-hidden="true" />
{/snippet}

{#snippet actionFooter()}
  {#if action !== 'references'}
    <Button form={`${id}-account-action`} type="submit" variant={action === 'delete' ? 'destructive' : 'default'}
      disabled={action === 'delete' && referenceNotice === 'ui.referencesLoading'} pending={actionBusy}>
      {#snippet icon()}{@render actionIcon(actionIcons[action] ?? Check)}{/snippet}
      {t(action === 'delete' ? 'ui.confirmDelete' : action === 'auto-reset' ? 'ui.saveAutoResetSettings' : 'ui.confirm')}
    </Button>
  {/if}
{/snippet}

<IndustrialDialog bind:open={actionOpen} busy={actionBusy} scrollBody closeLabel={t('ui.close')}
  footer={action === 'references' ? undefined : actionFooter}
  onOpenChange={(open) => { if (!open && !actionBusy) { referenceGeneration++; } }}
  title={t(actionTitles[action] ?? 'ui.more')} description={actionAccount?.label ?? ''}>
  {#snippet body()}
    {@const quota = t(`ui.quotaCycle.${actionAccount?.quotaCycle ?? 'weekOrMonth'}`)}
    <form id={`${id}-account-action`} onsubmit={confirmAction} class="space-y-4">
      {#if action === 'rename'}
        <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.accountName')}</span><Input bind:value={label} maxlength={128} required /></label>
      {/if}
      {#if action === 'auto-reset'}
        <div class="space-y-3">
          <section class="space-y-3 border border-carbon-600 bg-carbon-900/50 p-3.5" data-testid="strategy-near-expiry">
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0">
                <p class="nx-field-label">{t('ui.nearExpiryStrategy')}</p>
                <p class="mt-0.5 text-xs {autoResetLeadEnabled ? 'text-zinc-300' : 'text-zinc-500'}">{t(autoResetLeadEnabled ? 'ui.autoResetEnabled' : 'ui.autoResetDisabled', { minutes: autoResetLeadMinutes })}</p>
              </div>
              <IndustrialToggle bind:checked={autoResetLeadEnabled} label={t('ui.nearExpiryStrategy')} />
            </div>
            <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.leadMinutes')}</span>
              <div class="flex items-stretch">
                <div class="min-w-0 flex-1"><NumberInput bind:value={autoResetLeadMinutes} min={1} max={10080} required disabled={!autoResetLeadEnabled}
                  increaseLabel={t('ui.numberIncrease')} decreaseLabel={t('ui.numberDecrease')} invalidMessage={t('ui.invalidNumber')} /></div>
                <span class="inline-flex h-control-md shrink-0 items-center border border-l-0 border-carbon-500 bg-carbon-950 px-2.5 font-mono text-xs text-zinc-400">min</span>
              </div>
            </label>
          </section>
          <section class="space-y-3 border border-carbon-600 bg-carbon-900/50 p-3.5" data-testid="strategy-low-balance">
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0">
                <p class="nx-field-label">{t('ui.lowBalanceStrategy', { quota })}</p>
                <p class="mt-0.5 text-xs {autoResetLowBalanceEnabled ? 'text-zinc-300' : 'text-zinc-500'}">{t(autoResetLowBalanceEnabled ? 'ui.autoResetLowBalanceEnabled' : 'ui.autoResetLowBalanceDisabled', { quota, percent: autoResetRemainingPercent })}</p>
              </div>
              <IndustrialToggle bind:checked={autoResetLowBalanceEnabled} label={t('ui.lowBalanceStrategy', { quota })} />
            </div>
            <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.remainingPercent', { quota })}</span>
              <div class="flex items-stretch">
                <div class="min-w-0 flex-1"><NumberInput bind:value={autoResetRemainingPercent} min={0} max={100} required disabled={!autoResetLowBalanceEnabled}
                  increaseLabel={t('ui.numberIncrease')} decreaseLabel={t('ui.numberDecrease')} invalidMessage={t('ui.invalidNumber')} /></div>
                <span class="inline-flex h-control-md shrink-0 items-center border border-l-0 border-carbon-500 bg-carbon-950 px-2.5 font-mono text-xs text-zinc-400">%</span>
              </div>
            </label>
          </section>
          <p class="text-sm leading-relaxed text-pretty text-zinc-400">{t('ui.autoResetSettingsHelp', { quota })}</p>
          <p class="border border-amber-700/60 bg-carbon-900 p-3 text-sm leading-relaxed text-pretty text-amber-300">{t('ui.autoResetConsumptionWarning')}</p>
        </div>
      {/if}
      {#if ['delete', 'disable'].includes(action)}<p role="alert" class="border-l-2 border-amber-500 pl-2.5 text-sm leading-relaxed text-pretty text-amber-300">{t('ui.dangerHelp')}</p>{/if}
      {#if referenceNotice === 'ui.referencesLoading'}
        <LoadingIndicator label={t(referenceNotice)} size="sm" height="none" />
      {:else if referenceNotice}<p role="status" class="text-sm leading-relaxed text-pretty text-zinc-400">{t(referenceNotice)}</p>{/if}
      {#if references}
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border border-carbon-600 bg-carbon-950/60 p-3 text-sm">
          <dt class="nx-label">// {t('ui.referenceRevision')}</dt><dd class="font-mono text-zinc-200">R{references.revision}</dd>
          <dt class="nx-label">// {t('ui.referenceServices')}</dt>
          <dd class="flex flex-wrap gap-1.5">
            {#if references.services.length}
              {#each references.services as item (item.id)}
                <Button variant="outline" size="sm" class="max-w-full border-carbon-500" data-testid="reference-service-link" title={item.name}
                  onclick={() => openReference('service', item.name)}>{item.name}</Button>
              {/each}
            {:else}<span class="text-zinc-500">—</span>{/if}
          </dd>
          <dt class="nx-label">// {t('ui.referenceRoutes')}</dt>
          <dd class="flex flex-wrap gap-1.5">
            {#if references.routes.length}
              {#each references.routes as item (item.id)}
                <Button variant="outline" size="sm" class="max-w-full border-carbon-500" data-testid="reference-route-link" title={item.path}
                  onclick={() => openReference('route', item.path)}>{item.path}</Button>
              {/each}
            {:else}<span class="text-zinc-500">—</span>{/if}
          </dd>
        </dl>
        <p class="text-xs text-zinc-500">{t('ui.runtimeUnknown')}</p>
      {/if}
      {#if actionNotice}<p role="alert" class="text-sm leading-relaxed text-pretty text-red-300">{t(actionNotice)}</p>{/if}
    </form>
  {/snippet}
</IndustrialDialog>

<IndustrialDialog bind:open={resetOpen} busy={resetBusy} scrollBody closeLabel={t('ui.close')} title={t(resetNotice ? 'ui.resetRetryTitle' : 'ui.resetConfirmTitle')} description={resetAccount?.label ?? ''}
  onOpenChange={(open) => { if (!open && !resetBusy) resetNotice = ''; }}>
  {#snippet body()}
    <form id={`${id}-credit-reset`} onsubmit={confirmReset} class="space-y-3">
      {#if resetCredit}
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border border-carbon-600 bg-carbon-950/60 p-3 text-sm">
          <dt class="nx-label">// {t('ui.resetCards')}</dt><dd class="text-zinc-200">{resetTypeLabel(resetCredit.resetType)}</dd>
          {#if resetCredit.expiresAt !== undefined}<dt class="nx-label">// {t('ui.expiry')}</dt><dd class="tabular-nums text-zinc-400">{resetTime(resetCredit.expiresAt)}</dd>{/if}
        </dl>
      {/if}
      <p class="text-sm text-zinc-300">{t(resetNotice ? 'ui.resetRetryHelp' : 'ui.resetConfirmHelp')}</p>
      {#if resetNotice}<p role="alert" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t(resetNotice)}</p>{/if}
    </form>
  {/snippet}
  {#snippet footer()}
    <Button form={`${id}-credit-reset`} type="submit" pending={resetBusy}>
      {#snippet icon()}<Check class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t(resetNotice ? 'ui.retrySameCredit' : 'ui.confirmCredit')}
    </Button>
  {/snippet}
</IndustrialDialog>

<style>
  .auth-mix-metric { white-space: nowrap; }
  @container (max-width: 260px) {
    .auth-mix-metric { font-size: 1.7143rem; }
    .auth-mix-unit { letter-spacing: 0.06em; }
  }
  @container (max-width: 190px) {
    .auth-mix-row { column-gap: 0.625rem; row-gap: 0.25rem; }
    .auth-mix-metric { font-size: 1.4286rem; }
    .auth-mix-unit { font-size: 0.6429rem; }
  }
</style>
