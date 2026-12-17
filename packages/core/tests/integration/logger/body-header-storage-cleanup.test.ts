import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, promises as files, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RedactionHit, RedactionRule } from '@jeffusion/bungee-types';
import { isSafeRedactionPath } from '@jeffusion/bungee-types/redaction';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import type { LogRedactionEvidence } from '../../../src/logger/body-log-redaction';
import type { JsonValue } from '../../../src/gateway/request-log-contracts';
import { HeaderStorageManager } from '../../../src/logger/header-storage';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { BodyBufferLease } from '../../../src/gateway/body-service';
import { bodyResources, snapshotBodyResources } from '../../../src/gateway/body-resources';

const oldDate = '2000-01-01';
// Record order is no contract: hits compare by location, then by rule.
const byLocation = (hits: RedactionHit[]) => [...hits].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.ruleId < b.ruleId ? -1 : 1);

describe('body and header cleanup containment', () => {
  const roots: string[] = [];

  function root(name: string): string {
    const value = makeCanonicalTempDir(`bungee-${name}`);
    roots.push(value);
    return value;
  }

  afterEach(() => {
    for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
  });

  test('removes only real, canonical date directories', async () => {
    for (const create of [
      (directory: string) => new BodyStorageManager({}, directory),
      (directory: string) => new HeaderStorageManager({}, directory),
    ]) {
      const directory = root('cleanup-real');
      const dateDirectory = join(directory, oldDate);
      mkdirSync(dateDirectory);
      writeFileSync(join(dateDirectory, 'entry'), 'entry');
      mkdirSync(join(dateDirectory, 'nested'));
      writeFileSync(join(dateDirectory, 'nested', 'entry'), 'entry');
      writeFileSync(join(dateDirectory, 'nested', 'entry-2'), 'entry');
      const outside = root('cleanup-nested-outside');
      const outsideFile = join(outside, 'outside-entry');
      writeFileSync(outsideFile, 'outside');
      symlinkSync(outside, join(dateDirectory, 'nested', 'link'), 'dir');
      mkdirSync(join(directory, '2000-02-30'));

      const result = await create(directory).cleanup();

      expect(result.deletedDirs).toBe(1);
      expect(result.deletedFiles).toBe(4);
      expect(await files.readdir(directory)).toEqual(['2000-02-30']);
      expect(await Bun.file(outsideFile).text()).toBe('outside');
    }
  });

  test('skips symlink roots and in/out-of-root date entries', async () => {
    for (const create of [
      (directory: string) => new BodyStorageManager({}, directory),
      (directory: string) => new HeaderStorageManager({}, directory),
    ]) {
      const actualRoot = root('cleanup-root');
      const outside = root('cleanup-outside');
      const inside = join(actualRoot, 'inside');
      mkdirSync(inside);
      mkdirSync(join(outside, oldDate));
      mkdirSync(join(inside, oldDate));
      writeFileSync(join(outside, oldDate, 'outside-entry'), 'outside');
      writeFileSync(join(inside, oldDate, 'inside-entry'), 'inside');

      const rootLink = join(root('cleanup-link'), 'root');
      symlinkSync(actualRoot, rootLink, 'dir');
      const rootResult = await create(rootLink).cleanup();
      expect(rootResult.deletedDirs).toBe(0);
      expect(await Bun.file(join(actualRoot, 'inside', oldDate, 'inside-entry')).exists()).toBe(true);

      const entryRoot = root('cleanup-entry');
      const outsideLink = join(entryRoot, `${oldDate}`);
      const insideLink = join(entryRoot, '2000-01-02');
      symlinkSync(join(outside, oldDate), outsideLink, 'dir');
      symlinkSync(join(inside, oldDate), insideLink, 'dir');
      const entryResult = await create(entryRoot).cleanup();
      expect(entryResult.deletedDirs).toBe(0);
      expect(await Bun.file(join(outside, oldDate, 'outside-entry')).exists()).toBe(true);
      expect(await Bun.file(join(inside, oldDate, 'inside-entry')).exists()).toBe(true);
    }
  });

  test('documents the TOCTOU boundary without claiming to remove the OS race', async () => {
    const directory = root('cleanup-toctou');
    const dateDirectory = join(directory, oldDate);
    mkdirSync(dateDirectory);
    writeFileSync(join(dateDirectory, 'entry'), 'entry');

    // lstat + realpath rejects the hostile state observed by this test. A concurrent
    // replacement between verification and deletion remains an OS-level TOCTOU threat.
    symlinkSync(directory, join(directory, 'not-a-date-link'), 'dir');
    const result = await new BodyStorageManager({}, directory).cleanup();

    expect(result.deletedDirs).toBe(1);
    expect(await Bun.file(join(dateDirectory, 'entry')).exists()).toBe(false);
  });

  test('stores and loads a UTF-8 response at the 5 MiB limit but skips one byte over', async () => {
    const directory = root('body-size-limit');
    const maxSize = 5 * 1024 * 1024;
    const storage = new BodyStorageManager({ maxSize }, directory);
    const bodyAtLimit = 'é'.repeat(maxSize / 2);
    const bodyOverLimit = `${bodyAtLimit}x`;

    expect(Buffer.byteLength(bodyAtLimit, 'utf8')).toBe(maxSize);
    expect(Buffer.byteLength(bodyOverLimit, 'utf8')).toBe(maxSize + 1);

    const bodyId = await storage.save('at-limit', bodyAtLimit, 'response');
    expect(bodyId).not.toBeNull();
    expect(await storage.load(bodyId!)).toEqual({found:true,value:bodyAtLimit,redaction:{hits:[],truncated:false}});

    expect(await storage.save('over-limit', bodyOverLimit, 'response')).toBeNull();
  });
  test('distinguishes valid JSON null from missing or unsafe references',async()=>{
    const storage=new BodyStorageManager({},root('body-null'));
    const id=await storage.save('null',null,'response');expect(id).not.toBeNull();
    expect(await storage.load(id!)).toEqual({found:true,value:null,redaction:{hits:[],truncated:false}});
    // An empty value is still stored; only an empty stream stores nothing.
    const empty=await storage.save('empty','', 'response');expect(empty).not.toBeNull();
    expect(await storage.load(empty!)).toEqual({found:true,value:'',redaction:{hits:[],truncated:false}});
    expect(await storage.load('missing')).toEqual({found:false});
    expect(await storage.load('../outside')).toEqual({found:false});
  });
  test('stores objects, encoded JSON and plain text verbatim, and masks matches only when log rules are configured', async () => {
    const directory = root('body-save-redaction');
    const value = { password: { nested: ['secret'] }, authorization: ['secret'], ok: false, count: 0,
      child: { api_key: null, text: 'Bearer secret' } };
    // Without log rules the stored value is the given value: field names and credentials are not touched.
    const verbatim = new BodyStorageManager({}, directory);
    for (const [index, body] of [value, JSON.stringify(value), 'Basic proxy-secret'].entries()) {
      const id = await verbatim.save(`verbatim-${index}`, body, 'response');
      expect(id).not.toBeNull();
      expect(await verbatim.load(id!)).toEqual({ found: true, value: index === 2 ? body : value, redaction: { hits: [], truncated: false } });
    }
    const secret = { id: '66666666-6666-4666-8666-666666666666', name: 'credential', type: 'literal' as const, pattern: 'secret' };
    const storage = new BodyStorageManager({ redaction: { rules: [secret], logRuleIds: [secret.id] } }, directory);
    // Hit paths keep protocol field names only; every other key is reported as <field>.
    const hits = [
      { ruleId: secret.id, ruleName: 'credential', path: '$.<field>.<field>[0]', matches: 1, replacements: 1 },
      { ruleId: secret.id, ruleName: 'credential', path: '$.<field>[0]', matches: 1, replacements: 1 },
      { ruleId: secret.id, ruleName: 'credential', path: '$.<field>.text', matches: 1, replacements: 1 },
    ];
    for (const [index, body] of [value, JSON.stringify(value), 'Basic proxy-secret'].entries()) {
      const id = await storage.save(`redacted-${index}`, body, 'response');
      expect(id).not.toBeNull();
      const written = await files.readFile(join(directory, `${id!}.json`), 'utf8');
      expect(written).not.toContain('secret');
      expect(await storage.load(id!)).toEqual({ found: true, value: index === 2 ? 'Basic proxy-[REDACTED]' : {
        password: { nested: ['[REDACTED]'] }, authorization: ['[REDACTED]'], ok: false, count: 0,
        child: { api_key: null, text: 'Bearer [REDACTED]' },
      }, redaction: { hits: index === 2 ? [{ ruleId: secret.id, ruleName: 'credential', path: '$', matches: 1, replacements: 1 }] : hits,
        truncated: false } });
    }
  });
  const secretRule = { id: '66666666-6666-4666-8666-666666666666', name: 'credential', type: 'literal' as const, pattern: 'secret' };
  const secretBinding = { rules: [secretRule], logRuleIds: [secretRule.id] };

  test('redacts streaming JSON before every real part write while retaining large scalars and numeric lexemes', async () => {
    const directory = root('body-stream-redaction');
    const storage = new BodyStorageManager({ redaction: secretBinding }, directory);
    const before = snapshotBodyResources().loggerBytes;
    const open = files.open.bind(files);
    let writes = 0;
    const interception = spyOn(files, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (data, options) => {
        await write(data, options);
        writes++;
        const part = await files.readFile(file, 'utf8');
        expect(part).not.toContain('secret');
      };
      return handle;
    });
    try {
      const payload = 'x'.repeat(614 * 1024);
      async function* chunks() {
        yield `{"payload":"${payload}","password":`;
        for (const chunk of '{"nested":["secret",{"authorization":"secret"}]}') yield chunk;
        yield ',"api_key":false,"access_token":1e1000,"refresh_token":null,"authorization":["secret"],"text":"';
        // Split a surrogate pair as well as both the scheme and the credential.
        for (let index = 0; index < '😀 Bearer secret'.length; index++) yield '😀 Bearer secret'[index]!;
        yield '","number":1e';
        yield '1000,"ok":[true,false,null,0]}';
      }
      const id = await storage.saveStream('redacted', chunks(), 'response', 2 * 1024 * 1024,
        Promise.resolve(), new AbortController().signal);
      expect(id).not.toBeNull();
      expect(writes).toBeGreaterThan(1);
      const written = await files.readFile(join(directory, `${id!}.json`), 'utf8');
      expect(written).toContain('1e1000');
      expect(written).not.toContain('secret');
      expect(await storage.load(id!)).toMatchObject({ found: true, value: {
        payload, password: { nested: ['[REDACTED]', { authorization: '[REDACTED]' }] }, api_key: false,
        authorization: ['[REDACTED]'], text: '😀 Bearer [REDACTED]', ok: [true, false, null, 0],
      } });
      expect((await files.readdir(directory, { recursive: true })).filter(name => name.endsWith('.part'))).toEqual([]);
      expect(snapshotBodyResources().loggerBytes).toBe(before);
    } finally { interception.mockRestore(); }
  });
  test('late invalid JSON and excessive depth discard only redacted partial files', async () => {
    const directory = root('body-stream-invalid');
    const storage = new BodyStorageManager({ redaction: secretBinding }, directory);
    const before = snapshotBodyResources().loggerBytes;
    const open = files.open.bind(files);
    let writes = 0;
    let markWritten!: () => void;
    const firstWrite = new Promise<void>(resolve => { markWritten = resolve; });
    const interception = spyOn(files, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (data, options) => {
        await write(data, options);
        writes++;
        try { expect(await files.readFile(file, 'utf8')).not.toContain('secret'); }
        finally { markWritten(); }
      };
      return handle;
    });
    try {
      async function* truncated() {
        yield `{"safe":"${'x'.repeat(128 * 1024)}","password":"secret",`;
        await firstWrite;
        yield '"tail":';
      }
      await expect(storage.saveStream('invalid', truncated(), 'response', 1024 * 1024,
        Promise.resolve(), new AbortController().signal)).rejects.toMatchObject({ status: 422, code: 'body_log_redaction_failed' });
      expect(writes).toBeGreaterThan(0);
      await expect(storage.saveStream('deep', ['{"password":' + '['.repeat(1024) + '0' + ']'.repeat(1024) + '}'],
        'response', 65536, Promise.resolve(), new AbortController().signal))
        .rejects.toMatchObject({ status: 422, code: 'body_log_redaction_failed' });
      expect((await files.readdir(directory, { recursive: true })).filter(name => name.includes('response-'))).toEqual([]);
      expect(snapshotBodyResources().loggerBytes).toBe(before);
    } finally { interception.mockRestore(); }
  });
  test('plain streaming text joins credentials and surrogate pairs, and capacity or size failure leaves no file', async () => {
    const directory = root('body-text-redaction');
    const storage = new BodyStorageManager({ redaction: secretBinding }, directory);
    const signal = new AbortController().signal;
    const before = snapshotBodyResources().loggerBytes;
    const id = await storage.saveStream('text', ['\ud83d', '\ude00 Bear', 'er sec', 'ret'], 'response',
      1024, Promise.resolve(), signal, 'text');
    expect(id).not.toBeNull();
    expect(await storage.load(id!)).toMatchObject({ found: true, value: '😀 Bearer [REDACTED]' });
    expect(await files.readFile(join(directory, `${id!}.json`), 'utf8')).not.toContain('secret');
    expect(await storage.saveStream('empty', [], 'response', 1024, Promise.resolve(), signal)).toBeNull();
    await expect(storage.saveStream('size', ['Bearer secret'], 'response', 4, Promise.resolve(), signal, 'text'))
      .rejects.toMatchObject({ status: 413, code: 'body_log_too_large' });
    const lease = new BodyBufferLease(true, true);
    try {
      lease.add(bodyResources.loggerMemoryBytes - snapshotBodyResources().loggerBytes);
      await expect(storage.saveStream('capacity', ['Bearer secret'], 'response', 1024, Promise.resolve(), signal, 'text'))
        .rejects.toMatchObject({ status: 503, code: 'body_buffer_capacity' });
    } finally { lease.dispose(); }
    expect((await files.readdir(directory, { recursive: true })).filter(name =>
      name.includes('response-size') || name.includes('response-capacity') || name.includes('response-empty'))).toEqual([]);
    expect(snapshotBodyResources().loggerBytes).toBe(before);
  });
  test('JSON transport rejects nonstandard whitespace outside strings and preserves escaped string boundaries', async () => {
    const directory = root('body-json-whitespace');
    const storage = new BodyStorageManager({ maxSize: 1024 * 1024 }, directory);
    const before = snapshotBodyResources().loggerBytes;
    const signal = new AbortController().signal;
    for (const [index, whitespace] of ['\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\v', '\f'].entries()) {
      const body = `{"ok":true,${whitespace}"password":"secret"}`;
      await expect(storage.saveStream(`stream-invalid-${index}`, ['{"ok":true,', whitespace, '"password":"secret"}'], 'response', 65536, Promise.resolve(), signal))
        .rejects.toMatchObject({ status: 422, code: 'body_log_redaction_failed' });
      expect(await storage.save(`save-invalid-${index}`, body, 'response')).toBeNull();
    }
    expect((await files.readdir(directory, { recursive: true })).filter(name => name.includes('invalid'))).toEqual([]);
    const value = { 'key\u00a0': 'line\u2028 quote" slash\\ \u00a0😀 high:\ud800 low:\udc00 \u0000\b\t\n\f\r',
      '\ud800': '\udc00', password: 'secret' };
    const encoded = JSON.stringify(value);
    async function* split() {
      for (let index = 0; index < encoded.length; index++) yield encoded[index]!;
    }
    const id = await storage.saveStream('escaped', split(), 'response', 65536, Promise.resolve(), signal);
    expect(id).not.toBeNull();
    expect(await storage.load(id!)).toMatchObject({ found: true, value });
    const numbers = Array.from({ length: 20_000 }, (_, index) => index);
    const many = await storage.save('many-tokens', JSON.stringify(numbers), 'response');
    expect(many).not.toBeNull();
    expect(await storage.load(many!)).toEqual({ found: true, value: numbers, redaction: { hits: [], truncated: false } });
    expect(snapshotBodyResources().loggerBytes).toBe(before);
  });
  test('log rules follow logRuleIds across chunk boundaries with a fixed mask and record bounded content-free evidence', async () => {
    const directory = root('body-log-rules');
    const rule = (id: string, pattern: string, type: 'literal' | 'regex' = 'literal', name = id): RedactionRule =>
      ({ id, name, type, pattern });
    const card = rule('11111111-1111-4111-8111-111111111111', '4111 1111 1111 1111', 'literal', 'Payment card');
    const mail = rule('22222222-2222-4222-8222-222222222222', String.raw`[\w.]+@example\.com`, 'regex', 'Email address');
    const ab = rule('33333333-3333-4333-8333-333333333333', 'ab');
    const bc = rule('44444444-4444-4444-8444-444444444444', 'bc');
    const same = rule('55555555-5555-4555-8555-555555555555', '[REDACTED]');
    const storage = new BodyStorageManager({ maxSize: 1024 * 1024, redaction: { rules: [card, mail], logRuleIds: [mail.id, card.id] } }, directory);
    const signal = new AbortController().signal;
    const before = snapshotBodyResources().loggerBytes;
    const save = (id: string, chunks: AsyncIterable<string> | Iterable<string>, format?: 'text') =>
      storage.saveStream(id, chunks, 'response', 1024 * 1024, Promise.resolve(), signal, format);
    const evidence = async (id: string | null): Promise<{ value: JsonValue; redaction: LogRedactionEvidence }> => {
      const loaded = await storage.load(id ?? 'missing');
      if (!loaded.found || !loaded.redaction) throw new Error('expected redaction evidence');
      return { value: loaded.value, redaction: loaded.redaction };
    };
    const value = { messages: [{ role: 'user', content: 'pay 4111 1111 1111 1111 or me@example.com SK-live bng_Data_x EyJa.b.c' },
      { password: 'hunter2', content: 'Bearer secret' }], authorization: 'Basic secret' };
    // Only the card and mail rules are configured: credentials and field names stay as given.
    const masked: JsonValue = { messages: [{ role: 'user', content: 'pay [REDACTED] or [REDACTED] SK-live bng_Data_x EyJa.b.c' },
      { password: 'hunter2', content: 'Bearer secret' }], authorization: 'Basic secret' };
    const encoded = JSON.stringify(value);
    async function* characters() { for (let index = 0; index < encoded.length; index++) yield encoded[index]!; }
    const streamedRef = await save('rules', characters());
    const streamed = await evidence(streamedRef);
    expect(streamed.value).toEqual(masked);
    expect(JSON.stringify(streamed)).not.toContain('leak');
    expect(streamed.redaction.truncated).toBe(false);
    const expected = [
      { ruleId: card.id, ruleName: 'Payment card', path: '$.messages[0].content', matches: 1, replacements: 1 },
      { ruleId: mail.id, ruleName: 'Email address', path: '$.messages[0].content', matches: 1, replacements: 1 },
    ];
    expect(byLocation(streamed.redaction.hits)).toEqual(expected);
    for (const hit of streamed.redaction.hits) expect(isSafeRedactionPath(hit.path)).toBe(true);

    // Non-stream saves use the same envelope: objects and encoded JSON keep the stream's value and evidence,
    // plain text is one scalar with only its own hit.
    const textHit = { ruleId: card.id, ruleName: 'Payment card', path: '$', matches: 1, replacements: 1 };
    for (const [index, body] of [value, encoded, 'pay 4111 1111 1111 1111'].entries()) {
      const saved = await evidence(await storage.save(`saved-${index}`, body, 'response'));
      expect(saved.value).toEqual(index === 2 ? 'pay [REDACTED]' : masked);
      expect(byLocation(saved.redaction.hits)).toEqual(index === 2 ? [textHit] : expected);
      expect(saved.redaction.truncated).toBe(false);
    }
    expect(await storage.load((await save('text', ['pay 4111 ', '1111 1111 1111'], 'text'))!))
      .toEqual({ found: true, value: 'pay [REDACTED]', redaction: { hits: [{ ruleId: card.id, ruleName: 'Payment card', path: '$', matches: 1, replacements: 1 }], truncated: false } });

    // Overlapping rules follow the reference order rather than the catalog order.
    storage.updateConfig({ redaction: { rules: [ab, bc], logRuleIds: [bc.id, ab.id] } });
    expect(await storage.load((await save('overlap', ['"a', 'b', 'c"']))!))
      .toEqual({ found: true, value: 'a[REDACTED]', redaction: { hits: [{ ruleId: bc.id, ruleName: bc.id, path: '$', matches: 1, replacements: 1 }], truncated: false } });
    // A match that replaces text with itself is still a hit.
    storage.updateConfig({ redaction: { rules: [card, same], logRuleIds: [card.id, same.id] } });
    expect(await storage.load((await save('equal', ['"4111 1111 1111 1111"']))!))
      .toEqual({ found: true, value: '[REDACTED]', redaction: { hits: [
        { ruleId: card.id, ruleName: 'Payment card', path: '$', matches: 1, replacements: 1 },
        { ruleId: same.id, ruleName: same.id, path: '$', matches: 1, replacements: 0 }], truncated: false } });
    // One entry per rule and location: further locations are reported as truncated.
    storage.updateConfig({ redaction: { rules: [card], logRuleIds: [card.id] } });
    const capped = await evidence(await save('capped', [JSON.stringify({ items: Array.from({ length: 70 }, () => ({ text: '4111 1111 1111 1111' })) })]));
    expect(capped.redaction.truncated).toBe(true);
    expect(capped.redaction.hits).toHaveLength(64);
    expect(capped.redaction.hits.every(hit => hit.ruleId === card.id && hit.path.startsWith('$.items['))).toBe(true);
    // Names are written when the body is saved: a later catalog rename leaves stored evidence as it was and
    // an unusable name leaves only the ID.
    storage.updateConfig({ redaction: { rules: [{ ...card, name: 'Renamed card' }, { ...mail, name: 'bad\u0007name' }], logRuleIds: [mail.id, card.id] } });
    const renamed = await evidence(await save('renamed', [JSON.stringify({ text: '4111 1111 1111 1111 me@example.com' })]));
    expect(byLocation(renamed.redaction.hits)).toEqual([
      { ruleId: card.id, ruleName: 'Renamed card', path: '$.text', matches: 1, replacements: 1 },
      { ruleId: mail.id, path: '$.text', matches: 1, replacements: 1 },
    ]);
    expect(byLocation((await evidence(streamedRef)).redaction.hits)).toEqual(expected);
    storage.updateConfig({ redaction: { rules: [{ ...card, name: 'sk-live card' }], logRuleIds: [card.id] } });
    const namedName = await evidence(await save('named-name', ['"4111 1111 1111 1111"']));
    expect(namedName.redaction.hits).toEqual([{ ruleId: card.id, ruleName: 'sk-live card', path: '$', matches: 1, replacements: 1 }]);
    // A replacement budget failure drops the body instead of persisting text that a rule should have masked.
    storage.updateConfig({ redaction: { rules: [ab], logRuleIds: [ab.id] } });
    await expect(save('growth', [`"${'ab'.repeat(200_000)}"`])).rejects.toMatchObject({ status: 413, code: 'body_log_too_large' });
    expect((await files.readdir(directory, { recursive: true })).filter(name => name.includes('response-growth'))).toEqual([]);
    // Referenced rules that cannot be resolved or compiled suspend body logging rather than store unmasked text.
    const suspended = new BodyStorageManager({ redaction: { rules: [card], logRuleIds: [card.id, '99999999-9999-4999-8999-999999999999'] } }, directory);
    expect(await suspended.save('dangling', value, 'response', true)).toBeNull();
    await expect(suspended.saveStream('dangling', ['{"ok":true}'], 'response', 1024, Promise.resolve(), signal)).rejects.toThrow('body_log_redaction_rules_invalid');
    suspended.updateConfig({ redaction: { rules: [{ ...card, type: 'regex', pattern: '(' }], logRuleIds: [card.id] } });
    expect(await suspended.save('uncompilable', value, 'response')).toBeNull();
    expect((await files.readdir(directory, { recursive: true })).filter(name => name.includes('dangling') || name.includes('uncompilable'))).toEqual([]);
    suspended.updateConfig({ redaction: { rules: [card], logRuleIds: [] } });
    expect(await suspended.save('unreferenced', { text: '4111 1111 1111 1111' }, 'response')).not.toBeNull();
    expect(snapshotBodyResources().loggerBytes).toBe(before);
  });
  test('log rules apply in order over credentials too, with contained, adjacent and equal matches each counted once', async () => {
    const directory = root('body-log-overlap');
    const rule = (id: string, pattern: string): RedactionRule => ({ id, name: id, type: 'literal', pattern });
    const whole = rule('77777777-7777-4777-8777-777777777777', 'Bearer abc123 acct-42');
    const inner = rule('88888888-8888-4888-8888-888888888888', 'abc123');
    const head = rule('12121212-1212-4121-8121-212121212121', 'prefix');
    const tail = rule('34343434-3434-4343-8343-434343434343', 'suffix');
    const same = rule('55555555-5555-4555-8555-555555555555', '[REDACTED]');
    const storage = new BodyStorageManager({ revision: 12, redaction: { rules: [whole, inner, head, tail, same], logRuleIds: [whole.id, inner.id] } }, directory);
    const signal = new AbortController().signal;
    const before = snapshotBodyResources().loggerBytes;
    const stored = async (id: string, chunks: string[], format?: 'text'): Promise<{ value: JsonValue; redaction: LogRedactionEvidence }> => {
      const loaded = await storage.load((await storage.saveStream(id, chunks, 'response', 65536, Promise.resolve(), signal, format))!);
      if (!loaded.found || !loaded.redaction) throw new Error('expected redaction evidence');
      for (const hit of loaded.redaction.hits) expect(isSafeRedactionPath(hit.path)).toBe(true);
      return { value: loaded.value, redaction: loaded.redaction };
    };

    // The first rule takes the whole phrase: the contained rule finds nothing left and is no hit at all.
    const first = await stored('first', ['{\"content\":\"id Bearer abc123 acct-42 ok\"}']);
    expect(first.value).toEqual({ content: 'id [REDACTED] ok' });
    expect(first.redaction).toEqual({ truncated: false, revision: 12, hits: [
      { ruleId: whole.id, ruleName: whole.id, path: '$.content', matches: 1, replacements: 1 },
    ] });

    // The contained rule first masks only the token; the wider rule then no longer matches.
    storage.updateConfig({ redaction: { rules: [whole, inner], logRuleIds: [inner.id, whole.id] } });
    const reversed = await stored('reversed', ['{\"content\":\"id Bearer abc123 acct-42 ok\"}']);
    expect(reversed.value).toEqual({ content: 'id Bearer [REDACTED] acct-42 ok' });
    expect(reversed.redaction).toEqual({ truncated: false, revision: 12, hits: [
      { ruleId: inner.id, ruleName: inner.id, path: '$.content', matches: 1, replacements: 1 },
    ] });

    // Plain text is one scalar that may be split across chunks; without a configured revision none is recorded.
    storage.updateConfig({ revision: undefined, redaction: { rules: [whole], logRuleIds: [whole.id] } });
    const text = await stored('text', ['id Bearer abc', '123 acct-42 ok'], 'text');
    expect(text.value).toBe('id [REDACTED] ok');
    expect(text.redaction).toEqual({ truncated: false, hits: [{ ruleId: whole.id, ruleName: whole.id, path: '$', matches: 1, replacements: 1 }] });

    // Adjacent matches follow the rule order independently; they do not merge into one mask.
    storage.updateConfig({ revision: 21, redaction: { rules: [head, tail], logRuleIds: [tail.id, head.id] } });
    const adjacent = await stored('adjacent', ['{\"content\":\"prefixsuffix end\"}']);
    expect(adjacent.value).toEqual({ content: '[REDACTED][REDACTED] end' });
    expect(adjacent.redaction.truncated).toBe(false);
    expect(adjacent.redaction.revision).toBe(21);
    expect(byLocation(adjacent.redaction.hits)).toEqual([
      { ruleId: head.id, ruleName: head.id, path: '$.content', matches: 1, replacements: 1 },
      { ruleId: tail.id, ruleName: tail.id, path: '$.content', matches: 1, replacements: 1 },
    ]);

    // A rule matching exactly what an earlier rule already wrote is a hit without a second replacement.
    storage.updateConfig({ redaction: { rules: [head, same], logRuleIds: [head.id, same.id] } });
    const equal = await stored('equal', ['{\"content\":\"prefix end\"}']);
    expect(equal.value).toEqual({ content: '[REDACTED] end' });
    expect(equal.redaction).toEqual({ truncated: false, revision: 21, hits: [
      { ruleId: head.id, ruleName: head.id, path: '$.content', matches: 1, replacements: 1 },
      { ruleId: same.id, ruleName: same.id, path: '$.content', matches: 1, replacements: 0 },
    ] });
    expect(snapshotBodyResources().loggerBytes).toBe(before);
  });
  test('cancellation during commit removes the renamed body instead of returning a reference', async () => {
    const directory = root('body-stream-cancel');
    const storage = new BodyStorageManager({}, directory);
    const controller = new AbortController();
    const rename = files.rename.bind(files);
    const interception = spyOn(files, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target);
      controller.abort(new Error('fixture cancellation during rename'));
    });
    try {
      async function* chunks() { yield '{"content":"fixture"}'; }
      await expect(storage.saveStream('cancelled', chunks(), 'response', 1024, Promise.resolve(), controller.signal))
        .rejects.toThrow('fixture cancellation during rename');
      const entries = await files.readdir(directory, { recursive: true });
      expect(entries.filter(name => name.includes('response-cancelled'))).toEqual([]);
    } finally { interception.mockRestore(); }
  });

});
