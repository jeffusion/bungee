<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { push } from 'svelte-spa-router';
  import { requestPluginControl } from '$api/client';
  import { getConfigSnapshot } from '$api/config';
  import { ServicesAPI, type Service } from '$api/services';
  import { accountReferences } from '$api/upstream-sources';
  import { sourceHandoffUrl, routeSourceHandoffUrl } from '$api/source-handoff';
  import { RoutesAPI, type Route } from '$api/routes';
  import { PanelCard, MetricBar, StatusBadge, LoadingIndicator, IndustrialDialog, IndustrialToggle } from '$components/industrial';
  import { NumberInput } from '$components/ui/number-input';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Plus from 'lucide-svelte/icons/plus';
  import Server from 'lucide-svelte/icons/server';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Ellipsis from 'lucide-svelte/icons/ellipsis';
  import Pencil from 'lucide-svelte/icons/pencil';
  import LogIn from 'lucide-svelte/icons/log-in';
  import Power from 'lucide-svelte/icons/power';
  import PowerOff from 'lucide-svelte/icons/power-off';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import Link2 from 'lucide-svelte/icons/link-2';
  import Copy from 'lucide-svelte/icons/copy';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Send from 'lucide-svelte/icons/send';
  import X from 'lucide-svelte/icons/x';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import Check from 'lucide-svelte/icons/check';
  import * as Select from '$components/ui/select';
  import * as RadioGroup from '$components/ui/radio-group';
  import { _, locale } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { copyToClipboard } from '$utils/clipboard';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import { Close as ResetClose } from '$components/ui/dialog';
  import { loginStates, accountStates, terminal, verificationUrl, loginStatus, parseLoginStart, accountSummary, accountUsage, usageDisplayState, resetCardDisplayState, resetOutcome, errorText, errorCode, accountSourceId, canQueryUsage, loginMethods } from './account-model.js';

  type Account = ReturnType<typeof accountSummary>;
  type AccountUsage = ReturnType<typeof accountUsage>;
  type Credit = NonNullable<AccountUsage['resetCredits']['value']>['credits'][number];
  type UsageSnapshot = AccountUsage | { state: 'loading' | 'unavailable'; error?: boolean };
  type PendingReset = { credit: Credit; creditId: string; redeemRequestId: string; unknown: true; automatic?: boolean };
  type Session = { sessionId: string; expiresAt: number; userCode?: string; verificationUri?: string; authorizationUrl?: string };
  const pluginName = 'chatgpt-oauth';
  const id = $props.id();
  const t = (key: string, values: Record<string, string | number> = {}) => $isLoading ? '' : getPluginText(key, pluginName, (key, options) => $_(key, { ...options, values }));
  const dateText = (value: number) => new Date(value).toLocaleString($locale ?? 'en');
  const lifetime = new AbortController();
  const control = <T,>(method: 'GET' | 'POST', path: string, body?: unknown) => requestPluginControl<T>(pluginName, path, method, body, lifetime.signal);
  let accounts = $state<Account[]>([]), refreshing = $state(false), notice = $state('');
  let accountRefreshGeneration = 0;
  let loginOpen = $state(false), kind = $state('siwc'), reauthRef = $state<string | undefined>();
  let session = $state.raw<Session | null>(null), status = $state(''), callback = $state(''), loginNotice = $state('');
  let starting = $state(false), submitting = $state(false), cancelling = $state(false), polling = $state(false);
  let pollGeneration = 0, pollingGeneration: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = $derived(session !== null && !terminal(status));
  let methods = $derived(loginMethods(reauthRef ? accounts.find(account => account.id === reauthRef) : undefined));
  let url = $derived(active ? verificationUrl(session?.verificationUri ?? session?.authorizationUrl, kind) : null);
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
  const actionTitles: Record<string, string> = { rename: 'ui.renameTitle', disable: 'ui.disableTitle', enable: 'ui.enableTitle', delete: 'ui.deleteTitle', references: 'ui.referencesTitle' };
  const actionIcons: Record<string, typeof Check> = { rename: Pencil, disable: PowerOff, enable: Power, delete: Trash2, references: Link2 };
  let useOpen = $state(false), useAccount = $state<Account | null>(null), services = $state<Service[]>([]);
  let serviceChoice = $state('new'), servicesLoading = $state(false), serviceError = $state('');
  let selectedService = $derived($isLoading ? undefined : { value: serviceChoice, label: serviceChoice === 'new' ? t('ui.newService') : services.find(service => service._uid === serviceChoice)?.name ?? serviceChoice });
  let routeOpen = $state(false), routeAccount = $state<Account | null>(null), routes = $state<Route[]>([]);
  let routeChoice = $state('new'), routesLoading = $state(false), routeError = $state('');
  let routeGeneration = 0;
  let selectedRoute = $derived(routes.find(route => route.path === routeChoice));
  let referencedRouteServices = $derived((selectedRoute?.service_references ?? []).map(reference => ({id:reference.service_id,
    service:services.find(service => service._uid === reference.service_id)})));
  let routeSelection = $derived($isLoading ? undefined : { value: routeChoice, label: routeChoice === 'new' ? t('ui.newRoute') : selectedRoute?.path ?? routeChoice });
  let resetOpen = $state(false), resetAccount = $state<Account | null>(null), resetCredit = $state<Credit | null>(null);
  let resetRequestId = $state(''), resetBusy = $state(false), resetNotice = $state('');
  let pendingResetByAccount = $state<Record<string, PendingReset>>({});

  function eligibleForUsage(account: Account) {
    return canQueryUsage(account);
  }
  function usageFor(account: Account): UsageSnapshot {
    return usageByAccount[account.id] ?? { state: 'loading' };
  }
  function usageStatus(account: Account) {
    if (!eligibleForUsage(account)) return 'skipped';
    return usageDisplayState(usageFor(account), !!usageErrors[account.id], clock);
  }
  function resetCardStatus(account: Account) {
    const snapshot = usageFor(account);
    return !eligibleForUsage(account) && 'usage' in snapshot && (snapshot.usage.value || snapshot.resetCredits.value)
      ? 'stale' : resetCardDisplayState(snapshot, !!usageErrors[account.id]);
  }
  function countIsStale(snapshot: UsageSnapshot, account?: Account) {
    if (!('usage' in snapshot)) return false;
    if (account && !eligibleForUsage(account) && (snapshot.usage.value || snapshot.resetCredits.value)) return true;
    if (snapshot.resetCredits.state === 'fresh' && snapshot.resetCredits.value?.availableCount !== undefined) return false;
    if (snapshot.usage.state === 'fresh' && snapshot.usage.value?.availableCount !== undefined) return false;
    if (snapshot.resetCredits.state === 'stale' && snapshot.resetCredits.value?.availableCount !== undefined) return true;
    return snapshot.usage.state === 'stale' && snapshot.usage.value?.availableCount !== undefined;
  }
  function windowExpired(window: { resetAt?: unknown }) {
    void clock;
    return typeof window.resetAt === 'number' && window.resetAt <= clock;
  }
  function usageStatusVariant(status: string): 'fault' | 'standby' | 'muted' {
    if (status === 'failed' || status === 'refreshFailed') return 'fault';
    if (status === 'stale' || status === 'expired' || status === 'partialExpired') return 'standby';
    return 'muted';
  }
  function authoritativeCount(snapshot: UsageSnapshot) {
    if (!('usage' in snapshot)) return undefined;
    if (snapshot.resetCredits.state === 'fresh' && snapshot.resetCredits.value?.availableCount !== undefined) return snapshot.resetCredits.value.availableCount;
    if (snapshot.usage.state === 'fresh' && snapshot.usage.value?.availableCount !== undefined) return snapshot.usage.value.availableCount;
    if (snapshot.resetCredits.state === 'stale' && snapshot.resetCredits.value?.availableCount !== undefined) return snapshot.resetCredits.value.availableCount;
    if (snapshot.usage.state === 'stale' && snapshot.usage.value?.availableCount !== undefined) return snapshot.usage.value.availableCount;
    return undefined;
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
  function relativeTime(value: number) {
    void clock;
    const seconds = Math.round((value - Date.now()) / 1000);
    const absolute = Math.abs(seconds);
    const divisor = absolute < 60 ? 1 : absolute < 3600 ? 60 : absolute < 86400 ? 3600 : 86400;
    const unit = divisor === 1 ? 'second' : divisor === 60 ? 'minute' : divisor === 3600 ? 'hour' : 'day';
    return new Intl.RelativeTimeFormat($locale ?? 'en', { numeric: 'auto' }).format(Math.round(seconds / divisor), unit);
  }
  function resetTime(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value) ? `${dateText(value)} · ${relativeTime(value)}` : '';
  }
  function sortedCredits(account: Account) {
    const snapshot = usageFor(account);
    if (!('resetCredits' in snapshot) || !snapshot.resetCredits.value) return [];
    return [...snapshot.resetCredits.value.credits].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  }
  function canReset(account: Account, credit: Credit) {
    const snapshot = usageFor(account);
    return eligibleForUsage(account) && account.available && 'usage' in snapshot && snapshot.resetCredits.state === 'fresh'
      && !!snapshot.resetCredits.value && snapshot.resetCredits.value.availableCount > 0 && credit.status === 'available';
  }
  function resetTypeLabel(resetType: unknown) {
    return t(resetType === 'codex_rate_limits' ? 'ui.codexRateLimitReset' : 'ui.genericRateLimitReset');
  }
  function pendingReset(account: Account) {
    return pendingResetByAccount[account.id];
  }
  function unknownResetError(code: string) {
    return code === 'reset_outcome_unknown' || code === 'reset_in_progress';
  }
  function nextUsageGeneration(accountRef: string) {
    const generation = (usageGeneration[accountRef] ?? 0) + 1;
    usageGeneration[accountRef] = generation;
    return generation;
  }
  function isCurrentUsage(accountRef: string, generation: number) {
    return usageGeneration[accountRef] === generation;
  }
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
    invalidatePolling(); session = null; status = ''; callback = ''; loginNotice = ''; reauthRef = accountRef; kind = loginMethods(accountRef ? accounts.find(account => account.id === accountRef) : undefined)[0];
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
  async function copy(value: string) {
    loginNotice = (await copyToClipboard(value)) ? 'ui.copied' : 'ui.copyFailed';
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
      const refs = accountReferences(snapshot.config.logical_configuration, pluginName, account.id);
      if (generation !== referenceGeneration) return;
      references = { ...refs, revision: snapshot.revision }; referenceNotice = '';
    } catch { if (generation === referenceGeneration) referenceNotice = 'ui.referencesFailed'; }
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
    try { const [loaded,loadedServices] = await Promise.all([RoutesAPI.list(),ServicesAPI.list()]); if (generation === routeGeneration) { routes = loaded; services = loadedServices; } }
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
  async function editReferencedService(serviceId:string) {
    const service = services.find(service => service._uid === serviceId);
    if (!service) return;
    routeOpen = false;
    await tick();
    if (!lifetime.signal.aborted) void push(`/services/edit/${encodeURIComponent(service.name)}`);
  }
  function invalidatePolling() { pollGeneration += 1; clearTimeout(timer); timer = undefined; }
  function clearSession() { invalidatePolling(); clearSecrets(); session = null; status = ''; }
  onMount(() => { usageTimer = setInterval(() => { clock = Date.now(); }, 30000); void refreshAccounts(); return () => { lifetime.abort(); clearSession(); if (usageTimer) clearInterval(usageTimer); }; });
