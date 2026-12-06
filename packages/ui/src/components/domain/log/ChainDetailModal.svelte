<script lang="ts">
  import { onMount } from 'svelte';
  import { _, isLoading } from '$i18n';
  import type { ChainEntry, LogDiagnosticEntry } from '$api/logs';
  import { getChainDetail } from '$api/logs';
  import {
    httpStatusLabel,
    transportTone,
    protocolTone,
    transportTypeLabel,
    transportExplanation,
    resultStateTone,
    entryResultPresentation,
    getStatusToneClass,
  } from './outcomes';
  import LogDetailContent from './LogDetailContent.svelte';
  import ProcessingTimeline from './ProcessingTimeline.svelte';
  import { LoadingIndicator } from '$components/industrial';
  import IndustrialDialog from '../../industrial/IndustrialDialog.svelte';

  let { chain, onClose }: { chain: ChainEntry; onClose: () => void } = $props();

  let open = $state(true);
  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));

  let chainDetail = $state<{ chain: ChainEntry; attempts: LogDiagnosticEntry[] } | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let expandedAttempts = $state<Record<number, boolean>>({});

  function formatTime(ts: number): string {
    return new Date(ts).toLocaleString();
  }

  function formatDuration(ms: number): string {
    if (ms < 1000) return `${Number(ms.toFixed(2))}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    const totalSec = Math.round(ms / 1000);
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}m ${seconds}s`;
  }

  function getTransportTooltip(attempt: LogDiagnosticEntry): string {
    const outcomeLabel = t(`logs.transport.${attempt.transportOutcome}`);
    if (attempt.transportCode) {
      const key = transportExplanation(attempt.transportCode);
      const detail = key ? t(key) : attempt.transportCode;
      return `${outcomeLabel}: ${detail}`;
    }
    if (attempt.transportOutcome === 'cancelled') {
      return `${outcomeLabel} (${t('logs.detail.transportCodeUnrecorded')})`;
    }
    return outcomeLabel;
  }

  function getRequestTypeToneClass(requestType?: string): string {
    if (requestType === 'final') return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
    if (requestType === 'retry') return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
    if (requestType === 'recovery') return 'border-nexus-500/60 bg-nexus-500/10 text-nexus-300';
    return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  }

  function chipClass(tone = 'border-carbon-500 bg-carbon-700/50 text-zinc-300'): string {
    return `inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[10px] uppercase tracking-command ${tone}`;
  }

  function getRequestTypeLabel(requestType?: string): string {
    if (!requestType) return '-';
    return t(`logs.requestType_${requestType}`);
  }

  function toggleAttempt(index: number) {
    expandedAttempts[index] = !expandedAttempts[index];
  }

  onMount(async () => {
    try {
      chainDetail = await getChainDetail(chain.chainId);
    } catch (e: any) {
      error = e.message;
    } finally {
      loading = false;
    }
  });
</script>

<IndustrialDialog
  bind:open
  title={t('logs.chain.detailTitle')}
  description=""
  width="72rem"
  scrollBody={true}
  closeLabel={t('common.close')}
  onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}
