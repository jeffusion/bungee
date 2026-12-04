import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, promises as files, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import { HeaderStorageManager } from '../../../src/logger/header-storage';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { BodyBufferLease } from '../../../src/gateway/body-service';
import { bodyResources, snapshotBodyResources } from '../../../src/gateway/body-resources';

const oldDate = '2000-01-01';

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
    expect(await storage.load(bodyId!)).toEqual({found:true,value:bodyAtLimit});

    expect(await storage.save('over-limit', bodyOverLimit, 'response')).toBeNull();
  });
  test('distinguishes valid JSON null from missing or unsafe references',async()=>{
    const storage=new BodyStorageManager({},root('body-null'));
    const id=await storage.save('null',null,'response');expect(id).not.toBeNull();
    expect(await storage.load(id!)).toEqual({found:true,value:null});
    expect(await storage.load('missing')).toEqual({found:false});
    expect(await storage.load('../outside')).toEqual({found:false});
  });
  test('redacts objects, encoded JSON and ordinary text before nonstream body files are written', async () => {
    const directory = root('body-save-redaction');
    const storage = new BodyStorageManager({}, directory);
    const value = { password: { nested: ['secret'] }, authorization: ['secret'], ok: false, count: 0,
      child: { api_key: null, text: 'Bearer secret' } };
    for (const [index, body] of [value, JSON.stringify(value), 'Basic proxy-secret'].entries()) {
      const id = await storage.save(`redacted-${index}`, body, 'response');
      expect(id).not.toBeNull();
      const written = await files.readFile(join(directory, `${id!}.json`), 'utf8');
      expect(written).not.toContain('secret');
      expect(await storage.load(id!)).toEqual({ found: true, value: index === 2 ? 'Basic [REDACTED]' : {
        password: '[REDACTED]', authorization: '[REDACTED]', ok: false, count: 0,
        child: { api_key: '[REDACTED]', text: 'Bearer [REDACTED]' },
      } });
    }
  });
  test('redacts streaming JSON before every real part write while retaining large scalars and numeric lexemes', async () => {
    const directory = root('body-stream-redaction');
    const storage = new BodyStorageManager({}, directory);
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
      expect(await storage.load(id!)).toEqual({ found: true, value: {
        payload, password: '[REDACTED]', api_key: '[REDACTED]', access_token: '[REDACTED]',
        refresh_token: '[REDACTED]', authorization: '[REDACTED]', text: '😀 Bearer [REDACTED]',
        number: Infinity, ok: [true, false, null, 0],
      } });
      expect((await files.readdir(directory, { recursive: true })).filter(name => name.endsWith('.part'))).toEqual([]);
      expect(snapshotBodyResources().loggerBytes).toBe(before);
    } finally { interception.mockRestore(); }
  });
  test('late invalid JSON and excessive depth discard only redacted partial files', async () => {
    const directory = root('body-stream-invalid');
    const storage = new BodyStorageManager({}, directory);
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
    const storage = new BodyStorageManager({}, directory);
    const signal = new AbortController().signal;
    const before = snapshotBodyResources().loggerBytes;
    const id = await storage.saveStream('text', ['\ud83d', '\ude00 Bear', 'er sec', 'ret'], 'response',
      1024, Promise.resolve(), signal, 'text');
    expect(id).not.toBeNull();
    expect(await storage.load(id!)).toEqual({ found: true, value: '😀 Bearer [REDACTED]' });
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
    expect(await storage.load(id!)).toEqual({ found: true, value: { ...value, password: '[REDACTED]' } });
    const numbers = Array.from({ length: 20_000 }, (_, index) => index);
    const many = await storage.save('many-tokens', JSON.stringify(numbers), 'response');
    expect(many).not.toBeNull();
    expect(await storage.load(many!)).toEqual({ found: true, value: numbers });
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
