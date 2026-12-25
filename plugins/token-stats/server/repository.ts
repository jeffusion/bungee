import type {
  PluginStorage,
  TokenStatsAttempt,
  TokenStatsMetricName,
  TokenStatsMeteringStorage,
  TokenStatsSnapshotMetrics,
  TokenStatsRange,
} from '@jeffusion/bungee-core/plugin';
import type { CanonicalTokenAccountingEventV2 } from '@jeffusion/bungee-llms/plugin-api';
import type { ModelsDevCatalogService, ModelsDevModelMatch } from '../../models-dev/contract';
// The control artifact needs only authority names, not the worker conversion runtime.
const TOKEN_ACCOUNTING_AUTHORITIES = ['official', 'local', 'heuristic', 'partial', 'none'] as const satisfies readonly CanonicalTokenAccountingEventV2['inputAuthority'][];
import { SQLiteTokenStatsMetering } from './storage';
import { TOKEN_STATS_RANGES, TOKEN_STATS_RETENTION_MS } from '@jeffusion/bungee-core/plugin';
import {
  PRICE_MODEL_MAPPINGS_KEY,
  PRICING_PROVIDERS_KEY,
  parsePriceModelMappings,
  parsePricingProviders,
  customMappingToMatch,
  priceMappingKey,
  parseStoredPricingProvider,
  toCatalogPricingProviderId,
  type PriceModelMapping,
  type PricingProvider,
} from './model-mappings';

export type GroupByDimension = 'model' | 'provider' | 'key' | 'time' | 'provider-time' | 'key-time';
type TokenAccountingAuthority = typeof TOKEN_ACCOUNTING_AUTHORITIES[number];
export type CanonicalEvent = CanonicalTokenAccountingEventV2;

export interface AuthorityBreakdownDto {
  input: Record<TokenAccountingAuthority, number>;
  output: Record<TokenAccountingAuthority, number>;
}

export interface GroupedAggregateDto {
  dimension: string;
  pricingProvider?: string | null;
  bucketStartMs?: number;
  inputTokens: number;
  outputTokens: number;
  officialInputTokens: number;
  officialOutputTokens: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  partialOutputs: number;
  logicalRequests: number;
  upstreamAttempts: number;
  observationIncompleteAttempts: number;
  estimatedCostUsd: number | null;
  authorityBreakdown: AuthorityBreakdownDto;
}

export interface AggregateDto extends Omit<GroupedAggregateDto, 'dimension' | 'bucketStartMs' | 'inputTokens' | 'outputTokens'> {
  /** Sticky evidence of dropped or failed reporting, shared across worker/control processes. */
  reportingIncomplete: boolean;
  groupBy: GroupByDimension;
  asOfMs: number;
  bucketMs?: number;
  bucketStarts?: number[];
  bucketEndMs?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  data: GroupedAggregateDto[];
}

export class TokenStatsRepositoryError extends Error {
  constructor(message: string) { super(message); this.name = 'TokenStatsRepositoryError'; }
}

export class TokenStatsRepositoryLimitError extends TokenStatsRepositoryError {}

export interface ClientModelPage {
  /** Distinct raw client/attempt model names, exactly as recorded (original case). */
  models: string[];
  total: number;
  page: number;
  pageSize: number;
}

export const MAX_CLIENT_MODEL_PAGE_SIZE = 100;
export const MAX_CLIENT_MODEL_PAGE = 400;
const CLIENT_MODEL_KEYWORD_MAX = 256;

export const REPORTING_INCOMPLETE_KEY = 'reporting:incomplete';

type MeteringLogger = { onFailure?(): void; warn(message: string, metadata?: object): void; error(message: string, metadata?: object): void };
type AttemptTask = () => TokenStatsAttempt | undefined | Promise<TokenStatsAttempt | undefined>;
type QueuedAttempt = { metering: TokenStatsMeteringStorage; task: AttemptTask; logger: MeteringLogger };
type FailureStage = 'prepare' | 'missing_row' | 'write';

const MAX_PENDING_ATTEMPTS = 256;
const LOG_INTERVAL_MS = 60_000;
const pendingAttempts: QueuedAttempt[] = [];
let pendingCount = 0;
let drainTimer: ReturnType<typeof setTimeout> | undefined;
let draining = false;
let lastDropLogAt = 0;
const lastFailureLogAt = new Map<string, number>();

function failureCode(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'rpc_timeout';
  if (error instanceof Error && error.name === 'DataAdmissionError' && 'code' in error) {
    switch (error.code) {
      case 'invalid_worker_rpc':
      case 'worker_not_admitted':
      case 'rpc_busy':
      case 'rpc_capacity': return error.code;
      default: return 'rpc_rejected';
    }
  }
  return 'unclassified';
}

