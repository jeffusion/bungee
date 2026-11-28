<script lang="ts">
  import { _, isLoading } from '$i18n';
  import type { LogDiagnosticEntry, LogEntry, ProcessingStep } from '$api/logs';

  let { log, attempts = [], headingId }: {
    log: LogEntry | LogDiagnosticEntry;
    attempts?: LogDiagnosticEntry[];
    headingId?: string;
  } = $props();

  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));
  let showTimeline = $state(false);

  type Interval = { start: number; end: number; leftPercent: number; widthPercent: number };
  type TimelineStep = ProcessingStep & {
    hasDuration: boolean;
    startOffset: number;
    endOffset: number;
    leftPercent: number;
    widthPercent: number;
    color: string;
    category: string;
    beforeStart: boolean;
    crossesStart: boolean;
    afterTransportEnd: boolean;
    crossesTransportEnd: boolean;
    transportEnd: number | null;
  };
  type Lane = {
    kind: 'request' | 'attempt';
    number?: number;
    attempt?: LogDiagnosticEntry;
    duration: number;
    transportEnded: boolean;
    startOffset: number;
    rangeEnd: number;
    transportEnd: number | null;
    rangeBar: { leftPercent: number; widthPercent: number };
    steps: TimelineStep[];
    unassigned: Interval[];
  };

  function formatDuration(ms: number): string {
    if (ms < 1000) return `${Number(ms.toFixed(2))}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    const totalSec = Math.round(ms / 1000);
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}m ${seconds}s`;
  }

  function formatTimelineTime(ms: number): string {
    return `${Number(ms.toFixed(2))}ms`;
  }

  function stepKey(step: ProcessingStep): string {
    return JSON.stringify([step.step, step.timestamp, step.duration, step.detail]);
  }

  function getStepName(stepName: string): string {
    const key = `logs.steps.${stepName}`;
    const translated = t(key);
    if (translated !== key) return translated;
    return stepName.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  }

  function getStepColor(stepName: string): string {
    const name = stepName.toLowerCase();
    if (name.includes('auth')) return 'bg-nexus-500';
    if (name.includes('plugin')) return 'bg-nexus-400';
    if (name.includes('upstream') || name.includes('proxy') || name.includes('selected')) return 'bg-emerald-500';
    if (name.includes('transform') || name.includes('rewrite')) return 'bg-nexus-500';
    if (name.includes('error') || name.includes('failed')) return 'bg-red-500';
    if (name.includes('retry') || name.includes('recover') || name.includes('circuit')) return 'bg-amber-500';
    return 'bg-carbon-500';
  }

  function getStepCategory(stepName: string): string {
    const name = stepName.toLowerCase();
    if (name === 'request_preparation' || name === 'forward_preparation') return 'preparation';
    if (name === 'response_processing') return 'response';
    if (name === 'attempt_cleanup') return 'cleanup';
    if (name === 'failover_coordination') return 'coordination';
    if (name === 'request_finalization') return 'finalization';
    if (name.includes('auth')) return 'auth';
    if (name.includes('plugin')) return 'plugin';
    if (name === 'route_matched') return 'routing';
    if (name === 'request_snapshot_created' || name === 'request_identity' || name === 'internal_dispatch' || name === 'websocket_dispatch' || name.endsWith('_conversion')) return 'preparation';
    if (name.includes('body')) return 'body';
    if (name.includes('upstream') || name.includes('proxy') || name.includes('selected')) return 'upstream';
    if (name.includes('transform') || name.includes('rewrite')) return 'transform';
    if (name.includes('retry') || name.includes('recover') || name.includes('circuit')) return 'retry';
    return 'other';
  }

  function isAttemptTransportEnded(attempt: LogDiagnosticEntry): boolean {
    return ['completed', 'failed', 'cancelled'].includes(attempt.transportOutcome ?? '');
  }

  function intervalFor(step: ProcessingStep, origin: number) {
    const start = step.timestamp - (typeof step.duration === 'number' && step.duration >= 0 ? step.duration : 0) - origin;
    return { start, end: step.timestamp - origin };
  }

  function unassignedIntervals(start: number, end: number, intervals: Array<{ start: number; end: number }>, span: number): Interval[] {
    const visibleStart = Math.max(0, start);
    const visibleEnd = Math.min(span, end);
    if (visibleEnd <= visibleStart) return [];
    const clipped = intervals
      .map(interval => ({ start: Math.max(visibleStart, interval.start), end: Math.min(visibleEnd, interval.end) }))
      .filter(interval => interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    const gaps: Array<{ start: number; end: number }> = [];
    let coveredUntil = visibleStart;
    for (const interval of clipped) {
      if (interval.start > coveredUntil) gaps.push({ start: coveredUntil, end: interval.start });
      coveredUntil = Math.max(coveredUntil, interval.end);
    }
    if (coveredUntil < visibleEnd) gaps.push({ start: coveredUntil, end: visibleEnd });
    const chartSpan = Math.max(span, 1);
    return gaps.map(interval => ({
      ...interval,
      leftPercent: interval.start / chartSpan * 100,
      widthPercent: (interval.end - interval.start) / chartSpan * 100,
    }));
  }

  function getTimelineData() {
    const isDiagnostic = 'diagnostic' in log && log.diagnostic === true;
    const mainRecord = isDiagnostic ? null : log as LogEntry;
    const requestStart = mainRecord?.startedAt ?? log.timestamp;
    const rootSteps = log.processingSteps ?? [];
    const firstAttemptAt = attempts.length ? Math.min(...attempts.map(attempt => attempt.timestamp)) : Number.POSITIVE_INFINITY;
    const attemptFacts = new Set(attempts.flatMap(attempt => attempt.processingSteps ?? []).map(stepKey));
    const requestSteps = isDiagnostic
      ? rootSteps.filter(step => step.timestamp >= log.timestamp)
      : attempts.length
        ? rootSteps.filter(step => step.timestamp < firstAttemptAt || !attemptFacts.has(stepKey(step)))
        : rootSteps;
    const attemptSteps = attempts.map(attempt => (attempt.processingSteps ?? []).filter(step => step.timestamp >= attempt.timestamp));
    const requestTransportEnded = !!mainRecord && ['completed', 'failed', 'cancelled'].includes(mainRecord.transport.outcome ?? '');
    const requestTransportEndAt = requestTransportEnded
      ? requestStart + Math.max(0, mainRecord!.duration)
      : null;
    const requestTransportEnd = requestTransportEndAt === null ? null : requestTransportEndAt - requestStart;
    const standaloneAttemptEnded = isDiagnostic && isAttemptTransportEnded(log as LogDiagnosticEntry);
    const attemptData = attempts.map((attempt, index) => {
      const startOffset = attempt.timestamp - requestStart;
      const transportEnded = isAttemptTransportEnded(attempt);
      const transportEnd = transportEnded ? startOffset + Math.max(0, attempt.duration) : null;
      const observedEnd = Math.max(startOffset, ...attemptSteps[index].map(step => step.timestamp - requestStart));
      const rangeEnd = Math.max(startOffset + Math.max(0, attempt.duration), observedEnd);
      return {
        attempt,
        steps: attemptSteps[index],
        startOffset,
        duration: Math.max(0, attempt.duration),
        transportEnded,
        transportEnd,
        rangeEnd: transportEnded ? transportEnd! : rangeEnd,
      };
    });

    const observedTimes = [
      requestStart,
      ...requestSteps.map(step => step.timestamp),
      ...attemptData.flatMap(item => [item.attempt.timestamp, ...item.steps.map(step => step.timestamp), requestStart + item.rangeEnd]),
      ...(mainRecord?.transport.observedAt === undefined ? [] : [mainRecord.transport.observedAt]),
      ...(mainRecord?.observationEndedAt === undefined ? [] : [mainRecord.observationEndedAt]),
      ...(requestTransportEndAt === null ? [] : [requestTransportEndAt]),
    ];
    const observedEndOffset = Math.max(0, ...observedTimes.map(timestamp => timestamp - requestStart));
    const requestWindowEnd = Math.max(0, log.duration);
    const requestScopeEnd = Math.max(requestWindowEnd, observedEndOffset, requestTransportEnd ?? 0);
    const allEndOffsets = [
      ...requestSteps.map(step => step.timestamp - requestStart),
      ...attemptData.flatMap(item => item.steps.map(step => step.timestamp - requestStart)),
      ...attemptData.map(item => item.rangeEnd),
      requestScopeEnd,
      requestTransportEnd ?? 0,
    ];
    const timelineSpan = Math.max(0, ...allEndOffsets);
    const chartSpan = Math.max(timelineSpan, 1);

    function rangeBar(start: number, end: number) {
      const visibleStart = Math.max(0, Math.min(timelineSpan, start));
      const visibleEnd = Math.max(0, Math.min(timelineSpan, end));
      const leftPercent = visibleStart / chartSpan * 100;
      return {
        leftPercent,
        widthPercent: visibleEnd > visibleStart
          ? Math.min(100 - leftPercent, (visibleEnd - visibleStart) / chartSpan * 100)
          : 0,
      };
    }

    function mapSteps(items: ProcessingStep[], transportEnd: number | null): TimelineStep[] {
      return items.map(step => {
        const hasDuration = typeof step.duration === 'number' && step.duration >= 0;
        const actual = intervalFor(step, requestStart);
        const visibleStart = Math.max(0, Math.min(timelineSpan, actual.start));
        const visibleEnd = Math.max(0, Math.min(timelineSpan, actual.end));
        const visibleDuration = Math.max(0, visibleEnd - visibleStart);
        const leftPercent = visibleStart / chartSpan * 100;
        return {
          ...step,
          hasDuration,
          startOffset: actual.start,
          endOffset: actual.end,
          leftPercent,
          widthPercent: hasDuration && visibleDuration > 0
            ? Math.min(100 - leftPercent, visibleDuration / chartSpan * 100)
            : 0,
          color: getStepColor(step.step),
          category: getStepCategory(step.step),
          beforeStart: actual.end < 0,
          crossesStart: actual.start < 0 && actual.end >= 0,
          afterTransportEnd: transportEnd !== null && actual.start > transportEnd,
          crossesTransportEnd: transportEnd !== null && actual.start <= transportEnd && actual.end > transportEnd,
          transportEnd,
        };
      }).sort((a, b) => a.startOffset - b.startOffset);
    }

    const requestIntervals = requestSteps
      .filter(step => typeof step.duration === 'number' && step.duration > 0)
      .map(step => intervalFor(step, requestStart));
    const attemptOccupancy = attemptData.flatMap(item => [
      { start: item.startOffset, end: item.rangeEnd },
      ...item.steps.filter(step => typeof step.duration === 'number' && step.duration > 0).map(step => intervalFor(step, requestStart)),
    ]);
    const requestUnassigned = unassignedIntervals(0, requestWindowEnd, [...requestIntervals, ...attemptOccupancy], timelineSpan);

    const lanes: Lane[] = [{
      kind: isDiagnostic ? 'attempt' : 'request',
      duration: Math.max(0, log.duration),
      transportEnded: isDiagnostic ? standaloneAttemptEnded : requestTransportEnded,
      startOffset: 0,
      rangeEnd: requestScopeEnd,
      transportEnd: isDiagnostic && standaloneAttemptEnded ? requestWindowEnd : requestTransportEnd,
      rangeBar: rangeBar(0, isDiagnostic ? (standaloneAttemptEnded ? requestWindowEnd : requestScopeEnd) : requestScopeEnd),
      steps: mapSteps(requestSteps, isDiagnostic && standaloneAttemptEnded ? requestWindowEnd : requestTransportEnd),
      unassigned: requestUnassigned,
    }];
    attemptData.forEach((item, index) => {
      const intervals = item.steps
        .filter(step => typeof step.duration === 'number' && step.duration > 0)
        .map(step => intervalFor(step, requestStart));
      lanes.push({
        kind: 'attempt',
        number: item.attempt.attemptNumber ?? index + 1,
        attempt: item.attempt,
        duration: item.duration,
        transportEnded: item.transportEnded,
        startOffset: item.startOffset,
        rangeEnd: item.rangeEnd,
        transportEnd: item.transportEnd,
        rangeBar: rangeBar(item.startOffset, item.transportEnded ? item.transportEnd! : item.rangeEnd),
        steps: mapSteps(item.steps, item.transportEnd),
        unassigned: unassignedIntervals(item.startOffset, item.rangeEnd, intervals, timelineSpan),
      });
    });

    return {
      lanes,
      timelineSpan,
      stepCount: lanes.reduce((count, lane) => count + lane.steps.length, 0),
      requestOpen: !!mainRecord
        && mainRecord.observationEndedAt === undefined
        && !['complete', 'lost'].includes(mainRecord.observation ?? 'active')
        && (!requestTransportEnded || ['running', 'unconfirmed'].includes(mainRecord.result.state)),
      openAttempts: attemptData.filter(item => !item.transportEnded).length + (isDiagnostic && !isAttemptTransportEnded(log as LogDiagnosticEntry) ? 1 : 0),
    };
  }

  function offsetLabel(step: TimelineStep): string {
    if (step.beforeStart) return t(step.hasDuration ? 'logs.detail.stepEndsBeforeRequestStart' : 'logs.detail.eventBeforeRequestStart', { values: { duration: formatTimelineTime(-step.endOffset), time: formatTimelineTime(-step.endOffset) } });
    if (step.crossesStart) return t('logs.detail.stepStartsBeforeRequestStart', { values: { duration: formatTimelineTime(-step.startOffset) } });
    return formatTimelineTime(step.startOffset);
  }

  function eventTitle(step: TimelineStep, lane: Lane): string {
    if (step.endOffset < 0) return `${step.step} (${t('logs.detail.eventBeforeRequestStart', { values: { time: formatTimelineTime(-step.endOffset) } })})`;
    if (step.transportEnd !== null && step.endOffset > step.transportEnd) {
      return `${step.step} (${t(lane.kind === 'request' ? 'logs.detail.eventAfterRequestTransportEnd' : 'logs.detail.eventAfterAttemptTransportEnd', { values: { time: formatTimelineTime(step.endOffset), delay: formatTimelineTime(step.endOffset - step.transportEnd) } })})`;
    }
    return `${step.step} (${t('logs.detail.stepEventTooltip', { values: { time: formatTimelineTime(step.endOffset) } })})`;
  }

  let data = $derived(getTimelineData());
</script>

{#snippet unassignedRow(lane: Lane)}
  {@const unassignedDuration = lane.unassigned.reduce((total, interval) => total + interval.end - interval.start, 0)}
  {#if unassignedDuration > 0}
    <div class="grid grid-cols-[1fr_auto] md:flex md:gap-4 relative mb-3 gap-x-3 gap-y-2">
      <div class="col-start-1 row-start-1 min-w-0 md:order-1 md:w-64 md:shrink-0">
        <div class="text-xs font-medium text-zinc-300">
          {t(lane.kind === 'request' ? 'logs.detail.requestUnassignedTime' : 'logs.detail.attemptUnassignedTime')}
          {#if (lane.kind === 'request' && data.requestOpen) || (lane.kind === 'attempt' && !lane.transportEnded)}
            · {t('logs.detail.observedSoFar')}
          {/if}
        </div>
        <div class="text-[10px] text-zinc-500">{t(lane.kind === 'request' ? 'logs.detail.requestUnassignedHelp' : 'logs.detail.attemptUnassignedHelp')}</div>
      </div>
      <div class="col-start-1 col-span-2 row-start-2 pl-6 md:pl-0 md:order-2 md:flex-1 md:flex md:items-center px-1">
        <div class="w-full h-7 relative bg-carbon-700/30">
          {#each lane.unassigned as interval}
            <div
              class="absolute top-1 h-5 border border-dashed border-carbon-500 bg-carbon-600/50"
              style="left: {interval.leftPercent}%; width: {interval.widthPercent}%;"
              title="{t(lane.kind === 'request' ? 'logs.detail.requestUnassignedTime' : 'logs.detail.attemptUnassignedTime')}: {formatDuration(interval.end - interval.start)}"
            ></div>
          {/each}
        </div>
      </div>
      <div class="col-start-2 row-start-1 shrink-0 text-right md:text-left text-xs font-mono text-zinc-400 md:order-3 md:w-32 md:shrink-0">
        {formatDuration(unassignedDuration)}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet stepRow(lane: Lane, item: TimelineStep, index: number)}
  <div class="grid grid-cols-[1fr_auto] md:flex md:gap-4 group relative mb-3 gap-x-3 gap-y-2">
    <div class="col-start-1 row-start-1 min-w-0 flex gap-3 md:order-1 md:w-64 md:shrink-0">
      <div class="flex flex-col items-center">
        <div class="w-3 h-3 {item.color} z-10"></div>
        {#if index < lane.steps.length - 1}
          <div class="w-px bg-carbon-500 opacity-40 flex-1 min-h-[2.5rem]"></div>
        {/if}
      </div>
      <div class="flex-1 -mt-0.5 min-w-0">
        <div class="text-sm font-medium truncate" title={!item.hasDuration && item.beforeStart ? eventTitle(item, lane) : item.step}>{getStepName(item.step)}</div>
        <div class="text-xs opacity-50 mt-0.5 flex items-center gap-2 flex-wrap">
          <span class="inline-flex items-center gap-1 border border-carbon-600 bg-carbon-800 px-2 py-0.5 font-mono text-[10px] uppercase tracking-command text-zinc-400">{t(`logs.stepCategories.${item.category}`)}</span>
          {#if item.detail && typeof item.detail === 'object'}
            <details class="min-w-0">
              <summary class="cursor-pointer text-zinc-400 hover:text-zinc-200">{t('logs.detail.stepDetails', { values: { count: Object.keys(item.detail).length } })}</summary>
              <pre class="mt-1 max-w-full whitespace-pre-wrap break-all border border-carbon-600 bg-carbon-950 p-2 text-[10px] text-zinc-300">{JSON.stringify(item.detail, null, 2)}</pre>
            </details>
          {/if}
          {#if item.beforeStart}
            <span class="text-zinc-400">{t(item.hasDuration ? 'logs.detail.stepEndsBeforeRequestStart' : 'logs.detail.eventBeforeRequestStart', { values: { duration: formatTimelineTime(-item.endOffset), time: formatTimelineTime(-item.endOffset) } })}</span>
          {:else if item.crossesStart}
            <span class="text-zinc-400">{t('logs.detail.stepStartsBeforeRequestStart', { values: { duration: formatTimelineTime(-item.startOffset) } })}</span>
          {/if}
          {#if item.afterTransportEnd}
            <span class="text-zinc-400">{t(lane.kind === 'request' ? 'logs.detail.stepAfterRequestTransportEnd' : 'logs.detail.stepAfterAttemptTransportEnd', { values: { duration: formatTimelineTime(item.startOffset - (item.transportEnd ?? 0)) } })}</span>
          {:else if item.crossesTransportEnd}
            <span class="text-amber-400">{t(lane.kind === 'request' ? 'logs.detail.stepCrossesRequestTransportEnd' : 'logs.detail.stepCrossesAttemptTransportEnd', { values: { duration: formatTimelineTime(item.endOffset - (item.transportEnd ?? 0)) } })}</span>
          {/if}
        </div>
      </div>
    </div>
    <div class="col-start-1 col-span-2 row-start-2 pl-6 md:pl-0 md:order-2 md:flex-1 md:flex md:items-center px-1">
      <div class="w-full h-7 relative bg-carbon-700/30">
        {#if item.hasDuration}
          {#if item.widthPercent > 0}
            <div class="absolute h-full {item.color} opacity-70 group-hover:opacity-90 transition-opacity cursor-pointer" style="left: {item.leftPercent}%; width: {item.widthPercent}%;" title="{item.step}: {formatDuration(item.duration)}"></div>
          {/if}
        {:else if !item.beforeStart}
          <div
            class="absolute top-0 bottom-0 -ml-2 w-5 flex justify-center z-10 cursor-pointer group/event"
            style="left: {item.leftPercent}%;"
            title={eventTitle(item, lane)}
          >
            <div class="w-1 h-full {item.color} shadow-sm group-hover/event:brightness-125 transition-[filter]"></div>
          </div>
        {/if}
      </div>
    </div>
    <div class="col-start-2 row-start-1 shrink-0 text-right md:text-left text-xs space-y-0.5 font-mono md:order-3 md:w-32 md:shrink-0">
      <div class="opacity-60 whitespace-nowrap">{offsetLabel(item)}</div>
      {#if item.hasDuration}
        <div class="font-semibold text-zinc-200 whitespace-nowrap" title="{item.step}: {formatDuration(item.duration)}">{formatDuration(item.duration)}</div>
      {:else}
        <div class="opacity-40 uppercase tracking-command text-[10px] whitespace-nowrap">{t('logs.detail.stepEvent')}</div>
      {/if}
    </div>
  </div>
{/snippet}

{#if (log.processingSteps?.length ?? 0) > 0 || attempts.length > 0}
  <div class="nx-panel-sunken p-4">
    <div class="flex items-center justify-between mb-2">
      <div>
        <h4 id={headingId} class="font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.processingTimeline')}</h4>
        <p class="text-xs opacity-60 mt-1 font-mono">
          {t('logs.detail.totalSteps', { values: { count: data.stepCount } })} ·
          {t('diagnostic' in log && log.diagnostic ? 'logs.detail.attemptTimelineSub' : 'logs.detail.requestTimelineSub', { values: { duration: formatDuration(log.duration) } })}
          {#if data.requestOpen || data.openAttempts > 0} · {t('logs.detail.observedSoFar')}{/if}
        </p>
      </div>
      <button type="button" class="nx-btn-ghost nx-btn-sm" onclick={() => (showTimeline = !showTimeline)}>
        {showTimeline ? t('logs.detail.hideTimeline') : t('logs.detail.showTimeline')}
      </button>
    </div>

    {#if showTimeline}
      <div class="mt-4">
        <div class="mb-4 flex items-center md:gap-4 text-xs font-mono opacity-50">
          <div class="hidden md:block md:w-64 md:shrink-0" aria-hidden="true"></div>
          <div class="flex-1 min-w-0 flex items-center gap-2 pl-6 md:pl-0">
            <span class="whitespace-nowrap cursor-default" title={t('diagnostic' in log && log.diagnostic ? 'logs.detail.axisStartAttemptTooltip' : 'logs.detail.axisStartRequestTooltip')}>0ms</span>
            <div class="flex-1 border-t border-dashed border-carbon-500/50"></div>
            <span class="whitespace-nowrap cursor-default" title={t('logs.detail.axisEndTooltip')}>{formatTimelineTime(data.timelineSpan)}</span>
          </div>
          <div class="hidden md:block md:w-32 md:shrink-0" aria-hidden="true"></div>
        </div>

        {#each data.lanes as lane}
          <section class="mb-6 last:mb-0">
            {#if data.lanes.length > 1}
              <div class="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-carbon-600 pb-2">
                <h5 class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">
                  {lane.kind === 'request' ? t('logs.detail.requestScope') : t('logs.detail.attemptScope', { values: { number: lane.number ?? 1 } })}
                </h5>
                {#if lane.kind === 'attempt'}
                  <span class="font-mono text-xs text-zinc-400">{t(lane.transportEnded ? 'logs.detail.attemptDuration' : 'logs.detail.attemptObservedDuration', { values: { duration: formatDuration(lane.duration) } })}</span>
                {/if}
              </div>
            {/if}
            {@render unassignedRow(lane)}
            {#each lane.steps as item, index}
              {@render stepRow(lane, item, index)}
            {/each}
          </section>
        {/each}
      </div>
    {/if}
  </div>
{/if}
