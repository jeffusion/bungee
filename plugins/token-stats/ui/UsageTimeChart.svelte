<script lang="ts">
  import { isLoading, locale } from 'svelte-i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import * as Tooltip from '$components/ui/tooltip';
  import { BarChart, _, barSeriesColor, formatCompactNumber, type ChartData, type ChartOptions } from '@bungee/plugin-sdk';
  import type { Chart, Plugin, TooltipModel } from 'chart.js';
  import { buildTimeSeries, formatTokenCount, formatEstimatedUsd, niceAxisMax, formatAxisTick, formatBucketRange, type TimeSeriesMetric, OTHER_MODEL, timeAxisLabels, type TimeBucket, type TokenStatsRange } from './labels';
  import type { StatsResponse } from './stats-resource';
  let { stats, range, refreshedAt, pluginName = 'token-stats', presentation = 'dashboard', metric = 'tokens', labelOf }:
    { stats: StatsResponse; range: TokenStatsRange; refreshedAt: number; pluginName?: string; presentation?: 'dashboard' | 'page'; metric?: TimeSeriesMetric; labelOf?: (id: string) => string } = $props();
  const pageChart = $derived(presentation === 'page');
  const t = (key: string) => $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, options));
  const display = (value: number) => metric === 'cost' ? formatEstimatedUsd(value) : formatCompactNumber(value);
  const fullCount = (value: number) => metric === 'cost' ? formatEstimatedUsd(value) : formatTokenCount(value, $locale ?? undefined);
  let hidden = $state(new Set<string>());
  $effect(() => { metric; stats.groupBy; hidden = new Set(); closeBucket(); });
  function toggleSeries(id: string) {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id); else next.add(id);
    hidden = next;
  }
  let chart = $state.raw<Chart<'bar'> | null>(null);
  let bucketTriggers: HTMLDivElement | undefined = $state();
  const trend = $derived(buildTimeSeries(stats.data, range, stats.bucketMs ?? 0, stats.asOfMs ?? refreshedAt, stats.bucketStarts, metric, hidden));
  const axisMax = $derived(pageChart ? niceAxisMax(trend.maxTokens, metric) : trend.maxTokens);
  const chartMax = $derived(axisMax > 0 ? axisMax : (metric === 'cost' ? 0.000001 : 1));
  const dayBuckets = $derived(['7d', '30d', 'week', 'month'].includes(range));
  const tickStarts = $derived(trend.buckets.length ? [
    trend.buckets[0].startMs, trend.buckets[Math.floor(trend.buckets.length / 2)].startMs,
    trend.buckets[trend.buckets.length - 1].startMs,
  ] : []);
  const axisTicks = $derived(!tickStarts.length ? ['', '', ''] : dayBuckets
    ? tickStarts.map(start => new Intl.DateTimeFormat($locale ?? undefined, { month: 'numeric', day: 'numeric' }).format(start))
    : timeAxisLabels(tickStarts, $locale ?? undefined));
  const denseAxis = $derived(axisTicks.join('').length > 42);
  let plotWidth = $state(0);
  const pageTickLabels = $derived(dayBuckets
    ? trend.buckets.map(bucket => new Intl.DateTimeFormat($locale ?? undefined, { month: 'numeric', day: 'numeric' }).format(bucket.startMs))
    : timeAxisLabels(trend.buckets.map(bucket => bucket.startMs), $locale ?? undefined));
  const tickStep = $derived(trend.buckets.length <= 7 && plotWidth / trend.buckets.length >= 40 ? 1
    : Math.max(1, Math.ceil((trend.buckets.length - 1) / Math.max(1, Math.floor(plotWidth / (dayBuckets ? 56 : 110)) - 1))));
  const showTick = (index: number) => index === 0 || index === trend.buckets.length - 1
    || index % tickStep === 0 && index <= trend.buckets.length - 1 - tickStep;
  const OTHER_COLOR = '#373d4a';
  const UNKNOWN_COLOR = '#71717a';
  const modelColors = $derived(new Map(trend.models.map((id, index) => [id,
    barSeriesColor(index, id === OTHER_MODEL ? OTHER_COLOR : id === 'unknown' ? UNKNOWN_COLOR : undefined)])));
  const seriesColor = (id: string) =>
    modelColors.get(id) ?? modelColors.get(OTHER_MODEL) ?? OTHER_COLOR;
  const data: ChartData<'bar'> = $derived({
    labels: trend.buckets.map(bucket => bucket.startMs),
    datasets: trend.models.filter(id => !hidden.has(id)).map(id => ({
      label: modelLabel(id),
      data: trend.buckets.map(bucket => bucket.parts.find(part => part.id === id)?.tokens ?? 0),
      backgroundColor: seriesColor(id),
      borderWidth: 0, borderRadius: 0, inflateAmount: 0,
    })),
  });
  const options: ChartOptions<'bar'> = $derived({
    responsive: true, maintainAspectRatio: false, animation: false, events: [],
    layout: { padding: 0 },
    scales: {
      x: { stacked: true, display: false, offset: true },
      y: { stacked: true, display: false, min: 0, max: chartMax },
    },
    plugins: { legend: { display: false }, tooltip: { enabled: false, external: renderTooltip } },
  });
  const chartPlugins: Plugin<'bar'>[] = [{
    id: 'token-stats-bar-style',
    beforeUpdate(chart) {
      // Dashboard bars retain their fixed gutter; page bars stay centered and capped.
      const slotWidth = chart.width / Math.max(1, chart.data.labels?.length ?? 0);
      const gap = pageChart ? Math.min(12, slotWidth / 4) : 12;
      const width = Math.max(0, slotWidth - gap);
      for (const dataset of chart.data.datasets) dataset.barThickness = pageChart ? Math.min(40, width) : width;
      // A refresh can remove a model or bucket that was active in the previous snapshot.
      if (chart.tooltip?.getActiveElements().some(({ datasetIndex, index }) =>
        datasetIndex >= chart.data.datasets.length || index >= (chart.data.labels?.length ?? 0))) {
        chart.tooltip.setActiveElements([], { x: 0, y: 0 });
      }
    },
  }];
  let selectedBucketStart: number | null = $state(null);
  const tooltipId = $props.id();
  let tooltipAnchor: HTMLElement | null = $state(null);
  let tooltipBucket: TimeBucket | undefined = $state();
  let tooltipMode: 'hover' | 'focus' | 'touch' = 'hover';
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let touchBucketWasOpen = false;
  const selectedBucket = $derived(trend.buckets.find(bucket => bucket.startMs === selectedBucketStart));
  $effect(() => { if (selectedBucket) tooltipBucket = selectedBucket; });
  function modelLabel(id: string): string {
    return id === OTHER_MODEL ? t('ui.otherModels') : id === 'unknown' ? t('ui.unknownModel') : labelOf?.(id) ?? id;
  }
  const unit = $derived(metric === 'cost' ? 'USD' : 'Token');
  const emptyBucketLabel = $derived(t(metric === 'cost' ? 'page.chart.noCost' : 'ui.noCountedTokens'));
  function bucketStatus(startMs: number) {
    if (!pageChart || stats.asOfMs == null) return '';
    const index = stats.bucketStarts?.indexOf(startMs) ?? -1;
    const end = index >= 0 ? stats.bucketStarts?.[index + 1] ?? stats.bucketEndMs : undefined;
    return startMs > stats.asOfMs ? t('page.chart.future')
      : (end ?? startMs + (stats.bucketMs ?? 0)) > stats.asOfMs ? t('page.chart.current') : '';
  }
  function bucketDescription(bucket: TimeBucket): string {
    return `${bucketLabel(bucket.startMs)} · ${bucket.details.length
      ? `${fullCount(bucket.total)} ${unit} · ${bucket.details.map(part => `${modelLabel(part.id)} ${fullCount(part.tokens)}`).join(' · ')}`
      : emptyBucketLabel}${bucketStatus(bucket.startMs) ? ` · ${bucketStatus(bucket.startMs)}` : ''}`;
  }
  function bucketLabel(startMs: number): string {
    if (!stats.bucketStarts) return formatBucketRange(startMs, undefined, $locale ?? undefined);
    const index = stats.bucketStarts.indexOf(startMs);
    const endMs = stats.bucketStarts[index + 1] ?? stats.bucketEndMs ?? stats.asOfMs ?? refreshedAt;
    return formatBucketRange(startMs, endMs, $locale ?? undefined);
  }

  function cancelClose() {
    clearTimeout(closeTimer);
    closeTimer = undefined;
  }
  function closeBucket() {
    cancelClose();
    chart?.tooltip?.setActiveElements([], { x: 0, y: 0 });
    selectedBucketStart = null;
    tooltipAnchor = null;
  }
  function renderTooltip({ tooltip }: { tooltip: TooltipModel<'bar'> }) {
    const index = tooltip.opacity === 0 ? undefined : tooltip.dataPoints[0]?.dataIndex;
    const bucket = index === undefined ? undefined : trend.buckets[index];
    const anchor = index === undefined ? undefined : bucketTriggers?.children[index];
    if (!bucket || !(anchor instanceof HTMLElement)) {
      selectedBucketStart = null;
      tooltipAnchor = null;
      return;
    }
    tooltipBucket = bucket;
    tooltipAnchor = anchor;
    selectedBucketStart = bucket.startMs;
  }
  function showBucket(startMs: number, mode: 'hover' | 'focus' | 'touch') {
    cancelClose();
    tooltipMode = mode;
    const index = trend.buckets.findIndex(bucket => bucket.startMs === startMs);
    if (index < 0) return;
    const anchor = bucketTriggers?.children[index];
    if (!(anchor instanceof HTMLElement)) return;
    if (pageChart) {
      tooltipAnchor = anchor;
      selectedBucketStart = startMs;
      tooltipBucket = trend.buckets[index];
      return;
    }
    if (!chart?.tooltip) return;
    const position = chart.getDatasetMeta(0).data[index]?.getCenterPoint() ?? { x: 0, y: 0 };
    chart.tooltip.setActiveElements(chart.data.datasets.map((_, datasetIndex) => ({ datasetIndex, index })), position);
  }
  function leaveBucket() {
    if (tooltipMode !== 'hover') return;
    cancelClose();
    // Allow the pointer to cross the small gap into the shared tooltip to read or scroll it.
    closeTimer = setTimeout(closeBucket, 100);
  }

  $effect(() => {
    // Clear the old chart selection before changing ranges or destroying its accessible triggers.
    void range;
    return closeBucket;
  });
