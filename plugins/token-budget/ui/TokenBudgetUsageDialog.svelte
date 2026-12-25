<script lang="ts">
  import { Check, Copy } from 'lucide-svelte';
  import { locale } from 'svelte-i18n';
  import { copyToClipboard } from '$utils/clipboard';
  import { Button } from '$components/ui/button';
  import { IndustrialDialog, LoadingIndicator, MetricBar, StatusBadge } from '$components/industrial';
  import { classifyAttemptStatus, deriveUsageOverallStatus, formatAttemptTimestamp, formatCostUsd, formatTokenCount, formatUsageAmount, periodLabels, statisticsLink, ruleLimitToScaled, usageRatioPercent, type BudgetAttemptUsageView, type BudgetBucketUsageView, type BudgetRuleUsageResponse } from './budget-view';

  let {
    open = $bindable(false), loading, error, data, t, routeLabel, endpointLabel, keyLabel, subjectLabel,
  }: {
    open?: boolean;
    loading: boolean;
    error: string;
    data: BudgetRuleUsageResponse | null;
    t: (key: string, values?: Record<string, string | number>) => string;
    routeLabel: (id: string) => string;
    endpointLabel: (id: string) => string;
    keyLabel: (id: string) => string;
    subjectLabel: (subject: BudgetRuleUsageResponse['rule']['subject']) => string;
  } = $props();

  let root = $state<HTMLElement | null>(null);
  let copyFeedback = $state('');
  let copiedId = $state('');
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const buckets = $derived(data?.buckets ?? []);
  const attempts = $derived(data?.attempts ?? []);
  const exhaustedCount = $derived(buckets.filter(bucket => bucket.status === 'exhausted').length);
  const overallStatus = $derived(data ? deriveUsageOverallStatus(data.rule.enabled, buckets) : 'active');
  const singleBucket = $derived<BudgetBucketUsageView | null>(data
    ? buckets[0] ?? {
      ruleId: data.rule.id, bucketKey: data.rule.subject.scope === 'all' || (data.rule.subject.scope === 'keys' && data.rule.subject.isolation === 'shared') ? 'global' : '',
      status: 'active', usedScaled: 0, limitScaled: ruleLimitToScaled(data.rule.limit, data.rule.unit), cumulative: 0, cumulativeNanoUsd: 0,
      hasUnknownTokens: false, hasUnknownMoney: false, unresolvedCount: 0, moneyUnresolvedCount: 0,
    }
    : null);
  const singlePercent = $derived(singleBucket ? usageRatioPercent(singleBucket.usedScaled, singleBucket.limitScaled) : 0);

  $effect(() => {
    const isOpen = open;
    const ruleId = data?.rule.id;
    if (!isOpen || ruleId) {
      copiedId = '';
      copyFeedback = '';
    }
    return () => {
      clearTimeout(copyTimer);
      copyTimer = undefined;
    };
  });

  function formatAttemptStatus(status: string): string {
    switch (status) {
      case 'pending': case 'settled': case 'cancelled': case 'known': case 'unknown': return t(`attemptStatus.${status}`);
      default: return status;
    }
  }

  async function copyRequestId(attempt: BudgetAttemptUsageView) {
    copyFeedback = '';
    const copyKey = `${attempt.requestId}:${attempt.attemptId}`;
    if (await copyToClipboard(attempt.requestId, root)) {
      copiedId = copyKey;
      copyFeedback = t('ui.copiedRequestId');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copiedId = ''; }, 1500);
    } else {
      copyFeedback = t('ui.copyRequestIdError');
    }
  }
</script>

