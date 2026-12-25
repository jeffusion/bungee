import type { DataPrincipal } from '@jeffusion/bungee-core/plugin';

export type BudgetMode = 'daily' | 'weekly' | 'monthly' | 'cumulative';
export type BudgetUnit = 'tokens' | 'usd';

export interface BudgetMatch {
  readonly routes?: readonly string[] | null;
  readonly services?: readonly string[] | null;
  readonly endpoints?: readonly string[] | null;
  readonly models?: readonly string[] | null;
}

export type BudgetSubject =
  | { readonly scope: 'all' }
  | { readonly scope: 'per_key' }
  | { readonly scope: 'keys'; readonly keyIds: readonly string[]; readonly isolation: 'shared' | 'per_key' };

export interface BudgetRule {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly enabled: boolean;
  readonly match: BudgetMatch;
  readonly subject: BudgetSubject;
  readonly unit: BudgetUnit;
  readonly mode: BudgetMode;
  readonly limit: number;
}

export interface BudgetMoneyLedger {
  cumulativeNanoUsd: number;
  monthlyNanoUsd: Record<string, number>;
  dailyNanoUsd: Record<string, number>;
  weeklyNanoUsd: Record<string, number>;
  unresolved: Record<string, 'pending' | 'unknown'>;
}

export interface BudgetBucketLedger {
  ruleId: string;
  bucketKey: string;
  cumulative: number;
  monthly: Record<string, number>;
  daily: Record<string, number>;
  weekly: Record<string, number>;
  unresolved: Record<string, 'pending' | 'unknown'>;
  money: BudgetMoneyLedger;
  collection: {
    dailyWeeklyStartedAtMs: number | null;
    moneyStartedAtMs: number | null;
  };
}

export interface BudgetBucketSnapshot {
  readonly ruleId: string;
  readonly bucketKey: string;
  readonly cumulative: number;
  readonly monthly: Readonly<Record<string, number>>;
  readonly daily: Readonly<Record<string, number>>;
  readonly weekly: Readonly<Record<string, number>>;
  readonly hasUnknownTokens: boolean;
  readonly hasUnknownMoney: boolean;
  readonly cumulativeNanoUsd: number;
  readonly monthlyNanoUsd: Readonly<Record<string, number>>;
  readonly dailyNanoUsd: Readonly<Record<string, number>>;
  readonly weeklyNanoUsd: Readonly<Record<string, number>>;
}

export interface BudgetStateSnapshot {
  readonly version: number;
  readonly rules: readonly BudgetRule[];
  readonly buckets: readonly BudgetBucketSnapshot[];
}

export interface BudgetAttemptEntry {
  readonly ruleId: string;
  readonly bucketKey: string;
  readonly unit: BudgetUnit;
  readonly mode: BudgetMode;
  readonly limit: number;
}

export interface BudgetAttemptSnapshot {
  readonly requestId: string;
  readonly attemptId: string;
  readonly principal: DataPrincipal;
  readonly routeId: string;
  readonly entryRouteId?: string;
  readonly serviceIds: readonly string[];
  readonly upstreamId: string;
  readonly model: string | null;
  readonly clientModel: string | null;
  readonly month: string;
  readonly day: string;
  readonly week: string;
  readonly version: number;
  readonly entries: readonly BudgetAttemptEntry[];
}

export const GLOBAL_BUCKET_KEY = 'global';
export const TOKEN_BUDGET_SNAPSHOT_SERVICE_ID = 'token-budget.state.snapshot.v1';
export const TOKEN_BUDGET_SNAPSHOT_VERSION = 1;
export const TOKEN_BUDGET_SNAPSHOT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    version: { type: 'number', integer: true, minimum: 0 },
    rules: { type: 'json', maxBytes: 4 * 1024 * 1024 },
    buckets: { type: 'json', maxBytes: 8 * 1024 * 1024 },
  },
} as const);
export const TOKEN_BUDGET_SNAPSHOT_CONTRACT = Object.freeze({
  id: TOKEN_BUDGET_SNAPSHOT_SERVICE_ID,
  version: TOKEN_BUDGET_SNAPSHOT_VERSION,
  content: TOKEN_BUDGET_SNAPSHOT_SCHEMA,
});
