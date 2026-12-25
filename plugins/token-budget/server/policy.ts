import type {
  AdmissionTarget,
  DataPrincipal,
  IngressPlugin,
  PluginConditionDemandInput,
  PluginConditionInput,
  PluginConditionOutcome,
} from '@jeffusion/bungee-core/plugin';
import {
  GLOBAL_BUCKET_KEY,
  type BudgetAttemptEntry,
  type BudgetAttemptSnapshot,
  type BudgetBucketSnapshot,
  type BudgetMatch,
  type BudgetMode,
  type BudgetRule,
  type BudgetStateSnapshot,
  type BudgetSubject,
  type BudgetUnit,
} from '../contract';

const RULE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VALID_MODES: readonly BudgetMode[] = ['daily', 'weekly', 'monthly', 'cumulative'];
const VALID_UNITS: readonly BudgetUnit[] = ['tokens', 'usd'];

export function usdToNanoUsd(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || Number(value.toFixed(6)) !== value) {
    throw new Error('invalid_usd');
  }
  const [whole, fraction] = value.toFixed(6).split('.');
  const nano = Number(BigInt(whole!) * 1_000_000_000n + BigInt(fraction!) * 1_000n);
  if (!Number.isSafeInteger(nano)) throw new Error('invalid_usd');
  return nano;
}

export function validateRuleId(value: unknown): string {
  if (typeof value !== 'string' || !RULE_ID_PATTERN.test(value)) throw new Error('invalid_rule_id');
  return value;
}

function validateOptionalStringList(value: unknown, maxLength = 512): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 1000) throw new Error('invalid_match_list');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > maxLength || seen.has(item)) {
      throw new Error('invalid_match_list');
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function validateMatch(value: unknown): BudgetMatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const m = value as Record<string, unknown>;
  for (const key of Object.keys(m)) {
    if (!['routes', 'services', 'endpoints', 'models'].includes(key)) throw new Error('invalid_match_field');
  }
  const routes = validateOptionalStringList(m.routes, 256);
  const services = validateOptionalStringList(m.services, 256);
  const endpoints = validateOptionalStringList(m.endpoints, 256);
  const models = validateOptionalStringList(m.models, 512);
  return {
    ...(routes !== undefined ? { routes } : {}),
    ...(services !== undefined ? { services } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

function validateSubject(value: unknown): BudgetSubject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_subject');
  const s = value as Record<string, unknown>;
  if (s.scope === 'all') return { scope: 'all' };
  if (s.scope === 'per_key') return { scope: 'per_key' };
  if (s.scope === 'keys') {
    const keyIds = validateOptionalStringList(s.keyIds, 128);
    if (!Array.isArray(keyIds) || keyIds.length === 0) throw new Error('invalid_subject_keys');
    if (s.isolation !== 'shared' && s.isolation !== 'per_key') throw new Error('invalid_subject_isolation');
    return { scope: 'keys', keyIds, isolation: s.isolation };
  }
  throw new Error('invalid_subject');
}

export function validateRule(value: unknown, expectedId?: string): BudgetRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_rule');
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some(key => !['id', 'name', 'description', 'enabled', 'match', 'subject', 'unit', 'mode', 'limit'].includes(key))) throw new Error('invalid_rule_field');
  const id = validateRuleId(expectedId ?? r.id);
  if (r.id !== undefined && expectedId !== undefined && r.id !== expectedId) throw new Error('rule_id_mismatch');
  if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 128) throw new Error('invalid_rule_name');
  if (r.description !== undefined && (typeof r.description !== 'string' || r.description.length > 512)) {
    throw new Error('invalid_rule_description');
  }
  if (typeof r.enabled !== 'boolean') throw new Error('invalid_rule_enabled');
  const unit = r.unit as BudgetUnit;
  const mode = r.mode as BudgetMode;
  if (!VALID_UNITS.includes(unit)) throw new Error('invalid_unit');
  if (!VALID_MODES.includes(mode)) throw new Error('invalid_mode');
  if (unit === 'usd') {
    if (usdToNanoUsd(r.limit) < 1) throw new Error('invalid_limit');
  } else if (!Number.isSafeInteger(r.limit) || (r.limit as number) < 1) {
    throw new Error('invalid_limit');
  }
  return {
    id,
    name: r.name.trim(),
    ...(typeof r.description === 'string' && r.description.trim() ? { description: r.description.trim() } : {}),
    enabled: r.enabled,
    match: validateMatch(r.match),
    subject: validateSubject(r.subject),
    unit,
    mode,
    limit: r.limit as number,
  };
}

