import { createHash } from 'node:crypto';
import type {
  DurableMutation,
  DurableRecord,
  PluginDurableState,
  PluginStateRpcContext,
  TokenMeteringResult,
} from '@jeffusion/bungee-core/plugin';
import type {
  BudgetAttemptSnapshot,
  BudgetBucketLedger,
  BudgetBucketSnapshot,
  BudgetRule,
  BudgetStateSnapshot,
} from '../contract';
import {
  bucketStatus,
  ruleMayMatchKey,
  usdToNanoUsd,
  utcWeek,
  validateRule,
  validateRuleId,
} from './policy';

type Totals = Record<string, number>;

interface AttemptRecord {
  requestId: string;
  attemptId: string;
  snapshot: BudgetAttemptSnapshot;
  status: 'pending' | 'settled' | 'cancelled' | 'unknown';
  input: number;
  output: number;
  inputSource: string;
  outputSource: string;
  settlementVersion: number;
  resultFingerprint: string | null;
  partial: boolean;
  costNanoUsd: number | null;
  accountedNanoUsd?: number;
  costStatus: 'pending' | 'known' | 'unknown';
  recordedAtMs: number;
}

export function ruleRecordKey(ruleId: string): string {
  return 'rule:' + ruleId;
}

export function bucketRecordKey(ruleId: string, bucketKey: string): string {
  return 'bucket:' + createHash('sha256').update(JSON.stringify([ruleId, bucketKey])).digest('hex');
}

function attemptRecordKey(requestId: string, attemptId: string): string {
  return 'attempt:' + createHash('sha256').update(JSON.stringify([requestId, attemptId])).digest('hex');
}

function auditRecordKey(kind: 'recovery' | 'recovery-cost', requestId: string, attemptId: string): string {
  return kind + ':' + createHash('sha256').update(JSON.stringify([requestId, attemptId])).digest('hex');
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validTotals(value: unknown): value is Totals {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(isNonNegativeSafeInt));
}

function validUnresolved(value: unknown): value is Record<string, 'pending' | 'unknown'> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(v => v === 'pending' || v === 'unknown'));
}

function emptyBucket(ruleId: string, bucketKey: string): BudgetBucketLedger {
  return {
    ruleId,
    bucketKey,
    cumulative: 0,
    monthly: {},
    daily: {},
    weekly: {},
    unresolved: {},
    money: {
      cumulativeNanoUsd: 0,
      monthlyNanoUsd: {},
      dailyNanoUsd: {},
      weeklyNanoUsd: {},
      unresolved: {},
    },
    collection: {
      dailyWeeklyStartedAtMs: null,
      moneyStartedAtMs: null,
    },
  };
}

function decodeBucket(record: DurableRecord | null, ruleId: string, bucketKey: string): BudgetBucketLedger {
  if (!record) return emptyBucket(ruleId, bucketKey);
  const value = structuredClone(record.value) as unknown as BudgetBucketLedger;
  if (!value || value.ruleId !== ruleId || value.bucketKey !== bucketKey) throw new Error('token-budget.corrupt_state');
  if (!isNonNegativeSafeInt(value.cumulative) || !validTotals(value.monthly) || !validTotals(value.daily) || !validTotals(value.weekly) || !validUnresolved(value.unresolved)) {
    throw new Error('token-budget.corrupt_state');
  }
  if (!value.money || !isNonNegativeSafeInt(value.money.cumulativeNanoUsd) || !validTotals(value.money.monthlyNanoUsd) || !validTotals(value.money.dailyNanoUsd) || !validTotals(value.money.weeklyNanoUsd) || !validUnresolved(value.money.unresolved)) {
    throw new Error('token-budget.corrupt_state');
  }
  return value;
}

function toBucketSnapshot(bucket: BudgetBucketLedger): BudgetBucketSnapshot {
  return {
    ruleId: bucket.ruleId,
    bucketKey: bucket.bucketKey,
    cumulative: bucket.cumulative,
    monthly: { ...bucket.monthly },
    daily: { ...bucket.daily },
    weekly: { ...bucket.weekly },
    hasUnknownTokens: Object.values(bucket.unresolved).some(v => v === 'unknown'),
    hasUnknownMoney: Object.values(bucket.money.unresolved).some(v => v === 'unknown'),
    cumulativeNanoUsd: bucket.money.cumulativeNanoUsd,
    monthlyNanoUsd: { ...bucket.money.monthlyNanoUsd },
    dailyNanoUsd: { ...bucket.money.dailyNanoUsd },
    weeklyNanoUsd: { ...bucket.money.weeklyNanoUsd },
  };
}

