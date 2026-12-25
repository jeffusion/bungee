import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANONYMOUS_PRINCIPAL } from '@jeffusion/bungee-core/plugin';
import { PLUGIN_DURABLE_STATE_SCHEMA_SQL, PluginDurableStateStore } from '../../../../packages/core/src/plugin-durable-state';
import { createControl } from '../../server/control';
import {
  bucketRecordKey,
  deleteRule,
  listRules,
  publication,
  readKeySummary,
  readRuleUsage,
  recoverPending,
  recoverUsage,
  stateRpc,
  upsertRule,
} from '../../server/ledger';
import { createIngress, evaluateRuleCondition, evaluateRuleOutcome, validateStateSnapshot } from '../../server/policy';

const dbs: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) try { db.close(); } catch { /* ignore */ }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(path = ':memory:') {
  const db = new Database(path);
  dbs.push(db);
  db.exec(PLUGIN_DURABLE_STATE_SCHEMA_SQL);
  return { db, state: new PluginDurableStateStore(db).forNamespace('token-budget') };
}

const dataPrincipal = (keyId = 'k') => ({ domain: 'data' as const, keyId, credentialVersion: 1 });
const baseNow = Date.UTC(2026, 0, 31, 23, 59); // 2026-01-31, week 2026-01-26

function meteringResult(requestId: string, attemptId: string, input = 5, output = 7, source = 'estimated', version = 1) {
  return {
    requestId,
    attemptId,
    routeId: 'route-1',
    serviceIds: ['svc-1'],
    upstreamId: 'ep-1',
    provider: 'openai',
    inputTokens: input,
    outputTokens: output,
    inputSource: source,
    outputSource: source,
    inputAuthority: source === 'official' ? 'official' : 'local',
    outputAuthority: source === 'official' ? 'official' : 'local',
    complete: true,
    observationIncomplete: false,
    outcome: 'completed',
    finishedAtMs: baseNow,
    settlementVersion: version,
  };
}

test('multi-rule CRUD and atomic settlement across anonymous shared pool and per-key bucket', async () => {
  const { state } = setup();
  await upsertRule(state, {
    id: 'route-shared',
    name: 'Route Shared',
    enabled: true,
    match: { routes: ['route-1'] },
    subject: { scope: 'all' },
    unit: 'tokens',
    mode: 'monthly',
    limit: 100,

  });
  await upsertRule(state, {
    id: 'key-usd',
    name: 'Key USD',
    enabled: true,
    match: { services: ['svc-1'], models: ['gpt-*'] },
    subject: { scope: 'per_key' },
    unit: 'usd',
    mode: 'daily',
    limit: 0.01,

  });
  expect((await listRules(state)).map(r => r.id)).toEqual(['key-usd', 'route-shared']);

  // Authenticated request hits BOTH rules
  const target = {
    requestId: 'r1', attemptId: 'a1', principal: dataPrincipal('k1'),
    routeId: 'route-1', serviceId: 'svc-1', serviceIds: ['svc-1'], upstreamId: 'ep-1',
    url: 'https://example.test/v1/chat/completions', model: 'gpt-4o', clientModel: 'gpt-4o', now: baseNow,
  };
  const snap = createIngress().plan(target, (await publication(state)).value, null).snapshot!;
  expect((snap as any).entries).toHaveLength(2);
  await stateRpc('prepare', { snapshot: snap }, { state, ...target });
  await stateRpc('settle', { result: meteringResult('r1', 'a1', 5, 7, 'official', 1), costNanoUsd: 10_000_000 }, { state, ...target });

  const sharedUsage = await readRuleUsage(state, 'route-shared', baseNow);
  expect(sharedUsage?.buckets[0]?.cumulative).toBe(12);
  const keyUsage = await readRuleUsage(state, 'key-usd', baseNow);
  expect(keyUsage?.buckets[0]?.cumulativeNanoUsd).toBe(10_000_000);
  expect(keyUsage?.buckets[0]?.status).toBe('exhausted');

  // Key summary reflects both matched rules
  const summary = await readKeySummary(state, 'k1', baseNow);
  expect(summary.rules.map(r => r.rule.id).sort()).toEqual(['key-usd', 'route-shared']);

  // Anonymous request hits only route-shared
  const anonTarget = { ...target, requestId: 'r2', attemptId: 'a2', principal: ANONYMOUS_PRINCIPAL };
  const anonSnap = createIngress().plan(anonTarget, (await publication(state)).value, null).snapshot!;
  expect((anonSnap as any).entries.map((e: any) => e.ruleId)).toEqual(['route-shared']);
  await stateRpc('prepare', { snapshot: anonSnap }, { state, ...anonTarget });
  await stateRpc('settle', { result: meteringResult('r2', 'a2', 30, 60, 'official', 1), costNanoUsd: 0 }, { state, ...anonTarget });

  const pubState = (await publication(state)).value as any;
  expect(evaluateRuleCondition(pubState, {
    key: 'route-shared', routeId: 'route-1', serviceIds: ['svc-1'], candidateKind: 'endpoint', candidateId: 'ep-1',
    principal: ANONYMOUS_PRINCIPAL, headers: {}, body: { model: 'gpt-4o' },
    url: { pathname: '/v1/chat/completions', search: '', host: 'example.test', protocol: 'https:' }, method: 'POST', now: baseNow,
  })).toBe(false);

  const observed = { ...target, requestId: 'r-ws', attemptId: 'a-ws' };
  const snapshot = createIngress().plan(observed, (await publication(state)).value, null).snapshot;
  const result = meteringResult('r-ws', 'a-ws', 2, 3, 'official');
  const observe = (costNanoUsd: number) => stateRpc('observe', { snapshot, result, costNanoUsd }, {state, ...observed});
  const before = await state.list();
  await expect(observe(-1)).rejects.toThrow('token-budget.invalid_cost');
  expect(await state.list()).toEqual(before);
  await observe(500);
  const settled = await state.list();
  await observe(900);
  expect(await state.list()).toEqual(settled);
  expect((await readRuleUsage(state, 'key-usd', baseNow))?.buckets[0])
    .toMatchObject({ cumulativeNanoUsd: 10_000_500, unresolvedCount: 0, moneyUnresolvedCount: 0 });
  expect((await readRuleUsage(state, 'route-shared', baseNow))?.buckets[0]?.cumulative).toBe(107);

  expect(await deleteRule(state, 'key-usd')).toBe(true);
  expect((await listRules(state)).map(r => r.id)).toEqual(['route-shared']);
});