<IndustrialDialog bind:open title={data ? t('ui.usageTitle', { name: data.rule.name }) : t('ui.usage')}
  description={t('ui.usageDescription')} width="72rem" scrollBody>
  {#snippet body()}
    {#if loading}
      <LoadingIndicator label={t('ui.loading')} height="sm" />
    {:else if error}
      <p role="alert" class="text-sm text-red-400">{t(error)}</p>
    {:else if data && singleBucket}
      <div bind:this={root} class="usage-dialog-root space-y-5">
        <section class="border border-carbon-600 bg-carbon-950/70 p-4 space-y-3" aria-label={data.rule.name}>
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <p class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs text-zinc-400">
                <span>{t(periodLabels[data.rule.mode])} · UTC</span>
                <span>{subjectLabel(data.rule.subject)}</span>
                <span class="text-zinc-500">{data.rule.id}</span>
              </p>
              {#if data.rule.description}<p class="text-sm text-zinc-300">{data.rule.description}</p>{/if}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <StatusBadge variant={overallStatus === 'active' ? 'active' : overallStatus === 'disabled' ? 'muted' : overallStatus === 'exhausted' ? 'standby' : 'fault'} dot>
                {t(`status.${overallStatus}`)}
              </StatusBadge>
            </div>
          </div>

          {#if buckets.length <= 1}
            <div class="grid grid-cols-1 gap-3 border-y border-carbon-600 py-3 sm:grid-cols-3">
              <div><p class="nx-label-sm">{t('ui.usageUsed')}</p><p class="mt-1 font-mono text-lg font-semibold tabular-nums text-zinc-100">{formatUsageAmount(singleBucket.usedScaled, data.rule.unit, $locale ?? undefined)}</p></div>
              <div><p class="nx-label-sm">{t('ui.usageRemaining')}</p><p class="mt-1 font-mono text-lg font-semibold tabular-nums {singleBucket.status === 'exhausted' ? 'text-amber-300' : 'text-emerald-300'}">{formatUsageAmount(Math.max(0, singleBucket.limitScaled - singleBucket.usedScaled), data.rule.unit, $locale ?? undefined)}</p></div>
              <div><p class="nx-label-sm">{t('ui.usageLimit')}</p><p class="mt-1 font-mono text-lg font-semibold tabular-nums text-zinc-100">{formatUsageAmount(singleBucket.limitScaled, data.rule.unit, $locale ?? undefined)}</p></div>
            </div>
            <MetricBar label={singleBucket.bucketKey ? (singleBucket.bucketKey === 'global' ? t('ui.globalBucket') : keyLabel(singleBucket.bucketKey)) : t('ui.bucket')}
              value={singleBucket.usedScaled} max={singleBucket.limitScaled} valueLabel={`${singlePercent.toFixed(1)}%`}
              tone={singleBucket.status === 'exhausted' ? 'danger' : 'auto'} />
          {:else}
            <div class="grid grid-cols-1 gap-3 border-t border-carbon-600 py-3 sm:grid-cols-3">
              <div><p class="nx-label-sm">{t('ui.usageBucketsTotal')}</p><p class="mt-1 font-mono text-lg tabular-nums text-zinc-100">{buckets.length}</p></div>
              <div><p class="nx-label-sm">{t('ui.usageLimit')}</p><p class="mt-1 font-mono text-lg tabular-nums text-zinc-100">{formatUsageAmount(ruleLimitToScaled(data.rule.limit, data.rule.unit), data.rule.unit, $locale ?? undefined)}</p></div>
              <div><p class="nx-label-sm">{t('ui.usageExhaustedCount')}</p><p class="mt-1 font-mono text-lg tabular-nums text-amber-300">{exhaustedCount}</p></div>
            </div>
          {/if}
        </section>

        {#if buckets.length > 1}
          <section class="space-y-2">
            <h2 class="nx-label" id="usage-buckets-heading">{t('ui.bucket')}</h2>
            <div role="region" aria-labelledby="usage-buckets-heading" class="bucket-region border border-carbon-600">
              <table class="w-full text-left text-xs">
                <thead class="bg-carbon-950 text-zinc-400"><tr><th class="px-3 py-2">{t('ui.bucket')}</th><th class="px-3 py-2">{t('ui.usageBucketProgress')}</th><th class="px-3 py-2 text-right">{t('ui.usedRemaining')}</th><th class="px-3 py-2">{t('ui.status')}</th></tr></thead>
                <tbody>
                  {#each buckets as bucket (bucket.bucketKey)}
                    {@const ratio = usageRatioPercent(bucket.usedScaled, bucket.limitScaled)}
                    <tr class="border-t border-carbon-600 align-middle">
                      <th scope="row" class="px-3 py-2 font-mono text-zinc-200">{bucket.bucketKey === 'global' ? t('ui.globalBucket') : keyLabel(bucket.bucketKey)}</th>
                      <td class="min-w-40 px-3 py-2"><div class="flex items-center gap-2"><MetricBar headless class="flex-1" label={t('ui.usageBucketProgress')} value={bucket.usedScaled} max={bucket.limitScaled} valueLabel={`${ratio.toFixed(1)}%`} tone={bucket.status === 'exhausted' ? 'danger' : 'auto'} /><span class="w-11 shrink-0 text-right font-mono tabular-nums text-zinc-400">{ratio.toFixed(1)}%</span></div></td>
                      <td class="px-3 py-2 text-right font-mono tabular-nums">{formatUsageAmount(bucket.usedScaled, data.rule.unit, $locale ?? undefined)} / {formatUsageAmount(Math.max(0, bucket.limitScaled - bucket.usedScaled), data.rule.unit, $locale ?? undefined)}</td>
                      <td class="px-3 py-2 whitespace-nowrap"><StatusBadge variant={bucket.status === 'active' ? 'active' : bucket.status === 'exhausted' ? 'standby' : 'fault'}>{t(`status.${bucket.status}`)}</StatusBadge></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </section>
        {/if}

        <section class="space-y-2">
          <div class="flex flex-wrap items-end justify-between gap-2">
            <div><h2 class="nx-label" id="usage-attempts-heading">{t('ui.attemptsTitle')}</h2><p class="mt-1 text-xs text-zinc-400">{data.attemptCount > attempts.length ? t('ui.usageAttemptsCapped', { shown: attempts.length, total: data.attemptCount }) : t('ui.usageAttemptsCount', { count: data.attemptCount })}</p></div>
            <p aria-live="polite" class="text-xs text-zinc-400">{copyFeedback}</p>
          </div>
          {#if attempts.length === 0}
            <p class="border border-carbon-600 p-4 text-sm text-zinc-400">{t('ui.noAttempts')}</p>
          {:else}
            <div role="region" aria-labelledby="usage-attempts-heading" class="attempt-region border border-carbon-600">
              <table class="w-full text-left text-xs">
                <thead class="sticky top-0 z-10 bg-carbon-950 text-zinc-400"><tr><th class="px-2 py-2">{t('ui.attemptTime')}</th><th class="px-2 py-2">{t('ui.attemptModelScope')}</th><th class="px-2 py-2 text-right">{t('ui.attemptTokens')}</th><th class="px-2 py-2 text-right">{t('ui.attemptCost')}</th><th class="px-2 py-2">{t('ui.status')}</th><th class="px-2 py-2 text-right">{t('ui.actions')}</th></tr></thead>
                <tbody>
                  {#each attempts as attempt (`${attempt.requestId}:${attempt.attemptId}`)}
                    {@const state = classifyAttemptStatus(attempt)}
                    {@const ts = formatAttemptTimestamp(attempt.recordedAtMs, $locale ?? undefined)}
                    <tr class="attempt-row border-t border-carbon-600 align-middle">
                      <td class="px-2 py-2 font-mono tabular-nums whitespace-nowrap"><time datetime={ts?.iso} title={ts?.full}>{ts?.short ?? '—'}</time></td>
                      <td class="attempt-model px-2 py-2"><p class="max-w-64 truncate font-mono text-zinc-200" title={attempt.model ?? attempt.clientModel ?? undefined}>{attempt.model ?? attempt.clientModel ?? '—'}</p><p class="max-w-64 truncate text-zinc-400" title={`${routeLabel(attempt.routeId)} / ${endpointLabel(attempt.upstreamId)}`}>{routeLabel(attempt.routeId)} / {endpointLabel(attempt.upstreamId)}</p></td>
                      <td class="px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap"><p>{t('ui.tokenInShort')} {formatTokenCount(attempt.inputTokens, $locale ?? undefined)}</p><p>{t('ui.tokenOutShort')} {formatTokenCount(attempt.outputTokens, $locale ?? undefined)}</p>{#if attempt.inputSource === 'estimated' || attempt.outputSource === 'estimated' || attempt.partial}<p class="text-2xs text-zinc-500">{#if attempt.inputSource === 'estimated' || attempt.outputSource === 'estimated'}{t('ui.tokenEstimated')}{/if}{#if attempt.partial}<span class="ml-1">{t('ui.tokenPartial')}</span>{/if}</p>{/if}</td>
                      <td class="px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap">{formatCostUsd(attempt.costNanoUsd, $locale ?? undefined)}</td>
                      <td class="px-2 py-2 whitespace-nowrap"><span title={t('ui.statusDetail', { tokens: formatAttemptStatus(attempt.status), cost: formatAttemptStatus(attempt.costStatus) })}><StatusBadge variant={state.variant}>{t(state.labelKey)}</StatusBadge></span></td>
                      <td class="px-2 py-2"><div class="flex justify-end gap-1 whitespace-nowrap"><Button variant="ghost" size="sm" class="usage-icon-btn" onclick={() => copyRequestId(attempt)} title={t('ui.copyRequestId')} aria-label={`${t('ui.copyRequestId')} · ${attempt.requestId}`}>{#if copiedId === `${attempt.requestId}:${attempt.attemptId}`}<Check class="h-3.5 w-3.5" aria-hidden="true" />{:else}<Copy class="h-3.5 w-3.5" aria-hidden="true" />{/if}</Button></div></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </section>
      </div>
    {/if}
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" onclick={() => open = false}>{t('ui.close')}</Button>
    <Button href={statisticsLink()}>{t('ui.statistics')}</Button>
  {/snippet}
</IndustrialDialog>

<style>
  .usage-dialog-root { container: usage-dialog / inline-size; min-width: 0; }
  .attempt-region, .bucket-region { max-inline-size: 100%; overflow: auto; }
  .usage-dialog-root :global(.usage-icon-btn) { inline-size: 1.8571rem; padding-inline: 0; gap: 0; }

  @container usage-dialog (width < 760px) {
    .attempt-region thead, .bucket-region thead { display: none; }
    .attempt-region table, .bucket-region table, .attempt-region tbody, .bucket-region tbody,
    .attempt-region tr, .bucket-region tr, .attempt-region td, .bucket-region td,
    .attempt-region th, .bucket-region th { display: block; }
    .attempt-row, .bucket-region tbody tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .25rem .75rem; padding: .625rem; }
    .attempt-row td, .bucket-region tbody td, .bucket-region tbody th { min-width: 0; padding: .25rem 0; }
    .attempt-row .attempt-model { grid-column: 1 / -1; grid-row: 1; }
    .attempt-row td:nth-child(1) { grid-column: 1; grid-row: 2; }
    .attempt-row td:nth-child(3) { grid-column: 1; grid-row: 3; text-align: left; }
    .attempt-row td:nth-child(4) { grid-column: 2; grid-row: 3; }
    .attempt-row td:nth-child(5) { grid-column: 1; grid-row: 4; }
    .attempt-row td:nth-child(6) { grid-column: 2; grid-row: 4; }
    .attempt-row td:nth-child(3) p { display: inline-block; margin-inline-end: .5rem; }
    .bucket-region tbody tr { border-top: 1px solid theme('colors.carbon.600'); }
    .bucket-region tbody td:nth-child(2) { grid-column: 1 / -1; }
    .bucket-region tbody td:nth-child(3) { grid-column: 1; }
    .bucket-region tbody td:nth-child(4) { grid-column: 2; }
    .bucket-region tbody th { grid-column: 1 / -1; }
  }
</style>
