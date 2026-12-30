<script lang="ts">
  // AccountCard — one managed upstream account. Pure presentation: the page owns
  // data loading and passes the resolved snapshot, display state and callbacks.
  import { PanelCard, MetricBar, StatusBadge, StatusDot, LoadingIndicator } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import Ellipsis from 'lucide-svelte/icons/ellipsis';
  import Pencil from 'lucide-svelte/icons/pencil';
  import LogIn from 'lucide-svelte/icons/log-in';
  import Power from 'lucide-svelte/icons/power';
  import PowerOff from 'lucide-svelte/icons/power-off';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import Link2 from 'lucide-svelte/icons/link-2';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import { accountStates, type accountSummary, type accountUsage, type creditsPresentation } from './account-model.js';

  type Account = ReturnType<typeof accountSummary>;
  type AccountUsage = ReturnType<typeof accountUsage>;
  type Credit = NonNullable<AccountUsage['resetCredits']['value']>['credits'][number];
  type UsageSnapshot = AccountUsage | { state: 'loading' | 'unavailable'; error?: boolean };
  type PendingReset = { credit: Credit; creditId: string; redeemRequestId: string; unknown: true; automatic?: boolean };

  let {
    account, snapshot, status, creditStatus, credits = [], pending = undefined, count = undefined, staleCount = false,
    points = null, formatPoints,
    usageRefreshing = false, actionBusy = false, clock = Date.now(), referencesSummary = null,
    t, dateText, resetTime, formatWindow, windowLabel, resetTypeLabel,
    onRefreshUsage, onOpenReset, onOpenPendingReset, onOpenAction, onOpenLogin,
  }: {
    account: Account; snapshot: UsageSnapshot; status: string; creditStatus: string; credits?: Credit[];
    pending?: PendingReset; count?: number; staleCount?: boolean; usageRefreshing?: boolean;
    points?: ReturnType<typeof creditsPresentation>; formatPoints: (value: number) => string;
    actionBusy?: boolean; clock?: number; referencesSummary?: { services: number; routes: number } | null;
    t: (key: string, values?: Record<string, string | number>) => string;
    dateText: (value: number) => string; resetTime: (value: unknown) => string; formatWindow: (seconds: unknown) => string;
    windowLabel: (seconds: unknown) => string; resetTypeLabel: (resetType: unknown) => string;
    onRefreshUsage: () => void; onOpenReset: (credit: Credit) => void; onOpenPendingReset: () => void;
    onOpenAction: (action: string, account: Account) => void; onOpenLogin: (accountRef: string) => void;
  } = $props();

  let eligible = $derived(account.authType !== 'siwc' && account.status === 'active');
  let stripe = $derived(account.available ? 'orange' : account.status === 'revoked' ? 'red' : account.status === 'disabled' ? 'zinc' : 'amber');
  let badgeVariant = $derived<'active' | 'standby' | 'muted'>(account.available ? 'active' : account.status === 'revoked' ? 'muted' : 'standby');
  let statusText = $derived(account.available ? t('ui.available') : account.status === 'active' ? t('account.reauth_required') : t(accountStates[account.status as keyof typeof accountStates]));
  let reauth = $derived(account.status !== 'revoked' && (!account.available && account.status === 'active' || account.status === 'reauth_required'));
  let expired = $derived(typeof account.expiresAt === 'number' && account.expiresAt <= clock);
  let usageBadge = $derived(status === 'failed' || status === 'refreshFailed' ? 'fault' : status === 'stale' || status === 'expired' || status === 'partialExpired' ? 'standby' : 'muted');
  let usageStatusHelp = $derived(
    status === 'failed' ? t('ui.usageLoadFailed')
    : status === 'refreshFailed' ? t('ui.usageRefreshFailed')
    : status === 'stale' ? t('ui.usageStale')
    : status === 'expired' ? t('ui.usageAllWindowsExpired')
    : status === 'partialExpired' ? t('ui.usageSomeWindowsExpired')
    : undefined
  );
  let windows = $derived('usage' in snapshot ? [snapshot.usage.value?.primary, snapshot.usage.value?.secondary].filter(Boolean) : []);
  let windowExpired = (window: { resetAt?: unknown }) => typeof window.resetAt === 'number' && window.resetAt <= clock;
  let canUse = $derived(eligible && account.available && 'usage' in snapshot && snapshot.resetCredits.state === 'fresh'
    && !!snapshot.resetCredits.value && snapshot.resetCredits.value.availableCount > 0);
  let showEmail = $derived(!!account.email && account.email !== account.label);
  let hasMeta = $derived(showEmail || !!account.plan || typeof account.expiresAt === 'number');
  let resetCardsStale = $derived(creditStatus === 'stale' || creditStatus === 'refreshFailed' || staleCount);
  let pointsText = $derived.by(() => {
    if (!points) return '';
    const value = points.kind === 'unlimited' ? t('ui.pointsUnlimited')
      : points.kind === 'available' ? t('ui.pointsAvailable') : formatPoints(points.balance!);
    return points.stale ? t('ui.pointsLastKnown', { value }) : value;
  });
  let hasNoCreditsCollapsed = $derived(!pending && !credits.length && count === 0);
  let usageWindowEveryLineHasPrefix = $derived(windows.length > 0 && windows.every(window => {
    const label = windowLabel(window.windowSeconds);
    return label !== t('ui.usageWindow') && label.length > 0;
  }));
  let refCount = $derived(referencesSummary ? referencesSummary.services + referencesSummary.routes : null);