export function validateStateSnapshot(value: unknown): BudgetStateSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_snapshot');
  const s = value as Record<string, unknown>;
  if (!Number.isSafeInteger(s.version) || (s.version as number) < 0) throw new Error('invalid_snapshot_version');
  if (!Array.isArray(s.rules) || !Array.isArray(s.buckets)) throw new Error('invalid_snapshot_payload');
  return s as unknown as BudgetStateSnapshot;
}

export function utcDay(now: number): string {
  if (!Number.isFinite(now)) throw new Error('invalid_time');
  return new Date(now).toISOString().slice(0, 10);
}

export function utcMonth(now: number): string {
  return utcDay(now).slice(0, 7);
}

export function utcWeek(now: number): string {
  const date = new Date(utcDay(now) + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return utcDay(date.getTime());
}

export function decodeStateSnapshot(bytes: Uint8Array): BudgetStateSnapshot {
  const decoded = JSON.parse(Buffer.from(bytes).toString('utf8'));
  return validateStateSnapshot(decoded);
}

/** Case-sensitive glob match where only `*` is special. */
export function matchesModel(pattern: string, model: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === model;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (!model.startsWith(first) || !model.endsWith(last)) return false;
  let cursor = first.length;
  const end = model.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const index = model.indexOf(part, cursor);
    if (index < 0) return false;
    cursor = index + part.length;
  }
  return cursor <= end;
}

export function extractRequestModel(url: string, body: unknown): string | null {
  try {
    const pathname = new URL(url, 'http://token-budget.invalid').pathname;
    const match = /\/models\/([^/:]+):(?:stream)?generatecontent$/i.exec(pathname);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
  } catch { /* ignore malformed url */ }
  if (body && typeof body === 'object' && !Array.isArray(body) && !(body instanceof Uint8Array)) {
    const model = (body as Record<string, unknown>).model;
    if (typeof model === 'string' && model.length > 0 && model.length <= 512) return model;
  }
  return null;
}

export function resolveSubjectBucketKey(subject: BudgetSubject, principal: DataPrincipal): string | null {
  if (subject.scope === 'all') return GLOBAL_BUCKET_KEY;
  if (principal.domain !== 'data' || !principal.keyId) return null;
  if (subject.scope === 'per_key') return principal.keyId;
  if (!subject.keyIds.includes(principal.keyId)) return null;
  return subject.isolation === 'shared' ? GLOBAL_BUCKET_KEY : principal.keyId;
}

export function ruleMayMatchKey(rule: BudgetRule, keyId: string): boolean {
  if (rule.subject.scope === 'all' || rule.subject.scope === 'per_key') return true;
  return rule.subject.keyIds.includes(keyId);
}

export function ruleLimitScaled(rule: Pick<BudgetRule, 'unit' | 'limit'>): number {
  return rule.unit === 'usd' ? usdToNanoUsd(rule.limit) : rule.limit;
}

export function bucketUsageForPeriod(
  bucket: BudgetBucketSnapshot | undefined,
  unit: BudgetUnit,
  mode: BudgetMode,
  now: number,
): number {
  if (!bucket) return 0;
  const periodKey = mode === 'monthly' ? utcMonth(now) : mode === 'weekly' ? utcWeek(now) : utcDay(now);
  if (unit === 'usd') {
    if (mode === 'cumulative') return bucket.cumulativeNanoUsd;
    if (mode === 'monthly') return bucket.monthlyNanoUsd[periodKey] ?? 0;
    if (mode === 'weekly') return bucket.weeklyNanoUsd[periodKey] ?? 0;
    return bucket.dailyNanoUsd[periodKey] ?? 0;
  }
  if (mode === 'cumulative') return bucket.cumulative;
  if (mode === 'monthly') return bucket.monthly[periodKey] ?? 0;
  if (mode === 'weekly') return bucket.weekly[periodKey] ?? 0;
  return bucket.daily[periodKey] ?? 0;
}