</script>

<div class="relative flex min-h-0 min-w-0 h-full flex-col overflow-hidden" data-testid="token-stats-time-chart" data-bucket-ms={stats.bucketMs} data-presentation={presentation}>
  <div class="min-h-0 min-w-0 flex-1 flex flex-col {pageChart ? 'overflow-hidden' : ''}" data-testid="token-stats-chart-viewport">
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <div class="flex min-h-0 flex-1">
      {#if pageChart}
        <div class="pointer-events-none flex w-16 shrink-0 flex-col justify-between pr-2 text-right font-mono text-2xs text-zinc-400" aria-hidden="true" data-testid="token-stats-page-y-axis">
          {#if trend.maxTokens > 0}
            {#each [1, 0.5, 0] as fraction}
              {@const amount = axisMax * fraction}
              <span>{formatAxisTick(amount, metric, formatCompactNumber)}</span>
            {/each}
          {/if}
        </div>
      {/if}
      <div class="relative min-h-0 min-w-0 flex-1 border-b border-carbon-500" bind:clientWidth={plotWidth}>
        {#if pageChart && trend.maxTokens > 0}
          <div class="pointer-events-none absolute inset-0 border-t border-carbon-600/60" aria-hidden="true">
            <div class="absolute inset-x-0 top-1/2 border-t border-carbon-600/60"></div>
          </div>
        {/if}
        {#if pageChart && metric === 'cost' && !trend.models.length}
          <div class="pointer-events-none absolute inset-0 grid place-items-center text-xs text-zinc-400" data-testid="token-stats-chart-no-cost">{emptyBucketLabel}</div>
        {/if}
        <div class="pointer-events-none absolute inset-y-0 z-10 {pageChart ? 'inset-x-0' : '-left-[6px] -right-[6px]'}">
          <BarChart {data} {options} plugins={chartPlugins} bind:chart aria-hidden="true" />
        </div>
        <div class="h-full {pageChart ? 'grid' : 'flex items-end gap-[12px]'}" style:grid-template-columns={pageChart ? `repeat(${trend.buckets.length}, minmax(0, 1fr))` : undefined}
          bind:this={bucketTriggers} role="group" aria-label={t('ui.timeChart')}>
          {#each trend.buckets as bucket, index (bucket.startMs)}
            <button type="button" aria-pressed={selectedBucketStart === bucket.startMs}
              aria-label={bucketDescription(bucket)} aria-describedby={selectedBucketStart === bucket.startMs ? tooltipId : undefined} data-token-stats-bucket-trigger
              class:bucket-current={pageChart && !!bucketStatus(bucket.startMs)}
              class="flex min-w-0 flex-1 self-stretch flex-col justify-end transition-colors hover:bg-carbon-700/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500 {selectedBucketStart === bucket.startMs ? 'bg-carbon-700/40' : ''}"
              onpointerenter={(event) => {
                if (event.pointerType !== 'touch') showBucket(bucket.startMs, 'hover');
              }}
              onpointerleave={leaveBucket}
              onfocus={() => showBucket(bucket.startMs, 'focus')}
              onpointerdown={(event) => {
                touchBucketWasOpen = event.pointerType === 'touch' && selectedBucketStart === bucket.startMs;
              }}
              onclick={(event) => {
                if ('pointerType' in event && event.pointerType === 'touch') {
                  if (touchBucketWasOpen) closeBucket();
                  else showBucket(bucket.startMs, 'touch');
                } else showBucket(bucket.startMs, event.detail === 0 ? 'focus' : 'hover');
              }}
              onblur={(event) => {
                if (selectedBucketStart === bucket.startMs && !(event.relatedTarget instanceof HTMLElement && event.currentTarget.parentElement?.contains(event.relatedTarget))) closeBucket();
              }}
              onkeydown={(event) => {
                if (event.key === 'Escape') closeBucket();
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                  event.preventDefault();
                  const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? trend.buckets.length - 1
                    : index + (event.key === 'ArrowRight' ? 1 : -1);
                  const next = event.currentTarget.parentElement?.children[nextIndex] as HTMLElement | undefined;
                  next?.focus();
                }
              }}>
            </button>
          {/each}
        </div>
      </div>
      </div>
      {#if pageChart}
        <div class="ml-16 mt-2 grid shrink-0 font-mono text-xs leading-tight text-zinc-400" style:grid-template-columns={`repeat(${trend.buckets.length}, minmax(0, 1fr))`} aria-hidden="true" data-testid="token-stats-page-axis">
          {#each trend.buckets as bucket, index (bucket.startMs)}
            <span class="w-max whitespace-nowrap {trend.buckets.length > 1 && index === 0 ? 'justify-self-start' : trend.buckets.length > 1 && index === trend.buckets.length - 1 ? 'justify-self-end' : 'justify-self-center'}">{showTick(index) ? pageTickLabels[index] : ''}</span>
          {/each}
        </div>
      {:else}
        <div class="mt-1 flex shrink-0 items-start justify-between gap-1 font-mono text-2xs leading-tight text-zinc-400" aria-hidden="true">
          <span class="shrink-0 whitespace-nowrap">{axisTicks[0]}</span>
          <span class="min-w-0 whitespace-nowrap text-center {denseAxis ? 'hidden sm:inline' : ''}">{axisTicks[1]}</span>
          <span class="shrink-0 whitespace-nowrap text-right">{axisTicks[2]}</span>
        </div>
      {/if}
    </div>
  </div>
  <Tooltip.SharedContent anchor={tooltipAnchor} open={selectedBucket !== undefined} id={tooltipId}
    onclose={closeBucket} onpointerenter={cancelClose} onpointerleave={leaveBucket}
    class="w-72 font-mono text-label"
    data-testid="token-stats-bucket-detail">
    {#if tooltipBucket}
      <div class="flex min-w-0 items-center justify-between gap-2 border-b border-carbon-600 pb-2 text-zinc-400"><span class="min-w-0 truncate">{bucketLabel(tooltipBucket.startMs)}</span>{#if bucketStatus(tooltipBucket.startMs)}<span class="shrink-0 text-2xs text-amber-300">{bucketStatus(tooltipBucket.startMs)}</span>{/if}</div>
      <div class="mt-2 flex items-baseline justify-between gap-3">
        <span>{unit}</span><strong class="font-display text-sm text-zinc-50" title={fullCount(tooltipBucket.total)} aria-label={fullCount(tooltipBucket.total)}>{metric === 'cost' && !tooltipBucket.details.length ? '—' : display(tooltipBucket.total)}</strong>
      </div>
      <div class="mt-2 space-y-1.5">
        {#each tooltipBucket.details as part (part.id)}
          <div class="flex items-start justify-between gap-3">
            <span class="flex min-w-0 items-start gap-1.5">
              <span class="mt-1 h-2 w-2 shrink-0" style:background={seriesColor(part.id)} aria-hidden="true"></span>
              <span class="break-all">{modelLabel(part.id)}</span>
            </span>
            <strong class="shrink-0 font-normal text-zinc-50" title={fullCount(part.tokens)} aria-label={fullCount(part.tokens)}>{display(part.tokens)}</strong>
          </div>
        {:else}
          <span class="text-zinc-400">{emptyBucketLabel}</span>
        {/each}
      </div>
    {/if}
  </Tooltip.SharedContent>
  <div class="mt-2 flex shrink-0 flex-wrap gap-x-3 gap-y-1 font-mono {pageChart ? 'text-xs' : 'text-2xs'} text-zinc-300" data-testid="token-stats-chart-legend">
    {#each trend.models as id (id)}
      {#if pageChart}
        <button type="button" aria-pressed={!hidden.has(id)} onclick={() => toggleSeries(id)}
          class="inline-flex min-w-0 items-center gap-1 rounded-sm px-1 py-1 focus-visible:outline focus-visible:outline-nexus-500"
          class:series-hidden={hidden.has(id)} title={modelLabel(id)}>
          <span class="h-2 w-2 shrink-0" style:background={seriesColor(id)} aria-hidden="true"></span>
          <span class="min-w-0 break-all">{modelLabel(id)}</span>
        </button>
      {:else}
      <span class="inline-flex min-w-0 items-center gap-1" title={modelLabel(id)}>
        <span class="h-2 w-2 shrink-0" style:background={seriesColor(id)} aria-hidden="true"></span>
        <span class={pageChart ? 'min-w-0 break-all' : 'max-w-28 truncate'}>{modelLabel(id)}</span>
      </span>
      {/if}
    {/each}
  </div>
</div>

<style>
  .series-hidden { opacity: 0.55; text-decoration: line-through; }
  .bucket-current { background-color: rgb(113 113 122 / 0.14); }
</style>
