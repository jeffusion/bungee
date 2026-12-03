import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HeaderStorageManager } from '../../../src/logger/header-storage';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';

describe('header storage', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('redacts reusable credentials before persistence', async () => {
    const root = makeCanonicalTempDir('bungee-header-storage');
    roots.push(root);
    const storage = new HeaderStorageManager({}, root);
    const id = await storage.save('request-1', {
      authorization: 'Bearer final-token',
      'Proxy-Authorization': 'Basic proxy-secret',
      cookie: 'session=secret',
      'Set-Cookie': 'session=secret',
      'API-Key': 'api-secret',
      'X-API-Key': 'x-api-secret',
      'X-Goog-Api-Key': 'google-api-secret',
      'x-request-id': 'public-value',
    }, 'original-request');

    if (id === null) throw new Error('header persistence unexpectedly failed');
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
    const expected = {
      authorization: '[REDACTED]',
      'Proxy-Authorization': '[REDACTED]',
      cookie: '[REDACTED]',
      'Set-Cookie': '[REDACTED]',
      'API-Key': '[REDACTED]',
      'X-API-Key': '[REDACTED]',
      'X-Goog-Api-Key': '[REDACTED]',
      'x-request-id': 'public-value',
    };
    expect(JSON.parse(readFileSync(join(root, `${id}.json`), 'utf8'))).toEqual(expected);
    expect(await storage.load(id)).toEqual(expected);
  });
});
