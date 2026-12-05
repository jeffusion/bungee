import { expect, test } from 'bun:test';
import {
  auditTestHygiene, checkTestHygieneSource, evaluateTestTimings, formatTimingSummary,
  type HygieneExemptions,
} from '../../../checks/check-test-hygiene';

const unit = 'packages/example/tests/unit/behavior.test.ts';
const integration = 'packages/example/tests/integration/behavior.test.ts';
const heavy = 'tests/integration/publish.test.ts';
const empty: HygieneExemptions = {
  unitLocalResource: {}, unitExcessiveTimeout: {}, integrationExcessiveTimeout: {},
  workerPostMessageSpy: {}, realProcessQuotaFiles: [],
};
const rules = (file: string, source: string) => checkTestHygieneSource(file, source).map(finding => finding.rule);

test('unit rule distinguishes resource use from type and inert text', () => {
  expect(rules(unit, `
    import type { Server } from 'node:http';
    import { type Database } from 'bun:sqlite';
    type Serve = typeof Bun.serve;
    // new Worker('/worker.ts');
    const example = "Bun.spawn(['bun'])";
    import { Database } from 'bun:sqlite';
    Bun.serve({});
    Bun['spawn']([]);
    new Worker('/worker.ts');
    await import('node:net');
  `)).toEqual(Array(5).fill('unit-local-resource'));
});

test('timeout and Worker rules distinguish registration and message interception', () => {
  const source = `
    record(value, 1_700_000_000_000);
    test('bounded', () => {}, 5_000);
    test.skip.each([1])('unbounded', () => {}, { timeout: 10_000 });
    it('also unbounded', () => {}, 2e4);
    spyOn(service, 'postMessage');
    spyOn(Worker.prototype, 'postMessage');
  `;
  expect(rules(unit, source)).toEqual(['unit-excessive-timeout', 'unit-excessive-timeout', 'worker-postmessage-spy']);
  expect(rules(integration, source)).toEqual(['integration-excessive-timeout', 'integration-excessive-timeout', 'worker-postmessage-spy']);
  expect(rules(heavy, source)).toEqual(['worker-postmessage-spy']);
});

test('existing static exemption cannot hide added findings and must shrink when repaired', () => {
  const exemptions = { ...empty, unitLocalResource: { [unit]: 1 } };
  expect(auditTestHygiene([{ file: unit, source: 'Bun.serve({});' }], exemptions)).toEqual([]);
  expect(auditTestHygiene([{ file: unit, source: 'Bun.serve({});\nnew Worker("worker.ts");' }], exemptions))
    .toContainEqual({ file: unit, line: 2, rule: 'unit-local-resource', detail: 'found 2; allowed 1 in this file' });
  expect(auditTestHygiene([{ file: unit, source: '' }], exemptions)).toEqual([{
    file: unit, line: 1, rule: 'stale-hygiene-exemption', detail: 'unit-local-resource: reduce 1 to 0',
  }]);
});

test('heavy quota allows target count and rejects new paths while above it', () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ file: `tests/integration/topic-${i}.test.ts`, source: '' }));
  const existing = [...five, { file: 'packages/core/tests/integration/auth-real-process.test.ts', source: '' }];
  const exemptions = { ...empty, realProcessQuotaFiles: existing.map(entry => entry.file) };
  expect(auditTestHygiene(existing, exemptions)).toEqual([]);
  expect(auditTestHygiene([...existing, { file: heavy, source: '' }], exemptions)).toEqual([{
    file: heavy, line: 1, rule: 'real-process-quota', detail: '7 heavy files; limit 5',
  }]);
  expect(auditTestHygiene(five, exemptions).map(finding => finding.rule)).toEqual(Array(6).fill('stale-hygiene-exemption'));
  expect(auditTestHygiene(five, empty)).toEqual([]);
});

test('timings distinguish design budgets from strict thresholds and sort by duration', () => {
  const report = evaluateTestTimings({ version: 1, files: { [`./${unit}`]: 1_000, [integration]: 6_001, [heavy]: 15_000 } });
  expect(report.totals).toEqual({ unit: { ms: 1_000, count: 1 }, integration: { ms: 6_001, count: 1 }, realProcess: { ms: 15_000, count: 1 } });
  expect(report.slowest.map(entry => entry.file)).toEqual([heavy, integration, unit]);
  expect(report.exceeded.map(entry => entry.file)).toEqual([integration]);
  expect(formatTimingSummary(report, 2)).toContain(`[above strict threshold]`);
  expect(formatTimingSummary(report, 2)).not.toContain(unit);
  expect(() => evaluateTestTimings({ version: 1, files: [] })).toThrow('Invalid native test timings');
  expect(() => evaluateTestTimings({ version: 1, files: { [unit]: -1 } })).toThrow('Invalid native test timing');
});