export async function admissionVersion(state: Pick<PluginDurableState, 'get'>): Promise<number> {
  const version = (await state.get('admission-version'))?.value ?? 0;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new Error('token-budget.corrupt_version');
  }
  return version;
}

async function commit(state: PluginDurableState, mutations: DurableMutation[], bumpVersion = false): Promise<void> {
  if (bumpVersion) {
    const record = await state.get('admission-version');
    const next = (await admissionVersion(state)) + 1;
    if (!Number.isSafeInteger(next)) throw new Error('token-budget.version_overflow');
    mutations.push({ key: 'admission-version', expectedVersion: record?.version ?? 0, value: next });
  }
  await state.transact(mutations);
}

export async function listRules(state: Pick<PluginDurableState, 'list'>): Promise<BudgetRule[]> {
  const records = await state.list();
  const rules: BudgetRule[] = [];
  for (const record of records) {
    if (!record.key.startsWith('rule:') || record.value === null) continue;
    rules.push(validateRule(record.value, record.key.slice('rule:'.length)));
  }
  return rules.sort((a, b) => a.id.localeCompare(b.id));
}

export async function getRule(state: Pick<PluginDurableState, 'get'>, ruleId: string): Promise<BudgetRule | null> {
  const id = validateRuleId(ruleId);
  const record = await state.get(ruleRecordKey(id));
  return record && record.value !== null ? validateRule(record.value, id) : null;
}

export async function upsertRule(state: PluginDurableState, input: unknown, expectedId?: string): Promise<BudgetRule> {
  const rule = validateRule(input, expectedId);
  const key = ruleRecordKey(rule.id);
  const existing = await state.get(key);
  await commit(state, [{ key, expectedVersion: existing?.version ?? 0, value: rule as unknown as import('@jeffusion/bungee-core/plugin').DurableJson }], true);
  return rule;
}

export async function deleteRule(state: PluginDurableState, ruleId: string): Promise<boolean> {
  const id = validateRuleId(ruleId);
  const key = ruleRecordKey(id);
  const existing = await state.get(key);
  if (!existing || existing.value === null) return false;
  await commit(state, [{ key, expectedVersion: existing.version, value: null }], true);
  return true;
}

export async function buildStateSnapshot(state: PluginDurableState, preparing = false): Promise<BudgetStateSnapshot> {
  const version = await admissionVersion(state);
  const records = await state.list();
  const rules: BudgetRule[] = [];
  const buckets: BudgetBucketSnapshot[] = [];
  for (const record of records) {
    if (record.key.startsWith('rule:')) {
      if (record.value === null) continue;
      rules.push(validateRule(record.value, record.key.slice('rule:'.length)));
    } else if (record.key.startsWith('bucket:')) {
      const raw = record.value as unknown as BudgetBucketLedger;
      const decoded = preparing ? (await recoverBucketPending(state, record)).bucket : decodeBucket(record, raw.ruleId, raw.bucketKey);
      buckets.push(toBucketSnapshot(decoded));
    }
  }
  rules.sort((a, b) => a.id.localeCompare(b.id));
  buckets.sort((a, b) => a.ruleId.localeCompare(b.ruleId) || a.bucketKey.localeCompare(b.bucketKey));
  return { version, rules, buckets };
}

export async function publication(state: PluginDurableState, preparing = false) {
  const snapshot = await buildStateSnapshot(state, preparing);
  return { version: snapshot.version, value: snapshot as unknown as import('@jeffusion/bungee-core/plugin').DurableJson };
}

