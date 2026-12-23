<script lang="ts">
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Sheet from '$components/ui/sheet';
  import * as Tabs from '$components/ui/tabs';
  import { Copy, Check, Maximize2, Minimize2, X } from 'lucide-svelte';
  import { copyToClipboard } from '$utils/clipboard';
  import { buildChainTimeline } from './timeline';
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

  let { chain, onClose, hasPrev, hasNext, onPrev, onNext, positionLabel }: {
    chain: ChainEntry; onClose: () => void; hasPrev: boolean; hasNext: boolean;
    onPrev: () => void; onNext: () => void; positionLabel: string;
  } = $props();

  let open = $state(true);
  let wide = $state(false);
  let scrollBody = $state<HTMLElement>();
  let closeButton = $state<HTMLElement>();
  const headerButton = buttonVariants({ variant: 'ghost', size: 'icon-sm' });
  const result = $derived(entryResultPresentation(summary, t));
  const status = $derived(httpStatusLabel(summary.chainStatus ?? summary.transport?.httpStatus));
  const closeCode = $derived(summary.transport?.closeCode ?? summary.closeCode);
  $effect(() => {
    chain.chainId;
    section;
    if (scrollBody) scrollBody.scrollTop = 0;
  });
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
    return `inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-sm ${tone}`;
  }

  function getRequestTypeLabel(requestType?: string): string {
    if (!requestType) return '-';
    return t(`logs.chain.role_${requestType}`);
  }

  function toggleAttempt(index: number) {
    expandedAttempts[index] = !expandedAttempts[index];
  }

  let section = $state('client');
  let copyFeedback = $state<Record<string, string>>({});
  const loadedDetail = $derived(chainDetail?.chain.chainId === chain.chainId ? chainDetail : null);
  const summary = $derived(loadedDetail?.chain ?? chain);
  const stepCount = $derived(loadedDetail ? buildChainTimeline(loadedDetail.chain, loadedDetail.attempts).stepCount : 0);
  const failed = (attempt: LogDiagnosticEntry) => (attempt.status ?? 0) >= 400 ||
    attempt.transportOutcome === 'failed' || ('protocolOutcome' in attempt && attempt.protocolOutcome === 'failed');
  const failedAttempts = $derived(loadedDetail?.attempts.filter(failed).length ?? 0);
  const sections = $derived([
    { value: 'client', label: t(summary.scope === 'connection' ? 'logs.chain.connectionDetail' : 'logs.chain.clientRequest') },
    { value: 'attempts', label: t('logs.chain.timelineTitle'), count: loadedDetail?.attempts.length },
    ...(stepCount ? [{ value: 'timeline', label: t('logs.detail.processingTimeline'), count: stepCount }] : []),
  ]);

  async function copyField(key: string, value: string) {
    const id = chain.chainId;
    const copied = await copyToClipboard(value);
    if (chain.chainId === id) copyFeedback[key] = copied ? 'common.copied' : 'common.copyFailed';
  }

  $effect(() => {
    const id = chain.chainId;
    let active = true;
    chainDetail = null;
    loading = true;
    error = null;
    expandedAttempts = {};
    copyFeedback = {};
    section = 'client';
    getChainDetail(id).then((detail) => {
      if (!active || chain.chainId !== id) return;
      chainDetail = detail;
      const index = detail.attempts.length === 1 ? 0 : detail.attempts.findIndex(failed);
      if (index >= 0) expandedAttempts[index] = true;
    }).catch((cause: unknown) => {
      if (active && chain.chainId === id) error = cause instanceof Error ? cause.message : String(cause);
    }).finally(() => {
      if (active && chain.chainId === id) loading = false;
    });
    return () => { active = false; };
  });
</script>

