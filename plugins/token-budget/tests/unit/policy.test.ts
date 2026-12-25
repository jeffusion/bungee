import { describe, expect, test } from 'bun:test';
import { ANONYMOUS_PRINCIPAL } from '@jeffusion/bungee-core/plugin';
import type { BudgetRule, BudgetStateSnapshot } from '../../contract';
import {
  bucketStatus,
  conditionBodyDemand,
  createIngress,
  evaluateRuleCondition,
  extractRequestModel,
  matchesModel,
  evaluateRuleOutcome,
  usdToNanoUsd,
  utcDay,
  utcMonth,
  utcWeek,
  validateRule,
} from '../../server/policy';

const dataPrincipal = (keyId = 'key-a') => ({ domain: 'data', keyId, credentialVersion: 1 });
const baseTime = Date.UTC(2026, 1, 1, 12, 0, 0); // Sunday 2026-02-01

function makeRule(overrides: Partial<BudgetRule> = {}): BudgetRule {
  return {
    id: 'free-pool',
    name: 'Free Pool',
    enabled: true,
    match: {},
    subject: { scope: 'all' },
    unit: 'tokens',
    mode: 'daily',
    limit: 1000,

    ...overrides,
  };
}

function makeSnapshot(rules: BudgetRule[], buckets: BudgetStateSnapshot['buckets'] = []): BudgetStateSnapshot {
  return { version: 1, rules, buckets };
}

describe('token-budget policy validation and helpers', () => {
  test('validates rule fields and USD nano scaling', () => {
    const rule = validateRule({
      id: 'openai-daily',
      name: 'OpenAI Daily',
      enabled: true,
      match: { routes: ['r1'], services: ['s1'], endpoints: ['e1'], models: ['gpt-4*'] },
      subject: { scope: 'keys', keyIds: ['k1'], isolation: 'per_key' },
      unit: 'usd',
      mode: 'daily',
      limit: 1.25,

    });
    expect(rule.limit).toBe(1.25);
    expect(() => validateRule({ ...rule, action: 'reject' })).toThrow('invalid_rule_field');
    expect(usdToNanoUsd(1.25)).toBe(1_250_000_000);
    expect(() => validateRule({ ...rule, id: 'bad id!' })).toThrow('invalid_rule_id');
    expect(() => validateRule({ ...rule, unit: 'tokens', limit: 1.5 })).toThrow('invalid_limit');
    expect(() => validateRule({ ...rule, subject: { scope: 'keys', keyIds: [], isolation: 'shared' } })).toThrow('invalid_subject_keys');
  });

  test('computes UTC day, week (Monday start), and month', () => {
    expect(utcDay(baseTime)).toBe('2026-02-01');
    expect(utcMonth(baseTime)).toBe('2026-02');
    expect(utcWeek(baseTime)).toBe('2026-01-26');
  });

  test('matches models with case-sensitive wildcards and extracts Gemini URL models', () => {
    expect(matchesModel('claude-*', 'claude-3-7-sonnet')).toBe(true);
    expect(matchesModel('claude-*', 'Claude-3-7-sonnet')).toBe(false);
    expect(extractRequestModel('https://example.test/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', null)).toBe('gemini-2.5-pro');
    expect(extractRequestModel('https://example.test/v1/chat/completions', { model: 'gpt-4o' })).toBe('gpt-4o');
  });
});