>
  {#snippet body()}
    <div data-testid="chain-detail-modal" class="space-y-6">
      {#if loading}
        <div class="flex items-center justify-center py-12">
          <LoadingIndicator label={t('common.loading')} size="md" centered={true} />
        </div>
      {:else if error}
        <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-3">
          <div class="font-mono text-[11px] uppercase tracking-command text-red-300">{error}</div>
        </div>
      {:else if chainDetail}
        {@const c = chainDetail.chain}
        {@const presentation = entryResultPresentation(c, t)}

        <!-- Overview Panel of Main Logical Chain -->
        <div class="nx-panel-sunken p-4">
          <h4 class="mb-3 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.chain.overview')}</h4>
          <div class="grid gap-4">
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.detail.status')}</div>
                <span class={chipClass(getStatusToneClass(c.chainStatus))}>{httpStatusLabel(c.chainStatus)}</span>
              </div>
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.transportType')}</div>
                <span class={chipClass()} title={c.transportType === null ? t('logs.transportTypeUnrecorded') : undefined}>{transportTypeLabel(c.transportType)}</span>
              </div>
              {#if c.operation}
                <div class="min-w-0">
                  <div class="text-xs opacity-60 mb-1">{t('logs.detail.operation')}</div>
                  <span
                    class={`${chipClass()} max-w-[11rem] min-w-0`}
                    title={`${c.operation}${c.method ? ` · ${t('logs.detail.method')}: ${c.method}` : ''}`}
                  >
                    <span class="truncate">{c.operation}</span>
                  </span>
                </div>
              {:else}
                <div>
                  <div class="text-xs opacity-60 mb-1">{t('logs.detail.method')}</div>
                  <span class={chipClass()}>{c.method || '—'}</span>
                </div>
              {/if}
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.chain.attemptsCount')}</div>
                <div class="font-semibold font-mono">{c.chainAttempts}</div>
              </div>
              <div>
                <div class="text-xs opacity-60 mb-1" title={c.scope === 'request' ? t('logs.chain.totalDurationHelp') : undefined}>
                  {t(c.scope === 'request' ? 'logs.chain.requestDuration' : 'logs.duration')}
                </div>
                <div class="font-semibold font-mono">{c.result.state === 'running' ? '—' : formatDuration(c.chainDurationMs)}</div>
              </div>
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.detail.timestamp')}</div>
                <div class="text-sm font-mono">{formatTime(c.chainStartTs)}</div>
              </div>
            </div>
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.result')}</div>
                <span class={chipClass(resultStateTone(c.result.state))} title={presentation.title}>
                  {presentation.text}
                </span>
              </div>
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.scopeTitle')}</div>
                <span class={chipClass()}>{t(`logs.scope.${c.scope}`)}</span>
              </div>
              {#if c.connectionId}
                <div>
                  <div class="text-xs opacity-60 mb-1">{t('logs.connectionId')}</div>
                  <span class="font-mono text-xs break-all text-zinc-300 select-all" title={c.connectionId}>{c.connectionId}</span>
                </div>
              {/if}
              {#if (c.transport?.closeCode !== undefined || c.closeCode !== undefined)}
                {@const code = c.transport?.closeCode ?? c.closeCode}
                <div>
                  <div class="text-xs opacity-60 mb-1">{t('logs.closeCode')}</div>
                  <span class={chipClass(code === 1000 || code === 1001 ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/60 bg-amber-500/10 text-amber-300')}>{code}</span>
                </div>
              {/if}
              <div class="col-span-2 md:col-span-3 lg:col-span-2">
                <div class="text-xs opacity-60 mb-1">{t('logs.chain.chainId')}</div>
                <div class="font-mono text-xs break-all">{c.chainId}</div>
              </div>
              <div class="col-span-2 md:col-span-3 lg:col-span-4">
                <div class="text-xs opacity-60 mb-1">{t('logs.detail.path')}</div>
                <div class="font-mono text-sm bg-carbon-700/60 p-2 break-all border border-carbon-600 text-zinc-200">{c.path}</div>
              </div>
            </div>
          </div>
        </div>

        <ProcessingTimeline chain={c} attempts={chainDetail.attempts} />

        <section aria-labelledby="chain-main-title" class="nx-panel-sunken p-3 sm:p-4">
          <h4 id="chain-main-title" class="mb-3 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">
            {t(c.scope === 'connection' ? 'logs.chain.connectionDetail' : 'logs.chain.clientRequest')}
          </h4>
          <LogDetailContent log={c} parentPath={c.path} parentTransportType={c.transportType} />
        </section>

        {#if chainDetail.attempts.length}
          <section aria-labelledby="chain-attempts-title">
            <div class="mb-3 flex flex-wrap items-baseline gap-2 font-mono text-xs">
              <h4 id="chain-attempts-title" class="font-bold uppercase tracking-command text-zinc-100">{t('logs.chain.timelineTitle')}</h4>
              <span class="text-zinc-400">{t('logs.chain.attemptsSummary', { values: { count: chainDetail.attempts.length } })}</span>
            </div>
            <div class="space-y-2">
              {#each chainDetail.attempts as attempt, index (attempt.requestId)}
                {@const isExpanded = !!expandedAttempts[index]}
                <div class="min-w-0 border bg-carbon-950 {isExpanded ? 'border-carbon-500' : 'border-carbon-600'}">
                  <button
                    type="button"
                    id={`chain-attempt-trigger-${index}`}
                    aria-expanded={isExpanded}
                    aria-controls={`chain-attempt-content-${index}`}
                    class="w-full min-w-0 grid grid-cols-[1rem_minmax(0,1fr)_auto_0.75rem] sm:grid-cols-[1.25rem_auto_minmax(0,1fr)_4.5rem_0.75rem] items-center gap-x-2 sm:gap-x-3 gap-y-2 px-3 sm:px-4 py-3 text-left hover:bg-carbon-700/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nexus-500"
                    onclick={() => toggleAttempt(index)}
                  >
                    <span class="col-start-1 row-start-1 font-mono text-[11px] text-zinc-400 tabular-nums">#{attempt.attemptNumber ?? index + 1}</span>
                    <span class="col-start-2 col-span-2 sm:col-span-1 row-start-1 min-w-0 flex flex-wrap items-center gap-1">
                      <span class={`${chipClass(getStatusToneClass(attempt.status))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t('logs.upstreamStatus')}>{httpStatusLabel(attempt.status)}</span>
                      <span class={`${chipClass()} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t('logs.transportType')}>{transportTypeLabel(attempt.transportType)}</span>
                      {#if 'protocolOutcome' in attempt && attempt.protocolOutcome}
                        <span class={`${chipClass(protocolTone(attempt.protocolOutcome))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t(`logs.protocolOutcome.${attempt.protocolOutcome}`)}>
                          {t(`logs.protocolOutcome.${attempt.protocolOutcome}`)}
                        </span>
                      {/if}
                      {#if attempt.transportOutcome}
                        <span class={`${chipClass(transportTone(attempt.transportOutcome))} min-w-0 overflow-hidden !px-1.5 !tracking-normal`} title={getTransportTooltip(attempt)}>
                          <span class="truncate">{t(`logs.transport.${attempt.transportOutcome}`)}</span>
                        </span>
                      {/if}
                      {#if attempt.requestType}
                        <span class={`${chipClass(getRequestTypeToneClass(attempt.requestType))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`}>{getRequestTypeLabel(attempt.requestType)}</span>
                      {/if}
                    </span>
                    <span class="col-start-1 col-span-2 row-start-2 sm:col-start-3 sm:col-span-1 sm:row-start-1 min-w-0 font-mono text-[11px] text-zinc-400 truncate" title={attempt.attemptUpstream || attempt.upstream || '-'}>
                      {attempt.attemptUpstream || attempt.upstream || '—'}
                    </span>
                    <span
                      class="col-start-3 sm:col-start-4 row-start-2 sm:row-start-1 font-mono text-[11px] text-zinc-300 tabular-nums whitespace-nowrap text-right"
                      title={t('logs.detail.attemptDuration', { values: { duration: formatDuration(attempt.duration) } })}
                    >{formatDuration(attempt.duration)}</span>
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      class="col-start-4 sm:col-start-5 row-start-1 h-3 w-3 text-zinc-400 {isExpanded ? 'rotate-180' : ''}"
                      aria-hidden="true"
                      fill="none" viewBox="0 0 24 24" stroke="currentColor"
                    >
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                  <div id={`chain-attempt-content-${index}`} role="region" aria-labelledby={`chain-attempt-trigger-${index}`} hidden={!isExpanded} class="min-w-0 border-t border-carbon-600 py-3 px-3 sm:px-4">
                    {#if isExpanded}
                      {#key attempt.requestId}
                        <LogDetailContent log={attempt} parentPath={c.path} parentTransportType={c.transportType} />
                      {/key}
                    {/if}
                  </div>
                </div>
              {/each}
            </div>
          </section>
        {:else if c.scope === 'request'}
          <p class="border border-dashed border-carbon-600 px-3 py-2.5 text-sm text-zinc-400">{t('logs.chain.noUpstreamAttempts')}</p>
        {/if}
      {/if}
    </div>
  {/snippet}
</IndustrialDialog>
