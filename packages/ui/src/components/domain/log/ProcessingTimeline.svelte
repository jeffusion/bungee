<script lang="ts">
  import { _, isLoading } from '$i18n';
  import type { ChainEntry, LogDiagnosticEntry } from '$api/logs';
  import { getStatusToneClass, httpStatusLabel } from './outcomes';
  import { buildChainTimeline, type TimelineCategory } from './timeline';

  let { chain, attempts = [] }: { chain: ChainEntry; attempts?: LogDiagnosticEntry[] } = $props();

  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));
  const model = $derived(buildChainTimeline(chain, attempts));
  const colors = {
    base: 'bg-zinc-500',
    gateway: 'bg-nexus-500',
    upstream: 'bg-emerald-600',
    retry: 'bg-amber-600',
    error: 'bg-red-600',
  } satisfies Record<TimelineCategory, string>;

  function formatSpan(ms: number): string {
    return ms < 1000 ? `${Number(ms.toFixed(1))}ms` : `${(ms / 1000).toFixed(2)}s`;
  }

  function stepName(name: string): string {
    const key = `logs.steps.${name}`;
    const label = t(key);
    return label === key ? name.replaceAll('_', ' ') : label;
  }

  function badgeText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
  }

  function detailBadges(detail: unknown) {
    const fields = detail && typeof detail === 'object' && !Array.isArray(detail)
      ? detail as Record<string, unknown>
      : {};
    return {
      plugins: Array.isArray(fields.plugins) ? fields.plugins.flatMap(value => badgeText(value) ?? []) : [],
      target: badgeText(fields.target),
      level: badgeText(fields.level),
      error: badgeText(fields.error),
    };
  }
</script>