</script>

<svelte:window onpagehide={clearSession} />

{#snippet actionIcon(Icon: typeof Check, busy = false)}
  <span class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center" aria-hidden="true">
    {#if busy}<LoadingIndicator size="xs" centered={false} label="" />{:else}<Icon class="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />{/if}
  </span>
{/snippet}

<div class="p-3 sm:p-4 space-y-3" data-testid="chatgpt-accounts-page">
  <header class="flex items-center gap-3">
    <span class="nx-stripe" aria-hidden="true"></span>
    <div><p class="nx-label">// CHATGPT OAUTH</p><h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{t('ui.accountsPageTitle')}</h1></div>
  </header>
  <div class="flex flex-wrap items-center justify-between gap-3">
    <p class="text-sm text-zinc-400">{t('ui.accountCount', { available: accounts.filter(account => account.available).length, total: accounts.length })}</p>
    <div class="flex gap-2"><Button variant="outline" disabled={refreshing} aria-busy={refreshing} onclick={refreshAccounts}>{@render actionIcon(RefreshCw, refreshing)}{t('ui.refresh')}</Button><Button onclick={() => openLogin()}>{@render actionIcon(Plus)}{t('ui.addAccount')}</Button></div>
  </div>
  {#if notice}<p role="alert" class="text-sm text-red-300">{t(notice)}</p>{/if}
  {#if refreshing && !accounts.length}<LoadingIndicator label={t('ui.accountsLoading')} height="sm" />
  {:else if !accounts.length}<p class="py-6 text-sm text-zinc-400">{t(notice ? 'ui.accountsFailed' : 'ui.noAccounts')}</p>
  {:else}
    <div class="grid grid-cols-1 items-start gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,340px),1fr))]">
      {#each accounts as account (account.id)}
        {@const snapshot = usageFor(account)}
        {@const status = usageStatus(account)}
        {@const creditStatus = resetCardStatus(account)}
        {@const credits = sortedCredits(account)}
        {@const pending = pendingReset(account)}
        {@const count = authoritativeCount(snapshot)}
        {@const staleCount = countIsStale(snapshot, account)}
        {@const quota = t(`ui.quotaCycle.${account.quotaCycle}`)}
        <PanelCard title={account.label} corners={false} class={`account-card min-w-0 ${count !== undefined || pending ? 'self-stretch' : ''}`} stripe={account.available ? 'orange' : account.status === 'revoked' ? 'red' : account.status === 'disabled' ? 'zinc' : 'amber'}>
          <span slot="tag" data-testid="account-status" title={account.available ? t('ui.accountAvailabilityHelp') : undefined}><StatusBadge variant={account.available ? 'active' : account.status === 'revoked' ? 'muted' : 'standby'}>{t(account.available ? 'ui.accountStateAvailable' : account.status === 'active' ? 'account.reauth_required' : accountStates[account.status as keyof typeof accountStates])}</StatusBadge></span>
          <div class="flex flex-1 flex-col gap-3">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400" data-testid="account-identity">
              {#if account.email && account.email !== account.label}<span class="break-all text-sm text-zinc-300">{account.email}</span>{/if}
              {#if !account.email}<span class="text-sm text-zinc-400">{t('ui.noEmail')}</span>{/if}
              {#if account.plan}<span data-testid="account-type">{t('ui.accountType', { plan: account.plan })}</span>{/if}
              {#if typeof account.expiresAt === 'number'}<span class="tabular-nums">{t('ui.credentialExpiry', { date: dateText(account.expiresAt) })}</span>{/if}
              <span>{t('ui.authMethod', { method: account.authType === 'siwc' ? t('ui.siwc') : 'Codex' })}</span>
            </div>
            {#if account.authType === 'siwc'}
              <section class="space-y-2" data-testid="siwc-usage">
                <span class="nx-field-label">{t('ui.usageLabel')}</span>
                <p class="text-sm text-zinc-400">{t('ui.siwcUsageHelp')}</p>
                <Button href="https://chatgpt.com" target="_blank" rel="noopener noreferrer" variant="outline" size="sm">{@render actionIcon(ExternalLink)}{t('ui.siwcUsage')}</Button>
              </section>
            {:else}
              <section class="space-y-3" data-testid="account-usage">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="nx-field-label">{t('ui.usageLabel')}</span>
                  <div class="flex flex-wrap items-center gap-2">
                    {#if ['failed', 'refreshFailed', 'stale', 'expired', 'partialExpired'].includes(status)}<StatusBadge variant={usageStatusVariant(status)}>{t(`ui.usageStatus.${status}`)}</StatusBadge>{/if}
                    <Button variant="ghost" size="sm" class="shrink-0" disabled={!eligibleForUsage(account) || usageRefreshing[account.id]} aria-busy={!!usageRefreshing[account.id]} aria-label={t('ui.refreshUsageAndCards')} title={t('ui.refreshUsageAndCards')} onclick={() => { if (!usageRefreshing[account.id]) void refreshUsage(account); }}>{@render actionIcon(RefreshCw, usageRefreshing[account.id])}{t('ui.refresh')}</Button>
                  </div>
                </div>
                {#if status === 'loading'}<LoadingIndicator label={t('ui.usageLoading')} size="sm" height="none" />
                {:else if status === 'failed'}<p role="alert" class="text-sm text-red-300">{t('ui.usageLoadFailed')}</p>
                {:else if status === 'refreshFailed'}<p role="alert" class="text-sm text-amber-300">{t('ui.usageRefreshFailed')}</p>
                {:else if status === 'stale'}<p role="status" class="text-sm text-amber-300">{t('ui.usageStale')}</p>
                {:else if status === 'unavailable'}<p role="status" class="text-sm text-zinc-400">{t('ui.usageUnavailable')}</p>
                {:else if status === 'skipped'}<p role="status" class="text-sm text-zinc-400">{t('ui.accountUsageSkipped')}</p>
                {:else if status === 'noWindows'}<p role="status" class="text-sm text-zinc-400">{t('ui.noUsageWindows')}</p>
                {:else if status === 'expired'}<p role="status" class="text-sm text-amber-300">{t('ui.usageAllWindowsExpired')}</p>
                {:else if status === 'partialExpired'}<p role="status" class="text-sm text-amber-300">{t('ui.usageSomeWindowsExpired')}</p>{/if}
                {#if 'usage' in snapshot}
                  {#if snapshot.usage.value?.primary?.usedPercent !== undefined}
                    {@const primary = snapshot.usage.value.primary}
                    {#if windowExpired(primary)}<p role="status" class="text-sm text-amber-300">{t('ui.usageWindowExpired', { value: resetTime(primary.resetAt!) })}</p>
                    {:else}<MetricBar label={windowLabel(primary.windowSeconds)} value={primary.usedPercent} valueLabel={`${primary.usedPercent}% ${t('ui.used')}`} /><p class="tabular-nums text-xs text-zinc-400">{#if primary.windowSeconds !== undefined}{t('ui.window', { duration: formatWindow(primary.windowSeconds) })}{/if}{#if primary.resetAt !== undefined} · {t('ui.resetAt', { value: resetTime(primary.resetAt) })}{/if}</p>{/if}
                  {/if}
                  {#if snapshot.usage.value?.secondary?.usedPercent !== undefined}
                    {@const secondary = snapshot.usage.value.secondary}
                    {#if windowExpired(secondary)}<p role="status" class="text-sm text-amber-300">{t('ui.usageWindowExpired', { value: resetTime(secondary.resetAt!) })}</p>
                    {:else}<MetricBar label={windowLabel(secondary.windowSeconds)} value={secondary.usedPercent} valueLabel={`${secondary.usedPercent}% ${t('ui.used')}`} /><p class="tabular-nums text-xs text-zinc-400">{#if secondary.windowSeconds !== undefined}{t('ui.window', { duration: formatWindow(secondary.windowSeconds) })}{/if}{#if secondary.resetAt !== undefined} · {t('ui.resetAt', { value: resetTime(secondary.resetAt) })}{/if}</p>{/if}
                  {/if}
                {/if}
              </section>
              <section class="space-y-2 border-t border-carbon-600 pt-3" data-testid="account-reset-cards">
                <div class="flex flex-wrap items-center gap-2" data-testid="reset-heading">
                <span class="nx-field-label">{t('ui.resetCards')}</span><span aria-hidden="true" class="text-zinc-500">·</span>
                  {#if count !== undefined}<span class="text-sm text-zinc-400">{t(staleCount ? 'ui.resetCardCountLastKnown' : 'ui.resetCardCountAvailable', { count })}</span>
                  {:else}<span role="status" class="text-sm text-zinc-400">{t(creditStatus === 'loading' ? 'ui.resetCardCountLoading' : 'ui.resetCardCountUnavailable')}</span>{/if}
                </div>
                {#if creditStatus === 'stale' || creditStatus === 'refreshFailed' || staleCount}<p role="status" class="text-sm text-amber-300">{t('ui.resetCardDataStale')}</p>
                {:else if count === 0}<p class="text-sm text-zinc-400">{t('ui.noResetCards')}</p>
                {:else if count !== undefined && credits.length < count && creditStatus === 'fresh'}<p class="text-sm text-amber-300">{t('ui.resetCardPartialDetails')}</p>
                {:else if count !== undefined && credits.length === 0}<p class="text-sm text-zinc-400">{t('ui.resetCardDetailsUnavailable')}</p>{/if}
                {#if pending || credits.length > 0}
                  <!-- Native keyboard scrolling must also work when no credit action is available. -->
                  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                  <div class="credit-viewport max-h-32 overscroll-contain space-y-1 pr-1" data-testid="credit-viewport" role="region" aria-label={t('ui.resetCards')} tabindex="0">
                    {#if pending}<div class="border border-amber-700/60 bg-carbon-900 p-2 space-y-2"><p class="text-sm text-amber-300">{t('ui.resetPending')}</p><p class="text-sm text-zinc-300">{resetTypeLabel(pending.credit.resetType)}</p><Button variant="outline" size="sm" title={t('ui.resolveUnknownReset')} aria-label={t('ui.resolveUnknownReset')} onclick={() => openPendingReset(account)}>{@render actionIcon(RefreshCw)}{t('ui.resolveReset')}</Button></div>{/if}
                    {#each credits as credit (credit.creditId)}
                      <div class="flex items-center gap-3 py-1.5 border-b border-carbon-600/50 last:border-b-0" data-testid="reset-credit">
                        <div class="min-w-0 flex-1 space-y-1 text-sm text-zinc-300"><div class="flex flex-wrap items-baseline gap-x-2"><span>{resetTypeLabel(credit.resetType)}</span><span class={`text-xs ${credit.status === 'available' ? 'text-emerald-400' : 'text-zinc-400'}`}>{t(`ui.credit.${credit.status}`)}</span></div><p class="break-words tabular-nums text-xs text-zinc-400">{#if credit.expiresAt !== undefined}{t('ui.creditExpiry', { date: dateText(credit.expiresAt) })}{:else}{t('ui.creditExpiryUnknown')}{/if}</p></div>
                        {#if canReset(account, credit)}<Button variant="outline" size="sm" class="shrink-0 border-carbon-500" title={t('ui.resetConfirmTitle')} onclick={() => openReset(account, credit)}>{@render actionIcon(RefreshCw)}{t('ui.useCredit')}</Button>{/if}
                      </div>
                    {/each}
                  </div>
                {/if}
              </section>
              <section class="space-y-2 border-t border-carbon-600 pt-3" data-testid="account-reset-strategies">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="nx-field-label">{t('ui.autoResetSettingsTitle')}</span>
                  <Button variant="outline" size="sm" class="shrink-0" disabled={actionBusy || account.status === 'revoked'} data-testid="auto-reset-settings"
                    onclick={() => openAction('auto-reset', account)}>{@render actionIcon(Pencil)}{t('ui.configureAutoReset')}</Button>
                </div>
                <div class="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  <p class="text-xs text-zinc-300" data-testid="auto-reset-status">{t(account.autoResetCredits ? 'ui.autoResetEnabled' : 'ui.autoResetDisabled', { minutes: account.autoResetLeadMinutes })}</p>
                  <p class="text-xs text-zinc-300">{t(account.autoResetOnLowBalance ? 'ui.autoResetLowBalanceEnabled' : 'ui.autoResetLowBalanceDisabled', { quota, percent: account.autoResetRemainingPercent })}</p>
                </div>
              </section>
            {/if}
            <div class="flex flex-wrap items-center justify-end gap-2" data-testid="account-actions">
              <Button variant="secondary" size="sm" disabled={!account.available} onclick={() => openUse(account)}>{@render actionIcon(Server)}{t('ui.useService')}</Button>
              <Button variant="secondary" size="sm" disabled={!account.available} onclick={() => openRoute(account)}>{@render actionIcon(RouteIcon)}{t('ui.useRoute')}</Button>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild let:builder><Button variant="ghost" size="sm" class="aspect-square px-0" builders={[builder]} disabled={actionBusy} aria-label={`${t('ui.more')}: ${account.label}`} title={t('ui.more')}>{@render actionIcon(Ellipsis)}</Button></DropdownMenu.Trigger>
                <DropdownMenu.Content class="z-[200]" align="end">
                <DropdownMenu.Item class="gap-2" onclick={() => openAction('references', account)}>{@render actionIcon(Link2)}{t('ui.referencesTitle')}</DropdownMenu.Item>
                {#if account.status !== 'revoked'}
                  <DropdownMenu.Item class="gap-2" onclick={() => openAction('rename', account)}>{@render actionIcon(Pencil)}{t('ui.renameTitle')}</DropdownMenu.Item>
                  <DropdownMenu.Item class="gap-2" onclick={() => openLogin(account.id)}>{@render actionIcon(LogIn)}{t('ui.relogin')}</DropdownMenu.Item>
                  <DropdownMenu.Item class="gap-2" onclick={() => openAction(account.status === 'disabled' ? 'enable' : 'disable', account)}>{@render actionIcon(account.status === 'disabled' ? Power : PowerOff)}{t(account.status === 'disabled' ? 'ui.enableTitle' : 'ui.disableTitle')}</DropdownMenu.Item>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item class="gap-2 text-red-300 focus:text-red-300" onclick={() => openAction('delete', account)}>{@render actionIcon(Trash2)}{t('ui.deleteDanger')}</DropdownMenu.Item>
                {/if}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </div>
          </div>
        </PanelCard>
      {/each}
    </div>
  {/if}
</div>

<style>
  .credit-viewport { overflow-y: auto; }
  :global(.account-card), :global(.account-card > div) {
    display: flex;
    flex-direction: column;
  }
  :global(.account-card > div) { flex: 1; }
  :global(.account-card > header) {
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  :global(.account-card > header > div:first-child) {
    flex-basis: 8rem;
  }
  :global(.account-card > header > div:last-child) {
    margin-left: auto;
  }
  :global(.account-card > header .truncate) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
</style>

<IndustrialDialog bind:open={loginOpen} busy={starting} scrollBody closeLabel={t('ui.close')} onOpenChange={(open) => { if (!open) callback = ''; }}
  title={t(reauthRef ? 'ui.relogin' : 'ui.addAccount')} description={reauthRef ? t('ui.accountIdentity', { label: accounts.find(account => account.id === reauthRef)?.label ?? t('ui.account') }) : t('ui.credentialsHelp')}>
  {#snippet body()}
    {#if !active && !starting}
      <RadioGroup.Root bind:value={kind} aria-label={t('ui.loginMethod')} class="flex flex-wrap gap-4">
        {#each methods as method}<div class="flex items-center gap-2"><RadioGroup.Item id={`${id}-${method}`} value={method} /><label for={`${id}-${method}`} class="nx-field-label">{t(`ui.${method}`)}</label></div>{/each}
      </RadioGroup.Root>
      <p class="text-sm text-zinc-400">{t(kind === 'device' ? 'ui.deviceHelp' : kind === 'siwc' ? 'ui.siwcHelp' : 'ui.pkceHelp')}</p>
    {/if}
    {#if session}
      <div class="flex flex-wrap items-center justify-between gap-2"><StatusBadge variant={status === 'success' ? 'active' : ['failed', 'expired'].includes(status) ? 'fault' : 'standby'}>{t(loginStates[status as keyof typeof loginStates] ?? 'ui.statusLoading')}</StatusBadge><span class="text-sm text-zinc-400">{t('ui.sessionExpiry', { date: dateText(session.expiresAt) })}</span></div>
      {#if active && kind === 'device'}
        <div class="space-y-1.5"><span class="nx-field-label">{t('ui.deviceCode')}</span><div class="flex flex-wrap items-center justify-between gap-3"><code class="nx-display text-xl text-zinc-100 select-all">{session.userCode}</code><Button variant="outline" onclick={() => copy(session?.userCode ?? '')}>{@render actionIcon(Copy)}{t('ui.copyCode')}</Button></div></div>
      {/if}
      {#if url}
        <label class="space-y-1.5"><span class="nx-field-label">{t('ui.verificationUrl')}</span><Input readonly value={url} /></label>
        <div class="flex flex-wrap gap-2"><Button href={url} target="_blank" rel="noopener noreferrer" variant="outline">{@render actionIcon(ExternalLink)}{t('ui.openVerification')}</Button><Button variant="ghost" onclick={() => copy(url ?? '')}>{@render actionIcon(Copy)}{t('ui.copyUrl')}</Button></div>
      {/if}
      {#if (kind === 'pkce' || kind === 'siwc') && status === 'pending'}
        <form onsubmit={submitCallback} class="space-y-3">
          <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.callbackUrl')}</span><Input bind:value={callback} autocomplete="off" spellcheck={false} placeholder={kind === 'siwc' ? 'http://127.0.0.1:1455/auth/callback?…' : 'http://localhost:…/auth/callback?…'} /></label>
          <p class="text-sm text-zinc-400">{t('ui.callbackHelp')}</p>
          <Button type="submit" disabled={submitting || !callback.trim()} aria-busy={submitting}>{@render actionIcon(Send, submitting)}{t('ui.submitCallback')}</Button>
        </form>
      {/if}
      <p class="text-sm text-zinc-400">{t(status === 'committing' ? 'ui.committingHelp' : status === 'success' ? 'ui.successHelp' : terminal(status) ? 'ui.terminalHelp' : 'ui.activeHelp')}</p>
    {/if}
    {#if loginNotice}<p role="status" class="text-sm text-amber-300">{t(loginNotice)}</p>{/if}
  {/snippet}
  {#snippet footer()}
      {#if session}<Button variant="outline" disabled={polling} aria-busy={polling} onclick={pollStatus}>{@render actionIcon(RefreshCw, polling)}{t('ui.refreshStatus')}</Button>{/if}
      {#if active}<Button variant="outline" disabled={cancelling || status === 'committing'} aria-busy={cancelling} onclick={cancelLogin}>{@render actionIcon(X, cancelling)}{t('ui.cancelLogin')}</Button>
      {:else}<Button disabled={starting} aria-busy={starting} onclick={startLogin}>{@render actionIcon(LogIn, starting)}{t('ui.startLogin')}</Button>{/if}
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
      <div class="border-l-2 border-carbon-600 bg-carbon-900 px-3 py-2 text-sm text-zinc-400 space-y-2">
        <p>{t('ui.routeUsesService', { name: referencedRouteServices.map(reference => reference.service?.name ?? reference.id).join(', ') })}</p>
        {#each referencedRouteServices as reference (reference.id)}
          <Button variant="outline" size="sm" disabled={!reference.service} onclick={() => editReferencedService(reference.id)}>{@render actionIcon(Server)}{t('ui.editReferencedService')} · {reference.service?.name ?? reference.id}</Button>
        {/each}
      </div>
    {:else}<p class="text-sm text-zinc-400">{t('ui.routeHelp')}</p>{/if}
    {#if routeError}<p role="alert" class="text-sm text-red-300">{t(routeError)}</p><Button variant="outline" disabled={routesLoading} aria-busy={routesLoading} onclick={loadRoutes}>{@render actionIcon(RefreshCw, routesLoading)}{t('ui.reloadRoutes')}</Button>{/if}
  {/snippet}
  {#snippet footer()}
    <Button disabled={!routeAccount?.available || routesLoading || !!routeError} aria-busy={routesLoading} onclick={continueToRoute}>{@render actionIcon(ArrowRight, routesLoading)}{t('ui.continueRoute')}</Button>
  {/snippet}
</IndustrialDialog>

{#snippet accountActionFooter()}
  <Button form={`${id}-account-action`} type="submit" variant={action === 'delete' ? 'destructive' : 'default'} disabled={actionBusy} aria-busy={actionBusy}>{@render actionIcon(actionIcons[action] ?? Check, actionBusy)}{t(action === 'delete' ? 'ui.confirmDelete' : action === 'auto-reset' ? 'ui.saveAutoResetSettings' : 'ui.confirm')}</Button>
{/snippet}

<IndustrialDialog bind:open={actionOpen} busy={actionBusy} scrollBody closeLabel={t('ui.close')} footer={action === 'references' ? undefined : accountActionFooter}
  title={t(action === 'auto-reset' ? 'ui.autoResetSettingsTitle' : actionTitles[action] ?? 'ui.more')} description={actionAccount?.label ?? ''}>
  {#snippet body()}
    {@const quota = t(`ui.quotaCycle.${actionAccount?.quotaCycle ?? 'weekOrMonth'}`)}
    <form id={`${id}-account-action`} onsubmit={confirmAction} class="space-y-4">
      {#if action === 'rename'}<label class="block space-y-1.5"><span class="nx-field-label">{t('ui.accountName')}</span><Input bind:value={label} maxlength={128} required /></label>{/if}
      {#if action === 'auto-reset'}
        <div class="space-y-3">
          <div class="flex items-center justify-between gap-3"><span class="nx-field-label">{t('ui.nearExpiryStrategy')}</span><IndustrialToggle bind:checked={autoResetLeadEnabled} label={t('ui.nearExpiryStrategy')} /></div>
          <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.leadMinutes')}</span><NumberInput bind:value={autoResetLeadMinutes} min={1} max={10080} required
            increaseLabel={t('ui.numberIncrease')} decreaseLabel={t('ui.numberDecrease')} invalidMessage={t('ui.invalidNumber')} /></label>
          <div class="flex items-center justify-between gap-3"><span class="nx-field-label">{t('ui.lowBalanceStrategy', { quota })}</span><IndustrialToggle bind:checked={autoResetLowBalanceEnabled} label={t('ui.lowBalanceStrategy', { quota })} /></div>
          <label class="block space-y-1.5"><span class="nx-field-label">{t('ui.remainingPercent', { quota })}</span><NumberInput bind:value={autoResetRemainingPercent} min={0} max={100} required
            increaseLabel={t('ui.numberIncrease')} decreaseLabel={t('ui.numberDecrease')} invalidMessage={t('ui.invalidNumber')} /></label>
          <p class="text-sm text-zinc-400">{t('ui.autoResetSettingsHelp', { quota })}</p>
          <p class="border border-amber-700/60 bg-carbon-900 p-3 text-sm text-amber-300">{t('ui.autoResetConsumptionWarning')}</p>
        </div>
      {/if}
      {#if ['delete', 'disable'].includes(action)}<p role="alert" class="text-sm text-amber-300">{t('ui.dangerHelp')}</p>{/if}
      {#if referenceNotice}<p role="status" class="text-sm text-zinc-400">{t(referenceNotice)}</p>{/if}
      {#if references}
        <div class="space-y-2 break-all text-sm text-zinc-400">
          <p>{t('ui.referenceCount', { revision: references.revision, services: references.services.length, routes: references.routes.length })}</p>
          {#if references.global}<p>{t('ui.globalReference')}</p>{/if}
          {#if references.services.length}<p>{t('ui.serviceReferences', { names: references.services.map(item => item.name).join(', ') })}</p>{/if}
          {#if references.routes.length}<p>{t('ui.routeReferences', { paths: references.routes.map(item => item.path).join(', ') })}</p>{/if}
          <p>{t('ui.runtimeUnknown')}</p>
        </div>
      {/if}
      {#if actionNotice}<p role="alert" class="text-sm text-red-300">{t(actionNotice)}</p>{/if}
    </form>
  {/snippet}
</IndustrialDialog>

<IndustrialDialog bind:open={resetOpen} busy={resetBusy} scrollBody closeLabel={t('ui.close')} title={t(resetNotice ? 'ui.resetRetryTitle' : 'ui.resetConfirmTitle')} description={resetAccount?.label ?? ''}
  onOpenChange={(open) => { if (!open && !resetBusy) resetNotice = ''; }}>
  {#snippet body()}
    <form id={`${id}-credit-reset`} onsubmit={confirmReset} class="space-y-3">
      {#if resetCredit}<p class="text-sm text-zinc-300">{resetTypeLabel(resetCredit.resetType)}</p>{/if}
      <p class="text-sm text-zinc-300">{t(resetNotice ? 'ui.resetRetryHelp' : 'ui.resetConfirmHelp')}</p>
      {#if resetCredit?.expiresAt !== undefined}<p class="tabular-nums text-sm text-zinc-400">{t('ui.creditExpiry', { date: resetTime(resetCredit.expiresAt) })}</p>{/if}
      {#if resetNotice}<p role="alert" class="text-sm text-amber-300">{t(resetNotice)}</p>{/if}
    </form>
  {/snippet}
  {#snippet footer()}
    <ResetClose asChild let:builder><Button variant="outline" builders={[builder]} disabled={resetBusy}>{@render actionIcon(X)}{t('ui.cancel')}</Button></ResetClose>
    <Button form={`${id}-credit-reset`} type="submit" disabled={resetBusy} aria-busy={resetBusy}>{@render actionIcon(Check, resetBusy)}{t(resetNotice ? 'ui.retrySameCredit' : 'ui.confirmCredit')}</Button>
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
    {#if serviceError}<p role="alert" class="text-sm text-red-300">{t(serviceError)}</p><Button variant="outline" disabled={servicesLoading} aria-busy={servicesLoading} onclick={loadServices}>{@render actionIcon(RefreshCw, servicesLoading)}{t('ui.reloadServices')}</Button>{/if}
  {/snippet}
  {#snippet footer()}
    <Button disabled={servicesLoading || !!serviceError} aria-busy={servicesLoading} onclick={continueToService}>{@render actionIcon(ArrowRight, servicesLoading)}{t('ui.continue')}</Button>
  {/snippet}
</IndustrialDialog>