export async function readRuleUsage(state: Pick<PluginDurableState, 'get' | 'list'>, ruleId: string, now = Date.now()) {
  const rule = await getRule(state, ruleId);
  if (!rule) return null;
  const records = await state.list();
  const buckets: Array<ReturnType<typeof toBucketSnapshot> & {
    status: 'active' | 'exhausted' | 'unknown';
    usedScaled: number;
    limitScaled: number;
    unresolvedCount: number;
    moneyUnresolvedCount: number;
  }> = [];
  const attempts: AttemptRecord[] = [];
  for (const record of records) {
    if (record.key.startsWith('bucket:')) {
      const raw = record.value as unknown as BudgetBucketLedger;
      if (raw.ruleId !== rule.id) continue;
      const decoded = decodeBucket(record, raw.ruleId, raw.bucketKey);
      const snap = toBucketSnapshot(decoded);
      const status = bucketStatus(rule, snap, now);
      buckets.push({
        ...snap,
        ...status,
        unresolvedCount: Object.keys(decoded.unresolved).length,
        moneyUnresolvedCount: Object.keys(decoded.money.unresolved).length,
      });
    } else if (record.key.startsWith('attempt:')) {
      const attempt = record.value as unknown as AttemptRecord;
      if (attempt?.snapshot?.entries?.some(entry => entry.ruleId === rule.id)) {
        attempts.push(attempt);
      }
    }
  }
  attempts.sort((a, b) => (b.recordedAtMs ?? 0) - (a.recordedAtMs ?? 0));
  return {
    rule,
    buckets: buckets.sort((a, b) => a.bucketKey.localeCompare(b.bucketKey)),
    attemptCount: attempts.length,
    attempts: attempts.slice(0, 50).map(attempt => ({
      requestId: attempt.requestId,
      attemptId: attempt.attemptId,
      principalDomain: attempt.snapshot.principal.domain,
      keyId: attempt.snapshot.principal.keyId || null,
      routeId: attempt.snapshot.routeId,
      serviceIds: attempt.snapshot.serviceIds,
      upstreamId: attempt.snapshot.upstreamId,
      model: attempt.snapshot.model,
      clientModel: attempt.snapshot.clientModel,
      month: attempt.snapshot.month,
      day: attempt.snapshot.day,
      week: attempt.snapshot.week,
      status: attempt.status,
      inputTokens: attempt.inputSource === 'none' ? null : attempt.input,
      outputTokens: attempt.outputSource === 'none' ? null : attempt.output,
      inputSource: attempt.inputSource,
      outputSource: attempt.outputSource,
      partial: attempt.partial,
      costNanoUsd: attempt.costNanoUsd,
      costStatus: attempt.costStatus,
      recordedAtMs: attempt.recordedAtMs,
    })),
  };
}

export async function readKeySummary(state: Pick<PluginDurableState, 'get' | 'list'>, keyId: string, now = Date.now()) {
  const snapshot = await buildStateSnapshot(state as PluginDurableState, false);
  const rules = snapshot.rules.filter(rule => ruleMayMatchKey(rule, keyId)).map(rule => {
    const bucketKey = rule.subject.scope === 'all' || (rule.subject.scope === 'keys' && rule.subject.isolation === 'shared')
      ? 'global'
      : keyId;
    const bucket = snapshot.buckets.find(item => item.ruleId === rule.id && item.bucketKey === bucketKey);
    const status = bucketStatus(rule, bucket, now);
    return {
      rule,
      bucketKey,
      ...status,
    };
  });
  return { keyId, version: snapshot.version, rules };
}

function addTotal(map: Totals, key: string, delta: number): void {
  const next = (map[key] ?? 0) + delta;
  if (!isNonNegativeSafeInt(next)) throw new Error('token-budget.overflow');
  map[key] = next;
}

function applyDelta(bucket: BudgetBucketLedger, attempt: AttemptRecord, previous: AttemptRecord): void {
  const total = attempt.input + attempt.output;
  const previousTotal = previous.input + previous.output;
  if (!isNonNegativeSafeInt(total) || !isNonNegativeSafeInt(previousTotal)) throw new Error('token-budget.overflow');
  const delta = total - previousTotal;
  const nextCumulative = bucket.cumulative + delta;
  if (!isNonNegativeSafeInt(nextCumulative)) throw new Error('token-budget.overflow');
  bucket.cumulative = nextCumulative;
  addTotal(bucket.monthly, attempt.snapshot.month, delta);
  addTotal(bucket.daily, attempt.snapshot.day, delta);
  addTotal(bucket.weekly, attempt.snapshot.week, delta);

  const moneyDelta = (attempt.accountedNanoUsd ?? 0) - (previous.accountedNanoUsd ?? previous.costNanoUsd ?? 0);
  const nextMoney = bucket.money.cumulativeNanoUsd + moneyDelta;
  if (!isNonNegativeSafeInt(nextMoney)) throw new Error('token-budget.overflow');
  bucket.money.cumulativeNanoUsd = nextMoney;
  if (attempt.accountedNanoUsd !== undefined && attempt.costStatus !== 'pending') {
    addTotal(bucket.money.monthlyNanoUsd, attempt.snapshot.month, moneyDelta);
    addTotal(bucket.money.dailyNanoUsd, attempt.snapshot.day, moneyDelta);
    addTotal(bucket.money.weeklyNanoUsd, attempt.snapshot.week, moneyDelta);
  }
}

