<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { push } from 'svelte-spa-router';
  import { requestPluginControl } from '$api/client';
  import { getConfigSnapshot } from '$api/config';
  import { ServicesAPI, type Service } from '$api/services';
  import { accountReferences } from '$api/upstream-sources';
  import { sourceHandoffUrl, routeSourceHandoffUrl } from '$api/source-handoff';
  import { RoutesAPI, type Route } from '$api/routes';
  import { PanelCard, LoadingIndicator, IndustrialDialog, IndustrialToggle, SystemAlertBar, BSegmentedControl } from '$components/industrial';
  import { NumberInput } from '$components/ui/number-input';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import * as Select from '$components/ui/select';
  import { Close as ResetClose } from '$components/ui/dialog';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Plus from 'lucide-svelte/icons/plus';
  import Search from 'lucide-svelte/icons/search';
  import X from 'lucide-svelte/icons/x';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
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
    resetCardDisplayState, resetOutcome, errorText, errorCode, accountSourceId, canQueryUsage, loginMethods,
    authoritativeCreditCount, creditCountIsStale, accountNeedsAttention, summarizeAccounts, filterAccounts } from './account-model.js';
  import AccountCard from './AccountCard.svelte';
  import AccountLoginDialog from './AccountLoginDialog.svelte';

  type Account = ReturnType<typeof accountSummary>;
  type AccountUsage = ReturnType<typeof accountUsage>;
  type Credit = NonNullable<AccountUsage['resetCredits']['value']>['credits'][number];
  type UsageSnapshot = AccountUsage | { state: 'loading' | 'unavailable'; error?: boolean };
  type PendingReset = { credit: Credit; creditId: string; redeemRequestId: string; unknown: true; automatic?: boolean };
  type Session = { sessionId: string; expiresAt: number; userCode?: string; verificationUri?: string; authorizationUrl?: string };
  type StatusFilter = 'all' | 'available' | 'attention';
  type AuthFilter = 'all' | 'codex' | 'siwc';
  const pluginName = 'chatgpt-oauth';
  const id = $props.id();
  const t = (key: string, values: Record<string, string | number> = {}) => $isLoading ? '' : getPluginText(key, pluginName, (key, options) => $_(key, { ...options, values }));
  const dateText = (value: number) => new Date(value).toLocaleString($locale ?? 'en');
  const lifetime = new AbortController();
  const control = <T,>(method: 'GET' | 'POST', path: string, body?: unknown) => requestPluginControl<T>(pluginName, path, method, body, lifetime.signal);

  let accounts = $state<Account[]>([]), refreshing = $state(false), notice = $state('');
  let accountRefreshGeneration = 0;
  let query = $state(''), statusFilter = $state<StatusFilter>('all'), authFilter = $state<AuthFilter>('all');
  let loginOpen = $state(false), kind = $state('siwc'), reauthRef = $state<string | undefined>();
  let session = $state.raw<Session | null>(null), status = $state(''), callback = $state(''), loginNotice = $state('');
  let starting = $state(false), submitting = $state(false), cancelling = $state(false), polling = $state(false);
  let pollGeneration = 0, pollingGeneration: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let action = $state(''), actionAccount = $state<Account | null>(null), actionOpen = $state(false);
  let actionBusy = $state(false), label = $state(''), actionNotice = $state(''), referenceNotice = $state('');
  let autoResetLeadEnabled = $state(false), autoResetLeadMinutes = $state(30);
  let autoResetLowBalanceEnabled = $state(false), autoResetRemainingPercent = $state(10);
  let references = $state<(ReturnType<typeof accountReferences> & { revision: number }) | null>(null);
  let referenceGeneration = 0;
  let usageByAccount = $state<Record<string, UsageSnapshot>>({});
  let usageGeneration = $state<Record<string, number>>({});
  let usageRefreshing = $state<Record<string, boolean>>({});
  let usageErrors = $state<Record<string, boolean>>({});
  let clock = $state(Date.now());
  let usageTimer: ReturnType<typeof setInterval> | undefined;
  let useOpen = $state(false), useAccount = $state<Account | null>(null), services = $state<Service[]>([]);
  let serviceChoice = $state('new'), servicesLoading = $state(false), serviceError = $state('');
  let routeOpen = $state(false), routeAccount = $state<Account | null>(null), routes = $state<Route[]>([]);
  let routeChoice = $state('new'), routesLoading = $state(false), routeError = $state('');
  let routeGeneration = 0;
  let resetOpen = $state(false), resetAccount = $state<Account | null>(null), resetCredit = $state<Credit | null>(null);
  let resetRequestId = $state(''), resetBusy = $state(false), resetNotice = $state('');
  let pendingResetByAccount = $state<Record<string, PendingReset>>({});

  let active = $derived(session !== null && !terminal(status));
  let methods = $derived(loginMethods(reauthRef ? accounts.find(account => account.id === reauthRef) : undefined));
  let url = $derived(active ? verificationUrl(session?.verificationUri ?? session?.authorizationUrl, kind) : null);
  let summary = $derived(summarizeAccounts(accounts, usageByAccount, usageErrors, pendingResetByAccount, clock));
  let filtered = $derived(filterAccounts(accounts, { query, statusFilter, authFilter }, { usageByAccount, usageErrors, pendingResetByAccount, now: clock }));
  let filtersActive = $derived(!!query.trim() || statusFilter !== 'all' || authFilter !== 'all');
  let mixedAuth = $derived(summary.codexCount > 0 && summary.siwcCount > 0);
  let statusOptions = $derived($isLoading ? [] : [
    { value: 'all', label: t('ui.filterStatusAll'), count: summary.total },
    { value: 'available', label: t('ui.filterStatusAvailable'), count: summary.available },
    { value: 'attention', label: t('ui.filterStatusAttention'), count: summary.attention },
  ]);
  let authOptions = $derived($isLoading ? [] : [
    { value: 'all', label: t('ui.filterAuthAll') }, { value: 'codex', label: t('ui.filterAuthCodex') }, { value: 'siwc', label: t('ui.filterAuthSiwc') },
  ]);
  let availabilityDotClass = $derived(summary.available ? 'bg-emerald-400 shadow-glow-emerald' : summary.total ? 'bg-amber-400' : 'bg-zinc-600');
  let selectedService = $derived($isLoading ? undefined : { value: serviceChoice, label: serviceChoice === 'new' ? t('ui.newService') : services.find(service => service._uid === serviceChoice)?.name ?? serviceChoice });
  let selectedRoute = $derived(routes.find(route => route.path === routeChoice));
  let referencedRouteServices = $derived((selectedRoute?.service_references ?? []).map(reference => ({ id: reference.service_id,
    service: services.find(service => service._uid === reference.service_id) })));
  let routeSelection = $derived($isLoading ? undefined : { value: routeChoice, label: routeChoice === 'new' ? t('ui.newRoute') : selectedRoute?.path ?? routeChoice });
  const actionTitles: Record<string, string> = { rename: 'ui.renameTitle', disable: 'ui.disableTitle', enable: 'ui.enableTitle', delete: 'ui.deleteTitle', references: 'ui.referencesTitle', 'auto-reset': 'ui.autoResetSettingsTitle' };
  const actionIcons: Record<string, typeof Check> = { rename: Pencil, disable: PowerOff, enable: Power, delete: Trash2, references: Check, 'auto-reset': Check };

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
  async function refreshUsage(account: Account) {
    if (!eligibleForUsage(account)) return;
    const generation = nextUsageGeneration(account.id);
    usageRefreshing[account.id] = true;
    usageErrors[account.id] = false;
    if (!usageByAccount[account.id]) usageByAccount[account.id] = { state: 'loading' };
    await loadUsage(account, generation);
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
  async function refreshAccounts() {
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
      await refreshUsages(accounts, generation);
    } catch (error) { if (!lifetime.signal.aborted && generation === accountRefreshGeneration) notice = errorText(error); }
    finally { if (generation === accountRefreshGeneration) refreshing = false; }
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
      if (firstSuccess) { loginOpen = false; void refreshAccounts(); }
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
  async function copy(value: string) { loginNotice = (await copyToClipboard(value)) ? 'ui.copied' : 'ui.copyFailed'; }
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
      const refs = accountReferences(snapshot.config.logical_configuration, pluginName, account.id);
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
      if (result.outcome === 'reset_outcome_unknown') throw Object.assign(new Error('reset_outcome_unknown'), { code: 'reset_outcome_unknown' });
      delete pendingResetByAccount[resetAccount.id];
      resetOpen = false;
      await refreshUsage(resetAccount);
    } catch (error) {
      const code = errorCode(error);
      if (unknownResetError(code)) {
        resetNotice = `errors.${code}`;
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
    try {
      await control('POST', `/accounts/${action}`, { accountRef: actionAccount.id, ...(action === 'rename' ? { label: label.trim() } : {}),
        ...(action === 'auto-reset' ? { enabled: autoResetLeadEnabled, leadMinutes: autoResetLeadMinutes,
          lowBalanceEnabled: autoResetLowBalanceEnabled, remainingPercent: autoResetRemainingPercent } : {}) });
      if (generation === referenceGeneration) actionOpen = false;
      await refreshAccounts();
    } catch (error) { actionNotice = errorText(error); }
    finally { actionBusy = false; }
  }
  async function loadServices() {
    servicesLoading = true; serviceError = '';
    try { services = await ServicesAPI.list(); }
    catch { serviceError = 'ui.servicesFailed'; }
    finally { servicesLoading = false; }
  }
  function openUse(account: Account) {
    if (!account.available) return;
    routeOpen = false;
    useAccount = account; serviceChoice = 'new'; services = []; useOpen = true; void loadServices();
  }
  async function continueToService() {
    if (!useAccount?.available || servicesLoading || serviceError) return;
    const existing = services.find(service => service._uid === serviceChoice);
    if (serviceChoice !== 'new' && !existing) { serviceError = 'ui.serviceMissing'; return; }
    const handoff = { sourcePlugin: pluginName, sourceId: accountSourceId(useAccount), accountRef: useAccount.id,
      mode: existing ? 'existing' as const : 'new' as const, ...(existing ? { serviceId: existing._uid } : {}) };
    useOpen = false; loginOpen = false; clearSecrets();
    await tick(); // Flush the dialog close before navigation unmounts the account page.
    if (lifetime.signal.aborted) return;
    void push(sourceHandoffUrl(handoff, existing?.name));
  }
  async function loadRoutes() {
    const generation = ++routeGeneration;
    routesLoading = true; routeError = '';
    try { const [loaded, loadedServices] = await Promise.all([RoutesAPI.list(), ServicesAPI.list()]); if (generation === routeGeneration) { routes = loaded; services = loadedServices; } }
    catch { if (generation === routeGeneration) routeError = 'ui.routesFailed'; }
    finally { if (generation === routeGeneration) routesLoading = false; }
  }
  function openRoute(account: Account) {
    if (!account.available) return;
    useOpen = false;
    routeAccount = account; routeChoice = 'new'; routes = []; routeOpen = true; void loadRoutes();
  }
  async function continueToRoute() {
    if (!routeAccount?.available || routesLoading || routeError) return;
    if (routeChoice !== 'new' && !selectedRoute?._uid) { routeError = 'ui.routeMissing'; return; }
    const handoff = { sourcePlugin: pluginName, sourceId: accountSourceId(routeAccount), accountRef: routeAccount.id,
      mode: selectedRoute ? 'existing' as const : 'new' as const,
      ...(selectedRoute ? { routeId: selectedRoute._uid } : {}) };
    routeOpen = false; loginOpen = false; clearSecrets();
    await tick();
    if (lifetime.signal.aborted) return;
    void push(routeSourceHandoffUrl(handoff, selectedRoute?.path));
  }
  async function editReferencedService(serviceId: string) {
    const service = services.find(service => service._uid === serviceId);
    if (!service) return;
    routeOpen = false;
    await tick();
    if (!lifetime.signal.aborted) void push(`/services/edit/${encodeURIComponent(service.name)}`);
  }
  function resetFilters() { query = ''; statusFilter = 'all'; authFilter = 'all'; }
  function invalidatePolling() { pollGeneration += 1; clearTimeout(timer); timer = undefined; }
  function clearSession() { invalidatePolling(); clearSecrets(); session = null; status = ''; }
  function onLoginOpenChange(open: boolean) { if (!open) callback = ''; }
  onMount(() => { usageTimer = setInterval(() => { clock = Date.now(); }, 30000); void refreshAccounts(); return () => { lifetime.abort(); clearSession(); if (usageTimer) clearInterval(usageTimer); }; });
</script>

<svelte:window onpagehide={clearSession} />

<div class="nx-page space-y-5 py-5 pb-8" data-testid="chatgpt-accounts-page">
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex min-w-0 items-center gap-3">
      <span class="nx-stripe shrink-0" aria-hidden="true"></span>
      <div class="min-w-0 space-y-1">
        <p class="nx-label">// {t('ui.pageSection')}</p>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{t('ui.accountsPageTitle')}</h1>
        <p class="text-sm text-zinc-400">{t('plugin.description')}</p>
      </div>
    </div>
    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <Button variant="secondary" pending={refreshing} onclick={refreshAccounts}>
        {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refresh')}
      </Button>
      <Button onclick={() => openLogin()} data-testid="accounts-add">
        {#snippet icon()}<Plus class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.addAccount')}
      </Button>
    </div>
  </header>

  <section class="grid grid-cols-2 divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900 lg:grid-cols-4 lg:divide-x lg:divide-y-0" aria-label={t('ui.telemetry.available')} data-testid="chatgpt-telemetry">
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600" data-testid="telemetry-available">
      <span class="nx-label">// {t('ui.telemetry.available')}</span>
      <div class="flex items-baseline gap-2">
        <span class={`h-1.5 w-1.5 shrink-0 ${availabilityDotClass}`} aria-hidden="true"></span>
        <span class="nx-display text-xl text-zinc-50 tabular-nums">{summary.available}<span class="text-sm text-zinc-500">/{summary.total}</span></span>
      </div>
      <span class={`text-xs ${summary.attention ? 'text-amber-300' : 'text-zinc-500'}`}>{summary.attention ? t('ui.telemetry.availableAttention', { count: summary.attention }) : t('ui.telemetry.availableClean')}</span>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-b max-lg:border-carbon-600" data-testid="telemetry-auth-mix">
      <span class="nx-label">// {t('ui.telemetry.authMix')}</span>
      <div class="flex items-baseline gap-3 font-mono text-sm tabular-nums">
        <span class="text-zinc-100"><span class="nx-display text-lg">{summary.codexCount}</span> <span class="text-2xs text-zinc-400">CODEX</span></span>
        <span class="text-zinc-100"><span class="nx-display text-lg">{summary.siwcCount}</span> <span class="text-2xs text-zinc-400">CHATGPT</span></span>
      </div>
      <span class="text-xs text-zinc-500">{t('ui.authMethod', { method: `${summary.codexCount} / ${summary.siwcCount}` })}</span>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600" data-testid="telemetry-credits">
      <span class="nx-label">// {t('ui.telemetry.resetCredits')}</span>
      <span class="nx-display text-xl text-zinc-50 tabular-nums">{summary.hasCreditData ? summary.totalResetCredits : '—'}</span>
      <span class={`text-xs ${summary.pendingResetCount ? 'text-amber-300' : 'text-zinc-500'}`}>{summary.pendingResetCount ? t('ui.telemetry.resetCreditsPending', { count: summary.pendingResetCount }) : t('ui.resetCardCountAvailable', { count: summary.hasCreditData ? summary.totalResetCredits : 0 })}</span>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3" data-testid="telemetry-auto-reset">
      <span class="nx-label">// {t('ui.telemetry.autoReset')}</span>
      <span class="nx-display text-xl text-zinc-50 tabular-nums">{summary.autoResetActiveCount}<span class="text-sm text-zinc-500">/{summary.codexCount}</span></span>
      <span class="text-xs text-zinc-500">{t('ui.telemetry.autoResetSummary', { active: summary.autoResetActiveCount, total: summary.codexCount })}</span>
    </div>
  </section>

  {#if notice}
    <div role="alert" data-testid="accounts-error">
      <SystemAlertBar tone="danger" title={t(notice)}>
        <div slot="action"><Button variant="outline" size="sm" pending={refreshing} onclick={refreshAccounts}>{#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refresh')}</Button></div>
      </SystemAlertBar>
    </div>
  {/if}

  {#if refreshing && !accounts.length}
    <PanelCard title={t('ui.accountsPageTitle')} corners={false} variant="flat"><LoadingIndicator label={t('ui.accountsLoading')} height="sm" /></PanelCard>
  {:else if !accounts.length}
    <PanelCard headless corners={false} variant="flat" stripe="zinc">
      <div class="flex flex-col items-center gap-3 py-10 text-center">
        <UserRoundPlus class="h-8 w-8 text-zinc-500" aria-hidden="true" />
        <h2 class="text-base font-semibold text-zinc-100">{t('ui.emptyAccountsTitle')}</h2>
        <p class="max-w-md text-sm text-zinc-400">{t(notice ? 'ui.accountsFailed' : 'ui.noAccounts')}</p>
        <Button onclick={notice ? refreshAccounts : () => openLogin()}>
          {#snippet icon()}{#if notice}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{:else}<Plus class="h-3.5 w-3.5" aria-hidden="true" />{/if}{/snippet}
          {t(notice ? 'ui.refresh' : 'ui.addAccount')}
        </Button>
      </div>
    </PanelCard>
  {:else}
    <div class="flex flex-wrap items-center gap-2" role="group" aria-label={t('ui.searchPlaceholder')} data-testid="accounts-filters">
      <div class="relative min-w-0 flex-[1_1_16rem] sm:max-w-xs">
        <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
        <Input type="text" bind:value={query} aria-label={t('ui.searchPlaceholder')} placeholder={t('ui.searchPlaceholder')} class="pl-9 pr-9" data-testid="accounts-search" />
        {#if query}<div class="absolute right-0.5 top-1/2 -translate-y-1/2"><Button variant="ghost" size="icon-sm" aria-label={t('ui.clearFilter')} title={t('ui.clearFilter')} onclick={() => { query = ''; }}><X class="h-3.5 w-3.5" aria-hidden="true" /></Button></div>{/if}
      </div>
      <BSegmentedControl options={statusOptions} bind:value={statusFilter} size="sm" ariaLabel={t('ui.filterStatusAll')} class="shrink-0" />
      {#if mixedAuth}<BSegmentedControl options={authOptions} bind:value={authFilter} size="sm" ariaLabel={t('ui.filterAuthAll')} class="shrink-0" />{/if}
      {#if filtersActive}
        <span class="font-mono text-2xs tabular-nums text-zinc-400" data-testid="accounts-filter-count">{filtered.length} / {accounts.length}</span>
        <Button variant="ghost" size="sm" onclick={resetFilters}>{#snippet icon()}<X class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.resetFilters')}</Button>
      {/if}
    </div>

    {#if !filtered.length}
      <PanelCard headless corners={false} variant="flat" stripe="zinc">
        <div class="space-y-2 px-4 py-8 text-center">
          <h2 class="text-base font-semibold text-zinc-100">{t('ui.filterEmptyTitle')}</h2>
          <p class="text-sm text-zinc-400">{t('ui.filterEmptyHelp')}</p>
          <Button variant="ghost" size="sm" onclick={resetFilters}>{t('ui.resetFilters')}</Button>
        </div>
      </PanelCard>
    {:else}
      <div class="grid grid-cols-1 gap-4 md:grid-cols-[repeat(auto-fill,minmax(min(100%,420px),1fr))]" data-testid="chatgpt-accounts-grid">
        {#each filtered as account (account.id)}
          {@const snapshot = usageFor(account)}
          {@const status = usageStatus(account)}
          {@const creditStatus = resetCardStatus(account)}
          {@const credits = sortedCredits(account)}
          {@const pending = pendingReset(account)}
          {@const count = authoritativeCreditCount(snapshot)}
          {@const staleCount = creditCountIsStale(snapshot, account)}
          {@const needs = accountNeedsAttention(account, snapshot, !!usageErrors[account.id], !!pending, clock)}
          <div class="flex flex-col" data-testid="account-card" data-attention={needs ? 'true' : 'false'}>
            <AccountCard {account} {snapshot} {status} {creditStatus} {credits} {pending} {count} {staleCount} {clock}
              usageRefreshing={!!usageRefreshing[account.id]} actionBusy={actionBusy} {t} {dateText} {resetTime} {formatWindow} {windowLabel} {resetTypeLabel}
              onRefreshUsage={() => { if (!usageRefreshing[account.id]) void refreshUsage(account); }}
              onOpenReset={credit => openReset(account, credit)} onOpenPendingReset={() => openPendingReset(account)}
              onOpenAction={openAction} onOpenLogin={openLogin} onOpenUse={() => openUse(account)} onOpenRoute={() => openRoute(account)} />
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<AccountLoginDialog bind:open={loginOpen} {id} bind:kind bind:callback {methods} {session} {status} {url} {active} {starting} {submitting} {cancelling} {polling} notice={loginNotice}
  accountLabel={accounts.find(account => account.id === reauthRef)?.label ?? t('ui.account')} isReauth={reauthRef !== undefined} busy={starting}
  {t} {dateText} onOpenChange={onLoginOpenChange} onStart={startLogin} onCancel={cancelLogin} onPoll={pollStatus} onSubmitCallback={submitCallback} onCopy={copy} />

{#snippet actionIcon(Icon: typeof Check)}
  <Icon class="h-3.5 w-3.5" aria-hidden="true" />
{/snippet}

<IndustrialDialog bind:open={actionOpen} busy={actionBusy} scrollBody closeLabel={t('ui.close')}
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
              <div class="min-w-0"><p class="nx-field-label">{t('ui.nearExpiryStrategy')}</p><p class="mt-0.5 text-xs text-zinc-400">{t('ui.autoResetSettingsHelp', { quota })}</p></div>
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
              <div class="min-w-0"><p class="nx-field-label">{t('ui.lowBalanceStrategy', { quota })}</p><p class="mt-0.5 text-xs text-zinc-400">{t('ui.autoResetLowBalanceEnabled', { quota, percent: autoResetRemainingPercent })}</p></div>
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
          <p class="border border-amber-700/60 bg-carbon-900 p-3 text-sm text-amber-300">{t('ui.autoResetConsumptionWarning')}</p>
        </div>
      {/if}
      {#if ['delete', 'disable'].includes(action)}<p role="alert" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.dangerHelp')}</p>{/if}
      {#if referenceNotice}<p role="status" class="text-sm text-zinc-400">{t(referenceNotice)}</p>{/if}
      {#if references}
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border border-carbon-600 bg-carbon-950/60 p-3 text-sm">
          <dt class="nx-label">// {t('ui.referenceRevision')}</dt><dd class="font-mono text-zinc-200">R{references.revision}</dd>
          <dt class="nx-label">// {t('ui.referenceServices')}</dt>
          <dd class="break-all text-zinc-300">{#if references.services.length}{references.services.map(item => item.name).join(', ')}{:else}<span class="text-zinc-500">—</span>{/if}</dd>
          <dt class="nx-label">// {t('ui.referenceRoutes')}</dt>
          <dd class="break-all text-zinc-300">{#if references.routes.length}{references.routes.map(item => item.path).join(', ')}{:else}<span class="text-zinc-500">—</span>{/if}</dd>
          {#if references.global}<dt class="nx-label">// GLOBAL</dt><dd class="text-zinc-300">{t('ui.globalReference')}</dd>{/if}
        </dl>
        <p class="text-xs text-zinc-500">{t('ui.runtimeUnknown')}</p>
      {/if}
      {#if actionNotice}<p role="alert" class="text-sm text-red-300">{t(actionNotice)}</p>{/if}
    </form>
  {/snippet}
  {#snippet footer()}
    {#if action !== 'references'}
      <Button form={`${id}-account-action`} type="submit" variant={action === 'delete' ? 'destructive' : 'default'} pending={actionBusy}>
        {#snippet icon()}{@render actionIcon(actionIcons[action] ?? Check)}{/snippet}
        {t(action === 'delete' ? 'ui.confirmDelete' : action === 'auto-reset' ? 'ui.saveAutoResetSettings' : 'ui.confirm')}
      </Button>
    {/if}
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
    <ResetClose asChild let:builder><Button variant="outline" builders={[builder]} disabled={resetBusy}>{#snippet icon()}<X class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.cancel')}</Button></ResetClose>
    <Button form={`${id}-credit-reset`} type="submit" pending={resetBusy}>
      {#snippet icon()}<Check class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t(resetNotice ? 'ui.retrySameCredit' : 'ui.confirmCredit')}
    </Button>
  {/snippet}
</IndustrialDialog>

<IndustrialDialog bind:open={useOpen} closeLabel={t('ui.close')} title={t('ui.useService')} description={t('ui.useDescription', { label: useAccount?.label ?? '' })}>
  {#snippet body()}
    <div class="space-y-1.5"><span class="nx-field-label">{t('ui.chooseService')}</span>
      <Select.Root selected={selectedService} onSelectedChange={(next) => serviceChoice = next?.value ?? 'new'}>
        <Select.Trigger class="w-full" aria-label={t('ui.chooseService')} disabled={servicesLoading}><Select.Value placeholder={t('ui.chooseService')} /></Select.Trigger>
        <Select.Content><Select.Item value="new" label={t('ui.newService')}>{t('ui.newService')}</Select.Item>{#each services.filter(service => service._uid) as service (service._uid)}<Select.Item value={service._uid!} label={service.name}>{service.name}</Select.Item>{/each}</Select.Content>
      </Select.Root>
    </div>
    {#if servicesLoading}<p role="status" class="text-sm text-zinc-400">{t('ui.servicesLoading')}</p>{/if}
    <p class="text-sm text-zinc-400">{t('ui.useHelp')}</p>
    {#if serviceError}<p role="alert" class="text-sm text-red-300">{t(serviceError)}</p><Button variant="outline" pending={servicesLoading} onclick={loadServices}>{#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.reloadServices')}</Button>{/if}
  {/snippet}
  {#snippet footer()}
    <Button disabled={servicesLoading || !!serviceError} pending={servicesLoading} onclick={continueToService}>{#snippet icon()}<ArrowRight class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.continue')}</Button>
  {/snippet}
</IndustrialDialog>

<IndustrialDialog bind:open={routeOpen} closeLabel={t('ui.close')} title={t('ui.useRoute')} description={t('ui.routeDescription', { label: routeAccount?.label ?? '' })}>
  {#snippet body()}
    <div class="space-y-1.5"><span class="nx-field-label">{t('ui.chooseRoute')}</span>
      <Select.Root selected={routeSelection} onSelectedChange={(next) => routeChoice = next?.value ?? 'new'}>
        <Select.Trigger class="w-full" aria-label={t('ui.chooseRoute')} disabled={routesLoading}><Select.Value placeholder={t('ui.chooseRoute')} /></Select.Trigger>
        <Select.Content><Select.Item value="new" label={t('ui.newRoute')}>{t('ui.newRoute')}</Select.Item>{#each routes.filter(route => route._uid) as route (route._uid)}<Select.Item value={route.path} label={route.path}>{route.path}</Select.Item>{/each}</Select.Content>
      </Select.Root>
    </div>
    {#if routesLoading}<p role="status" class="text-sm text-zinc-400">{t('ui.routesLoading')}</p>{/if}
    {#if referencedRouteServices.length}
      <div class="space-y-2 border-l-2 border-carbon-600 bg-carbon-900 px-3 py-2 text-sm text-zinc-400">
        <p>{t('ui.routeUsesService', { name: referencedRouteServices.map(reference => reference.service?.name ?? reference.id).join(', ') })}</p>
        {#each referencedRouteServices as reference (reference.id)}
          <Button variant="outline" size="sm" disabled={!reference.service} onclick={() => editReferencedService(reference.id)}>{#snippet icon()}<ArrowRight class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.editReferencedService')} · {reference.service?.name ?? reference.id}</Button>
        {/each}
      </div>
    {:else}<p class="text-sm text-zinc-400">{t('ui.routeHelp')}</p>{/if}
    {#if routeError}<p role="alert" class="text-sm text-red-300">{t(routeError)}</p><Button variant="outline" pending={routesLoading} onclick={loadRoutes}>{#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.reloadRoutes')}</Button>{/if}
  {/snippet}
  {#snippet footer()}
    <Button disabled={!routeAccount?.available || routesLoading || !!routeError} pending={routesLoading} onclick={continueToRoute}>{#snippet icon()}<ArrowRight class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.continueRoute')}</Button>
  {/snippet}
</IndustrialDialog>
