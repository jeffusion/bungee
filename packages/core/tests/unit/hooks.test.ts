import { afterEach, beforeEach, expect, test } from 'bun:test';
import { AsyncParallelHook, AsyncSeriesHook, AsyncSeriesMapHook } from '../../src/hooks/impl';
import { installPluginLogSink, type PluginLogSink } from '../../src/plugin-logger';

const key = Symbol.for('@jeffusion/bungee/plugin-log-sink');
const globals = globalThis as Record<symbol, unknown>;
let prior: unknown;
const logs: { level: string; context: Record<string, unknown> }[] = [];
const sink: PluginLogSink = {
  info: context => logs.push({ level: 'info', context }),
  warn: context => logs.push({ level: 'warn', context }),
  error: context => logs.push({ level: 'error', context }),
  debug: context => logs.push({ level: 'debug', context }),
  fatal: context => logs.push({ level: 'fatal', context }),
  child: () => sink,
};
beforeEach(() => { prior = globals[key]; installPluginLogSink(sink); });
afterEach(() => {
  logs.length = 0;
  if (prior === undefined) delete globals[key];
  else globals[key] = prior;
});

function failingHook(error: unknown) {
  const hook = new AsyncSeriesHook<[unknown]>('fixture');
  hook.tapPromise('failure', async () => { throw error; });
  return hook;
}

test('series hooks preserve rejection identity and record each failure with redacted diagnostics', async () => {
  const cause = new Error('api_key="fixture-api-value"');
  const error = new Error('request failed: Bearer fixture-bearer Basic fixture-basic sk-fixture-key eyJabcdefgh12345678.eyJpayload', { cause });
  const hook = failingHook(error);
  await expect(hook.promise(null)).rejects.toBe(error);
  await expect(hook.promise(null)).rejects.toBe(error);
  expect(logs.map(log => log.level)).toEqual(['error', 'error']);
  expect(logs[0]!.context.error).toMatchObject({
    name: 'Error', message: expect.stringContaining('request failed'), stack: expect.stringContaining('request failed'),
    cause: { name: 'Error', message: expect.stringContaining('[REDACTED]') },
  });
  const serialized = JSON.stringify(logs);
  for (const value of ['fixture-bearer', 'fixture-basic', 'fixture-key', 'fixture-api-value', 'eyJabcdefgh12345678', 'eyJpayload']) {
    expect(serialized).not.toContain(value);
  }
});

test('hook diagnostics redact an unterminated credential before bounding the message', async () => {
  const error = new Error(`${'a'.repeat(480)} secret="${'private-value'.repeat(1600)}`);
  await expect(failingHook(error).promise(null)).rejects.toBe(error);
  const diagnostic = logs[0]!.context.error as { message: string; stack: string };
  expect(diagnostic.message).toContain('[REDACTED]');
  expect(diagnostic.message.length).toBeLessThanOrEqual(512);
  expect(diagnostic.stack.length).toBeLessThanOrEqual(512);
  expect(JSON.stringify(diagnostic)).not.toContain('private-value');
});

test('expected cancellations are debug across supported signal carriers', async () => {
  const reason = new Error('fixture stopped');
  const signal = AbortSignal.abort(reason);
  const request = new Request('http://localhost/fixture', { signal });
  const cases = [
    [new DOMException('Aborted', 'AbortError'), null], [new Error('Request cancelled'), null],
    [reason, signal], [reason, request], [reason, { signal }],
    [reason, { signal: new AbortController().signal, clientSignal: signal }],
  ] as const;
  for (const [error, arg] of cases) await expect(failingHook(error).promise(arg)).rejects.toBe(error);
  expect(logs.map(log => log.level)).toEqual(cases.map(() => 'debug'));
});

test.each(['TimeoutError', 'UpstreamTimeoutError', 'BodyProcessingError', 'DataAdmissionError'])(
  '%s stays at error level when it is the abort reason', async name => {
    const error = Object.assign(new Error('fixture failure'), { name });
    await expect(failingHook(error).promise(AbortSignal.abort(error))).rejects.toBe(error);
    expect(logs.map(log => log.level)).toEqual(['error']);
  },
);

test('parallel tap failures are logged once without stopping other taps', async () => {
  const hook = new AsyncParallelHook<[]>('parallel');
  const completed: string[] = [];
  hook.tapPromise('bad', async () => { throw new Error('boom'); });
  hook.tapPromise('ok', async () => { completed.push('ok'); });
  await hook.promise();
  expect(completed).toEqual(['ok']);
  expect(logs.map(log => log.level)).toEqual(['error']);
});

for (const asyncTap of [false, true]) test(`map logs a ${asyncTap ? 'promise' : 'sync'} tap failure once per invocation`, async () => {
  const map = new AsyncSeriesMapHook<string, [{ strict: boolean }]>('map');
  const error = new Error('map failure');
  if (asyncTap) map.tapPromise('bad', async () => { throw error; });
  else map.tap('bad', () => { throw error; });
  expect(await map.promise('fixture', { strict: false })).toEqual(['fixture']);
  await expect(map.promise('fixture', { strict: true })).rejects.toBe(error);
  expect(logs.map(log => log.level)).toEqual(['error', 'error']);
});


test('hook diagnostics preserve the exact rejection for an unprintable error or cause', async () => {
  const unprintable = Object.create(null);
  const error = new Error('outer', {cause: unprintable});
  await expect(failingHook(error).promise(null)).rejects.toBe(error);
  await expect(failingHook(unprintable).promise(null)).rejects.toBe(unprintable);
  expect(logs.map(log => log.context.error)).toEqual([
    expect.objectContaining({message: 'outer', cause: {name: 'Error', message: '[unserializable]'}}),
    {name: 'Error', message: '[unserializable]'},
  ]);
});

test('a failing log sink cannot replace the tap rejection', async () => {
  let attempted = false;
  installPluginLogSink({...sink, error() { attempted = true; throw new Error('sink failure'); }});
  const error = new Error('tap failure');
  await expect(failingHook(error).promise(null)).rejects.toBe(error);
  expect(attempted).toBe(true);
});