export function bucketStatus(
  rule: BudgetRule,
  bucket: BudgetBucketSnapshot | undefined,
  now: number,
): { readonly status: 'active' | 'exhausted' | 'unknown'; readonly usedScaled: number; readonly limitScaled: number } {
  const limitScaled = ruleLimitScaled(rule);
  const usedScaled = bucketUsageForPeriod(bucket, rule.unit, rule.mode, now);
  if (!Number.isSafeInteger(usedScaled) || usedScaled < 0) {
    return { status: 'unknown', usedScaled: 0, limitScaled };
  }
  return { status: usedScaled >= limitScaled ? 'exhausted' : 'active', usedScaled, limitScaled };
}

function findBucket(state: BudgetStateSnapshot, ruleId: string, bucketKey: string): BudgetBucketSnapshot | undefined {
  return state.buckets.find(bucket => bucket.ruleId === ruleId && bucket.bucketKey === bucketKey);
}

function matchRoutes(rule: BudgetRule, routeId: string, entryRouteId?: string): boolean {
  if (rule.match.routes == null) return true;
  if (rule.match.routes.includes(routeId)) return true;
  return entryRouteId !== undefined && rule.match.routes.includes(entryRouteId);
}

function matchModels(rule: BudgetRule, models: readonly string[]): boolean {
  if (rule.match.models == null) return true;
  if (rule.match.models.length === 0) return false;
  return models.some(model => rule.match.models!.some(pattern => matchesModel(pattern, model)));
}

function matchAttemptScopes(rule: BudgetRule, target: AdmissionTarget): boolean {
  if (!matchRoutes(rule, target.routeId, target.entryRouteId)) return false;
  const serviceIds = target.serviceIds ?? (target.serviceId ? [target.serviceId] : []);
  if (rule.match.services != null && !serviceIds.some(id => rule.match.services!.includes(id))) {
    return false;
  }
  if (rule.match.endpoints != null && !rule.match.endpoints.includes(target.upstreamId)) {
    return false;
  }
  return true;
}

/** Evaluate the referenced bucket independently of how the result is applied. */
export function evaluateRuleOutcome(
  state: BudgetStateSnapshot | null,
  input: PluginConditionInput,
  unavailable = false,
): PluginConditionOutcome {
  if (!state || unavailable) return { allowed: false, status: 503, error: 'token-budget.unavailable' };
  const rule = state.rules.find(candidate => candidate.id === input.key);
  if (!rule) return { allowed: false, status: 503, error: 'token-budget.rule_missing' };
  if (!rule.enabled) return { allowed: true };
  if ((input.method === 'GET' || input.method === 'HEAD') && !input.headers.upgrade
    && /\/models\/?$/.test(input.url.pathname)) return { allowed: true };
  const bucketKey = resolveSubjectBucketKey(rule.subject, input.principal);
  if (bucketKey === null) return { allowed: true };
  if (rule.match.models != null) {
    const requestModel = extractRequestModel(
      `${input.url.protocol}//${input.url.host}${input.url.pathname}${input.url.search}`,
      input.body,
    );
    if (!requestModel || !matchModels(rule, [requestModel])) return { allowed: true };
  }
  const { status } = bucketStatus(rule, findBucket(state, rule.id, bucketKey), input.now);
  if (status === 'active') return { allowed: true };
  if (status === 'exhausted') return { allowed: false, status: 429, error: 'token-budget.exhausted' };
  return { allowed: false, status: 503, error: rule.unit === 'usd' ? 'token-budget.cost_unknown' : 'token-budget.accounting_unknown' };
}