{#if model.stepCount > 0}
  <section class="min-w-0 border border-carbon-600 bg-carbon-900/40" aria-label={t('logs.detail.processingTimeline')}>
    <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-carbon-600 bg-carbon-950/50 px-4 py-3">
      <p class="text-sm text-zinc-300">
        {t('logs.detail.totalSteps', { values: { count: model.stepCount } })}
        · {t('logs.detail.recordedSpan', { values: { duration: formatSpan(model.totalMs) } })}
        {#if model.isRunning} · {t('logs.resultStates.running')}
        {:else if chain.scope === 'request' && formatSpan(chain.chainDurationMs) !== formatSpan(model.totalMs)}
          · {t('logs.detail.mainRequestTotal', { values: { duration: formatSpan(chain.chainDurationMs) } })}
        {/if}
      </p>
      <div class="flex flex-wrap gap-x-3 gap-y-1 text-label text-zinc-400">
        {#each Object.entries(colors) as [category, color] (category)}
          <span class="inline-flex items-center gap-1.5"><span class="size-2 {color}" aria-hidden="true"></span>{t(`logs.detail.timelineLegend.${category}`)}</span>
        {/each}
      </div>
    </div>
    <div class="overflow-x-auto px-4 py-3">
      <div class="min-w-[42rem]">
        <div class="gantt-row mb-2 text-label text-zinc-400">
          <div class="col-start-2 flex items-center gap-2 font-mono">
            <span>0ms</span>
            <span class="flex-1 border-t border-dashed border-carbon-500/50" aria-hidden="true"></span>
            <span>{formatSpan(model.totalMs)}</span>
          </div>
          <span class="text-right">{t('logs.detail.timelineMarkHint')}</span>
        </div>

          {#each model.lanes as lane, laneIndex}
            <section>
              <h5 class="mb-3 {laneIndex === 0 ? '' : 'mt-4'} flex items-center gap-2 border-b border-carbon-700/80 pb-1.5 font-mono text-xs font-semibold uppercase tracking-command text-zinc-300">
                {lane.kind === 'request'
                  ? t('logs.detail.timelineRequestLane')
                  : t('logs.detail.timelineAttemptLane', { values: { number: lane.number } })}
                {#if lane.kind === 'attempt'}
                  <span class="border px-1.5 py-0.5 text-xs {getStatusToneClass(lane.status)}" title={t('logs.upstreamStatus')}>{httpStatusLabel(lane.status)}</span>
                {/if}
              </h5>
              {#each lane.steps as item, index}
                {@const name = stepName(item.step)}
                {@const category = t(`logs.detail.timelineLegend.${item.category}`)}
                {@const color = colors[item.category]}
                {@const badges = detailBadges(item.step === 'outbound_redaction' ? undefined : item.detail)}
                {@const duration = item.isEvent ? t('logs.detail.timelineEvent') : formatSpan(item.durationMs)}
                {@const percent = `${item.percentOfTotal.toFixed(1)}%`}
                <div class="gantt-row group" data-start-ms={item.startMs} data-end-ms={item.endMs}>
                  <div class="flex min-w-0 gap-3">
                    <div class="flex shrink-0 flex-col items-center" aria-hidden="true">
                      <div class="mt-1 h-3 w-3 shrink-0 {color}"></div>
                      {#if index < lane.steps.length - 1}
                        <div class="min-h-[2rem] w-px flex-1 bg-carbon-500/40"></div>
                      {/if}
                    </div>
                    <div class="min-w-0 flex-1 pb-3">
                      <div class="break-words text-sm font-medium">{name}</div>
                      <div class="mt-0.5 flex flex-wrap items-center gap-1 text-label">
                        <span class="step-chip border-carbon-600 bg-carbon-800 text-zinc-400">{category}</span>
                        {#each badges.plugins as plugin}
                          <span class="step-chip border-nexus-500/60 bg-nexus-500/10 text-nexus-300" title={plugin}>{plugin}</span>
                        {/each}
                        {#if badges.target}
                          <span class="step-chip border-carbon-500 bg-carbon-900 text-zinc-300" title={badges.target}>{badges.target}</span>
                        {/if}
                        {#if badges.level}
                          <span class="step-chip border-amber-500/60 bg-amber-500/10 text-amber-300" title={badges.level}>{badges.level}</span>
                        {/if}
                        {#if badges.error}
                          <span class="step-chip border-red-500/60 bg-red-500/10 text-red-300" title={badges.error}>{t('logs.detail.timelineLegend.error')}</span>
                        {/if}
                      </div>
                      {#if item.detail != null && item.step !== 'outbound_redaction'}
                        <details class="mt-1.5">
                          <summary class="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-nexus-500">{t('logs.detail.viewStepDetail')}</summary>
                          <pre class="mt-1 whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-2 font-mono text-xs text-zinc-300">{JSON.stringify(item.detail, null, 2)}</pre>
                        </details>
                      {/if}
                    </div>
                  </div>
                  <div class="flex min-w-0 items-center pb-3">
                    <div class="relative h-6 w-full overflow-hidden bg-carbon-700/30" aria-hidden="true">
                      {#if item.isEvent}
                        <div class="absolute inset-y-0.5 w-[2px] {color}" style:left={`clamp(0px, calc(${item.markerPercent}% - 1px), calc(100% - 2px))`} title={`${name}: ${duration}`}></div>
                      {:else}
                        <div class="absolute inset-y-0 {color} opacity-85 transition-opacity group-hover:opacity-100" style:left={`${item.leftPercent}%`} style:width={`${item.widthPercent}%`} title={`${name}: ${duration} (${percent})`}>
                          {#if item.widthPercent >= 8}
                            <span class="block truncate px-2 font-mono text-label leading-6 text-white tabular-nums">{percent}</span>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  </div>
                  <div class="pb-3 text-right font-mono tabular-nums">
                    <div class="text-label text-zinc-400">+{formatSpan(item.startMs)}</div>
                    <div class="text-sm font-semibold text-zinc-100">{duration}{#if !item.isEvent} <span class="font-normal text-zinc-400">· {percent}</span>{/if}</div>
                  </div>
                </div>
              {/each}
            </section>
          {/each}
        </div>
      </div>

  </section>
{/if}

<style>
  .gantt-row {
    display: grid;
    grid-template-columns: 13.5rem minmax(16rem, 1fr) 10.5rem;
    gap: 1rem;
  }
  .step-chip {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    border-width: 1px;
    padding-inline: 0.375rem;
  }
</style>