test('monthly settlement corrections and recovery preserve period and independent accounting axes', async () => {
  const { state } = setup();
  for (const rule of [
    { id: 'monthly-tokens', name: 'Monthly Tokens', enabled: true, match: { routes: ['route-1'] },
      subject: { scope: 'per_key' as const }, unit: 'tokens' as const, mode: 'monthly' as const, limit: 100 },
    { id: 'monthly-usd', name: 'Monthly USD', enabled: true, match: { routes: ['route-1'] },
      subject: { scope: 'per_key' as const }, unit: 'usd' as const, mode: 'monthly' as const, limit: 0.000001 },
  ]) await upsertRule(state, rule);

  const target = (requestId: string, attemptId: string) => ({
    requestId, attemptId, principal: dataPrincipal('k1'), routeId: 'route-1', serviceId: null,
    serviceIds: [], upstreamId: 'ep-1', url: 'https://example.test/v1/chat/completions',
    model: 'gpt-4o', clientModel: 'gpt-4o', now: baseNow,
  });
  const condition = (key: string, now: number) => ({ key, routeId: 'route-1', serviceIds: [],
    candidateKind: 'endpoint' as const, candidateId: 'ep-1', principal: dataPrincipal('k1'), headers: {},
    body: undefined, method: 'POST', now, url: { pathname: '/v1/chat/completions', search: '', host: 'example.test', protocol: 'https:' } });
  const prepare = async (requestId: string, attemptId: string) => {
    const request = target(requestId, attemptId);
    const snapshot = createIngress().plan(request, (await publication(state)).value, null).snapshot!;
    await stateRpc('prepare', { snapshot }, { state, ...request });
    return request;
  };

  const late = await prepare('r-late', 'a-late');
  const lateResult = (version: number, input: number, output: number) => ({
    ...meteringResult('r-late', 'a-late', input, output, 'official', version),
    finishedAtMs: Date.UTC(2026, version === 1 ? 1 : 2, 1),
  });
  const settleLate = (version: number, input: number, output: number, costNanoUsd: number) =>
    stateRpc('settle', { result: lateResult(version, input, output), costNanoUsd }, { state, ...late });
  await settleLate(1, 5, 7, 1_000);
  expect((await readRuleUsage(state, 'monthly-tokens', baseNow))?.buckets[0]).toMatchObject({ monthly: { '2026-01': 12 } });
  expect((await readRuleUsage(state, 'monthly-usd', baseNow))?.buckets[0]).toMatchObject({ monthlyNanoUsd: { '2026-01': 1_000 } });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-usd', baseNow)))
    .toMatchObject({ allowed: false, status: 429, error: 'token-budget.exhausted' });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-usd', Date.UTC(2026, 1, 1))))
    .toEqual({ allowed: true });
  await settleLate(2, 4, 5, 500);
  await settleLate(2, 4, 5, 500);
  expect((await readRuleUsage(state, 'monthly-tokens', baseNow))?.buckets[0]).toMatchObject({ monthly: { '2026-01': 9 } });
  expect((await readRuleUsage(state, 'monthly-usd', baseNow))?.buckets[0]).toMatchObject({ monthlyNanoUsd: { '2026-01': 500 } });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-usd', baseNow)))
    .toEqual({ allowed: true });
  await expect(stateRpc('settle', { result: lateResult(2, 4, 5), costNanoUsd: 600 }, { state, ...late }))
    .rejects.toThrow('token-budget.id_conflict');

  const unknown = await prepare('r-unk', 'a-unk');
  const unknownResult = { ...meteringResult('r-unk', 'a-unk', 5, 0, 'estimated', 1),
    outputSource: 'none', complete: false, observationIncomplete: true };
  await stateRpc('settle', { result: unknownResult, costNanoUsd: 100 }, { state, ...unknown });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-tokens', baseNow)))
    .toEqual({ allowed: true });
  expect((await readRuleUsage(state, 'monthly-tokens', baseNow))?.buckets[0]).toMatchObject({ unresolvedCount: 1, status: 'active' });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-usd', baseNow)))
    .toEqual({ allowed: true });

  const recovery = { requestId: 'r-unk', attemptId: 'a-unk', inputTokens: 7, outputTokens: 9, reason: 'Confirmed invoice' };
  await expect(recoverUsage({ ...recovery, inputTokens: -1 }, { durableState: state })).rejects.toThrow('token-budget.invalid_tokens');
  await expect(recoverUsage({ ...recovery, unexpected: true }, { durableState: state })).rejects.toThrow('token-budget.invalid_recovery');
  expect(await recoverUsage(recovery, { durableState: state })).toEqual({ recovered: true, alreadyApplied: false });
  expect(await recoverUsage(recovery, { durableState: state })).toEqual({ recovered: true, alreadyApplied: true });
  await expect(recoverUsage({ ...recovery, outputTokens: 10 }, { durableState: state })).rejects.toThrow('token-budget.recovery_conflict');
  expect((await readRuleUsage(state, 'monthly-tokens', baseNow))?.buckets[0]).toMatchObject({ monthly: { '2026-01': 25 } });
  expect(evaluateRuleOutcome(validateStateSnapshot((await publication(state)).value), condition('monthly-tokens', baseNow)))
    .toEqual({ allowed: true });
  expect((await state.list()).find(record => record.key.startsWith('recovery:'))?.value).toMatchObject({
    reason: 'Confirmed invoice', delta: 11, month: '2026-01',
  });
  await expect(stateRpc('settle', { result: meteringResult('r-unk', 'a-unk', 7, 9, 'official', 2), costNanoUsd: 100 }, { state, ...unknown }))
    .rejects.toThrow('token-budget.recovered_attempt');
});

