import { afterEach, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import { WebSocketBodyCapture } from '../../../src/logger/websocket-body-capture';
import type { WebSocketMessageView } from '../../../src/gateway/websocket-contracts';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });
const message = (value: unknown): WebSocketMessageView => ({ kind: 'text', byteLength: Buffer.byteLength(JSON.stringify(value)), json: () => value });
async function storage() {
  const directory = makeCanonicalTempDir('bungee-ws-content');
  directories.push(directory);
  return new BodyStorageManager({ maxSize: 65536 }, directory);
}

test('WS native directions are ordered JSON arrays, first input appears once, canonical is independent', async () => {
  const store = await storage();
  const capture = new WebSocketBodyCapture(message({ text: 'first', password: 'secret' }), 65536);
  capture.append('input', message({ text: 'second' }));
  capture.project('input', [{ mode: 'append', part: { type: 'text', group: 'turn', text: 'first' } }], 'complete');
  capture.attach('duplex', store);
  capture.append('output', message({ text: 'answer' }));
  const result = await capture.finish();
  if (result.input.nativeRef?.state !== 'available' || result.output.nativeRef?.state !== 'available') throw new Error('expected native refs');
  const native = await store.load(result.input.nativeRef.ref);
  expect(native).toMatchObject({found:true,value:[{ text: 'first', password: 'secret' }, { text: 'second' }]});
  if (!native.found || !native.redaction) throw new Error('expected redaction evidence');
  expect(native.redaction).toEqual({ hits: [], truncated: false });
  expect(await store.load(result.output.nativeRef.ref)).toMatchObject({found:true,value:[{ text: 'answer' }]});
  expect(result.input.contentRef?.state).toBe('available');
  expect(await capture.finish()).toEqual(result);
});

test('WS ambiguous output does not discard reliably attributed input or its projection', async () => {
  const store = await storage();
  const capture = new WebSocketBodyCapture(message({ text: 'input' }), 65536);
  capture.attach('ambiguous', store);
  capture.append('output', message({ text: 'unattributed' }));
  capture.discardResponse();
  const result = await capture.finish();
  expect(result.input.nativeRef?.state).toBe('available');
  expect(result.output.nativeRef).toEqual({ state: 'unavailable', reason: 'ambiguous' });
  expect(result.output.contentRef).toEqual({ state: 'unavailable', reason: 'ambiguous' });
});

test('WS input size limit leaves output native evidence available', async () => {
  const store = await storage();
  const capture = new WebSocketBodyCapture(message({ text: 'x'.repeat(1024) }), 128);
  capture.attach('limited', store);
  capture.append('output', message({ text: 'ok' }));
  const result = await capture.finish();
  expect(result.input.nativeRef).toEqual({ state: 'unavailable', reason: 'size_limit' });
  expect(result.output.nativeRef?.state).toBe('available');
});

test.each(['native', 'canonical'] as const)('WS %s storage failure does not overwrite the independently saved representation', async failed => {
  const store = await storage();
  const capture = new WebSocketBodyCapture(message({ text: 'input' }), 65536);
  capture.project('input', [{ mode: 'replace', part: { type: 'text', text: 'input' } }], 'complete');
  capture.attach(`failure-${failed}`, {
    async saveStream(id, chunks, type, maxBytes, completed, signal, format) {
      if (id.includes('-canonical-') === (failed === 'canonical')) throw new Error('controlled storage failure');
      return store.saveStream(id, chunks, type, maxBytes, completed, signal, format);
    },
  });
  const result = (await capture.finish()).input;
  const unavailable = failed === 'canonical' ? result.contentRef : result.nativeRef;
  const available = failed === 'canonical' ? result.nativeRef : result.contentRef;
  expect(unavailable).toEqual({ state: 'unavailable', reason: 'storage_failed' });
  expect(available?.state).toBe('available');
  if (available?.state !== 'available') throw new Error('expected independent durable representation');
  expect(await store.load(available.ref)).toMatchObject({found:true,value:failed === 'canonical' ? [{ text: 'input' }]
    : [{ mode: 'replace', part: { type: 'text', text: 'input' } }]});
});

test('WS native messages follow configured log rules without touching keys or group identity', async () => {
  const secret = { id: '66666666-6666-4666-8666-666666666666', name: 'secret', type: 'literal' as const, pattern: 'secret' };
  const directory = makeCanonicalTempDir('bungee-ws-rules');
  directories.push(directory);
  const store = new BodyStorageManager({ maxSize: 65536, redaction: { rules: [secret], logRuleIds: [secret.id] } }, directory);
  const capture = new WebSocketBodyCapture(message({ password: 'secret', nested: { note: 'Bearer secret' } }), 65536);
  capture.project('input', [{ mode: 'append', part: { type: 'text', group: 'secret', text: 'Bearer secret' } }], 'complete');
  capture.attach('rules', store);
  const result = await capture.finish();
  if (result.input.nativeRef?.state !== 'available' || result.input.contentRef?.state !== 'available') throw new Error('expected refs');
  const native = await store.load(result.input.nativeRef.ref);
  expect(native).toMatchObject({ found: true, value: [{ password: '[REDACTED]', nested: { note: 'Bearer [REDACTED]' } }],
    redaction: { hits: [
      { ruleId: secret.id, ruleName: 'secret', path: '$[0].<field>', matches: 1, replacements: 1 },
      { ruleId: secret.id, ruleName: 'secret', path: '$[0].<field>.<field>', matches: 1, replacements: 1 },
    ], truncated: false } });
  // Canonical parts keep their group identity; only the part text is masked.
  expect(await store.load(result.input.contentRef.ref)).toMatchObject({ found: true, value: [
    { mode: 'append', part: { type: 'text', group: 'secret', text: 'Bearer [REDACTED]' } },
  ] });
});