function logRateLimited(logger: MeteringLogger, stage: 'drop' | FailureStage, error?: unknown): void {
  try { logger.onFailure?.(); } catch { /* failure reporting must not affect proxy flow */ }
  const now = Date.now();
  if (stage === 'drop') {
    if (now - lastDropLogAt < LOG_INTERVAL_MS) return;
    lastDropLogAt = now;
    try { logger.warn('Token stats attempt queue full; dropping metering rows', { capacity: MAX_PENDING_ATTEMPTS }); } catch { /* logging must not affect proxy flow */ }
    return;
  }
  try {
    const failure = `${stage}/${failureCode(error)}`;
    if (now - (lastFailureLogAt.get(failure) ?? 0) < LOG_INTERVAL_MS) return;
    lastFailureLogAt.set(failure, now);
    logger.error(`Token stats attempt processing failed; dropping metering row [${failure}]`);
  } catch { /* logging must not affect proxy flow */ }
}

function scheduleDrain(): void {
  if (drainTimer !== undefined || draining) return;
  drainTimer = setTimeout(() => { drainTimer = undefined; void drainOneAttempt(); }, 0);
}

async function drainOneAttempt(): Promise<void> {
  if (draining) return;
  const item = pendingAttempts.shift();
  if (!item) return;
  draining = true;
  let stage: FailureStage = 'prepare';
  try {
    const row = await item.task();
    if (row === undefined) return logRateLimited(item.logger, 'missing_row');
    stage = 'write';
    await item.metering.recordAttempt(row);
  } catch (error) {
    logRateLimited(item.logger, stage, error);
  } finally {
    pendingCount--;
    draining = false;
    if (pendingAttempts.length) scheduleDrain();
  }
}

const METRIC_FIELDS: readonly TokenStatsMetricName[] = [
  'inputTokens', 'outputTokens', 'officialInputTokens', 'officialOutputTokens',
  'estimatedInputTokens', 'estimatedOutputTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'partialOutputs', 'logicalRequests', 'upstreamAttempts', 'observationIncompleteAttempts',
  'inputAuthorityOfficial', 'inputAuthorityLocal', 'inputAuthorityHeuristic', 'inputAuthorityPartial', 'inputAuthorityNone',
  'outputAuthorityOfficial', 'outputAuthorityLocal', 'outputAuthorityHeuristic', 'outputAuthorityPartial', 'outputAuthorityNone',
];

function emptyMetrics(): TokenStatsSnapshotMetrics {
  return { ...Object.fromEntries(METRIC_FIELDS.map((key) => [key, 0])) as Record<TokenStatsMetricName, number>, estimatedCostUsd: null };
}

function emptyAuthorityBreakdown(): AuthorityBreakdownDto {
  const empty = () => Object.fromEntries(TOKEN_ACCOUNTING_AUTHORITIES.map((authority) => [authority, 0])) as Record<TokenAccountingAuthority, number>;
  return { input: empty(), output: empty() };
}

function metricsToDto(metrics: TokenStatsSnapshotMetrics): Omit<GroupedAggregateDto, 'dimension'> {
  const authorityBreakdown = emptyAuthorityBreakdown();
  for (const authority of TOKEN_ACCOUNTING_AUTHORITIES) {
    authorityBreakdown.input[authority] = metrics[`inputAuthority${authority[0]!.toUpperCase()}${authority.slice(1)}` as TokenStatsMetricName];
    authorityBreakdown.output[authority] = metrics[`outputAuthority${authority[0]!.toUpperCase()}${authority.slice(1)}` as TokenStatsMetricName];
  }
  return {
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    officialInputTokens: metrics.officialInputTokens,
    officialOutputTokens: metrics.officialOutputTokens,
    estimatedInputTokens: metrics.estimatedInputTokens,
    estimatedOutputTokens: metrics.estimatedOutputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    cacheWriteTokens: metrics.cacheWriteTokens,
    partialOutputs: metrics.partialOutputs,
    logicalRequests: metrics.logicalRequests,
    upstreamAttempts: metrics.upstreamAttempts,
    observationIncompleteAttempts: metrics.observationIncompleteAttempts,
    estimatedCostUsd: metrics.estimatedCostUsd,
    authorityBreakdown,
  };
}

function sourceFor(value: number | undefined, authority: CanonicalTokenAccountingEventV2['inputAuthority']): TokenStatsAttempt['input_source'] {
  if (!Number.isSafeInteger(value) || value! < 0) return 'unknown';
  if (authority === 'official') return 'usage';
  if (authority === 'partial') return 'partial';
  return authority === 'none' ? 'unknown' : 'estimated';
}