test('SQLite reopen, cold-start pending recovery, and manual recovery without keyId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'budget-'));
  dirs.push(dir);
  const dbPath = join(dir, 'state.db');
  const { db, state } = setup(dbPath);
  await upsertRule(state, {
    id: 'anon-hard',
    name: 'Anon Hard',
    enabled: true,
    match: { routes: ['r-pub'] },
    subject: { scope: 'all' },
    unit: 'usd',
    mode: 'monthly',
    limit: 1,

  });
  const target = {
    requestId: 'req-lost', attemptId: 'att-lost', principal: ANONYMOUS_PRINCIPAL,
    routeId: 'r-pub', serviceId: null, serviceIds: [], upstreamId: 'ep-1',
    url: 'https://example.test/v1/chat/completions', model: 'gpt-4o', clientModel: 'gpt-4o', now: baseNow,
  };
  const snap = createIngress().plan(target, (await publication(state)).value, null).snapshot!;
  await stateRpc('prepare', { snapshot: snap }, { state, ...target });
  db.close();

  const reopened = new Database(dbPath);
  dbs.push(reopened);
  const recovered = new PluginDurableStateStore(reopened).forNamespace('token-budget');
  await recoverPending(recovered);

  const conditionInput = {
    key: 'anon-hard', routeId: target.routeId, serviceIds: [], candidateKind: 'endpoint' as const, candidateId: target.upstreamId,
    principal: target.principal, headers: {}, body: undefined, method: 'POST', now: Date.UTC(2026, 1, 1),
    url: { pathname: '/', search: '', host: 'example.test', protocol: 'https:' },
  };
  const unrelated = { key: 'attempt:unrelated', expectedVersion: 0,
    value: { keyId: 'k', snapshot: { keyId: 'k', month: '2026-01' }, status: 'settled' } };
  await recovered.transact([
    unrelated,
    { key: 'attempt:empty', expectedVersion: 0, value: null },
    { key: 'attempt:missing-snapshot', expectedVersion: 0, value: { status: 'settled' } },
  ]);
  const pending = validateStateSnapshot((await publication(recovered)).value);
  const usage = await readRuleUsage(recovered, 'anon-hard', baseNow);
  expect(usage?.buckets[0]).toMatchObject({status: 'active', moneyUnresolvedCount: 1});
  expect(usage?.attemptCount).toBe(1);
  expect(usage?.attempts).toMatchObject([{ attemptId: 'att-lost', status: 'unknown', costStatus: 'unknown' }]);
  expect(evaluateRuleOutcome(pending, { ...conditionInput, now: baseNow })).toEqual({ allowed: true });

  const rec = await recoverUsage({
    requestId: 'req-lost',
    attemptId: 'att-lost',
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 1.5,
    reason: 'Verified invoice',
  }, { durableState: recovered });
  expect(rec.recovered).toBe(true);
  expect(rec.alreadyApplied).toBe(false);

  const bucket = await recovered.get(bucketRecordKey('anon-hard', 'global'));
  expect((bucket?.value as any).cumulative).toBe(150);
  expect((bucket?.value as any).money.cumulativeNanoUsd).toBe(1_500_000_000);

  expect((await recovered.get(unrelated.key))?.value).toEqual(unrelated.value);
  expect((await readRuleUsage(recovered, 'anon-hard', baseNow))?.attempts).toMatchObject([{status: 'settled', costStatus: 'known'}]);
  const repaired = validateStateSnapshot((await publication(recovered)).value);
  expect(evaluateRuleOutcome(repaired, { ...conditionInput, now: baseNow })).toMatchObject({ allowed: false, status: 429 });
  expect(evaluateRuleCondition(repaired, conditionInput)).toBe(true);
});