function markUnresolved(bucket: BudgetBucketLedger, attemptKey: string, attempt: AttemptRecord): void {
  if (attempt.status === 'unknown') bucket.unresolved[attemptKey] = 'unknown';
  else delete bucket.unresolved[attemptKey];
  if (attempt.costStatus === 'unknown') bucket.money.unresolved[attemptKey] = 'unknown';
  else delete bucket.money.unresolved[attemptKey];
}

function validAttemptSnapshot(snapshot: BudgetAttemptSnapshot): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(snapshot.month)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot.day) || snapshot.month !== snapshot.day.slice(0, 7)) return false;
  const time = Date.parse(snapshot.day + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== snapshot.day || utcWeek(time) !== snapshot.week) {
    return false;
  }
  if (!isNonNegativeSafeInt(snapshot.version) || !Array.isArray(snapshot.entries)) return false;
  for (const entry of snapshot.entries) {
    if (!entry || typeof entry.ruleId !== 'string' || !entry.bucketKey) return false;
    validateRuleId(entry.ruleId);
  }
  return true;
}

export async function stateRpc(method: string, payload: unknown, ctx: PluginStateRpcContext): Promise<unknown> {
  const state = ctx.state;
  const p = payload as Record<string, unknown> | null;
  const attemptKey = attemptRecordKey(ctx.requestId, ctx.attemptId);
  const record = await state.get(attemptKey);
  let attempt = record ? structuredClone(record.value) as unknown as AttemptRecord : undefined;
  if (attempt && (attempt.requestId !== ctx.requestId || attempt.attemptId !== ctx.attemptId
    || attempt.snapshot.principal.domain !== ctx.principal.domain
    || attempt.snapshot.principal.keyId !== ctx.principal.keyId)) {
    throw new Error('token-budget.id_conflict');
  }
  // A terminal observation is already metered. Never expose a pending record or reprice a replay.
  if (method === 'observe' && attempt) return attempt;
  if (method === 'prepare' || method === 'observe') {
    const snapshot = p?.snapshot as BudgetAttemptSnapshot | undefined;
    if (!snapshot || !validAttemptSnapshot(snapshot)
      || snapshot.requestId !== ctx.requestId
      || snapshot.attemptId !== ctx.attemptId
      || snapshot.principal.domain !== ctx.principal.domain
      || snapshot.principal.keyId !== ctx.principal.keyId) {
      throw new Error('token-budget.invalid_grant');
    }
    if (attempt) {
      if (JSON.stringify(attempt.snapshot) !== JSON.stringify(snapshot)) throw new Error('token-budget.id_conflict');
      return attempt;
    }
    attempt = {
      requestId: ctx.requestId,
      attemptId: ctx.attemptId,
      snapshot,
      status: 'pending',
      input: 0,
      output: 0,
      inputSource: 'none',
      outputSource: 'none',
      settlementVersion: 0,
      resultFingerprint: null,
      partial: false,
      costNanoUsd: null,
      costStatus: 'pending',
      recordedAtMs: Date.now(),
    };
  }

  if (!attempt) throw new Error('token-budget.attempt_not_prepared');
  if (method === 'prepare') {
    const mutations: DurableMutation[] = [{ key: attemptKey, expectedVersion: 0, value: attempt as unknown as import('@jeffusion/bungee-core/plugin').DurableJson }];
    const seenBuckets = new Set<string>();
    const now = Date.now();
    for (const entry of attempt.snapshot.entries) {
      const bKey = bucketRecordKey(entry.ruleId, entry.bucketKey);
      if (seenBuckets.has(bKey)) continue;
      seenBuckets.add(bKey);
      const prior = await state.get(bKey);
      const bucket = decodeBucket(prior, entry.ruleId, entry.bucketKey);
      bucket.unresolved[attemptKey] = 'pending';
      bucket.money.unresolved[attemptKey] = 'pending';
      bucket.collection.dailyWeeklyStartedAtMs ??= now;
      bucket.collection.moneyStartedAtMs ??= now;
      mutations.push({ key: bKey, expectedVersion: prior?.version ?? 0, value: bucket as unknown as import('@jeffusion/bungee-core/plugin').DurableJson });
    }
    await commit(state, mutations, false);
    return attempt;
  }

  const previous = record ? record.value as unknown as AttemptRecord : { ...attempt };

  if (method === 'cancel') {
    if (p?.sent !== false) throw new Error('token-budget.cancel_requires_unsent');
    if (attempt.status === 'cancelled') return attempt;
    if (attempt.status !== 'pending') throw new Error('token-budget.attempt_already_sent');
    attempt.status = 'cancelled';
    attempt.costStatus = 'known';
    attempt.costNanoUsd = 0;
  } else if (method === 'settle' || method === 'observe') {
    if ((await state.get(auditRecordKey('recovery', ctx.requestId, ctx.attemptId)))
      || (await state.get(auditRecordKey('recovery-cost', ctx.requestId, ctx.attemptId)))) {
      throw new Error('token-budget.recovered_attempt');
    }
    if (attempt.status === 'cancelled') throw new Error('token-budget.cancelled_attempt');
    const result = p?.result as TokenMeteringResult | undefined;
    if (!result || result.requestId !== ctx.requestId || result.attemptId !== ctx.attemptId
      || !Number.isSafeInteger(result.settlementVersion) || result.settlementVersion < 1) {
      throw new Error('token-budget.invalid_settlement');
    }
    const cost = (p?.costNanoUsd ?? null) as number | null;
    if (cost !== null && !isNonNegativeSafeInt(cost)) throw new Error('token-budget.invalid_cost');
    const fingerprint = createHash('sha256').update(JSON.stringify({ result, costNanoUsd: cost })).digest('hex');
    if (result.settlementVersion < attempt.settlementVersion) return attempt;
    if (result.settlementVersion === attempt.settlementVersion) {
      if (fingerprint !== attempt.resultFingerprint) throw new Error('token-budget.id_conflict');
      return attempt;
    }
    for (const field of ['input', 'output'] as const) {
      const count = result[`${field}Tokens`];
      const source = result[`${field}Source`];
      if (count !== undefined && !isNonNegativeSafeInt(count)) throw new Error('token-budget.invalid_tokens');
      if (!['official', 'estimated', 'partial', 'none'].includes(source)) throw new Error('token-budget.invalid_source');
      if (source !== 'none' && count !== undefined && (attempt[`${field}Source`] !== 'official' || source === 'official')) {
        attempt[field] = count;
        attempt[`${field}Source`] = source;
      }
    }
    const known = attempt.inputSource !== 'none' && attempt.outputSource !== 'none';
    const official = attempt.inputSource === 'official' && attempt.outputSource === 'official';
    attempt.status = known && (!result.observationIncomplete || official) ? 'settled' : 'unknown';
    attempt.costNanoUsd = cost;
    attempt.costStatus = cost === null ? 'unknown' : 'known';
    if (cost !== null) attempt.accountedNanoUsd = cost;
    attempt.partial = !result.complete;
    attempt.settlementVersion = result.settlementVersion;
    attempt.resultFingerprint = fingerprint;
  } else {
    throw new Error('token-budget.unknown_method');
  }

  const mutations: DurableMutation[] = [
    { key: attemptKey, expectedVersion: record?.version ?? 0, value: attempt as unknown as import('@jeffusion/bungee-core/plugin').DurableJson },
  ];
  let previouslyUnknown = false;
  const seenBuckets = new Set<string>();
  const now = Date.now();
  for (const entry of attempt.snapshot.entries) {
    const bKey = bucketRecordKey(entry.ruleId, entry.bucketKey);
    if (seenBuckets.has(bKey)) continue;
    seenBuckets.add(bKey);
    const prior = await state.get(bKey);
    const bucket = decodeBucket(prior, entry.ruleId, entry.bucketKey);
    if (bucket.unresolved[attemptKey] === 'unknown' || bucket.money.unresolved[attemptKey] === 'unknown') {
      previouslyUnknown = true;
    }
    applyDelta(bucket, attempt, previous);
    markUnresolved(bucket, attemptKey, attempt);
    if (method === 'observe') bucket.collection.dailyWeeklyStartedAtMs ??= now;
    if (method !== 'cancel') bucket.collection.moneyStartedAtMs ??= now;
    mutations.push({ key: bKey, expectedVersion: prior?.version ?? 0, value: bucket as unknown as import('@jeffusion/bungee-core/plugin').DurableJson });
  }
  await commit(state, mutations, method !== 'cancel' || previouslyUnknown);
  return attempt;
}

