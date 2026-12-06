import { describe, expect, test } from 'bun:test';
import type { ChainEntry, LogDiagnosticEntry, ProcessingStep } from '../../../src/api/logs';
import { buildChainTimeline, classifyTimelineStep } from '../../../src/components/domain/log/timeline';

const origin = 1000;
const empty = { capture: { state: 'empty' }, projection: 'complete', contentRef: { state: 'empty' }, nativeRef: { state: 'empty' } } as const;

function chain(duration: number, processingSteps: ProcessingStep[]): ChainEntry {
  return {
    scope: 'request', id: 1, changeId: 1, requestId: 'request', transportType: 'http',
    timestamp: origin, startedAt: origin, duration, method: 'POST', path: '/', status: 200,
    result: { state: 'succeeded', basis: 'http' }, transport: { transportType: 'http', httpStatus: 200 },
    input: empty, output: empty, processingSteps, chainId: 'request', chainAttempts: 0,
    chainDurationMs: duration, chainStatus: 200, chainStartTs: origin, chainEndTs: origin + duration, hasRetry: false,
  };
}

function attempt(id: number, timestamp: number, duration: number, status: number, processingSteps: ProcessingStep[]): LogDiagnosticEntry {
  return { id, diagnostic: true, scope: 'request', requestId: `attempt-${id}`, timestamp, duration, status, method: 'POST', path: '/', processingSteps };
}

describe('request chain timeline', () => {
  test('aligns conversion and upstream work on the same scale, including steps after settlement', () => {
    const request = chain(80, [
      { step: 'request_finalization', timestamp: 1115, duration: 5 },
      { step: 'request_preparation', timestamp: 1025, duration: 10 },
    ]);
    const model = buildChainTimeline(request, [attempt(2, 1035, 60, 200, [
      { step: 'upstream_response_wait', timestamp: 1095, duration: 60 },
    ])]);
    expect(model.originMs).toBe(1015);
    expect(model.totalMs).toBe(100);
    expect(model.lanes.map(lane => lane.kind)).toEqual(['request', 'attempt', 'request']);
    expect(model.lanes[0]?.steps[0]).toMatchObject({ step: 'request_preparation', startMs: 0, endMs: 10, leftPercent: 0, widthPercent: 10, percentOfTotal: 10 });
    expect(model.lanes[1]?.steps[0]).toMatchObject({ startMs: 20, endMs: 80, leftPercent: 20, widthPercent: 60, percentOfTotal: 60 });
    expect(model.lanes[2]?.steps[0]).toMatchObject({ step: 'request_finalization', startMs: 95, endMs: 100 });
  });

  test('orders by recorded start, preserves ties, and keeps independent timings', () => {
    const model = buildChainTimeline(chain(80, [
      { step: 'request_body_plan', timestamp: 1030 },
      { step: 'route_matched', timestamp: 1020, duration: 20 },
      { step: 'request_preparation', timestamp: 1030, duration: 10 },
      { step: 'request_snapshot_created', timestamp: 1040, duration: 10 },
    ]), [attempt(2, 1040, 40, 200, [
      { step: 'upstream_response_wait', timestamp: 1080, duration: 30 },
      { step: 'forward_preparation', timestamp: 1050, duration: 10 },
    ])]);
    expect(model.lanes.map(lane => lane.steps.map(({ step, startMs, endMs, percentOfTotal }) => [step, startMs, endMs, percentOfTotal]))).toEqual([
      [['route_matched', 0, 20, 25], ['request_preparation', 20, 30, 12.5], ['request_body_plan', 30, 30, 0], ['request_snapshot_created', 30, 40, 12.5]],
      [['forward_preparation', 40, 50, 12.5], ['upstream_response_wait', 50, 80, 37.5]],
    ]);
    expect(model.lanes.flatMap(lane => lane.steps).some(step => 'depth' in step)).toBe(false);
  });

  test('shows retry attempts separately and deduplicates only matching facts recorded since the first attempt', () => {
    const before = { step: 'upstream_selected', timestamp: 1004 };
    const match = { step: 'upstream_retry', timestamp: 1025, detail: { status: 429 } };
    const distinct = { ...match, detail: { status: 503 } };
    const model = buildChainTimeline(chain(70, [before, match, distinct]), [
      { ...attempt(2, 1005, 20, 429, [before, match]), attemptNumber: 4 },
      attempt(3, 1030, 50, 200, [{ step: 'upstream_response_wait', timestamp: 1075, duration: 45 }]),
    ]);
    expect(model.lanes.map(({ kind, number, status }) => [kind, number, status])).toEqual([
      ['attempt', 4, 429], ['request', undefined, undefined], ['attempt', 2, 200],
    ]);
    expect(model.lanes[1]?.steps.map(({ startMs, detail }) => [startMs, detail])).toEqual([[0, undefined], [21, { status: 503 }]]);
    expect(model.lanes[2]?.steps[0]?.startMs).toBe(26);
    expect(model.totalMs).toBe(76);
    expect(model.stepCount).toBe(5);
  });

  test('keeps only the main lane for a local rejection and renders steps without positive durations as events', () => {
    const model = buildChainTimeline(chain(0, [
      { step: 'auth_failed', timestamp: origin },
      { step: 'request_rejected', timestamp: origin, duration: 0 },
    ]));
    expect(model.totalMs).toBe(0);
    expect(model.lanes.map(({ kind }) => kind)).toEqual(['request']);
    expect(model.lanes[0]?.steps).toMatchObject([
      { category: 'error', isEvent: true, markerPercent: 0, widthPercent: 0, percentOfTotal: 0 },
      { category: 'error', isEvent: true, durationMs: 0, markerPercent: 0, widthPercent: 0, percentOfTotal: 0 },
    ]);
  });

  test('keeps exact offsets from the earliest step while widening a short interval at the right edge', () => {
    const model = buildChainTimeline({ ...chain(100, [
      { step: 'route_matched', timestamp: 1001, duration: 4 },
      { step: 'request_finalization', timestamp: 1100, duration: 0.125 },
      { step: 'request_identity', timestamp: 1100 },
    ]), result: { state: 'running' } });
    expect(model.isRunning).toBe(true);
    expect(model.lanes[0]?.steps).toMatchObject([
      { startMs: 0, endMs: 4, leftPercent: 0 },
      { startMs: 102.875, endMs: 103, durationMs: 0.125, leftPercent: 98.8, widthPercent: 1.2 },
      { startMs: 103, isEvent: true, markerPercent: 100 },
    ]);
    expect(model.lanes[0]?.steps[1]?.percentOfTotal).toBeCloseTo(0.12136, 5);
    for (const step of model.lanes[0]?.steps ?? []) {
      expect(step.leftPercent + step.widthPercent).toBeLessThanOrEqual(100);
    }
  });

  test.each([
    ['upstream_retry_failed', 'error'],
    ['upstream_retry', 'retry'],
    ['upstream_transform', 'upstream'],
    ['codex_router_conversion', 'gateway'],
    ['route_matched', 'base'],
  ] as const)('classifies %s as %s', (name, category) => {
    expect(classifyTimelineStep(name)).toBe(category);
  });
});