export function attemptRowFromEvent(
  event: CanonicalEvent,
  finishedAtMs: number,
  observationIncomplete: boolean,
  model: string,
): TokenStatsAttempt {
  const inputSource = sourceFor(event.inputTokens, event.inputAuthority);
  const outputSource = sourceFor(event.outputTokens, event.outputAuthority);
  return {
    attempt_id: event.attemptId,
    request_id: event.requestId,
    finished_at_ms: finishedAtMs,
    route_id: event.routeId || 'unknown',
    upstream_id: event.upstreamId || 'unknown',
    provider: event.provider || 'unknown',
    outcome: event.outcome,
    model,
    input_tokens: inputSource === 'unknown' ? null : event.inputTokens!,
    output_tokens: outputSource === 'unknown' ? null : event.outputTokens!,
    input_source: inputSource,
    output_source: outputSource,
    cache_read_tokens: Number.isSafeInteger(event.cacheReadTokens) && event.cacheReadTokens! >= 0 ? event.cacheReadTokens! : null,
    cache_write_tokens: Number.isSafeInteger(event.cacheWriteTokens) && event.cacheWriteTokens! >= 0 ? event.cacheWriteTokens! : null,
    cost_usd: null,
    observation_incomplete: observationIncomplete,
  };
}

export class TokenStatsRepository {
  private readonly metering: TokenStatsMeteringStorage & Partial<Pick<SQLiteTokenStatsMetering, 'queryPricingModels' | 'listPricingProviders'>>;

  constructor(private readonly storage: PluginStorage) {
    if (!storage.metering && !storage.observation) throw new TokenStatsRepositoryError('token-stats metering storage is required');
    this.metering = storage.metering ?? new SQLiteTokenStatsMetering(storage.observation!);
  }

  /** Defers synchronous task work to drain; a task can still occupy the EventLoop. */
  enqueueAttempt(task: AttemptTask, logger: MeteringLogger): boolean {
    if (pendingCount >= MAX_PENDING_ATTEMPTS) {
      logRateLimited(logger, 'drop');
      return false;
    }
    pendingAttempts.push({ metering: this.metering, task, logger });
    pendingCount++;
    scheduleDrain();
    return true;
  }

