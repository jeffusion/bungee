import { afterEach, expect, test } from 'bun:test';
import { readdir, rm } from 'node:fs/promises';
import type { RedactionHit } from '@jeffusion/bungee-types';
import type { RedactionCatalog } from '@jeffusion/bungee-types';
import { isSafeRedactionPath } from '@jeffusion/bungee-types/redaction';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import { CanonicalContentCapture } from '../../../src/logger/content-capture';
import { captureBody } from '../../../src/logger/body-capture';
import { bodyResources, snapshotBodyResources } from '../../../src/gateway/body-resources';

// Record order is no contract: hits compare by location, then by rule.
const byLocation = (hits: RedactionHit[]) => [...hits].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.ruleId < b.ruleId ? -1 : 1);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
async function storage(redaction?: RedactionCatalog) {
  const directory = makeCanonicalTempDir('bungee-content');
  directories.push(directory);
  return new BodyStorageManager({ maxSize: 65536, ...(redaction ? { redaction } : {}) }, directory);
}
const secretRule = { id: '66666666-6666-4666-8666-666666666666', name: 'credential', type: 'literal' as const, pattern: 'secret' };
const secretBinding = { rules: [secretRule], logRuleIds: [secretRule.id] };

test('canonical spool saves redacted contributions and partial never returns to complete', async () => {
  const store = await storage();
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('output', 65536);
  capture.attach('canonical', store);
  capture.project('output', [{ mode: 'append', part: { type: 'json', group: 'tool', value: { password: 'secret', token: 'Bearer secret' } } }], 'partial');
  capture.project('output', [{ mode: 'append', part: { type: 'text', group: 'answer', text: '你' } }], 'complete');
  capture.project('output', [{ mode: 'replace', part: { type: 'text', group: 'answer', text: '你好' } }], 'complete');
  const result = await capture.finish();
  expect(result.projection).toBe('partial');
  expect(result.contentRef?.state).toBe('available');
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  expect(await store.load(result.contentRef.ref)).toMatchObject({found:true,value:[
    { mode: 'append', part: { type: 'json', group: 'tool', value: { password: 'secret', token: 'Bearer secret' } } },
    { mode: 'append', part: { type: 'text', group: 'answer', text: '你' } },
    { mode: 'replace', part: { type: 'text', group: 'answer', text: '你好' } },
  ]});
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('canonical size failure cannot stop native streaming and projection budget is reserved/released', async () => {
  const store = await storage();
  const canonical = new CanonicalContentCapture('output', 8);
  canonical.attach('limited', store);
  const before = snapshotBodyResources().loggerBytes;
  let native = '';
  let grant = 0;
  const capture = captureBody(new Response('{"ok":true}').body!, 65536, '', {
    async *stream(body) {
      grant = body.projectionByteLimit;
      body.project('output', [{ mode: 'append', part: { type: 'text', text: 'larger than canonical limit' } }], 'complete');
      yield* body.textChunks();
    },
  }, async () => { throw new Error('stream parser must not call save'); }, reason => { throw new Error(reason); }, undefined, { content: canonical }, async (chunks, completed) => {
    for await (const chunk of chunks) native += chunk;
    await completed;
  });
  await new Response(capture.body).text();
  await capture.completion;
  expect(native).toBe('{"ok":true}');
  expect(grant).toBeGreaterThan(0);
  expect((await canonical.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'size_limit' });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test.each(['rejected', 'storage-failed'] as const)('native %s leaves later canonical projection complete', async mode => {
  const store = await storage();
  const before = snapshotBodyResources().loggerBytes;
  const canonical = new CanonicalContentCapture('output', 65536);
  canonical.attach('native-rejected', store);
  const reasons: string[] = [];
  const nativeReasons: string[] = [];
  let nativeId: string | null = null;
  let cleaned = false;
  let nativeSignal: AbortSignal | undefined;
  const capture = captureBody(new Response('wire').body!, 65536, '', {
    async *stream(body) {
      try {
        for await (const text of body.textChunks()) {
          if (!text) continue;
          yield '{"unsafe":"';
          if (mode === 'rejected') {
            body.discardNative();
            expect(nativeSignal?.aborted).toBe(true);
          }
          yield 'Bearer secret"}';
          body.project('output', [{ mode: 'append', part: { type: 'text', text } }], 'complete');
        }
      } finally { cleaned = true; }
    },
  }, async () => { throw new Error('stream parser must not call save'); }, reason => reasons.push(reason),
  undefined, { content: canonical, nativeUnavailable: reason => nativeReasons.push(reason) },
  async (chunks, completed, signal) => {
    nativeSignal = signal;
    const failing = async function* () {
      for await (const chunk of chunks) {
        yield chunk;
        throw new Error('body_log_storage_failed');
      }
    };
    nativeId = await store.saveStream('rejected-native', mode === 'rejected' ? chunks : failing(),
      'response', 65536, completed, signal);
  });
  expect(await new Response(capture.body).text()).toBe('wire');
  await capture.completion;
  const result = await canonical.finish();
  expect(reasons).toEqual([]);
  expect(nativeReasons).toEqual([mode === 'rejected' ? 'capture_failed' : 'storage_failed']);
  expect(nativeId).toBeNull();
  expect(cleaned).toBe(true);
  expect(result.projection).toBe('complete');
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  expect(await store.load(result.contentRef.ref)).toMatchObject({ found: true, value: [
    { mode: 'append', part: { type: 'text', text: 'wire' } },
  ] });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('canonical storage redacts credentials across every text split and replace boundary', async () => {
  const store = await storage(secretBinding);
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('output', 65536);
  capture.attach('split-credentials', store);
  const credentials = [
    ['Bearer secret', 'Bearer [REDACTED]'],
    ['Basic proxy-secret', 'Basic proxy-[REDACTED]'],
    ['api_key="secret"', 'api_key="[REDACTED]"'],
  ] as const;
  const expected: unknown[] = [];
  for (const [index, [credential, redacted]] of credentials.entries()) {
    for (let split = 1; split < credential.length; split++) {
      const group = `${index}-${split}`;
      capture.project('output', [{ mode: 'append', part: { type: 'text', group, text: credential.slice(0, split) } }], 'complete');
      // Other groups and event-loop turns must not terminate the logical text segment.
      capture.project('output', [{ mode: 'append', part: { type: 'json', group, value: { password: 'secret', ok: true } } }], 'complete');
      await Promise.resolve();
      capture.project('output', [{ mode: 'append', part: { type: 'text', group, text: credential.slice(split) } }], 'complete');
      capture.project('output', [{ mode: 'replace', part: { type: 'text', group, text: 'safe ' } }], 'complete');
      capture.project('output', [{ mode: 'append', part: { type: 'text', group, text: 'answer' } }], 'complete');
      expected.push(
        { mode: 'append', part: { type: 'text', group, text: redacted } },
        { mode: 'append', part: { type: 'json', group, value: { password: '[REDACTED]', ok: true } } },
        { mode: 'replace', part: { type: 'text', group, text: 'safe answer' } },
      );
    }
  }
  const result = await capture.finish();
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  const loaded = await store.load(result.contentRef.ref);
  expect(loaded).toMatchObject({ found: true, value: expected });
  expect(JSON.stringify(loaded)).not.toContain('secret');
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('nonstream parser receives sink while only native is saved', async () => {
  let saved: unknown;
  let projected = false;
  const capture = captureBody(new Response('{"ok":true}').body!, 65536, '', async (body, consumer, content) => {
    content.project('input', [], 'partial');
    return { native: await body.json(consumer) as { ok: boolean } };
  }, async native => { saved = native; }, () => {}, undefined, { content: { project() { projected = true; } } });
  await new Response(capture.body).text();
  await capture.completion;
  expect(projected).toBe(true);
  expect(saved).toEqual({ ok: true });
});

test('canonical queued events are bounded before attachment and released on saturation', async () => {
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('input', Number.MAX_SAFE_INTEGER);
  for (let index = 0; index <= bodyResources.observerBacklogEvents; index++) {
    capture.project('input', [{ mode: 'append', part: { type: 'text', text: 'x' } }], 'complete');
  }
  expect((await capture.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'buffer_capacity' });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('attached canonical text and retained parts exceed the backlog count without losing the tail and release on cancellation', async () => {
  const store = await storage();
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('input', 1024 * 1024);
  capture.attach('long-text', store);
  const count = bodyResources.observerBacklogEvents * 2 + 1;
  const expected: unknown[] = [
    { mode: 'append', part: { type: 'text', text: 'x'.repeat(count) } },
  ];
  for (let index = 0; index < count; index++) {
    capture.project('input', [{ mode: 'append', part: { type: 'text', text: 'x' } }], 'complete');
    const contribution = index % 3 === 0
      ? { mode: 'append', part: { type: 'json', value: index } } as const
      : index % 3 === 1
        ? { mode: 'append', part: { type: 'text', group: `part-${index}`, text: String(index) } } as const
        : { mode: 'replace', part: { type: 'text', group: 'snapshot', text: String(index) } } as const;
    capture.project('input', [contribution], 'complete');
    expected.push(contribution);
    await Promise.resolve();
  }
  const result = await capture.finish();
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  expect(await store.load(result.contentRef.ref)).toMatchObject({ found: true, value: expected });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
  const cancelled = new CanonicalContentCapture('input', 65536);
  cancelled.attach('pending-cancel', store);
  cancelled.project('input', [{ mode: 'append', part: { type: 'text', text: 'Bearer sec' } }], 'complete');
  cancelled.abort('cancelled');
  expect((await cancelled.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'cancelled' });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('canonical text merges and replaces by the original group identity while rules leave group names untouched', async () => {
  const store = await storage(secretBinding);
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('output', 65536);
  capture.attach('group-identity', store);
  capture.project('output', [
    { mode: 'append', part: { type: 'text', group: 'Bearer secret', text: 'Bear' } },
    { mode: 'append', part: { type: 'json', group: 'other', value: { password: 'secret' } } },
    { mode: 'append', part: { type: 'text', group: 'Bearer secret', text: 'er secret' } },
    { mode: 'append', part: { type: 'text', group: 'Bearer proxy-secret', text: 'other secret' } },
    { mode: 'replace', part: { type: 'text', group: 'Bearer secret', text: 'api_' } },
    { mode: 'append', part: { type: 'text', group: 'Bearer secret', text: 'key=secret' } },
  ], 'complete');
  const result = await capture.finish();
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  const loaded = await store.load(result.contentRef.ref);
  // Append merges by the original group; a replace on a group whose first part was already emitted replaces that part.
  expect(loaded).toMatchObject({ found: true, value: [
    { mode: 'append', part: { type: 'text', group: 'Bearer secret', text: 'Bearer [REDACTED]' } },
    { mode: 'append', part: { type: 'json', group: 'other', value: { password: '[REDACTED]' } } },
    { mode: 'append', part: { type: 'text', group: 'Bearer proxy-secret', text: 'other [REDACTED]' } },
    { mode: 'replace', part: { type: 'text', group: 'Bearer secret', text: 'api_key=[REDACTED]' } },
  ] });
  // Hits are recorded on part text and part value only, never on a group name.
  if (!loaded.found || !loaded.redaction) throw new Error('expected redaction evidence');
  expect(byLocation(loaded.redaction.hits)).toEqual([
    { ruleId: secretRule.id, ruleName: 'credential', path: '$[0].part.text', matches: 1, replacements: 1 },
    { ruleId: secretRule.id, ruleName: 'credential', path: '$[1].part.value.<field>', matches: 1, replacements: 1 },
    { ruleId: secretRule.id, ruleName: 'credential', path: '$[2].part.text', matches: 1, replacements: 1 },
    { ruleId: secretRule.id, ruleName: 'credential', path: '$[3].part.text', matches: 1, replacements: 1 },
  ]);
  expect(loaded.redaction.truncated).toBe(false);
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('log rules that cannot be resolved drop native and canonical bodies without touching forwarding', async () => {
  const directory = makeCanonicalTempDir('bungee-content');
  directories.push(directory);
  const store = new BodyStorageManager({ maxSize: 65536, redaction: { rules: [], logRuleIds: ['11111111-1111-4111-8111-111111111111'] } }, directory);
  const canonical = new CanonicalContentCapture('output', 65536);
  canonical.attach('suspended', store);
  const reasons: string[] = [];
  const nativeReasons: string[] = [];
  const capture = captureBody(new Response('wire').body!, 65536, '', {
    async *stream(body) {
      body.project('output', [{ mode: 'append', part: { type: 'text', text: 'wire' } }], 'complete');
      yield* body.textChunks();
    },
  }, async () => { throw new Error('stream parser must not call save'); }, reason => reasons.push(reason),
  undefined, { content: canonical, nativeUnavailable: reason => nativeReasons.push(reason) },
  async (chunks, completed, signal) => { await store.saveStream('suspended-native', chunks, 'response', 65536, completed, signal); });
  expect(await new Response(capture.body).text()).toBe('wire');
  await capture.completion;
  expect(reasons).toEqual([]);
  expect(nativeReasons).toEqual(['storage_failed']);
  expect((await canonical.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'storage_failed' });
  expect(await readdir(directory, { recursive: true })).toEqual([]);
});

test('canonical log rules keep reader control fields and count each masking once', async () => {
  const directory = makeCanonicalTempDir('bungee-content');
  directories.push(directory);
  const append = { id: '55555555-5555-4555-8555-555555555555', name: 'append', type: 'literal' as const, pattern: 'append' };
  const secret = { id: '66666666-6666-4666-8666-666666666666', name: 'secret', type: 'literal' as const, pattern: 'secret' };
  const store = new BodyStorageManager({ maxSize: 65536, redaction: { rules: [append, secret], logRuleIds: [append.id, secret.id] } }, directory);
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('output', 65536);
  capture.attach('control-fields', store);
  capture.project('output', [
    { mode: 'append', part: { type: 'json', group: 'append', value: { mode: 'append', type: 'text', text: 'secret', password: 'hunter2' } } },
    { mode: 'replace', part: { type: 'text', group: 'append', text: 'secret append' } },
  ], 'complete');
  const result = await capture.finish();
  if (result.contentRef?.state !== 'available') throw new Error('expected canonical content');
  const loaded = await store.load(result.contentRef.ref);
  expect(loaded).toMatchObject({ found: true, value: [
    { mode: 'append', part: { type: 'json', group: 'append', value: { mode: '[REDACTED]', type: 'text', text: '[REDACTED]', password: 'hunter2' } } },
    { mode: 'replace', part: { type: 'text', group: 'append', text: '[REDACTED] [REDACTED]' } },
  ] });
  if (!loaded.found || !loaded.redaction) throw new Error('expected redaction evidence');
  expect(byLocation(loaded.redaction.hits)).toEqual([
    { ruleId: append.id, ruleName: 'append', path: '$[0].part.value.mode', matches: 1, replacements: 1 },
    { ruleId: secret.id, ruleName: 'secret', path: '$[0].part.value.text', matches: 1, replacements: 1 },
    { ruleId: append.id, ruleName: 'append', path: '$[1].part.text', matches: 1, replacements: 1 },
    { ruleId: secret.id, ruleName: 'secret', path: '$[1].part.text', matches: 1, replacements: 1 },
  ]);
  for (const hit of loaded.redaction.hits) expect(isSafeRedactionPath(hit.path)).toBe(true);
  expect(loaded.redaction.truncated).toBe(false);
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('canonical attached text fails explicitly when retained byte capacity is exhausted', async () => {
  const store = await storage();
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('input', Number.MAX_SAFE_INTEGER);
  capture.attach('text-capacity', store);
  capture.project('input', [{ mode: 'append', part: { type: 'text',
    text: 'x'.repeat(Math.ceil(Math.min(bodyResources.loggerMemoryBytes, bodyResources.observerBacklogBytes) / 12)),
  } }], 'complete');
  expect((await capture.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'buffer_capacity' });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});

test('canonical invalid JSON fails explicitly instead of coercing nonfinite numbers to null', async () => {
  const before = snapshotBodyResources().loggerBytes;
  const capture = new CanonicalContentCapture('input', 65536);
  capture.project('input', [{ mode: 'append', part: { type: 'json', value: Number.NaN } }], 'partial');
  expect((await capture.finish()).contentRef).toEqual({ state: 'unavailable', reason: 'capture_failed' });
  expect(snapshotBodyResources().loggerBytes).toBe(before);
});