{#snippet copyButton(key: string, value: string, label: string)}
  <button type="button" title={label} aria-label={label} class="inline-flex h-control-sm w-control-sm shrink-0 items-center justify-center text-zinc-400 hover:text-nexus-300 focus-visible:outline-nexus-500" onclick={() => copyField(key, value)}>
    {#if copyFeedback[key] === 'common.copied'}<Check class="size-4 text-emerald-300" aria-hidden="true" />
    {:else}<Copy class="size-3.5" aria-hidden="true" />{/if}
  </button>
  <span role="status" class={copyFeedback[key] === 'common.copyFailed' ? 'text-sm text-red-300' : 'sr-only'}>{copyFeedback[key] ? t(copyFeedback[key]) : ''}</span>
{/snippet}

{#snippet copyRow(key: string, label: string, value: string)}
  <div class="flex min-w-0 items-center gap-2">
    <dt class="shrink-0 text-zinc-400">{label}</dt>
    <dd class="flex min-w-0 items-center gap-1">
      <code class="min-w-0 truncate text-zinc-200" title={value}>{value}</code>
      {@render copyButton(key, value, `${t('common.copy')} · ${label}`)}
    </dd>
  </div>
{/snippet}

<Sheet.Root bind:open preventScroll closeOnEscape closeOnOutsideClick openFocus={() => closeButton}>
  <Sheet.Content side="right" showClose={false} onClosed={onClose}
    class="flex !h-dvh !w-full !max-w-none !gap-0 !p-0 flex-col overflow-hidden border-carbon-600 bg-carbon-950 shadow-industrial-lg motion-safe:transition-[width] motion-safe:duration-150 {wide ? 'md:!w-[min(94vw,110rem)]' : 'md:!w-[min(72vw,76rem)]'}">
    <header class="flex shrink-0 items-center justify-between gap-3 border-b border-carbon-600 bg-carbon-900 px-4 py-3 sm:px-6">
      <div class="flex min-w-0 items-center gap-2">
        <span class="nx-stripe shrink-0 {summary.result.state === 'failed' ? 'nx-stripe-red' : ['cancelled', 'incomplete'].includes(summary.result.state) ? 'nx-stripe-amber' : ''}" aria-hidden="true"></span>
        <span class="shrink-0 font-mono text-label font-semibold text-zinc-300">{summary.transportType === 'websocket' ? 'WS' : summary.method}</span>
        <Sheet.Title class="min-w-0 truncate font-mono text-base font-semibold tracking-normal text-zinc-50" title={summary.path}>{summary.path || t('logs.chain.connectionDetail')}</Sheet.Title>
        {#if summary.path}{@render copyButton('path', summary.path, t('logs.detail.copyPath'))}{/if}
        <Sheet.Description class="sr-only">{t(summary.scope === 'connection' ? 'logs.chain.connectionDetail' : 'logs.chain.detailTitle')}</Sheet.Description>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <Button size="icon-sm" variant="ghost" title={t('logs.chain.prevRecord')} aria-label={t('logs.chain.prevRecord')} disabled={!hasPrev} onclick={onPrev}><ChevronLeft class="size-4" aria-hidden="true" /></Button>
        {#if positionLabel}<span class="hidden whitespace-nowrap px-1 font-mono text-sm tabular-nums text-zinc-400 sm:inline" aria-live="polite">{positionLabel}</span>{/if}
        <Button size="icon-sm" variant="ghost" title={t('logs.chain.nextRecord')} aria-label={t('logs.chain.nextRecord')} disabled={!hasNext} onclick={onNext}><ChevronRight class="size-4" aria-hidden="true" /></Button>
        <span class="mx-1 hidden h-4 w-px bg-carbon-600 md:block" aria-hidden="true"></span>
        <Button size="icon-sm" variant="ghost" class="hidden md:inline-flex" title={t(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')} aria-label={t(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')} onclick={() => wide = !wide}>
          {#if wide}<Minimize2 class="size-3.5" aria-hidden="true" />{:else}<Maximize2 class="size-3.5" aria-hidden="true" />{/if}
        </Button>
        <Sheet.Close bind:el={closeButton} class={headerButton} title={t('common.close')} aria-label={t('common.close')}><X class="size-4" aria-hidden="true" /></Sheet.Close>
      </div>
    </header>

    <dl class="grid shrink-0 grid-cols-2 bg-carbon-900/60 sm:grid-cols-4">
      <div class="metric border-r border-carbon-600">
        <dt>{t('logs.result')}</dt>
        <dd class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class={chipClass(resultStateTone(summary.result.state))}>{result.text}</span>
          {#if result.title && result.title !== result.text}<span class="[overflow-wrap:anywhere] text-zinc-300">{result.title}</span>{/if}
          {#if status !== '—' && !result.title.includes(`HTTP ${status}`)}<span class="font-mono text-zinc-300">HTTP {status}</span>{/if}
        </dd>
      </div>
      <div class="metric sm:border-r sm:border-carbon-600">
        <dt>{t(summary.scope === 'request' ? 'logs.chain.requestDuration' : 'logs.duration')}</dt>
        <dd class="font-mono font-semibold tabular-nums">{summary.result.state === 'running' ? t('logs.resultStates.running') : formatDuration(summary.chainDurationMs)}</dd>
      </div>
      <div class="metric border-r border-carbon-600">
        <dt>{t('logs.chain.timelineTitle')}</dt>
        <dd class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="font-mono font-semibold tabular-nums">{summary.chainAttempts}</span>
          {#if failedAttempts}<button type="button" class="text-red-300 hover:underline focus-visible:outline-nexus-500" onclick={() => section = 'attempts'}>{t('logs.chain.failedAttemptsCount', { values: { count: failedAttempts } })}</button>{/if}
        </dd>
      </div>
      <div class="metric">
        <dt>{t('logs.time')}</dt>
        <dd class="font-mono tabular-nums"><time datetime={new Date(summary.chainStartTs).toISOString()}>{formatTime(summary.chainStartTs)}</time></dd>
      </div>
    </dl>
    <dl class="flex shrink-0 flex-wrap items-center gap-x-5 border-b border-carbon-600 bg-carbon-900/40 px-4 py-1 font-mono text-sm sm:px-6">
      {@render copyRow('record', t(summary.scope === 'connection' ? 'logs.connectionId' : 'logs.chain.chainId'), summary.chainId)}
      {#if summary.connectionId && summary.connectionId !== summary.chainId}{@render copyRow('connection', t('logs.connectionId'), summary.connectionId)}{/if}
      {#if summary.operation}<div class="flex min-w-0 gap-2"><dt class="text-zinc-400">{t('logs.detail.operation')}</dt><dd class="[overflow-wrap:anywhere]">{summary.operation}</dd></div>{/if}
      {#if closeCode != null}<div class="flex gap-2"><dt class="text-zinc-400">{t('logs.closeCode')}</dt><dd>{closeCode}</dd></div>{/if}
    </dl>

    <Tabs.Root bind:value={section} class="flex min-h-0 flex-1 flex-col">
      <Tabs.List aria-label={t('logs.chain.sectionTabs')} class="flex h-auto shrink-0 justify-start gap-3 overflow-x-auto border-b border-carbon-600 bg-carbon-900/40 px-4 py-0 sm:gap-6 sm:px-6">
        {#each sections as item (item.value)}
          <Tabs.Trigger value={item.value} class="shrink-0 gap-2 border-b-2 border-transparent bg-transparent px-1 py-3 text-sm font-semibold text-zinc-400 shadow-none data-[state=active]:border-nexus-500 data-[state=active]:bg-transparent data-[state=active]:text-zinc-100 data-[state=active]:shadow-none focus-visible:ring-inset focus-visible:ring-offset-0">
            {item.label}
            {#if item.count !== undefined}<span class="border px-1.5 font-mono text-label tabular-nums {item.value === 'attempts' && failedAttempts ? 'border-red-500/50 bg-red-500/10 text-red-300' : 'border-carbon-600 bg-carbon-800 text-zinc-300'}">{item.count}</span>{/if}
          </Tabs.Trigger>
        {/each}
      </Tabs.List>
      <div bind:this={scrollBody} data-testid="chain-detail-modal" class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6">
      {#if loading || (!error && !loadedDetail)}
        <div class="flex items-center justify-center py-12">
          <LoadingIndicator label={t('common.loading')} size="md" centered={true} />
        </div>
      {:else if error}
        <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-3">
          <div class="font-mono text-label uppercase tracking-command text-red-300">{error}</div>
        </div>
      {:else}
        {#each loadedDetail ? [loadedDetail] : [] as detail (detail.chain.chainId)}
          {@const c = detail.chain}


          <Tabs.Content value="client" class="m-0" tabindex={0}>
            <LogDetailContent log={c} parentPath={c.path} parentTransportType={c.transportType} />
          </Tabs.Content>
          {#if stepCount}<Tabs.Content value="timeline" class="m-0" tabindex={0}>
            <ProcessingTimeline chain={c} attempts={detail.attempts} />
          </Tabs.Content>{/if}
          <Tabs.Content value="attempts" class="m-0" tabindex={0}>
            {#if detail.attempts.length}
              <div class="space-y-2">
                {#each detail.attempts as attempt, index (attempt.requestId)}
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
                      <span class="col-start-1 row-start-1 font-mono text-label text-zinc-400 tabular-nums">#{attempt.attemptNumber ?? index + 1}</span>
                      <span class="col-start-2 col-span-2 sm:col-span-1 row-start-1 min-w-0 flex flex-wrap items-center gap-1">
                        {#if attempt.status != null}<span class={`${chipClass(getStatusToneClass(attempt.status))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t('logs.upstreamStatus')}>{httpStatusLabel(attempt.status)}</span>{/if}
                        <span class={`${chipClass()} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t('logs.transportType')}>{transportTypeLabel(attempt.transportType)}</span>
                        {#if 'protocolOutcome' in attempt && attempt.protocolOutcome}
                          <span class={`${chipClass(protocolTone(attempt.protocolOutcome))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`} title={t(`logs.protocolOutcome.${attempt.protocolOutcome}`)}>
                            {t(`logs.protocolOutcome.${attempt.protocolOutcome}`)}
                          </span>
                        {/if}
                        {#if attempt.transportOutcome && !('protocolOutcome' in attempt && attempt.protocolOutcome) && !(attempt.transportOutcome === 'completed' && attempt.status != null)}
                          <span class={`${chipClass(transportTone(attempt.transportOutcome))} min-w-0 overflow-hidden !px-1.5 !tracking-normal`} title={getTransportTooltip(attempt)}>
                            <span class="truncate">{t(`logs.transport.${attempt.transportOutcome}`)}</span>
                          </span>
                        {/if}
                        {#if ('protocolCode' in attempt && attempt.protocolCode) || attempt.transportCode}
                          <span class="min-w-0 break-all font-mono text-label text-zinc-400">{('protocolCode' in attempt && attempt.protocolCode) || attempt.transportCode}</span>
                        {/if}
                        {#if attempt.requestType}
                          <span class={`${chipClass(getRequestTypeToneClass(attempt.requestType))} shrink-0 whitespace-nowrap !px-1.5 !tracking-normal`}>{getRequestTypeLabel(attempt.requestType)}</span>
                        {/if}
                      </span>
                      <span class="col-start-1 col-span-2 row-start-2 sm:col-start-3 sm:col-span-1 sm:row-start-1 min-w-0 font-mono text-sm text-zinc-200 truncate" title={attempt.attemptUpstream || attempt.upstream || '-'}>
                        {attempt.attemptUpstream || attempt.upstream || '—'}
                      </span>
                      <span
                        class="col-start-3 sm:col-start-4 row-start-2 sm:row-start-1 font-mono text-sm text-zinc-300 tabular-nums whitespace-nowrap text-right"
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
            {:else}
              <p class="border border-dashed border-carbon-600 px-4 py-8 text-center text-sm text-zinc-400">{t('logs.chain.noUpstreamAttempts')}</p>
            {/if}
          </Tabs.Content>
        {/each}
      {/if}
      </div>
    </Tabs.Root>
  </Sheet.Content>
</Sheet.Root>

<style>
  .metric { @apply min-w-0 border-b border-carbon-600 px-4 py-3 text-sm sm:px-6; }
  .metric dt { @apply mb-1 text-zinc-400; }
  .metric dd { @apply min-w-0 text-zinc-100; }
</style>