async function recoverBucketPending(state: PluginDurableState, record: DurableRecord) {
  const raw = record.value as unknown as BudgetBucketLedger;
  const bucket = decodeBucket(record, raw.ruleId, raw.bucketKey);
  let changed = false;
  const mutations: DurableMutation[] = [];
  const keys = new Set([...Object.keys(bucket.unresolved), ...Object.keys(bucket.money.unresolved)]);
  for (const key of keys) {
    const attemptRec = await state.get(key);
    const attempt = attemptRec ? structuredClone(attemptRec.value) as unknown as AttemptRecord : null;
    let attemptChanged = false;
    if (bucket.unresolved[key] === 'pending') {
      bucket.unresolved[key] = 'unknown';
      changed = true;
      if (attempt) { attempt.status = 'unknown'; attemptChanged = true; }
    }
    if (bucket.money.unresolved[key] === 'pending') {
      bucket.money.unresolved[key] = 'unknown';
      changed = true;
      bucket.collection.moneyStartedAtMs ??= Date.now();
      if (attempt) { attempt.costStatus = 'unknown'; attemptChanged = true; }
    }
    if (bucket.unresolved[key] === 'unknown' && attempt?.status === 'pending') {
      attempt.status = 'unknown';
      attemptChanged = true;
      changed = true;
    }
    if (attemptChanged && attemptRec && attempt) {
      mutations.push({ key, expectedVersion: attemptRec.version, value: attempt as unknown as import('@jeffusion/bungee-core/plugin').DurableJson });
    }
  }
  if (changed) {
    mutations.push({ key: record.key, expectedVersion: record.version, value: bucket as unknown as import('@jeffusion/bungee-core/plugin').DurableJson });
  }
  return { bucket, mutations };
}

