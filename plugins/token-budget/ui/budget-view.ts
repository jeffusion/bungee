export type BudgetMode = 'daily' | 'weekly' | 'monthly' | 'cumulative';
export type BudgetUnit = 'tokens' | 'usd';

export interface BudgetMatchView {
  routes?: string[] | null;
  services?: string[] | null;
  endpoints?: string[] | null;
  models?: string[] | null;
}

export type BudgetSubjectView =
  | { scope: 'all' }
  | { scope: 'per_key' }
  | { scope: 'keys'; keyIds: string[]; isolation: 'shared' | 'per_key' };

export interface BudgetRuleSummary {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  match: BudgetMatchView;
  subject: BudgetSubjectView;
  unit: BudgetUnit;
  mode: BudgetMode;
  limit: number;
  conditionExpression: string;
  bucketCount: number;
  status: 'active' | 'exhausted' | 'unknown' | 'disabled';
  primaryUsage: {
    status: 'active' | 'exhausted' | 'unknown';
    usedScaled: number;
    limitScaled: number;
  } | null;
}

export interface BudgetBucketUsageView {
  ruleId: string;
  bucketKey: string;
  status: 'active' | 'exhausted' | 'unknown';
  usedScaled: number;
  limitScaled: number;
  cumulative: number;
  cumulativeNanoUsd: number;
  hasUnknownTokens: boolean;
  hasUnknownMoney: boolean;
  unresolvedCount: number;
  moneyUnresolvedCount: number;
}

export interface BudgetAttemptUsageView {
  requestId: string;
  attemptId: string;
  principalDomain: string;
  keyId: string | null;
  routeId: string;
  serviceIds: string[];
  upstreamId: string;
  model: string | null;
  clientModel: string | null;
  month: string;
  day: string;
  week: string;
  status: 'pending' | 'settled' | 'cancelled' | 'unknown';
  inputTokens: number | null;
  outputTokens: number | null;
  inputSource: string;
  outputSource: string;
  partial: boolean;
  costNanoUsd: number | null;
  costStatus: 'pending' | 'known' | 'unknown';
  recordedAtMs: number;
}

export interface BudgetRuleUsageResponse {
  version: number;
  active: boolean;
  rule: Pick<BudgetRuleSummary, 'id' | 'name' | 'description' | 'enabled' | 'match' | 'subject' | 'unit' | 'mode' | 'limit'>;
  buckets: BudgetBucketUsageView[];
  attemptCount: number;
  attempts: BudgetAttemptUsageView[];
}

export function formatScaled(value: number, unit: BudgetUnit, locale?: string): string {
  const display = unit === 'usd' ? value / 1e9 : value;
  return display.toLocaleString(locale, { maximumFractionDigits: unit === 'usd' ? 6 : 0 });
}

export function formatBudgetLimit(value: number, unit: BudgetUnit, locale?: string): string {
  return value.toLocaleString(locale, { maximumFractionDigits: unit === 'usd' ? 6 : 0 });
}

export const periodLabels: Record<BudgetMode, string> = {
  daily: 'period.daily',
  weekly: 'period.weekly',
  monthly: 'period.monthly',
  cumulative: 'period.cumulative',
};

export type AttemptDisplayStatusKind = 'normal' | 'pending' | 'cancelled' | 'missing_tokens' | 'missing_cost' | 'missing_both';
export type AttemptDisplayStatus = {
  kind: AttemptDisplayStatusKind;
  variant: 'active' | 'standby' | 'muted';
  labelKey: string;
};

export function classifyAttemptStatus(attempt: Pick<BudgetAttemptUsageView, 'status' | 'costStatus'>): AttemptDisplayStatus {
  if (attempt.status === 'cancelled') return { kind: 'cancelled', variant: 'muted', labelKey: 'attemptState.cancelled' };
  if (attempt.status === 'unknown' && attempt.costStatus === 'unknown') return { kind: 'missing_both', variant: 'standby', labelKey: 'attemptState.missingBoth' };
  if (attempt.status === 'unknown') return { kind: 'missing_tokens', variant: 'standby', labelKey: 'attemptState.missingTokens' };
  if (attempt.costStatus === 'unknown') return { kind: 'missing_cost', variant: 'standby', labelKey: 'attemptState.missingCost' };
  if (attempt.status === 'pending' || attempt.costStatus === 'pending') return { kind: 'pending', variant: 'muted', labelKey: 'attemptState.pending' };
  return { kind: 'normal', variant: 'active', labelKey: 'attemptState.normal' };
}

export function formatCostUsd(costNanoUsd: number | null, locale?: string): string {
  return costNanoUsd === null ? '—' : '$' + formatScaled(costNanoUsd, 'usd', locale);
}

export function formatUsageAmount(valueScaled: number, unit: BudgetUnit, locale?: string): string {
  return unit === 'usd' ? '$' + formatScaled(valueScaled, 'usd', locale) : formatScaled(valueScaled, unit, locale);
}

export function formatTokenCount(value: number | null, locale?: string): string {
  return value === null ? '—' : value.toLocaleString(locale, { maximumFractionDigits: 0 });
}

export function formatAttemptTimestamp(ms: number | null | undefined, locale?: string): { short: string; full: string; iso: string } | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return {
    short: new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date),
    full: date.toLocaleString(locale),
    iso: date.toISOString(),
  };
}

export function usageRatioPercent(usedScaled: number, limitScaled: number): number {
  if (!Number.isFinite(usedScaled) || !Number.isFinite(limitScaled) || limitScaled <= 0) return 0;
  return Math.max(0, Math.min(100, usedScaled / limitScaled * 100));
}

export function deriveUsageOverallStatus(enabled: boolean, buckets: readonly Pick<BudgetBucketUsageView, 'status'>[]): 'active' | 'exhausted' | 'unknown' | 'disabled' {
  if (!enabled) return 'disabled';
  if (buckets.some(bucket => bucket.status === 'unknown')) return 'unknown';
  if (buckets.some(bucket => bucket.status === 'exhausted')) return 'exhausted';
  return 'active';
}

export function ruleLimitToScaled(limit: number, unit: BudgetUnit): number {
  return unit === 'usd' ? Math.round(limit * 1e9) : limit;
}

export function conditionExpressionFor(ruleId: string): string {
  return `{{ pluginCondition('token-budget', '${ruleId}') }}`;
}

export function statisticsLink(keyId?: string | null): string {
  return keyId
    ? '/#/plugins/token-stats/statistics?keyId=' + encodeURIComponent(keyId)
    : '/#/plugins/token-stats/statistics';
}