test('candidate control prepares conservative admission without mutating durable state before activation', async () => {
  const { state } = setup();
  await upsertRule(state, {
    id: 'hard-rule',
    name: 'Hard Rule',
    enabled: true,
    match: {},
    subject: { scope: 'all' },
    unit: 'tokens',
    mode: 'monthly',
    limit: 10,

  });
  const target = {
    requestId: 'r-cand', attemptId: 'a-cand', principal: ANONYMOUS_PRINCIPAL,
    routeId: 'r1', serviceId: null, serviceIds: [], upstreamId: 'e1',
    url: 'https://example.test', model: 'm', clientModel: 'm', now: baseNow,
  };
  const snap = createIngress().plan(target, (await publication(state)).value, null).snapshot!;
  await stateRpc('prepare', { snapshot: snap }, { state, ...target });
  const before = await state.list();
  let activate!: () => void | Promise<void>;
  const control = createControl({
    signal: new AbortController().signal,
    durableState: state,
    afterActivation: effect => { activate = effect; },
    publishPolicy: async () => {},
  } as any);
  try {
    await control.start();
    expect(await state.list()).toEqual(before);
    const candidateSnapshot = validateStateSnapshot(control.policy!().value);
    expect(candidateSnapshot.buckets.find(bucket => bucket.ruleId === 'hard-rule')?.hasUnknownTokens).toBe(true);
    expect(evaluateRuleOutcome(candidateSnapshot, {
      key: 'hard-rule', routeId: target.routeId, serviceIds: [], candidateKind: 'endpoint', candidateId: target.upstreamId,
      principal: target.principal, headers: {}, body: undefined, method: 'POST', now: target.now,
      url: { pathname: '/', search: '', host: 'example.test', protocol: 'https:' },
    })).toEqual({ allowed: true });
    await activate();
    expect(await state.list()).not.toEqual(before);
    expect((await readRuleUsage(state, 'hard-rule', baseNow))?.attempts[0]?.status).toBe('unknown');
  } finally {
    await control.dispose();
  }
});