export async function recoverPending(state: PluginDurableState): Promise<void> {
  const records = await state.list();
  const mutations: DurableMutation[] = [];
  const attemptMutations = new Map<string, DurableMutation>();
  for (const record of records) {
    if (!record.key.startsWith('bucket:')) continue;
    const result = await recoverBucketPending(state, record);
    for (const mutation of result.mutations) {
      if (mutation.key.startsWith('attempt:')) attemptMutations.set(mutation.key, mutation);
      else mutations.push(mutation);
    }
  }
  const all = [...attemptMutations.values(), ...mutations];
  if (all.length > 0) await commit(state, all, true);
}

/** Resolve unknown token and/or USD usage across every bucket bound to an attempt, with immutable audit evidence. */
export async function recoverUsage(input: unknown, context: { durableState: PluginDurableState }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('token-budget.invalid_recovery');
  const p = input as Record<string, unknown>;
  const allowedFields = ['requestId', 'attemptId', 'inputTokens', 'outputTokens', 'costUsd', 'reason'];
  if (Object.keys(p).some(k => !allowedFields.includes(k))) throw new Error('token-budget.invalid_recovery');
  for (const field of ['requestId', 'attemptId'] as const) {
    if (typeof p[field] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(p[field] as string)) {
      throw new Error('token-budget.invalid_recovery');
    }
  }
  const hasTokens = Object.hasOwn(p, 'inputTokens') || Object.hasOwn(p, 'outputTokens');
  const hasCost = Object.hasOwn(p, 'costUsd');
  if (!hasTokens && !hasCost) throw new Error('token-budget.invalid_recovery');
  if (hasTokens) {
    for (const field of ['inputTokens', 'outputTokens'] as const) {
      if (!isNonNegativeSafeInt(p[field])) throw new Error('token-budget.invalid_tokens');
    }
  }
  const cost = hasCost ? usdToNanoUsd(p.costUsd) : undefined;
  if (typeof p.reason !== 'string' || !p.reason.trim() || p.reason.length > 512) {
    throw new Error('token-budget.invalid_reason');
  }
  const state = context.durableState;
  const attemptKey = attemptRecordKey(p.requestId as string, p.attemptId as string);
  const auditKey = auditRecordKey(hasTokens ? 'recovery' : 'recovery-cost', p.requestId as string, p.attemptId as string);
  const fingerprint = createHash('sha256').update(JSON.stringify(allowedFields.map(k => p[k]))).digest('hex');
  const audit = await state.get(auditKey);
  if (audit) {
    if ((audit.value as { fingerprint?: string }).fingerprint !== fingerprint) throw new Error('token-budget.recovery_conflict');
    return { recovered: true, alreadyApplied: true };
  }
  const record = await state.get(attemptKey);
  if (!record) throw new Error('token-budget.attempt_not_prepared');
  const previous = record.value as unknown as AttemptRecord;
  if (!validAttemptSnapshot(previous.snapshot) || !isNonNegativeSafeInt(previous.input) || !isNonNegativeSafeInt(previous.output)) {
    throw new Error('token-budget.corrupt_state');
  }
  const attempt: AttemptRecord = { ...previous };
  if (hasTokens && !hasCost && attempt.costStatus === 'pending') {
    attempt.costStatus = 'unknown';
    attempt.costNanoUsd = null;
  }
  if (hasTokens) {
    attempt.input = p.inputTokens as number;
    attempt.output = p.outputTokens as number;
    attempt.inputSource = 'manual';
    attempt.outputSource = 'manual';
    attempt.status = 'settled';
    attempt.partial = false;
  }
  if (hasCost) {
    attempt.costNanoUsd = cost!;
    attempt.accountedNanoUsd = cost!;
    attempt.costStatus = 'known';
  }
  const mutations: DurableMutation[] = [
    { key: attemptKey, expectedVersion: record.version, value: attempt as unknown as import('@jeffusion/bungee-core/plugin').DurableJson },
  ];
  const seenBuckets = new Set<string>();
  const now = Date.now();
  let anyUnresolved = false;
  for (const entry of previous.snapshot.entries) {
    const bKey = bucketRecordKey(entry.ruleId, entry.bucketKey);
    if (seenBuckets.has(bKey)) continue;
    seenBuckets.add(bKey);
    const bucketRec = await state.get(bKey);
    const bucket = decodeBucket(bucketRec, entry.ruleId, entry.bucketKey);
    if ((hasTokens && bucket.unresolved[attemptKey]) || (hasCost && bucket.money.unresolved[attemptKey])) {
      anyUnresolved = true;
    }
    if (hasTokens && !hasCost && previous.costStatus === 'pending') {
      bucket.money.unresolved[attemptKey] = 'unknown';
      bucket.collection.moneyStartedAtMs ??= now;
    }
    if (hasCost) bucket.collection.moneyStartedAtMs ??= now;
    applyDelta(bucket, attempt, previous);
    if (hasTokens) delete bucket.unresolved[attemptKey];
    if (hasCost) delete bucket.money.unresolved[attemptKey];
    mutations.push({ key: bKey, expectedVersion: bucketRec?.version ?? 0, value: bucket as unknown as import('@jeffusion/bungee-core/plugin').DurableJson });
  }
  if (!anyUnresolved) throw new Error('token-budget.recovery_requires_unresolved');
  const delta = attempt.input + attempt.output - previous.input - previous.output;
  const deltaNanoUsd = (attempt.accountedNanoUsd ?? 0) - (previous.accountedNanoUsd ?? previous.costNanoUsd ?? 0);
  mutations.push({
    key: auditKey,
    expectedVersion: 0,
    value: {
      fingerprint,
      requestId: p.requestId as string,
      attemptId: p.attemptId as string,
      reason: p.reason,
      at: now,
      month: previous.snapshot.month,
      day: previous.snapshot.day,
      week: previous.snapshot.week,
      inputTokens: attempt.input,
      outputTokens: attempt.output,
      costNanoUsd: attempt.costNanoUsd,
      delta,
      deltaNanoUsd,
    },
  });
  await commit(state, mutations, true);
  return { recovered: true, alreadyApplied: false };
}