  async query(range: string, groupBy: GroupByDimension, asOfMs = Date.now(), timeZone?: string, keyId?: string, catalog?: ModelsDevCatalogService, pricingProvider?: string): Promise<AggregateDto> {
    if (!(TOKEN_STATS_RANGES as readonly string[]).includes(range)) throw new TokenStatsRepositoryError('invalid token-stats range');
    if (groupBy !== 'model' && groupBy !== 'provider' && groupBy !== 'time' && groupBy !== 'provider-time' && groupBy !== 'key' && groupBy !== 'key-time') {
      throw new TokenStatsRepositoryError('invalid token-stats groupBy');
    }
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0) throw new TokenStatsRepositoryError('invalid token-stats asOfMs');
    const window = { asOfMs, range: range as TokenStatsRange, groupBy, timeZone, keyId, pricingProvider };
    let input: Parameters<SQLiteTokenStatsMetering['queryWindowSnapshot']>[0] = window;
    if (this.metering.queryPricingModels) {
      const mappings = await this.mappings().catch(() => undefined);
      if (mappings && (catalog || mappings.some(mapping => mapping.kind === 'custom'))) {
        const pricingModels = await this.metering.queryPricingModels(window);
        const entries = 'entries' in pricingModels && Array.isArray(pricingModels.entries)
          ? pricingModels.entries
          : pricingModels.models.map(model => ({ model, pricingProvider: null }));
        const byKey = new Map(mappings.map(mapping => [priceMappingKey(mapping), mapping]));
        const prices: Array<[string, string | null, ModelsDevModelMatch]> = [];
        for (const entry of entries) {
          const parsedProvider = parseStoredPricingProvider(entry.pricingProvider);
          const lookup = (pricingProvider?: string) => byKey.get(priceMappingKey({ pricingProvider, source: entry.model }));
          const scoped = parsedProvider.kind === 'unassigned' ? undefined : lookup(parsedProvider.stored);
          let mapped = scoped ?? (parsedProvider.kind === 'custom' ? undefined : lookup());
          let price: ModelsDevModelMatch | null = null;
          if (!mapped && parsedProvider.kind !== 'custom' && catalog) {
            price = catalog.resolveModel(parsedProvider.kind === 'catalog'
              ? { model: entry.model, pricingProvider: parsedProvider.id, mode: 'estimate' }
              : { model: entry.model, mode: 'estimate' });
            if (price && parsedProvider.kind === 'unassigned') mapped = lookup(toCatalogPricingProviderId(price.provider));
          }
          if (mapped?.kind === 'custom') price = customMappingToMatch(mapped);
          else if (mapped?.kind === 'catalog') price = catalog?.resolveModel({ model: mapped.model, pricingProvider: mapped.provider }) ?? null;
          if (price !== null) prices.push([entry.model, entry.pricingProvider, price]);
        }
        input = { ...window, pricing: { throughRow: pricingModels.throughRow, prices } };
      }
    }
    const snapshot = await this.metering.queryWindowSnapshot(input);
    const total = metricsToDto(snapshot.all);
    const { inputTokens, outputTokens, ...summary } = total;
    return {
      reportingIncomplete: await (this.storage.uncached?.() ?? this.storage).get(REPORTING_INCOMPLETE_KEY) === true,
      groupBy,
      asOfMs,
      ...summary,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
      ...(snapshot.bucketMs === undefined ? {} : { bucketMs: snapshot.bucketMs }),
      ...(snapshot.bucketStarts === undefined ? {} : { bucketStarts: snapshot.bucketStarts }),
      ...(snapshot.bucketEndMs === undefined ? {} : { bucketEndMs: snapshot.bucketEndMs }),
      data: snapshot.data.map((row) => ({
        dimension: row.dimension,
        ...(row.pricingProvider === undefined ? {} : { pricingProvider: row.pricingProvider }),
        ...(row.bucketStartMs === undefined ? {} : { bucketStartMs: row.bucketStartMs }),
        ...metricsToDto(row.metrics),
      })).sort(groupBy === 'model'
        ? (a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens
          || b.upstreamAttempts - a.upstreamAttempts
          || a.dimension.localeCompare(b.dimension)
          || (a.pricingProvider ?? '').localeCompare(b.pricingProvider ?? '')
        : groupBy === 'provider' || groupBy === 'key'
          ? (a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens
            || b.upstreamAttempts - a.upstreamAttempts
            || a.dimension.localeCompare(b.dimension)
          : (a, b) => a.bucketStartMs! - b.bucketStartMs! || a.dimension.localeCompare(b.dimension)),
    };
  }

  /**
   * Distinct real client model names within the retention window, independent of
   * the dashboard's current time-range filter or Top-N truncation. No synthetic
   * rows are inserted; a storage failure propagates instead of returning an empty
   * page. Bounded and fully reachable through paging.
   */
  async listClientModels(input: { keyword?: string; page?: number; pageSize?: number } = {}): Promise<ClientModelPage> {
    const pageSize = Math.max(1, Math.min(MAX_CLIENT_MODEL_PAGE_SIZE, Math.trunc(input.pageSize ?? 50)));
    const page = Math.max(1, Math.trunc(input.page ?? 1));
    if (!Number.isSafeInteger(page) || page > MAX_CLIENT_MODEL_PAGE) throw new TokenStatsRepositoryError('invalid token-stats page');
    const keyword = input.keyword;
    if (keyword !== undefined && (typeof keyword !== 'string' || keyword.length > CLIENT_MODEL_KEYWORD_MAX)) {
      throw new TokenStatsRepositoryError('invalid token-stats keyword');
    }
    if (this.metering.listClientModels) return this.metering.listClientModels({page,pageSize,keyword});
    throw new TokenStatsRepositoryError('token-stats client models capability is required');
  }

  async listPricingProviders(): Promise<{ providers: string[]; hasUnassigned: boolean }> {
    if (this.metering.listPricingProviders) return this.metering.listPricingProviders();
    throw new TokenStatsRepositoryError('token-stats pricing providers capability is required');
  }

  /** Price aliases and custom providers are token-stats business state, read/written through this repository. */
  async providers(): Promise<PricingProvider[]> {
    if (!this.storage.readStrict) throw new Error('token-stats strict storage capability is required');
    const result = await this.storage.readStrict(PRICING_PROVIDERS_KEY);
    try {
      return parsePricingProviders(result.found ? result.value : []);
    } catch {
      throw new TokenStatsRepositoryError('invalid persisted pricing providers');
    }
  }

  async configureProviders(providers: PricingProvider[]): Promise<void> {
    await this.storage.set(PRICING_PROVIDERS_KEY, providers);
  }

  async mappings(): Promise<PriceModelMapping[]> {
    if (!this.storage.readStrict) throw new Error('token-stats strict storage capability is required');
    const result = await this.storage.readStrict(PRICE_MODEL_MAPPINGS_KEY);
    try {
      return parsePriceModelMappings(result.found ? result.value : []);
    } catch {
      throw new TokenStatsRepositoryError('invalid persisted pricing rules');
    }
  }

  async configureMappings(mappings: PriceModelMapping[]): Promise<void> {
    await this.storage.set(PRICE_MODEL_MAPPINGS_KEY, mappings);
  }
}
