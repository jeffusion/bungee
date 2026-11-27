<script lang="ts">
  import { locale } from 'svelte-i18n';
  import Activity from 'lucide-svelte/icons/activity';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Replace from 'lucide-svelte/icons/replace';
  import ShieldCheck from 'lucide-svelte/icons/shield-check';
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { KpiCard, LoadingIndicator, PanelCard, SectionDivider, SystemAlertBar } from '$components/industrial';
  import { Button } from '$components/ui/button';

  let { pluginName = 'request-body-redaction', refreshSignal = 0, onbusy }: {
    pluginName?: string;
    refreshSignal?: number;
    onbusy?: (busy: boolean) => void;
  } = $props();

  const copy = $derived($locale?.startsWith('zh') ? {
    title: '全局脱敏统计',
    scope: '跨所有工作进程累计，按脱敏执行次数计，不代表上游请求成功数。',
    processedRequests: '执行次数',
    redactedRequests: '命中替换次数',
    replacements: '累计替换处数',
    unitRuns: 'RUNS',
    unitHits: 'HITS',
    unitReplaced: 'REPLACED',
    footRuns: '汇总全部工作进程执行计数',
    footHitRate: (rate: string) => `命中率 ${rate}`,
    footNoHits: '尚未触发文本替换',
    footAvg: (avg: string) => `平均 ${avg} 处 / 命中`,
    footReplaced: '实际改写字符串值总处数',
    load: '正在加载全局统计…',
    refresh: '刷新统计',
    error: '无法加载脱敏统计，请稍后重试。',
    retry: '重试',
    incompleteTitle: '统计数据可能不完整',
    incomplete: '部分工作进程上报失败或异常退出，当前计数可能低于实际执行值（不作为审计依据）。',
  } : {
    title: 'Global Redaction Telemetry',
    scope: 'Aggregated across workers by redaction runs; does not reflect upstream request success.',
    processedRequests: 'Redaction Runs',
    redactedRequests: 'Runs With Matches',
    replacements: 'Total Replacements',
    unitRuns: 'RUNS',
    unitHits: 'HITS',
    unitReplaced: 'REPLACED',
    footRuns: 'Cumulative across all workers',
    footHitRate: (rate: string) => `Hit rate ${rate}`,
    footNoHits: 'No text replacements yet',
    footAvg: (avg: string) => `Avg ${avg} per matched run`,
    footReplaced: 'Actual modified text spans',
    load: 'Loading telemetry…',
    refresh: 'Refresh',
    error: 'Could not load redaction statistics.',
    retry: 'Retry',
    incompleteTitle: 'Statistics may be incomplete',
    incomplete: 'Some worker reports failed or exited early; counts may be lower than actual executions.',
  });

  const metrics = ['processedRequests', 'redactedRequests', 'replacements'] as const;
  type Stats = Record<typeof metrics[number], number> & { reportingIncomplete: boolean };

  let stats = $state<Stats | null>(null);
  let failed = $state(false);
  let loading = $state(true);
  let revision = $state(0);

  const hitRateLabel = $derived.by(() => {
    if (!stats || stats.processedRequests <= 0) return copy.footNoHits;
    const pct = (stats.redactedRequests / stats.processedRequests) * 100;
    const formatted = pct === 0 || pct === 100 ? pct.toFixed(0) : pct.toFixed(1);
    return copy.footHitRate(`${formatted}%`);
  });

  const avgReplacementsLabel = $derived.by(() => {
    if (!stats || stats.redactedRequests <= 0) return copy.footReplaced;
    const avg = stats.replacements / stats.redactedRequests;
    const formatted = Number.isInteger(avg) ? String(avg) : avg.toFixed(1);
    return copy.footAvg(formatted);
  });

  $effect(() => {
    onbusy?.(loading);
  });

  $effect(() => {
    const name = pluginName;
    void revision;
    void refreshSignal;
    const controller = new AbortController();
    loading = true;
    failed = false;
    void requestPluginControl<Stats>(name, '/stats', 'GET', undefined, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        if (!result || !metrics.every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)
          || typeof result.reportingIncomplete !== 'boolean') {
          stats = null;
          failed = true;
          return;
        }
        stats = result;
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          stats = null;
          failed = true;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });

  function triggerRefresh() {
    if (!loading) revision++;
  }
