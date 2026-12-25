import { describe, expect, test } from 'bun:test';
import { ANONYMOUS_PRINCIPAL, type TokenMeteringResult, type TokenMeteringService, type TokenMeteringSubscription, type TokenPricingService } from '@jeffusion/bungee-core/plugin';
import type { BudgetAttemptSnapshot } from '../../contract';
import { createBudgetConsumer } from '../../server/index';

function fakeMetering(supported = true) {
  let subscriber: TokenMeteringSubscription | undefined;
  const service: TokenMeteringService & { drainRequest(requestId: string): Promise<void> } = {
    prepareRequest: () => true,
    prepareAttempt: () => (supported ? { supported: true, provider: 'openai', model: 'gpt-4o', pricingProvider: 'https://api.openai.com/v1/chat/completions' } : { supported: false }),
    subscribe: sub => { subscriber = sub; return () => { subscriber = undefined; }; },
    drainRequest: async () => {},
  };
  return { service, emit: (result: TokenMeteringResult) => subscriber?.onResult(result) };
}

function makeSnapshot(entries: BudgetAttemptSnapshot['entries']): BudgetAttemptSnapshot {
  return {
    requestId: 'req-1',
    attemptId: 'att-1',
    principal: ANONYMOUS_PRINCIPAL,
    routeId: 'r1',
    serviceIds: ['s1'],
    upstreamId: 'e1',
    model: 'gpt-4o',
    clientModel: 'gpt-4o',
    month: '2026-02',
    day: '2026-02-01',
    week: '2026-01-26',
    version: 1,
    entries,
  };
}

const target = {
  requestId: 'req-1',
  attemptId: 'att-1',
  principal: ANONYMOUS_PRINCIPAL,
  routeId: 'r1',
  serviceId: 's1',
  serviceIds: ['s1'],
  upstreamId: 'e1',
  url: 'https://api.openai.com/v1/chat/completions',
  model: 'gpt-4o',
  clientModel: 'gpt-4o',
  now: Date.UTC(2026, 1, 1),
};

describe('createBudgetConsumer', () => {
  test('prepares and settles matched anonymous rules with pricing', async () => {
    const calls: Array<{ method: string; payload: unknown }> = [];
    let settledCount = 0;
    const metering = fakeMetering(true);
    const pricing: TokenPricingService = {
      canPrice: async () => true,
      price: async () => ({ costUsd: 0.002, costNanoUsd: 2_000_000 }),
    };
    const consumer = createBudgetConsumer(metering.service, pricing, () => { settledCount++; });
    const snapshot = makeSnapshot([{ ruleId: 'pool', bucketKey: 'global', unit: 'usd', mode: 'daily', limit: 10 }]);
    const prepared = await consumer.prepareAdmissionAttempt({
      target, snapshot, body: { model: 'gpt-4o' },
      callBudget: async (method, payload) => { calls.push({ method, payload }); return null; },
    });
    expect(prepared.denial).toBeUndefined();
    expect(calls.map(c => c.method)).toEqual(['prepare']);
    await metering.emit({
      requestId: 'req-1', attemptId: 'att-1', routeId: 'r1', serviceIds: ['s1'], upstreamId: 'e1',
      provider: 'openai', model: 'gpt-4o', inputTokens: 10, outputTokens: 20,
      inputSource: 'official', outputSource: 'official', inputAuthority: 'official', outputAuthority: 'official',
      complete: true, observationIncomplete: false, outcome: 'completed', finishedAtMs: Date.now(), settlementVersion: 1,
    });
    await prepared.onResult?.({ sent: true, outcome: 'completed' });
    expect(calls.map(c => c.method)).toEqual(['prepare', 'settle']);
    expect((calls[1]!.payload as { costNanoUsd: number }).costNanoUsd).toBe(2_000_000);
    expect(settledCount).toBe(1);
  });

  test('observed responses send one atomic command with the matching snapshot', async () => {
    const snapshot = makeSnapshot([{ ruleId: 'pool', bucketKey: 'global', unit: 'tokens', mode: 'daily', limit: 100 }]);
    const consumer = createBudgetConsumer(fakeMetering(false).service);
    const calls: string[] = [];
    const observedMetering: TokenMeteringResult = {
      ...target, provider: 'openai', inputTokens: 2, outputTokens: 3, inputSource: 'official', outputSource: 'official',
      inputAuthority: 'official', outputAuthority: 'official', complete: true, observationIncomplete: false,
      outcome: 'completed', finishedAtMs: target.now, settlementVersion: 1,
    };
    const prepared = await consumer.prepareAdmissionAttempt({
      target, snapshot, body: undefined, observedMetering,
      callBudget: async (method, payload) => {
        calls.push(method);
        expect(payload).toEqual({ snapshot, result: observedMetering, costNanoUsd: null });
      },
    });
    await prepared.onResult?.({ sent: true, outcome: 'completed' });
    expect(calls).toEqual(['observe']);
  });

  test('unpriced usage is settled as unknown while unsupported protocols are not counted', async () => {
    const metering = fakeMetering();
    const calls: Array<{ method: string; payload: unknown }> = [];
    const snapshot = makeSnapshot([{ ruleId: 'pool', bucketKey: 'global', unit: 'usd', mode: 'daily', limit: 10 }]);
    const input = { target, snapshot, body: { model: 'gpt-4o' }, callBudget: async (method: string, payload: unknown) => { calls.push({ method, payload }); } };
    const prepared = await createBudgetConsumer(metering.service, {
      canPrice: async () => false, price: async () => ({ costUsd: null, costNanoUsd: null }),
    }).prepareAdmissionAttempt(input);
    expect(prepared.denial).toBeUndefined();
    await metering.emit({
      requestId: 'req-1', attemptId: 'att-1', routeId: 'r1', upstreamId: 'e1',
      provider: 'openai', inputTokens: 10, outputTokens: 20,
      inputSource: 'official', outputSource: 'official', inputAuthority: 'official', outputAuthority: 'official',
      complete: true, observationIncomplete: false, outcome: 'completed', finishedAtMs: target.now, settlementVersion: 1,
    });
    expect(calls.map(call => call.method)).toEqual(['prepare', 'settle']);
    expect(calls[1]?.payload).toMatchObject({ costNanoUsd: null });
    expect(await createBudgetConsumer(fakeMetering(false).service).prepareAdmissionAttempt(input)).toEqual({});
    expect(calls).toHaveLength(2);
  });
});
