<script lang="ts">
  import { onMount } from 'svelte';
  import { keysApi, type ApiKey } from '$api/keys';
  import {
    keyIdFromUrl, PAGE_RANGES, rangeFromUrl, urlWithRange, groupByFromUrl, urlWithGroupBy, pricingQuickAddUrl,
    urlWithKeyId,
    keyFilterOptions,
    pricingProviderFromUrl,
    urlWithPricingProvider,
    providerFilterOptions,
    UNASSIGNED_PROVIDER_ID,
    type StatsProviderOption,
    type StatsBreakdownGroup,
  } from './key-filter';
  import { isLoading, locale } from 'svelte-i18n';
  import Filter from 'lucide-svelte/icons/filter';
  import Tags from 'lucide-svelte/icons/tags';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import X from 'lucide-svelte/icons/x';
  import { _, formatCompactNumber, requestPluginControl } from '@bungee/plugin-sdk';
  import { getPluginText } from '$utils/plugin-i18n';
  import { KpiCard, PanelCard, MetricBar, BSelect, BSegmentedControl, LoadingIndicator, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import UsageTimeChart from './UsageTimeChart.svelte';
  import { getStatsResource } from './stats';
  import { formatCacheInputPercentage, formatEstimatedUsd, formatTokenCount, hasPriceableUsage, modelTokenTotal, tokenComposition, usagePresentation, type TokenPageRange } from './labels';
  import type { StatsState, StatsResource } from './stats-resource';

  let { pluginName = 'token-stats' }: { pluginName?: string } = $props();
  let range: TokenPageRange = $state(typeof window === 'undefined' ? 'day' : rangeFromUrl(window.location.href));
  let keyId = $state(typeof window === 'undefined' ? '' : keyIdFromUrl(window.location.href));
  let pricingProvider = $state(typeof window === 'undefined' ? '' : pricingProviderFromUrl(window.location.href));
  let groupView = $state<StatsBreakdownGroup>(typeof window === 'undefined' ? 'model' : groupByFromUrl(window.location.href));
  let chartMetric = $state<'tokens' | 'cost'>('tokens');
  let keys: ApiKey[] = $state([]);
  let keysLoaded = $state(false);
  let keysFailed = $state(false);
  let statsProviders: StatsProviderOption[] = $state([]);
  let hasUnassignedProviders = $state(false);
  let providersFailed = $state(false);
  let sort = $state('tokens');
  let search = $state('');
  const MIN_REFRESH_FEEDBACK_MS = 300;
  let breakdown: StatsState = $state({ data: null, busy: true, error: '', refreshedAt: 0 });
  let time: StatsState = $state({ data: null, busy: true, error: '', refreshedAt: 0 });
  let breakdownSnapshot = $state<{ data: NonNullable<StatsState['data']>; group: StatsBreakdownGroup; refreshedAt: number } | null>(null);
  let timeSnapshot = $state<{ data: NonNullable<StatsState['data']>; group: StatsBreakdownGroup; range: TokenPageRange; refreshedAt: number } | null>(null);
  let breakdownResource: StatsResource | undefined = $state();
  let timeResource: StatsResource | undefined = $state();
  let refreshPending = $state(true);
  let busyStartedAt = Date.now();
  let refreshFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  const t = (key: string, values?: Record<string, string>) => $isLoading ? '' : getPluginText(key, pluginName,
    (id, options) => $_(id, { ...options, values }));
  const display = formatCompactNumber;
  const fullCount = (value: unknown) => formatTokenCount(value, $locale ?? undefined);
  const displayCost = (value: unknown) => typeof value === 'number' && value >= 1000
    ? `$${formatCompactNumber(value)}` : formatEstimatedUsd(value);
  const breakdownData = $derived(breakdownSnapshot?.data ?? null);
  const displayedGroup = $derived<StatsBreakdownGroup>(breakdownSnapshot?.group ?? groupView);
  const usage = $derived(breakdownData ? usagePresentation(breakdownData) : null);
  const providerMetaMap = $derived(new Map(statsProviders.map(item => [item.id, item])));
  const keyNameMap = $derived(new Map(keys.map(item => [item.id, item.name])));
  function keyInfo(stored: string | null | undefined): { label: string; variant: 'online' | 'info' | 'muted' } {
    if (!stored || stored === '__unattributed__') return { label: t('page.key.unattributed'), variant: 'muted' };
    const name = keyNameMap.get(stored);
    if (name) return { label: name, variant: 'info' };
    return { label: keysLoaded && !keysFailed ? `${stored} (${t('page.key.missing')})` : stored, variant: 'muted' };
  }
  function providerInfo(stored: string | null | undefined): { label: string; variant: 'online' | 'info' | 'muted' } {
    if (!stored || stored === UNASSIGNED_PROVIDER_ID) {
      return { label: t('page.provider.unassigned'), variant: 'muted' };
    }
    const meta = providerMetaMap.get(stored);
    if (meta) {
      return {
        label: meta.kind === 'custom' && meta.missing ? `${meta.name} (${t('page.provider.missing')})` : meta.name,
        variant: 'muted',
      };
    }
    if (stored.startsWith('custom:')) {
      return { label: stored.slice('custom:'.length), variant: 'muted' };
    }
    if (stored.startsWith('catalog:')) {
      return { label: stored.slice('catalog:'.length), variant: 'muted' };
    }
    return { label: stored, variant: 'muted' };
  }
  const modelLabel = (id: string) => id === 'unknown' ? t('ui.unknownModel') : id;
  const rowTitle = (row: NonNullable<StatsState['data']>['data'][number]) =>
    displayedGroup === 'provider' ? providerInfo(row.dimension).label : displayedGroup === 'key' ? keyInfo(row.dimension).label : modelLabel(row.dimension);
  const rowBadge = (row: NonNullable<StatsState['data']>['data'][number]) =>
    displayedGroup === 'model' ? providerInfo(row.pricingProvider) : null;
  const rowKey = (row: NonNullable<StatsState['data']>['data'][number]) =>
    displayedGroup === 'provider' ? `provider:${row.dimension}` : displayedGroup === 'key' ? `key:${row.dimension}` : `model:${row.pricingProvider ?? ''}\0${row.dimension}`;
  const parts = (row: Parameters<typeof tokenComposition>[0]) => {
    const c = tokenComposition(row);
    return [
      { key: 'input', label: t('page.uncachedInput'), value: c.input, tone: 'accent' as const, valueLabel: display(c.input) },
      { key: 'output', label: t('ui.output'), value: c.output, tone: 'ok' as const, valueLabel: display(c.output) },
      { key: 'cacheRead', label: t('page.cacheRead'), value: c.cacheRead, tone: 'warn' as const, valueLabel: `${display(c.cacheRead)} (${formatCacheInputPercentage(row.cacheReadTokens, row)})` },
      { key: 'cacheWrite', label: t('page.cacheWrite'), value: c.cacheWrite, tone: 'danger' as const, valueLabel: `${display(c.cacheWrite)} (${formatCacheInputPercentage(row.cacheWriteTokens, row)})` },
    ];
  };
  const rankAmount = (row: NonNullable<StatsState['data']>['data'][number]) => sort === 'cost'
    ? row.estimatedCostUsd ?? -1 : modelTokenTotal(row) ?? -1;
  const rows = $derived.by(() => {
    const needle = search.trim().toLowerCase();
    return [...breakdownData?.data ?? []]
      .filter(row => {
        if (!needle) return true;
        const primary = rowTitle(row).toLowerCase();
        const badge = rowBadge(row)?.label.toLowerCase() ?? '';
        return primary.includes(needle) || badge.includes(needle);
      })
      .sort((a, b) => rankAmount(b) - rankAmount(a) || rowTitle(a).localeCompare(rowTitle(b)) || rowKey(a).localeCompare(rowKey(b)));
  });
  const breakdownLoading = $derived(breakdown.busy && !breakdownData);
  const timeLoading = $derived(time.busy && !timeSnapshot);
  const totalTokens = $derived(breakdownData ? modelTokenTotal(breakdownData) : undefined);
  const maxTokens = $derived(Math.max(0, ...rows.map(row => modelTokenTotal(row) ?? 0)));
  const maxCost = $derived(Math.max(0, ...rows.map(row => row.estimatedCostUsd ?? 0)));
  const totalPricedCost = $derived(
    breakdownData?.data.reduce((sum, row) => sum + (row.estimatedCostUsd ?? 0), 0) ?? 0
  );
  const breakdownTag = $derived(breakdownData ? (search.trim() ? `${rows.length} / ${breakdownData.data.length}` : t('page.itemCount', { count: fullCount(breakdownData.data.length) })) : '');
  const providerFilterTarget = (row: NonNullable<StatsState['data']>['data'][number]) => row.pricingProvider || UNASSIGNED_PROVIDER_ID;
  const canConfigurePrice = (row: NonNullable<StatsState['data']>['data'][number]) => displayedGroup === 'model' && row.estimatedCostUsd == null && hasPriceableUsage(row) && row.dimension !== 'unknown' && (!row.pricingProvider?.startsWith('custom:') || !providerMetaMap.get(row.pricingProvider)?.missing);
  const costDetail = $derived.by(() => {
    if (!breakdownData?.data.length) return '—';
    const unpricedCount = breakdownData.data.filter(row => row.estimatedCostUsd == null && hasPriceableUsage(row)).length;
    if (unpricedCount) return t(displayedGroup === 'model' ? 'page.kpi.unpricedModels' : displayedGroup === 'provider' ? 'page.kpi.unpricedProviders' : 'page.kpi.unpricedKeys', { value: fullCount(unpricedCount) });
    return breakdownData.estimatedCostUsd == null ? '—' : t(displayedGroup === 'model' ? 'page.kpi.allPriced' : displayedGroup === 'provider' ? 'page.kpi.allProvidersPriced' : 'page.kpi.allKeysPriced');
  });
  function share(value: number | undefined, total: number | undefined) {
    return value == null || !total ? '—' : new Intl.NumberFormat($locale ?? undefined, { style: 'percent', maximumFractionDigits: 1 }).format(value / total);
  }
  const summaryMetrics = $derived([
    { metric: 'input', label: t('ui.input'), value: display(usage?.input), title: fullCount(usage?.input), detail: t('page.kpi.cacheShare', { value: breakdownData ? formatCacheInputPercentage(breakdownData.cacheReadTokens, breakdownData) : '—' }) },
    { metric: 'output', label: t('ui.output'), value: display(usage?.output), title: fullCount(usage?.output), detail: t('page.kpi.outputShare', { value: share(usage?.output, totalTokens) }) },
    { metric: 'tokens', label: t('page.tokens'), value: display(totalTokens), title: fullCount(totalTokens), detail: t('page.kpi.requests', { value: fullCount(breakdownData?.logicalRequests) }) },
    { metric: 'cost', label: t('ui.estimatedCostUsd'), value: displayCost(breakdownData?.estimatedCostUsd), title: formatEstimatedUsd(breakdownData?.estimatedCostUsd), detail: costDetail },
  ] as const);
  const busy = $derived(breakdown.busy || time.busy);
  const refreshedAt = $derived(breakdownSnapshot && timeSnapshot ? Math.min(breakdownSnapshot.refreshedAt, timeSnapshot.refreshedAt) : 0);
  const ranges = $derived(PAGE_RANGES.map(value => ({ value, label: t(`page.rangeShort.${value}`) })));
  const sorts = $derived(['tokens', 'cost'].map(value => ({ value, label: t(`page.sort.${value}`) })));
  const groupViews = $derived(['model', 'provider', 'key'].map(value => ({ value, label: t(`page.groupBy.${value}`) })));
  const keyOptions = $derived(keyFilterOptions(keys, keyId, { all: t('page.key.all'), unattributed: t('page.key.unattributed'), missing: t('page.key.missing') }));
  const providerOptions = $derived(providerFilterOptions(statsProviders, hasUnassignedProviders, pricingProvider, {
    all: t('page.provider.all'),
    unassigned: t('page.provider.unassigned'),
    missing: t('page.provider.missing'),
  }));
  onMount(() => {
    let active = true;
    void keysApi.list().then(result => { if (active) keys = result.keys; }).catch(() => { if (active) keysFailed = true; }).finally(() => { if (active) keysLoaded = true; });
    void requestPluginControl<{ providers: StatsProviderOption[]; hasUnassigned: boolean }>(pluginName, '/providers', 'GET')
      .then(result => { if (active) { statsProviders = result.providers; hasUnassignedProviders = result.hasUnassigned; } })
      .catch(() => { if (active) providersFailed = true; });
    const syncFilters = () => {
      range = rangeFromUrl(window.location.href);
      groupView = groupByFromUrl(window.location.href);
      keyId = keyIdFromUrl(window.location.href);
      pricingProvider = pricingProviderFromUrl(window.location.href);
    };
    window.addEventListener('hashchange', syncFilters);
    window.addEventListener('popstate', syncFilters);
    return () => { active = false; window.removeEventListener('hashchange', syncFilters); window.removeEventListener('popstate', syncFilters); };
  });
  function selectKey(value: string | string[]) {
    if (typeof value !== 'string') return;
    keyId = value;
    window.history.replaceState(window.history.state, '', urlWithKeyId(window.location.href, value));
  }
  function selectProvider(value: string | string[]) {
    if (typeof value !== 'string') return;
    pricingProvider = value;
    window.history.replaceState(window.history.state, '', urlWithPricingProvider(window.location.href, value));
  }
  $effect(() => {
    const currentGroup = groupView;
    const nextBreakdown = getStatsResource(pluginName, range, currentGroup, keyId || undefined, pricingProvider || undefined);
    breakdownResource = nextBreakdown;
    return nextBreakdown.subscribe(next => {
      breakdown = next;
      if (next.data && (next.data !== breakdownSnapshot?.data || next.refreshedAt !== breakdownSnapshot?.refreshedAt || currentGroup !== breakdownSnapshot?.group)) {
        breakdownSnapshot = { data: next.data, group: currentGroup, refreshedAt: next.refreshedAt };
      }
    });
  });
  $effect(() => {
    const currentGroup = groupView;
    const currentRange = range;
    const nextTime = getStatsResource(pluginName, currentRange, currentGroup === 'provider' ? 'provider-time' : currentGroup === 'key' ? 'key-time' : 'time', keyId || undefined, pricingProvider || undefined);
    timeResource = nextTime;
    return nextTime.subscribe(next => {
      time = next;
      if (next.data && (next.data !== timeSnapshot?.data || next.refreshedAt !== timeSnapshot?.refreshedAt || currentGroup !== timeSnapshot?.group || currentRange !== timeSnapshot?.range)) {
        timeSnapshot = { data: next.data, group: currentGroup, range: currentRange, refreshedAt: next.refreshedAt };
      }
    });
  });
  $effect(() => {
    if (busy) {
      if (refreshFeedbackTimer !== undefined) {
        clearTimeout(refreshFeedbackTimer);
        refreshFeedbackTimer = undefined;
      }
      busyStartedAt = Date.now();
      refreshPending = true;
      return;
    }
    const remaining = MIN_REFRESH_FEEDBACK_MS - (Date.now() - busyStartedAt);
    if (remaining <= 0) {
      refreshPending = false;
      return;
    }
    refreshFeedbackTimer = setTimeout(() => {
      refreshFeedbackTimer = undefined;
      refreshPending = false;
    }, remaining);
    return () => {
      if (refreshFeedbackTimer !== undefined) {
        clearTimeout(refreshFeedbackTimer);
        refreshFeedbackTimer = undefined;
      }
    };
  });
  function refresh() { void breakdownResource?.refresh(); void timeResource?.refresh(); }
</script>

{#snippet loadingKpi()}
  <LoadingIndicator label={t('ui.loading')} size="sm" height="none" class="h-9 w-full" />
{/snippet}

<div class="min-w-0 space-y-4" data-testid="token-stats-page">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex flex-wrap items-center gap-3">
      <BSegmentedControl size="sm" options={groupViews} value={groupView} onchange={value => { groupView = value === 'provider' || value === 'key' ? value : 'model'; window.history.replaceState(window.history.state, '', urlWithGroupBy(window.location.href, groupView)); }} ariaLabel={t('page.groupBy')} class="shrink-0" />
      <span class="hidden h-4 w-px shrink-0 bg-carbon-600 sm:block" aria-hidden="true"></span>
      <BSelect options={keyOptions} value={keyId} onchange={selectKey} ariaLabel={t('page.key')} width="w-48" size="small" />
      <BSelect options={providerOptions} value={pricingProvider} onchange={selectProvider} ariaLabel={t('page.provider')} width="w-48" size="small" />
      <BSelect options={ranges} value={range} onchange={value => { const selected = PAGE_RANGES.find(item => item === value); if (selected) { range = selected; window.history.replaceState(window.history.state, '', urlWithRange(window.location.href, selected)); } }}
        ariaLabel={t('page.range')} width="w-36" size="small" />
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-3">
      <span class="font-mono text-2xs text-zinc-400" aria-live="polite">{refreshedAt ? `${t('page.updatedAt')} ${new Date(refreshedAt).toLocaleTimeString($locale ?? undefined)}` : ''}</span>
      <Button variant="ghost" size="sm" pending={refreshPending} onclick={refresh} aria-label={t('ui.refresh')}>
        {#snippet icon()}<RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
        {t('ui.refresh')}
      </Button>
      <Button href={`/#/plugins/${pluginName}/pricing`} variant="outline" size="sm"><Tags class="h-3.5 w-3.5" aria-hidden="true" />{t('settings.title')}</Button>
    </div>
  </div>
  {#if keysFailed}<p role="status" class="text-xs text-amber-300">{t('page.key.loadFailed')}</p>{/if}
  {#if providersFailed}<p role="status" class="text-xs text-amber-300">{t('page.provider.loadFailed')}</p>{/if}
  {#if breakdown.error || time.error}
    <div role="alert" class="flex flex-wrap items-center justify-between gap-2 border-l-2 border-red-500 bg-carbon-900 px-3 py-2 text-xs text-red-300">
      <span>{t('ui.loadFailed')}</span><Button variant="ghost" size="sm" onclick={refresh} disabled={refreshPending}>{t('page.retry')}</Button>
    </div>
  {/if}
  <div class="grid grid-cols-2 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))]" data-testid="token-stats-page-summary" aria-busy={breakdown.busy}>
    {#each summaryMetrics as item (item.metric)}
      <KpiCard fillHeight reserveFooter class="min-h-[116px] min-w-0 [container-type:inline-size]"
        label={item.label} value={item.value} valueTitle={item.title} children={breakdownLoading ? loadingKpi : undefined}>
        {#snippet foot()}
          <div class="truncate text-xs leading-tight text-zinc-400" title={item.detail}>{item.detail}</div>
        {/snippet}
      </KpiCard>
    {/each}
  </div>
  {#if usage?.state === 'empty'}<p class="py-8 text-center text-sm text-zinc-400" data-testid="token-stats-page-empty">{t('ui.noData')}</p>{/if}

  <PanelCard title={t('page.activity')}>
    <div slot="actions" class="flex items-center gap-2">
      <BSegmentedControl options={[{ value: 'tokens', label: t('page.sort.tokens') }, { value: 'cost', label: t('page.sort.cost') }]}
        value={chartMetric} onchange={value => chartMetric = value === 'cost' ? 'cost' : 'tokens'} ariaLabel={t('page.chart.metric')} size="sm" />
    </div>
    <div class="h-[240px] min-w-0 sm:h-[300px]">
      {#if timeLoading}<LoadingIndicator label={t('ui.loading')} height="none" class="h-full" />
      {:else if timeSnapshot && (usagePresentation(timeSnapshot.data).positive || timeSnapshot.data.estimatedCostUsd != null)}
        <UsageTimeChart stats={timeSnapshot.data} range={timeSnapshot.range} refreshedAt={timeSnapshot.refreshedAt} {pluginName} presentation="page" metric={chartMetric}
          labelOf={timeSnapshot.group === 'provider' ? id => providerInfo(id).label : timeSnapshot.group === 'key' ? id => keyInfo(id).label : undefined} />
      {:else}<p class="flex h-full items-center justify-center text-sm text-zinc-400">{t(timeSnapshot && usagePresentation(timeSnapshot.data).state === 'empty' ? 'ui.noData' : 'ui.noBreakdown')}</p>{/if}
    </div>
  </PanelCard>

  <PanelCard title={t(displayedGroup === 'provider' ? 'page.providers' : displayedGroup === 'key' ? 'page.keys' : 'page.models')} tag={breakdownTag}>
    {#if breakdownLoading}
      <LoadingIndicator label={t('ui.loading')} />
    {:else if breakdownData}
      <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs text-zinc-400">
          {#if sort === 'tokens'}
            <span class="inline-flex items-center gap-1"><span class="legend-swatch legend-swatch-accent" aria-hidden="true"></span>{t('page.uncachedInput')}</span>
            <span class="inline-flex items-center gap-1"><span class="legend-swatch legend-swatch-ok" aria-hidden="true"></span>{t('ui.output')}</span>
            <span class="inline-flex items-center gap-1"><span class="legend-swatch legend-swatch-warn" aria-hidden="true"></span>{t('page.cacheRead')}</span>
            <span class="inline-flex items-center gap-1"><span class="legend-swatch legend-swatch-danger" aria-hidden="true"></span>{t('page.cacheWrite')}</span>
          {:else}
            <span class="inline-flex items-center gap-1"><span class="legend-swatch legend-swatch-accent" aria-hidden="true"></span>{t('page.costBarLegend')}</span>
          {/if}
        </div>
        <div class="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <span class="shrink-0 font-mono text-2xs uppercase tracking-command text-zinc-500">{t('page.sortLabel')}</span>
          <BSegmentedControl size="sm" options={sorts} bind:value={sort} ariaLabel={t('page.sort')} class="shrink-0" />
          <div class="relative min-w-40 flex-1 sm:w-56 sm:flex-none">
            <Input size="sm" bind:value={search} aria-label={t(displayedGroup === 'provider' ? 'page.searchProviders' : displayedGroup === 'key' ? 'page.searchKeys' : 'page.searchModels')} placeholder={t(displayedGroup === 'provider' ? 'page.searchProviders' : displayedGroup === 'key' ? 'page.searchKeys' : 'page.searchModels')} class={search ? 'pr-7' : ''} />
            {#if search}<button type="button" aria-label={t('page.clearSearch')} onclick={() => search = ''} class="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-200 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500"><X class="h-3.5 w-3.5" aria-hidden="true" /></button>{/if}
          </div>
        </div>
      </div>
      <ol class="divide-y divide-carbon-600" data-testid={displayedGroup === 'provider' ? 'token-stats-provider-list' : displayedGroup === 'key' ? 'token-stats-key-list' : 'token-stats-model-list'}>
        {#each rows as row, index (rowKey(row))}
          {@const total = modelTokenTotal(row)}
          {@const badge = rowBadge(row)}
          {@const target = providerFilterTarget(row)}
          <li class="min-w-0 py-3.5 first:pt-1 last:pb-0" data-testid={displayedGroup === 'provider' ? 'token-stats-provider-row' : displayedGroup === 'key' ? 'token-stats-key-row' : 'token-stats-model-row'}>
            <div class="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <span class="w-5 shrink-0 font-mono text-2xs tabular-nums text-zinc-500">{String(index + 1).padStart(2, '0')}</span>
                <strong class="min-w-0 truncate font-mono text-sm font-semibold text-zinc-100" title={rowTitle(row)}>{rowTitle(row)}</strong>
                {#if badge}
                  {#if pricingProvider !== target}<button type="button" class="group inline-flex shrink-0 cursor-pointer border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" onclick={() => selectProvider(target)} title={t('page.onlyProvider')} aria-label={`${t('page.onlyProvider')}: ${badge.label}`}><StatusBadge variant="muted" class="transition-colors duration-150 group-hover:border-nexus-500/70 group-hover:bg-nexus-500/10 group-hover:text-nexus-300">{badge.label}</StatusBadge></button>
                  {:else}<StatusBadge variant="online" class="shrink-0">{badge.label}</StatusBadge>{/if}
                {/if}
                {#if displayedGroup === 'provider'}
                  {#if pricingProvider !== row.dimension}<button type="button" class="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center border border-transparent text-zinc-500 transition-colors duration-150 hover:border-nexus-500/60 hover:bg-nexus-500/10 hover:text-nexus-400 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" onclick={() => selectProvider(row.dimension)} title={t('page.onlyProvider')} aria-label={`${t('page.onlyProvider')}: ${rowTitle(row)}`}><Filter class="h-3 w-3" aria-hidden="true" /></button>
                  {:else}<StatusBadge variant="online" class="shrink-0">{t('page.filtered')}</StatusBadge>{/if}
                {/if}
                {#if displayedGroup === 'key'}
                  {#if keyId !== row.dimension}<button type="button" class="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center border border-transparent text-zinc-500 transition-colors duration-150 hover:border-nexus-500/60 hover:bg-nexus-500/10 hover:text-nexus-400 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500" onclick={() => selectKey(row.dimension)} title={t('page.onlyKey')} aria-label={`${t('page.onlyKey')}: ${rowTitle(row)}`}><Filter class="h-3 w-3" aria-hidden="true" /></button>
                  {:else}<StatusBadge variant="online" class="shrink-0">{t('page.filtered')}</StatusBadge>{/if}
                {/if}
              </div>
              <div class="flex shrink-0 items-center gap-3 font-mono tabular-nums sm:gap-4">
                <span class="w-20 text-right sm:w-24 {sort === 'tokens' ? 'nx-display text-sm text-zinc-50' : 'text-xs text-zinc-400'}" title={fullCount(total)}>{display(total)}</span>
                <span class="w-14 text-right text-xs text-zinc-400">{sort === 'cost' ? share(row.estimatedCostUsd ?? undefined, totalPricedCost) : share(total, totalTokens)}</span>
                <span title={formatEstimatedUsd(row.estimatedCostUsd)} class="w-24 text-right sm:w-28 {sort === 'cost' ? 'nx-display text-sm text-nexus-400' : 'text-xs text-zinc-200'}">{#if canConfigurePrice(row)}<a href={pricingQuickAddUrl(pluginName, row.dimension, row.pricingProvider)} class="price-action-link">{t('page.configurePrice')}</a>{:else}{displayCost(row.estimatedCostUsd)}{/if}</span>
              </div>
            </div>
            <MetricBar label={`${rowTitle(row)} · ${sort === 'cost' ? t('page.sort.cost') : t('page.tokens')}`} value={Math.max(0, sort === 'cost' ? row.estimatedCostUsd ?? 0 : total ?? 0)} max={sort === 'cost' ? maxCost : maxTokens} valueLabel={sort === 'cost' ? displayCost(row.estimatedCostUsd) : display(total)} tone={sort === 'cost' ? 'accent' : 'neutral'} segments={sort === 'tokens' ? parts(row) : undefined} size="md" headless />
            <dl class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-label text-zinc-400">
              <div class="inline-flex items-baseline gap-1.5"><dt class="text-zinc-500">{t('ui.input')}</dt><dd class="text-zinc-200" title={fullCount(usagePresentation(row).input)}>{display(usagePresentation(row).input)}</dd></div>
              <div class="inline-flex items-baseline gap-1.5 sm:border-l sm:border-carbon-600/70 sm:pl-4"><dt class="text-zinc-500">{t('ui.output')}</dt><dd class="text-zinc-200" title={fullCount(usagePresentation(row).output)}>{display(usagePresentation(row).output)}</dd></div>
              <div class="inline-flex items-baseline gap-1.5 sm:border-l sm:border-carbon-600/70 sm:pl-4"><dt class="text-zinc-500">{t('page.cacheRead')}</dt><dd class={row.cacheReadTokens ? 'text-zinc-200' : 'text-zinc-600'} title={fullCount(row.cacheReadTokens)}>{(row.cacheReadTokens ?? 0) > 0 ? `${display(row.cacheReadTokens)} (${formatCacheInputPercentage(row.cacheReadTokens, row)})` : '—'}</dd></div>
              <div class="inline-flex items-baseline gap-1.5 sm:border-l sm:border-carbon-600/70 sm:pl-4"><dt class="text-zinc-500">{t('page.cacheWrite')}</dt><dd class={row.cacheWriteTokens ? 'text-zinc-200' : 'text-zinc-600'} title={fullCount(row.cacheWriteTokens)}>{(row.cacheWriteTokens ?? 0) > 0 ? `${display(row.cacheWriteTokens)} (${formatCacheInputPercentage(row.cacheWriteTokens, row)})` : '—'}</dd></div>
            </dl>
          </li>
        {:else}<li class="py-6 text-center text-xs text-zinc-400">{t(search ? (displayedGroup === 'provider' ? 'page.noProviders' : displayedGroup === 'key' ? 'page.noKeys' : 'page.noModels') : 'ui.noData')}</li>{/each}
      </ol>
    {:else}
      <p class="py-6 text-center text-xs text-zinc-400">{t(breakdown.error ? 'ui.loadFailed' : 'ui.noData')}</p>
    {/if}
  </PanelCard>
</div>

<style>
  .legend-swatch { display: inline-block; width: 12px; height: 8px; border: 1px solid var(--nx-edge-strong); }
  .legend-swatch-accent { background: var(--nx-accent); }
  .legend-swatch-ok { background: var(--nx-text); }
  .legend-swatch-warn { background-image: repeating-linear-gradient(-45deg, rgb(0 0 0 / 0.14) 0 4px, transparent 4px 8px), linear-gradient(90deg, var(--nx-warn), var(--nx-warn)); }
  .legend-swatch-danger { background-image: repeating-linear-gradient(-45deg, rgb(0 0 0 / 0.16) 0 4px, transparent 4px 8px), linear-gradient(90deg, var(--nx-danger), var(--nx-danger)); }
  .price-action-link { display: inline-block; border: 1px solid rgb(249 115 22 / 0.5); padding: 0.125rem 0.35rem; color: var(--nx-accent); font-family: 'DM Mono', monospace; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; white-space: nowrap; }
  .price-action-link:hover { border-color: var(--nx-accent); background: var(--nx-accent-soft); }
</style>
