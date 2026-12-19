import { describe, expect, test } from 'bun:test';
import type { TokenMeteringResult } from '@jeffusion/bungee-core/plugin';
import { aggregate, endpointIdentity, rangeDuration, sampleFromResult, validateSample } from '../../../server/metrics';

const result = {
  requestId: 'request', attemptId: 'attempt', routeId: 'route', upstreamId: 'endpoint', provider: 'openai',
  inputSource: 'none', outputSource: 'official', inputAuthority: 'none', outputAuthority: 'official',
  outputTokens: 100, complete: false, observationIncomplete: false, outcome: 'completed',
  generationOutput: { tokens: 100, source: 'official' },
  finishedAtMs: 10_000, generationDurationMs: 2000, settlementVersion: 1,
} satisfies TokenMeteringResult;

describe('TPS sample eligibility', () => {
  test('counts known output even when input usage is unknown', () => {
    expect(sampleFromResult(result)).toMatchObject({ outputTokens: 100, generationDurationMs: 2000 });
    expect(sampleFromResult({ ...result, routeId: 'other' })?.routeId).toBe('other');
    expect(sampleFromResult({ ...result, generationOutput: { tokens: 100, source: 'estimated' } })?.outputSource).toBe('estimated');
    expect(sampleFromResult({ ...result, generationOutput: { tokens: 0, source: 'official' } })?.outputTokens).toBe(0);
  });
  test('accepts host-qualified successful timing independently of accounting outcome', () => {
    expect(sampleFromResult({ ...result, outcome: 'failed' })?.outputTokens).toBe(100);
    expect(sampleFromResult({ ...result, outcome: 'failed', generationDurationMs: undefined })).toBeNull();
  });
  test('preserves metered model identity and keeps unknown models eligible for other dimensions', () => {
    expect(sampleFromResult({ ...result, model: 'upstream-model' })?.model).toBe('upstream-model');
    for (const model of [undefined, '', ' ']) expect(sampleFromResult({ ...result, model })).toMatchObject({ model: null, outputTokens: 100 });
  });
  test.each([
    { routeId: '' }, { routeId: ' ' }, { outcome: 'failed', generationDurationMs: undefined }, { outcome: 'aborted', generationDurationMs: undefined },
    { generationOutput: undefined }, { generationOutput: { tokens: 1, source: 'partial' } }, { generationOutput: { tokens: 1, source: 'none' } },
    { generationOutput: { tokens: NaN, source: 'official' } }, { generationOutput: { tokens: -1, source: 'official' } },
    { generationOutput: { tokens: 1.5, source: 'official' } }, { generationOutput: { tokens: Number.MAX_SAFE_INTEGER + 1, source: 'official' } },
    { generationDurationMs: undefined }, { generationDurationMs: 0 }, { generationDurationMs: -1 },
    { generationDurationMs: Infinity }, { generationDurationMs: NaN },
  ])('excludes unusable observation %j', patch => {
    expect(sampleFromResult({ ...result, ...patch } as TokenMeteringResult)).toBeNull();
  });
  test('hashes URL identities and preserves configured IDs', () => {
    expect(endpointIdentity('https://user:secret@example.test/v1')).toBe('endpoint-5faca2ba8e7b52bc');
    expect(endpointIdentity('https://user:secret@example.test/v1')).not.toContain('secret');
    expect(endpointIdentity('provider:primary')).toBe('provider:primary');
  });
  test('uses only the observed host and never infers it from endpoint identity or request URLs', () => {
    expect(sampleFromResult({ ...result, upstreamId: 'https://user:secret@configured.test/path' })?.upstreamHost).toBeNull();
    expect(sampleFromResult({ ...result, upstreamHost: 'actual.test:8443' })?.upstreamHost).toBe('actual.test:8443');
  });
  test.each(['api.test', 'api.test:8443', 'api.test:80', 'api.test:443', '[2001:db8::1]', '[2001:db8::1]:8443', 'localhost'])('preserves URL.host %s', upstreamHost => {
    expect(sampleFromResult({ ...result, upstreamHost })?.upstreamHost).toBe(upstreamHost);
  });
  test.each(['', 'https://api.test', '//api.test', 'user:secret@api.test', 'api.test/path', 'api.test?key=secret',
    'api.test#fragment', 'api.test\\path', 'api.test secret', 'api.test\n', 'api.test\u0000', 'api.test:65536', 'api.test:', '[bad]'])('rejects unsafe observed host without exposing input %j', upstreamHost => {
    expect(() => sampleFromResult({ ...result, upstreamHost })).toThrow('invalid llm-tps upstream host');
  });
  test('uses independently complete generation output when accounting usage is incomplete', () => {
    expect(sampleFromResult({ ...result, outputTokens: undefined, outputSource: 'none', observationIncomplete: true,
      generationOutput: { tokens: 12, source: 'estimated' } })).toMatchObject({ outputTokens: 12, outputSource: 'estimated' });
  });
  test('rejects unsafe storage inputs and rate overflow', () => {
    const sample = sampleFromResult(result)!;
    for (const patch of [{ attemptId: '' }, { endpointId: 'https://secret@test/' }, { outputTokens: -1 },
      { finishedAtMs: Infinity }, { generationDurationMs: Number.MIN_VALUE }, { outputSource: 'none' }, { model: undefined }, { model: '' }]) {
      expect(() => validateSample({ ...sample, ...patch } as typeof sample)).toThrow();
    }
  });
});

describe('TPS aggregates', () => {
  test('calculates weighted rate and empty result', () => {
    expect(aggregate({ outputTokens: 300, generationDurationMs: 5000, sampleCount: 2, estimatedSampleCount: 1 }).tps).toBe(60);
    expect(aggregate({ outputTokens: 0, generationDurationMs: 0, sampleCount: 0, estimatedSampleCount: 0 }).tps).toBeNull();
    expect(aggregate({ outputTokens: 0, generationDurationMs: 10, sampleCount: 1, estimatedSampleCount: 0 }).tps).toBe(0);
  });
  test.each([
    { outputTokens: Number.MAX_SAFE_INTEGER + 1 }, { outputTokens: -1 }, { sampleCount: 1.5 },
    { estimatedSampleCount: 2 }, { generationDurationMs: Infinity }, { generationDurationMs: 0 },
    { generationDurationMs: Number.MIN_VALUE }, { outputTokens: '100' },
  ])('rejects malformed totals %j', patch => {
    expect(() => aggregate({ outputTokens: 100, generationDurationMs: 1000, sampleCount: 1, estimatedSampleCount: 0, ...patch })).toThrow();
  });
  test('accepts only specified ranges', () => {
    expect(rangeDuration('1h')).toBe(3600000);
    expect(rangeDuration('12h')).toBe(43200000);
    expect(rangeDuration('24h')).toBe(86400000);
    expect(() => rangeDuration('2h' as '1h')).toThrow();
  });
});