describe('token-budget routing conditions', () => {
  const inputBase = {
    routeId: 'r1',
    entryRouteId: 'r1',
    serviceIds: ['s1'],
    candidateKind: 'endpoint' as const,
    candidateId: 'e1',
    principal: ANONYMOUS_PRINCIPAL,
    headers: {},
    body: { model: 'gpt-4o' },
    url: { pathname: '/v1/chat/completions', search: '', host: 'example.test', protocol: 'https:' },
    method: 'POST',
    now: baseTime,
  };

  test('evaluateRuleCondition handles active, exhausted, unknown, disabled, missing, and non-matching subjects', () => {
    const rule = makeRule({ id: 'pool-a', subject: { scope: 'per_key' }, match: { models: ['gpt-*'] } });
    const exhaustedState = makeSnapshot([rule], [{
      ruleId: 'pool-a',
      bucketKey: 'key-a',
      cumulative: 1000,
      monthly: { '2026-02': 1000 },
      daily: { '2026-02-01': 1000 },
      weekly: { '2026-01-26': 1000 },
      hasUnknownTokens: false,
      hasUnknownMoney: false,
      cumulativeNanoUsd: 0,
      monthlyNanoUsd: {},
      dailyNanoUsd: {},
      weeklyNanoUsd: {},
    }]);
    expect(evaluateRuleCondition(exhaustedState, { ...inputBase, key: 'pool-a', principal: dataPrincipal('key-a') })).toBe(false);
    expect(evaluateRuleCondition(exhaustedState, { ...inputBase, key: 'pool-a', principal: dataPrincipal('key-b') })).toBe(true);
    // Anonymous caller does not match per_key subject
    expect(evaluateRuleCondition(exhaustedState, { ...inputBase, key: 'pool-a', principal: ANONYMOUS_PRINCIPAL })).toBe(true);
    // Different model does not match model filter
    expect(evaluateRuleCondition(exhaustedState, { ...inputBase, key: 'pool-a', principal: dataPrincipal('key-a'), body: { model: 'claude-3' } })).toBe(true);
    // Missing rules fail closed; disabled rules no longer restrict traffic.
    expect(evaluateRuleCondition(exhaustedState, { ...inputBase, key: 'missing' })).toBe(false);
    expect(evaluateRuleCondition(makeSnapshot([{ ...rule, enabled: false }]), { ...inputBase, key: 'pool-a' })).toBe(true);
    expect(evaluateRuleCondition(null, { ...inputBase, key: 'pool-a' })).toBe(false);
  });

  test('the referenced bucket reports status independently of candidate scope', () => {
    const rule = makeRule({ match: { services: ['counted-service'] }, mode: 'cumulative' });
    const input = { ...inputBase, key: rule.id };
    const bucket = {
      ruleId: rule.id, bucketKey: 'global', cumulative: 1000, monthly: {}, daily: {}, weekly: {},
      hasUnknownTokens: false, hasUnknownMoney: false, cumulativeNanoUsd: 0, monthlyNanoUsd: {}, dailyNanoUsd: {}, weeklyNanoUsd: {},
    };
    expect(evaluateRuleOutcome(makeSnapshot([rule]), input)).toEqual({ allowed: true });
    expect(evaluateRuleOutcome(makeSnapshot([rule], [bucket]), input)).toEqual({ allowed: false, status: 429, error: 'token-budget.exhausted' });
    const recoveredUnknown = { ...bucket, cumulative: 500, hasUnknownTokens: true };
    expect(evaluateRuleOutcome(makeSnapshot([rule], [recoveredUnknown]), input)).toEqual({ allowed: true });
    expect(bucketStatus(rule, recoveredUnknown, baseTime).status).toBe('active');
    expect(evaluateRuleOutcome(makeSnapshot([rule], [{ ...bucket, hasUnknownTokens: true }]), input))
      .toEqual({ allowed: false, status: 429, error: 'token-budget.exhausted' });
    expect(evaluateRuleOutcome(makeSnapshot([rule]), { ...input, key: 'missing' })).toEqual({ allowed: false, status: 503, error: 'token-budget.rule_missing' });
    expect(evaluateRuleOutcome(makeSnapshot([rule]), input, true)).toEqual({ allowed: false, status: 503, error: 'token-budget.unavailable' });
  });

  test('unknown usage does not block routing across token and USD scopes while preserving reports and invalid-ledger fail-closed', () => {
    const rule = makeRule({ unit: 'usd', mode: 'cumulative', limit: 150 });
    const input = { ...inputBase, key: rule.id, principal: dataPrincipal() };
    const bucket = {
      ruleId: rule.id, bucketKey: 'global', cumulative: 0, monthly: {}, daily: {}, weekly: {},
      hasUnknownTokens: true, hasUnknownMoney: true, cumulativeNanoUsd: 8_908_176_100,
      monthlyNanoUsd: {}, dailyNanoUsd: {}, weeklyNanoUsd: {},
    };
    expect(bucketStatus(rule, bucket, baseTime).status).toBe('active');
    expect(evaluateRuleCondition(makeSnapshot([rule], [bucket]), input)).toBe(true);
    const shared = makeRule({ ...rule, subject: { scope: 'keys', keyIds: ['key-a'], isolation: 'shared' } });
    expect(evaluateRuleCondition(makeSnapshot([shared], [bucket]), input)).toBe(true);
    const isolated = makeRule({ ...rule, subject: { scope: 'per_key' } });
    expect(evaluateRuleOutcome(makeSnapshot([isolated], [{ ...bucket, bucketKey: 'key-a' }]), input)).toEqual({ allowed: true });
    const isolatedExhausted = makeSnapshot([isolated], [{ ...bucket, bucketKey: 'key-a', cumulativeNanoUsd: 150_000_000_000 }]);
    expect(evaluateRuleOutcome(isolatedExhausted, input)).toMatchObject({ allowed: false, status: 429, error: 'token-budget.exhausted' });
    const tokenRule = makeRule({ mode: 'cumulative', limit: 100 });
    expect(evaluateRuleOutcome(makeSnapshot([tokenRule], [{ ...bucket, hasUnknownMoney: false, hasUnknownTokens: true }]),
      { ...input, key: tokenRule.id })).toEqual({ allowed: true });
    expect(bucketStatus(rule, { ...bucket, cumulativeNanoUsd: -1 }, baseTime)).toMatchObject({ status: 'unknown', usedScaled: 0 });
    expect(evaluateRuleOutcome(makeSnapshot([rule], [{ ...bucket, cumulativeNanoUsd: -1 }]), input)).toMatchObject({ allowed: false, status: 503 });
    const exhausted = makeSnapshot([rule], [{ ...bucket, cumulativeNanoUsd: 150_000_000_000 }]);
    expect(evaluateRuleOutcome(exhausted, input)).toMatchObject({ allowed: false, status: 429, error: 'token-budget.exhausted' });
    const models = { ...input, method: 'GET', body: undefined, url: { ...input.url, pathname: '/ds/oai/v1/models' } };
    expect(evaluateRuleCondition(exhausted, models)).toBe(true);
    expect(evaluateRuleCondition(exhausted, { ...models, method: 'POST' })).toBe(false);
    expect(evaluateRuleCondition(exhausted, { ...models, url: { ...models.url, pathname: '/v1/responses' } })).toBe(false);
    expect(evaluateRuleCondition(exhausted, { ...models, headers: {upgrade: 'websocket'} })).toBe(false);
  });

  test('conditionBodyDemand only demands json-read when active model-scoped rule or referenced condition applies', () => {
    const noModel = makeRule({ id: 'no-model', match: { routes: ['r1'] } });
    const withModel = makeRule({ id: 'with-model', match: { routes: ['r2'], models: ['gpt-*'] } });
    const condOnlyModel = makeRule({ id: 'cond-model', match: { models: ['claude-*'] } });
    const state = makeSnapshot([noModel, withModel, condOnlyModel]);
    expect(conditionBodyDemand(state, { routeId: 'r1', serviceIds: [], principal: ANONYMOUS_PRINCIPAL, conditions: [] })).toBe('none');
    expect(conditionBodyDemand(state, { routeId: 'r2', serviceIds: [], principal: ANONYMOUS_PRINCIPAL, conditions: [], boundKeys: ['with-model'] })).toBe('json-read');
    expect(conditionBodyDemand(state, {
      routeId: 'r1', serviceIds: [], principal: ANONYMOUS_PRINCIPAL,
      conditions: ["{{ pluginCondition('token-budget', 'cond-model') }}"],
    })).toBe('json-read');
  });
});