</script>

<PanelCard title={account.label} titleClass="normal-case tracking-tight" {stripe} corners={false} variant="flat" flush
  class="min-w-0">
  <div slot="tag" class="flex flex-wrap items-center justify-end gap-1.5">
    <StatusBadge class="leading-4" variant={account.authType === 'siwc' ? 'muted' : 'info'}>{t(account.authType === 'siwc' ? 'ui.authBadge.siwc' : 'ui.authBadge.codex')}</StatusBadge>
    <span class="inline-flex" data-testid="account-status" title={account.available ? t('ui.accountAvailabilityHelp') : undefined}>
      <StatusBadge class="leading-4" variant={badgeVariant} dot>{statusText}</StatusBadge>
    </span>
  </div>

  <div class="account-body flex flex-1 flex-col" data-testid="account-identity">
    {#if hasMeta}
      <div class="space-y-1 border-b border-carbon-600/80 bg-carbon-900/50 px-4 py-2 text-xs text-zinc-400">
        {#if showEmail}
          <div class="break-all text-sm text-zinc-200">{account.email}</div>
        {:else if !account.email}
          <div class="text-zinc-500">{t('ui.noEmail')}</div>
        {/if}
        {#if account.plan || typeof account.expiresAt === 'number'}
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
            {#if account.plan}
              <span class="inline-flex items-baseline gap-1.5">
                <span class="nx-label">// {t('ui.plan')}</span>
                <span data-testid="account-type" class="font-mono uppercase text-zinc-200">{account.plan}</span>
              </span>
            {/if}
            {#if typeof account.expiresAt === 'number'}
              <span class="inline-flex items-baseline gap-1.5">
                <span class="nx-label">// {t(expired ? 'ui.credentialExpiredLabel' : 'ui.credentialExpiryLabel')}</span>
                <span class="font-mono tabular-nums {expired ? 'text-amber-300' : 'text-zinc-300'}">{dateText(account.expiresAt)}</span>
              </span>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if account.authType === 'siwc'}
      <section class="space-y-2.5 px-4 py-3.5" data-testid="siwc-usage">
        <div class="flex min-h-control-sm flex-wrap items-center justify-between gap-2">
          <span class="nx-field-label">{t('ui.usageLabel')}</span>
          <StatusBadge variant="muted">{t('ui.externalUsage')}</StatusBadge>
        </div>
        <p class="text-sm text-zinc-400">{t('ui.siwcUsageHelp')}</p>
        <Button href="https://chatgpt.com" target="_blank" rel="noopener noreferrer" variant="outline" size="sm" class="self-start">
          {#snippet icon()}<ExternalLink class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.siwcUsage')}
        </Button>
      </section>
    {:else}
      <section class="space-y-3 px-4 py-3.5" data-testid="account-usage">
        <div class="flex min-h-control-sm flex-wrap items-center justify-between gap-2">
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="nx-field-label">{t('ui.usageLabel')}</span>
            {#if ['failed', 'refreshFailed', 'stale', 'expired', 'partialExpired'].includes(status)}
              <span class="inline-flex" title={usageStatusHelp}>
                <StatusBadge class="leading-4" variant={usageBadge}>{t(`ui.usageStatus.${status}`)}</StatusBadge>
              </span>
            {/if}
          </div>
          <Button variant="ghost" size="sm" disabled={!eligible || usageRefreshing} pending={usageRefreshing && eligible}
            aria-label={t('ui.refreshUsageAndCards')} title={t('ui.refreshUsageAndCards')} onclick={onRefreshUsage}>
            {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.refresh')}
          </Button>
        </div>

        {#if status === 'loading'}<LoadingIndicator label={t('ui.usageLoading')} size="sm" height="none" />
        {:else if status === 'failed'}<p role="alert" class="border-l-2 border-red-500 pl-2.5 text-sm text-red-300">{t('ui.usageLoadFailed')}</p>
        {:else if status === 'refreshFailed' && !windows.length}<p role="alert" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.usageRefreshFailed')}</p>
        {:else if status === 'stale' && !windows.length}<p role="status" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.usageStale')}</p>
        {:else if status === 'unavailable'}<p role="status" class="border-l-2 border-carbon-500 pl-2.5 text-sm text-zinc-400">{t('ui.usageUnavailable')}</p>
        {:else if status === 'skipped'}<p role="status" class="border-l-2 border-carbon-500 pl-2.5 text-sm text-zinc-400">{t('ui.accountUsageSkipped')}</p>
        {:else if status === 'noWindows'}<p role="status" class="text-sm text-zinc-400">{t('ui.noUsageWindows')}</p>
        {:else if status === 'expired' && !windows.length}<p role="status" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.usageAllWindowsExpired')}</p>
        {:else if status === 'partialExpired' && !windows.length}<p role="status" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.usageSomeWindowsExpired')}</p>{/if}

        {#if windows.length}
          <div class="usage-windows grid gap-x-4 gap-y-3 {windows.length > 1 ? 'usage-windows-multi' : ''}" data-testid="usage-windows">
            {#each windows as window, index (index)}
              <div class="min-w-0 space-y-1">
                {#if windowExpired(window)}
                  <p role="status" class="text-sm text-amber-300">{t('ui.usageWindowExpired', { value: resetTime(window.resetAt!) })}</p>
                {:else}
                  <MetricBar label={windowLabel(window.windowSeconds)} value={window.usedPercent!} valueLabel={`${window.usedPercent}% ${t('ui.used')}`} />
                  <p class="tabular-nums text-xs text-zinc-400">
                    {#if !usageWindowEveryLineHasPrefix}{#if window.windowSeconds !== undefined}{t('ui.window', { duration: formatWindow(window.windowSeconds) })}{/if}{/if}
                    {#if !usageWindowEveryLineHasPrefix && window.resetAt !== undefined} · {/if}
                    {#if window.resetAt !== undefined}{t('ui.resetAt', { value: resetTime(window.resetAt) })}{/if}
                  </p>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if points}
        <section class="border-t border-carbon-600/80 px-4 py-3" data-testid="account-credits">
          <div class="flex min-h-control-sm flex-wrap items-center gap-2">
            <span class="nx-field-label">{t('ui.points')}</span>
            <span class="inline-flex" data-testid="account-points-value" title={points.stale ? t('ui.pointsDataStale') : undefined}>
              <StatusBadge variant={points.stale ? 'standby' : points.kind === 'zero' ? 'muted' : 'active'} class="leading-4 tabular-nums">
                {pointsText}
              </StatusBadge>
            </span>
            {#if points.overageLimitReached}
              <span class="inline-flex" data-testid="account-points-overage">
                <StatusBadge variant="standby" class="leading-4">{t('ui.pointsOverageLimitReached')}</StatusBadge>
              </span>
            {/if}
          </div>
        </section>
      {/if}

      <section class="space-y-2.5 border-t border-carbon-600/80 px-4 py-3" data-testid="account-reset-cards">
        <div class="flex min-h-control-sm flex-wrap items-center gap-2" data-testid="reset-heading">
          <span class="nx-field-label">{t('ui.resetCards')}</span>
          {#if count !== undefined}
            <span class="inline-flex" title={resetCardsStale ? t('ui.resetCardDataStale') : undefined}>
              <StatusBadge variant={resetCardsStale ? 'standby' : count > 0 ? 'active' : 'muted'} class="leading-4 tabular-nums">
                {t(staleCount ? 'ui.resetCardCountLastKnown' : 'ui.resetCardCountAvailable', { count })}
              </StatusBadge>
            </span>
          {:else}<span role="status" class="text-sm text-zinc-400">{t(creditStatus === 'loading' ? 'ui.resetCardCountLoading' : 'ui.resetCardCountUnavailable')}</span>{/if}
        </div>
        {#if !hasNoCreditsCollapsed}
          {#if count === undefined && resetCardsStale}<p role="status" class="border-l-2 border-amber-500 pl-2.5 text-sm text-amber-300">{t('ui.resetCardDataStale')}</p>
          {:else if count === 0 && !pending}<p class="text-sm text-zinc-400">{t('ui.noResetCards')}</p>
          {:else if count !== undefined && credits.length < count && creditStatus === 'fresh'}<p class="text-sm text-amber-300">{t('ui.resetCardPartialDetails')}</p>
          {:else if count !== undefined && count > 0 && credits.length === 0}<p class="text-sm text-zinc-400">{t('ui.resetCardDetailsUnavailable')}</p>{/if}
          {#if pending || credits.length}
            <!-- Native keyboard scrolling must also work when no credit action is available. -->
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="credit-viewport max-h-36 space-y-1 pr-1" data-testid="credit-viewport" role="region" aria-label={t('ui.resetCards')} tabindex="0">
              {#if pending}
                <div class="flex flex-wrap items-center justify-between gap-3 border border-amber-700/60 bg-carbon-900 px-3 py-2.5">
                  <div class="min-w-0 space-y-1">
                    <p class="text-sm text-amber-300">{t('ui.resetPending')}</p>
                    <p class="text-sm text-zinc-300">{resetTypeLabel(pending.credit.resetType)}</p>
                  </div>
                  <Button variant="warn" size="sm" class="shrink-0" disabled={usageRefreshing || actionBusy} title={t('ui.resolveUnknownReset')} aria-label={t('ui.resolveUnknownReset')} onclick={onOpenPendingReset}>
                    {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.resolveReset')}
                  </Button>
                </div>
              {/if}
              {#each credits as credit (credit.creditId)}
                <div class="flex items-center gap-3 border-b border-carbon-600/50 py-1.5 last:border-b-0" data-testid="reset-credit">
                  <div class="min-w-0 flex-1 space-y-1 text-sm text-zinc-300">
                    <div class="flex flex-wrap items-baseline gap-x-2">
                      <span>{resetTypeLabel(credit.resetType)}</span>
                      <span class={`text-xs ${credit.status === 'available' ? 'text-emerald-400' : 'text-zinc-400'}`}>{t(`ui.credit.${credit.status}`)}</span>
                    </div>
                    <p class="break-words tabular-nums text-xs text-zinc-400">{#if credit.expiresAt !== undefined}{t('ui.creditExpiry', { date: dateText(credit.expiresAt) })}{:else}{t('ui.creditExpiryUnknown')}{/if}</p>
                  </div>
                  {#if canUse && credit.status === 'available'}
                    <Button variant="outline" size="sm" class="shrink-0 border-carbon-500" title={t('ui.resetConfirmTitle')} disabled={usageRefreshing || actionBusy} onclick={() => onOpenReset(credit)}>
                      {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.useCredit')}
                    </Button>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      </section>

      <section class="space-y-2.5 border-t border-carbon-600/80 px-4 py-3" data-testid="account-reset-strategies">
        <div class="flex min-h-control-sm flex-wrap items-center justify-between gap-2">
          <span class="nx-field-label">{t('ui.autoResetSettingsTitle')}</span>
          <Button variant="ghost" size="sm" disabled={actionBusy || account.status === 'revoked'} data-testid="auto-reset-settings" onclick={() => onOpenAction('auto-reset', account)}>
            {#snippet icon()}<Pencil class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.configureAutoReset')}
          </Button>
        </div>
        <ul class="grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
          <li class="flex items-center gap-2 {account.autoResetCredits ? 'text-zinc-200' : 'text-zinc-500'}" data-testid="auto-reset-status"><StatusDot status={account.autoResetCredits ? 'ok' : 'idle'} />{t(account.autoResetCredits ? 'ui.strategy.nearExpiryOn' : 'ui.strategy.nearExpiryOff', { minutes: account.autoResetLeadMinutes })}</li>
          <li class="flex items-center gap-2 {account.autoResetOnLowBalance ? 'text-zinc-200' : 'text-zinc-500'}"><StatusDot status={account.autoResetOnLowBalance ? 'ok' : 'idle'} />{t(account.autoResetOnLowBalance ? 'ui.strategy.lowBalanceOn' : 'ui.strategy.lowBalanceOff', { percent: account.autoResetRemainingPercent })}</li>
        </ul>
      </section>
    {/if}
  </div>

  <div slot="foot" class="flex min-h-control-sm flex-wrap items-center justify-between gap-2" data-testid="account-actions">
    <button
      type="button"
      class="inline-flex min-h-control-sm min-w-0 items-center gap-1.5 bg-transparent p-0 text-left font-mono text-label uppercase tracking-chiseled transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {refCount !== null && refCount > 0 ? 'text-zinc-300 hover:text-nexus-300' : 'text-zinc-400 hover:text-zinc-200'}"
      title={refCount === 0 ? t('ui.referencesNoneHint') : t('ui.referencesTitle')}
      onclick={() => onOpenAction('references', account)}
    >
      <Link2 class="h-3 w-3 shrink-0" aria-hidden="true" />
      <span class="truncate">
        {#if referencesSummary}
          {refCount && refCount > 0 ? t('ui.referencesSummary', { services: referencesSummary.services, routes: referencesSummary.routes }) : t('ui.referencesNone')}
        {:else}
          {t('ui.referencesTitle')}
        {/if}
      </span>
    </button>
    <div class="flex items-center gap-2">
      {#if reauth}<Button variant="warn" size="sm" onclick={() => onOpenLogin(account.id)}>{#snippet icon()}<LogIn class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}{t('ui.relogin')}</Button>{/if}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild let:builder>
          <Button variant="ghost" size="icon-sm" builders={[builder]} disabled={actionBusy} aria-label={`${t('ui.more')}: ${account.label}`} title={t('ui.more')}>
            <Ellipsis class="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content class="z-[200]" align="end">
          <DropdownMenu.Item class="gap-2" onclick={() => onOpenAction('references', account)}><Link2 class="h-3.5 w-3.5" aria-hidden="true" />{t('ui.referencesTitle')}</DropdownMenu.Item>
          {#if account.status !== 'revoked'}
            <DropdownMenu.Item class="gap-2" onclick={() => onOpenAction('rename', account)}><Pencil class="h-3.5 w-3.5" aria-hidden="true" />{t('ui.renameTitle')}</DropdownMenu.Item>
            <DropdownMenu.Item class="gap-2" onclick={() => onOpenLogin(account.id)}><LogIn class="h-3.5 w-3.5" aria-hidden="true" />{t('ui.relogin')}</DropdownMenu.Item>
            <DropdownMenu.Item class="gap-2" onclick={() => onOpenAction(account.status === 'disabled' ? 'enable' : 'disable', account)}>
              {#if account.status === 'disabled'}<Power class="h-3.5 w-3.5" aria-hidden="true" />{:else}<PowerOff class="h-3.5 w-3.5" aria-hidden="true" />{/if}
              {t(account.status === 'disabled' ? 'ui.enableTitle' : 'ui.disableTitle')}
            </DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item class="gap-2 text-red-300 focus:text-red-300" onclick={() => onOpenAction('delete', account)}><Trash2 class="h-3.5 w-3.5" aria-hidden="true" />{t('ui.deleteDanger')}</DropdownMenu.Item>
          {/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  </div>
</PanelCard>

<style>
  .account-body { container-type: inline-size; }
  .credit-viewport { overflow-y: auto; scrollbar-gutter: stable; }
  @container (min-width: 36rem) { .usage-windows-multi { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