export function evaluateRuleCondition(state: BudgetStateSnapshot | null, input: PluginConditionInput, unavailable = false): boolean {
  return evaluateRuleOutcome(state, input, unavailable).allowed;
}

/** Dynamic body demand: only decode request JSON when an active rule or referenced condition inspects models. */
export function conditionBodyDemand(
  state: BudgetStateSnapshot | null,
  input: PluginConditionDemandInput,
): 'none' | 'json-read' {
  if (!state) return 'none';
  const referencedIds = new Set(input.boundKeys);
  const pattern = /pluginCondition\s*\(\s*['"]token-budget['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g;
  for (const condition of input.conditions) {
    if (!condition) continue;
    for (const match of condition.matchAll(pattern)) {
      if (match[1]) referencedIds.add(match[1]);
    }
  }
  for (const rule of state.rules) {
    if (!rule.enabled || rule.match.models == null) continue;
    if (resolveSubjectBucketKey(rule.subject, input.principal) === null) continue;
    if (referencedIds.has(rule.id)) return 'json-read';
  }
  return 'none';
}

function matchAttemptEntries(state: BudgetStateSnapshot, target: AdmissionTarget): BudgetAttemptEntry[] {
  const models = [target.model, target.clientModel].filter((value): value is string => typeof value === 'string' && value.length > 0);
  const entries: BudgetAttemptEntry[] = [];
  for (const rule of state.rules) {
    if (!rule.enabled) continue;
    const bucketKey = resolveSubjectBucketKey(rule.subject, target.principal);
    if (bucketKey === null) continue;
    if (!matchAttemptScopes(rule, target)) continue;
    if (!matchModels(rule, models)) continue;
    entries.push({
      ruleId: rule.id,
      bucketKey,
      unit: rule.unit,
      mode: rule.mode,
      limit: rule.limit,
    });
  }
  return entries;
}

function buildAttemptSnapshot(
  state: BudgetStateSnapshot,
  target: AdmissionTarget,
  entries: readonly BudgetAttemptEntry[],
): BudgetAttemptSnapshot {
  const serviceIds = target.serviceIds ?? (target.serviceId ? [target.serviceId] : []);
  return {
    requestId: target.requestId,
    attemptId: target.attemptId,
    principal: target.principal,
    routeId: target.routeId,
    ...(target.entryRouteId !== undefined ? { entryRouteId: target.entryRouteId } : {}),
    serviceIds: [...serviceIds],
    upstreamId: target.upstreamId,
    model: target.model,
    clientModel: target.clientModel ?? null,
    month: utcMonth(target.now),
    day: utcDay(target.now),
    week: utcWeek(target.now),
    version: state.version,
    entries: [...entries],
  };
}

export function createIngress(): IngressPlugin {
  return {
    bodyRequirements(target, value) {
      try {
        const state = validateStateSnapshot(value);
        const needsBody = state.rules.some(rule =>
          rule.enabled
          && resolveSubjectBucketKey(rule.subject, target.principal) !== null
          && matchRoutes(rule, target.routeId, target.entryRouteId));
        return { request: needsBody ? 'json-if-present' : 'none' };
      } catch {
        return { request: 'none' };
      }
    },
    plan(target, value) {
      try {
        const state = validateStateSnapshot(value);
        const entries = matchAttemptEntries(state, target);
        if (entries.length === 0) return { snapshot: null };
        return { snapshot: buildAttemptSnapshot(state, target, entries) as unknown as import('@jeffusion/bungee-core/plugin').DurableJson };
      } catch {
        return { denial: { error: 'token-budget.unavailable', status: 503 } };
      }
    },
    beforeAttempt(target, _snapshot, policy) {
      if (policy === undefined) return null;
      try {
        const state = validateStateSnapshot(policy);
        const entries = matchAttemptEntries(state, target);
        if (entries.length === 0) return { snapshot: null };
        return { snapshot: buildAttemptSnapshot(state, target, entries) as unknown as import('@jeffusion/bungee-core/plugin').DurableJson };
      } catch {
        return { denial: { error: 'token-budget.unavailable', status: 503 } };
      }
    },
  };
}