describe('token-budget ingress plan and beforeAttempt', () => {
  test('meters matching models without applying a condition and recomputes on failover', () => {
    const scopedRule = makeRule({
      id: 'hard-gpt',
      match: { routes: ['r1'], models: ['gpt-4*'], endpoints: ['e1'] },

      unit: 'tokens',
      limit: 500,
    });
    const sharedRule = makeRule({
      id: 'soft-all',
      match: { routes: ['r1'] },

      unit: 'tokens',
      limit: 5000,
    });
    const state = makeSnapshot([scopedRule, sharedRule], [{
      ruleId: 'hard-gpt', bucketKey: 'global', cumulative: 500, monthly: { '2026-02': 500 },
      daily: { '2026-02-01': 500 }, weekly: { '2026-01-26': 500 },
      hasUnknownTokens: false, hasUnknownMoney: false, cumulativeNanoUsd: 0, monthlyNanoUsd: {}, dailyNanoUsd: {}, weeklyNanoUsd: {},
    }]);
    const ingress = createIngress();
    const target = {
      requestId: 'req-1', attemptId: 'att-1', principal: ANONYMOUS_PRINCIPAL,
      routeId: 'r1', serviceId: null, serviceIds: [], upstreamId: 'e1',
      url: 'https://example.test/v1/chat/completions', model: 'upstream-alias', clientModel: 'gpt-4o', now: baseTime,
    };
    const counted = ingress.plan(target, state as any, null);
    expect(counted.denial).toBeUndefined();
    expect((counted.snapshot as any).entries.map((entry: any) => entry.ruleId)).toEqual(['hard-gpt', 'soft-all']);

    const okTarget = { ...target, upstreamId: 'e2', model: 'other', clientModel: 'other' };
    const planned = ingress.plan(okTarget, state as any, null);
    expect(planned.denial).toBeUndefined();
    expect((planned.snapshot as any).entries.map((entry: any) => entry.ruleId)).toEqual(['soft-all']);

    const failover = ingress.beforeAttempt!({ ...target, attemptId: 'att-2' }, planned.snapshot!, state as any);
    expect(failover).toMatchObject({ snapshot: { entries: [{ ruleId: 'hard-gpt' }, { ruleId: 'soft-all' }] } });
  });
});