</script>

<section class="min-w-0 space-y-3" data-testid="request-body-redaction-stats" aria-busy={loading}>
  <SectionDivider label={copy.title}>
    <div slot="actions" class="flex items-center gap-3">
      <span class="hidden text-xs text-zinc-500 md:inline">{copy.scope}</span>
      <Button
        variant="ghost"
        size="sm"
        disabled={loading}
        onclick={triggerRefresh}
        aria-label={failed ? copy.retry : copy.refresh}
      >
        <RefreshCw class="mr-1.5 h-3.5 w-3.5 {loading ? 'motion-safe:animate-spin' : ''}" aria-hidden="true" />
        {failed ? copy.retry : copy.refresh}
      </Button>
    </div>
  </SectionDivider>
  <p class="text-xs text-zinc-500 md:hidden">{copy.scope}</p>

  {#if failed}
    <PanelCard headless corners={false} stripe="red">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p role="alert" class="text-sm text-red-300">{copy.error}</p>
        <Button variant="ghost" size="sm" onclick={triggerRefresh}>{copy.retry}</Button>
      </div>
    </PanelCard>
  {:else if !stats}
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {#each metrics as key (key)}
        <KpiCard label={copy[key]} fillHeight reserveFooter class="min-h-[136px]">
          <LoadingIndicator label={copy.load} size="sm" height="none" centered={false} />
        </KpiCard>
      {/each}
    </div>
  {:else}
    {#if stats.reportingIncomplete}
      <SystemAlertBar tone="warn" title={copy.incompleteTitle} subtitle={copy.incomplete} />
    {/if}

    {#snippet runsIcon()}
      <Activity class="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
    {/snippet}
    {#snippet hitsIcon()}
      <ShieldCheck class="h-3.5 w-3.5 {stats.redactedRequests > 0 ? 'text-nexus-400' : 'text-zinc-400'}" aria-hidden="true" />
    {/snippet}
    {#snippet replacedIcon()}
      <Replace class="h-3.5 w-3.5 {stats.replacements > 0 ? 'text-emerald-400' : 'text-zinc-400'}" aria-hidden="true" />
    {/snippet}

    <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <KpiCard
        label={copy.processedRequests}
        value={stats.processedRequests.toLocaleString($locale ?? undefined)}
        unit={copy.unitRuns}
        icon-head={runsIcon}
        fillHeight
        reserveFooter
        class="min-h-[136px]"
      >
        {#snippet foot()}
          <span class="font-mono text-[10px] tracking-command text-zinc-400">{copy.footRuns}</span>
        {/snippet}
      </KpiCard>

      <KpiCard
        label={copy.redactedRequests}
        value={stats.redactedRequests.toLocaleString($locale ?? undefined)}
        unit={copy.unitHits}
        tone={stats.redactedRequests > 0 ? 'accent' : 'auto'}
        icon-head={hitsIcon}
        fillHeight
        reserveFooter
        class="min-h-[136px]"
      >
        {#snippet foot()}
          <span class="font-mono text-[10px] tracking-command {stats.redactedRequests > 0 ? 'text-nexus-300' : 'text-zinc-400'}">
            {hitRateLabel}
          </span>
        {/snippet}
      </KpiCard>

      <KpiCard
        label={copy.replacements}
        value={stats.replacements.toLocaleString($locale ?? undefined)}
        unit={copy.unitReplaced}
        tone={stats.replacements > 0 ? 'ok' : 'auto'}
        icon-head={replacedIcon}
        fillHeight
        reserveFooter
        class="min-h-[136px]"
      >
        {#snippet foot()}
          <span class="font-mono text-[10px] tracking-command {stats.replacements > 0 ? 'text-emerald-300' : 'text-zinc-400'}">
            {avgReplacementsLabel}
          </span>
        {/snippet}
      </KpiCard>
    </div>
  {/if}
</section>
