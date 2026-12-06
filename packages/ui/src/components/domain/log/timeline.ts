import type { ChainEntry, LogDiagnosticEntry, ProcessingStep } from '../../../api/logs';

export type TimelineCategory = 'base' | 'gateway' | 'upstream' | 'retry' | 'error';

export interface TimelineStepItem {
  step: string;
  category: TimelineCategory;
  startMs: number;
  endMs: number;
  durationMs: number;
  percentOfTotal: number;
  isEvent: boolean;
  leftPercent: number;
  widthPercent: number;
  markerPercent: number;
  detail?: unknown;
}

export interface TimelineLane {
  kind: 'request' | 'attempt';
  number?: number;
  status?: number | null;
  steps: TimelineStepItem[];
}

export interface TimelineModel {
  originMs: number;
  totalMs: number;
  lanes: TimelineLane[];
  stepCount: number;
  isRunning: boolean;
}

export function classifyTimelineStep(stepName: string): TimelineCategory {
  const name = stepName.toLowerCase();
  if (/error|failed|rejected/.test(name)) return 'error';
  if (/retry|failover|circuit_breaker_opened|circuit_breaker_reopened|auto_disabled|skipped|incomplete/.test(name)) return 'retry';
  if (/upstream|proxy|circuit_breaker_closed/.test(name)) return 'upstream';
  if (/auth|plugin|conversion|transform|rewrite|dispatch|body_plan/.test(name)) return 'gateway';
  return 'base';
}

function stepKey({ step, timestamp, duration, detail }: ProcessingStep): string {
  return JSON.stringify([step, timestamp, duration ?? null, detail ?? null]);
}

export function buildChainTimeline(chain: ChainEntry, attempts: LogDiagnosticEntry[] = []): TimelineModel {
  const attemptKeys = new Set<string>();
  let firstAttemptAt = Infinity;
  for (const attempt of attempts) {
    firstAttemptAt = Math.min(firstAttemptAt, attempt.timestamp);
    for (const step of attempt.processingSteps ?? []) attemptKeys.add(stepKey(step));
  }
  const requestSteps = (chain.processingSteps ?? []).filter(
    step => step.timestamp < firstAttemptAt || !attemptKeys.has(stepKey(step)),
  );
  const stepDuration = (step: ProcessingStep) => Math.max(0, step.duration ?? 0);
  // A timed step records its end timestamp. Its start and end share the step clock.
  const stepStart = (step: ProcessingStep) => step.timestamp - stepDuration(step);
  const attemptSections = attempts.flatMap((attempt, index) => {
    const steps = attempt.processingSteps;
    if (!steps?.length) return [];
    const start = steps.reduce((earliest, step) => Math.min(earliest, stepStart(step)), Infinity);
    return [{ attempt, index, start, steps }];
  }).sort((a, b) => a.start - b.start);

  let earliest = Infinity;
  let latest = -Infinity;
  for (const steps of [requestSteps, ...attemptSections.map(section => section.steps)]) {
    for (const step of steps) {
      earliest = Math.min(earliest, stepStart(step));
      latest = Math.max(latest, step.timestamp);
    }
  }
  for (const { attempt } of attemptSections) {
    latest = Math.max(latest, attempt.timestamp + Math.max(0, attempt.duration));
  }
  const originMs = earliest === Infinity ? chain.startedAt ?? chain.timestamp : earliest;
  const totalMs = Math.max(0, latest - originMs);

  const chartSpan = totalMs > 0 ? totalMs : 1;
  const clamp = (ms: number) => Math.max(0, Math.min(totalMs, ms));
  function mapSteps(steps: ProcessingStep[]): TimelineStepItem[] {
    return steps.map((step): TimelineStepItem => {
      const durationMs = stepDuration(step);
      const isEvent = durationMs === 0;
      const endMs = step.timestamp - originMs;
      const startMs = stepStart(step) - originMs;
      const clampedStart = clamp(startMs);
      const markerPercent = clampedStart / chartSpan * 100;
      const widthPercent = isEvent ? 0 : Math.min(100, Math.max(1.2, (clamp(endMs) - clampedStart) / chartSpan * 100));
      return {
        step: step.step,
        category: classifyTimelineStep(step.step),
        startMs, endMs, durationMs, isEvent, markerPercent, widthPercent,
        percentOfTotal: totalMs > 0 ? durationMs / totalMs * 100 : 0,
        leftPercent: Math.min(markerPercent, 100 - widthPercent),
        detail: step.detail,
      };
    }).sort((a, b) => a.startMs - b.startMs);
  }

  const lanes: TimelineLane[] = [];
  const sortedRequest = requestSteps.sort((a, b) => stepStart(a) - stepStart(b));
  let requestIndex = 0;
  function appendRequestBefore(boundary: number) {
    const from = requestIndex;
    while (requestIndex < sortedRequest.length && stepStart(sortedRequest[requestIndex]!) < boundary) requestIndex++;
    if (requestIndex > from) lanes.push({ kind: 'request', steps: mapSteps(sortedRequest.slice(from, requestIndex)) });
  }
  for (const { attempt, index, start, steps } of attemptSections) {
    appendRequestBefore(start);
    lanes.push({
      kind: 'attempt', number: attempt.attemptNumber ?? index + 1, status: attempt.status,
      steps: mapSteps(steps),
    });
  }
  appendRequestBefore(Infinity);
  return {
    originMs, totalMs, lanes,
    stepCount: lanes.reduce((count, lane) => count + lane.steps.length, 0),
    isRunning: chain.result?.state === 'running',
  };
}

export function formatTimelineMs(ms: number): string {
  return `${Number(ms.toFixed(2))} ms`;
}

export function formatSignedOffsetMs(ms: number): string {
  return `${ms < 0 ? '-' : '+'}${formatTimelineMs(Math.abs(ms))}`;
}
