import { expect, test } from 'bun:test';
import { serializeErrorChain } from '../../../src/master-runtime/error-chain';
import { MasterRuntimeError } from '../../../src/master-runtime/runtime-contracts';

test('startup recovery diagnostics retain the underlying failure without serializing process evidence', () => {
  const failure = new MasterRuntimeError('startup_incomplete', 'recovery outcome does not permit startup (worker_exit_unconfirmed)', {
    code: 'worker_exit_unconfirmed', error: new TypeError('old generation exit proof is unavailable'),
    serving: [{ secret: 'private-worker-evidence' }],
  });
  const serialized = serializeErrorChain(failure);
  expect(serialized).toMatchObject({ code: 'startup_incomplete',
    cause: { name: 'TypeError', message: 'old generation exit proof is unavailable' } });
  expect(JSON.stringify(serialized)).not.toContain('private-worker-evidence');
});

test('redacts quoted, key-value, query, and Bearer credentials through the bounded error chain', () => {
  const message = [
    '{"access_token":"oauth-secret","refresh_token":"refresh-secret","accessToken":"oauth-secret"}',
    "{'refreshToken':'refresh-secret','authorization':'Bearer oauth-secret','api_key':'oauth-secret'}",
    'apiKey=oauth-secret password=pw-secret cookie=session=oauth-secret set-cookie=session=refresh-secret',
    '?access_token=oauth-secret&refresh_token=refresh-secret authorization=Bearer oauth-secret',
  ].join(' ');
  const leaf = new Error('refresh_token=refresh-secret password=pw-secret');
  const nested = new Error(message, { cause: leaf });
  const aggregate = new AggregateError([
    new Error('accessToken=oauth-secret'),
    new Error('refreshToken=refresh-secret'),
    new Error('password=pw-secret'),
  ], 'authorization: Bearer oauth-secret', { cause: nested });
  const failure = new Error(message, { cause: aggregate });
  const serialized = serializeErrorChain(failure);
  const output = JSON.stringify(serialized);

  expect(serialized.message).toContain('[REDACTED]');
  expect(serialized.stack).toContain('[REDACTED]');
  expect(serialized.cause?.cause?.cause).toMatchObject({ message: 'refresh_token=[REDACTED] password=[REDACTED]' });
  expect(serialized.cause?.errors?.[0].message).toContain('[REDACTED]');
  for (const secret of ['oauth-secret', 'refresh-secret', 'pw-secret']) {
    expect(output).not.toContain(secret);
  }
});

test('does not redact ordinary diagnostic key-value text', () => {
  const message = 'token budget=128; key=value; aggregate count=2';
  expect(serializeErrorChain(new Error(message)).message).toBe(message);
});

test('redacts daemon shutdown secrets from lifecycle diagnostics', () => {
  const serialized = serializeErrorChain(new Error('shutdown_secret=daemon-secret secret=another-secret'));
  expect(serialized.message).toBe('shutdown_secret=[REDACTED] secret=[REDACTED]');
});

test('redacts bng_data_ keys, x-goog-api-key, and proxy-authorization across the full error chain', () => {
  const dataKey = `bng_data_${'K'.repeat(43)}`;
  const googleKey = 'AIzaSyFixtureSecretValue987654321';
  const proxySecret = 'proxy-fixture-secret';
  const named = new Error(`query ?key=${dataKey} custom x-client-access: ${dataKey}`);
  named.name = `HookError:${dataKey}`;
  const cause = new Error(`x-goog-api-key: ${googleKey} proxy-authorization: ${proxySecret}`);
  const agg = new AggregateError([
    new Error(`x-goog-api-key: ${dataKey}`),
    new Error(`{"x-goog-api-key":"${googleKey}","proxy-authorization":"${proxySecret}"}`),
    new Error(`?key=${dataKey}&keep=1`),
  ], `outer x-goog-api-key=${googleKey} key=${dataKey}`, { cause });
  const root = new Error(`x-custom-header: ${dataKey}`, { cause: new Error(named.message, { cause: agg }) });
  root.name = named.name;
  root.stack = `Error: x-goog-api-key: ${googleKey}\n    at handler (?key=${dataKey}:1:1)`;

  const serialized = serializeErrorChain(root);
  const output = JSON.stringify(serialized);

  expect(serialized.name).toBe('HookError:[REDACTED]');
  expect(serialized.message).toBe('x-custom-header: [REDACTED]');
  expect(serialized.stack).toContain('x-goog-api-key: [REDACTED]');
  expect(serialized.stack).toContain('?key=[REDACTED]:1:1');
  expect(serialized.cause?.message).toBe('query ?key=[REDACTED] custom x-client-access: [REDACTED]');
  expect(serialized.cause?.cause?.cause?.message).toBe('x-goog-api-key: [REDACTED] proxy-authorization: [REDACTED]');
  expect(serialized.cause?.cause?.errors?.[0]?.message).toBe('x-goog-api-key: [REDACTED]');
  expect(serialized.cause?.cause?.errors?.[1]?.message).toBe('{"x-goog-api-key":"[REDACTED]","proxy-authorization":"[REDACTED]"}');
  expect(serialized.cause?.cause?.errors?.[2]?.message).toBe('?key=[REDACTED]&keep=1');
  for (const secret of [dataKey, googleKey, proxySecret]) {
    expect(output).not.toContain(secret);
  }
});


test('unprintable values and throwing accessors cannot break error diagnostics', () => {
  const fallback = {name: 'Error', message: '[unserializable]'};
  const unprintable = Object.create(null);
  expect(serializeErrorChain(unprintable)).toEqual(fallback);
  expect(serializeErrorChain({toString() { throw new TypeError('fixture'); }})).toEqual(fallback);
  expect(serializeErrorChain(new Error('outer', {cause: unprintable}))).toMatchObject({message: 'outer', cause: fallback});
  const error = Object.defineProperty(new Error('outer'), 'cause', {get() { throw new TypeError('fixture'); }});
  expect(serializeErrorChain(error)).toMatchObject({name: 'Error', message: 'outer'});
  expect(serializeErrorChain(error).cause).toBeUndefined();
});
