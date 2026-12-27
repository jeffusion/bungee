import type { PluginStorage, Plugin, TokenStatsAttempt } from '@jeffusion/bungee-core/plugin';
import { definePlugin } from '@jeffusion/bungee-core/plugin';
import type { PluginHooks, PluginInitContext, PluginLogger } from '@jeffusion/bungee-core/plugin';
import {
  TOKEN_METERING_SERVICE_ID, TOKEN_METERING_CONTRACT_VERSION, type TokenMeteringService, type TokenMeteringResult,
  TOKEN_PRICING_SERVICE_ID, TOKEN_PRICING_CONTRACT_VERSION, type TokenPricingService,
} from '@jeffusion/bungee-core/plugin';
import { withReportingWriteTimeout } from './storage';
import { TokenStatsRepository, REPORTING_INCOMPLETE_KEY } from './repository';
import { costNanoUsdOf, TokenStatsPricing, type TokenStatsPricingResolution } from './pricing';
import type { PriceModelMapping, PricingProvider } from './model-mappings';
import { MODELS_DEV_CATALOG_CONTRACT_VERSION, MODELS_DEV_CATALOG_SERVICE_ID, type ModelsDevCatalogService } from '../../models-dev/contract';

const MAPPING_REFRESH_INTERVAL_MS = 10_000;

function rowFromResult(result: TokenMeteringResult): TokenStatsAttempt {
  // Preserve reporting's historical official-only policy for interrupted attempts.
  const inputKnown = result.outcome === 'completed' || result.inputSource === 'official';
  const outputKnown = result.outcome === 'completed' || result.outputSource === 'official';
  const source = (value: TokenMeteringResult['inputSource']): TokenStatsAttempt['input_source'] =>
    value === 'official' ? 'usage' : value === 'none' ? 'unknown' : value;
  return {
    key_id: result.keyId ?? null, attempt_id: result.attemptId, request_id: result.requestId, finished_at_ms: result.finishedAtMs,
    route_id: result.routeId || 'unknown', upstream_id: result.upstreamId || 'unknown', provider: result.provider,
    outcome: result.observationIncomplete && result.outcome === 'completed' ? 'failed' : result.outcome, model: result.model || 'unknown',
    input_tokens: inputKnown ? result.inputTokens ?? null : null, output_tokens: outputKnown ? result.outputTokens ?? null : null,
    input_source: inputKnown ? source(result.inputSource) : 'unknown', output_source: outputKnown ? source(result.outputSource) : 'unknown',
    cache_read_tokens: result.cacheReadTokens ?? null, cache_write_tokens: result.cacheWriteTokens ?? null,
    cost_usd: null, observation_incomplete: result.observationIncomplete,
  };
}

/** One bounded result cache shared by reporting and required budget consumers. */
export class TokenStatsPricingService implements TokenPricingService {
  private readonly resolved = new Map<string, {
    attempt: Promise<Readonly<{ costUsd: number | null; costNanoUsd: number | null; pricingProvider: string | null }>>;
    price: ReturnType<TokenPricingService['price']>;
  }>();
  constructor(private readonly pricing: TokenStatsPricing) {}
  readonly canPrice: TokenPricingService['canPrice'] = async input => {
    return this.pricing.estimate({
      model: input.model,
      provider: input.pricingProvider,
      routeId: input.routeUid ?? input.routeId,
      serviceIds: input.serviceIds,
      upstreamId: input.upstreamId,
      upstreamHost: input.upstreamHost,
      inputTokens: 0,
      outputTokens: 0,
    }) !== null;
  };
  private entryFor(result: TokenMeteringResult) {
    // Include settlement revision and all pricing inputs; revised usage must be priced again.
    const row = rowFromResult(result);
    const key = JSON.stringify([
      result.requestId, result.attemptId, result.settlementVersion,
      result.routeId, result.routeUid ?? null, result.serviceIds ?? null, result.upstreamId, result.upstreamHost ?? null,
      result.model, result.pricingProvider,
      row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens,
    ]);
    const existing = this.resolved.get(key);
    if (existing) return existing;
    const attempt = Promise.resolve().then(async () => {
      const input = {
        model: result.model,
        provider: result.pricingProvider,
        routeId: result.routeUid ?? result.routeId,
        serviceIds: result.serviceIds,
        upstreamId: result.upstreamId,
        upstreamHost: result.upstreamHost,
        inputTokens: row.input_tokens ?? undefined,
        outputTokens: row.output_tokens ?? undefined,
        cacheReadTokens: result.cacheReadTokens,
        cacheWriteTokens: result.cacheWriteTokens,
      };
      const outcome: TokenStatsPricingResolution = typeof this.pricing.resolve === 'function'
        ? this.pricing.resolve(input)
        : { cost: this.pricing.estimate(input), pricingProvider: null };
      const costNanoUsd = costNanoUsdOf(outcome.cost);
      return Object.freeze({ costNanoUsd, costUsd: costNanoUsd === null ? null : costNanoUsd / 1e9, pricingProvider: outcome.pricingProvider });
    });
    const price = attempt.then(({ costUsd, costNanoUsd }) => Object.freeze({ costUsd, costNanoUsd }));
    const entry = { attempt, price };
    this.resolved.set(key, entry);
    if (this.resolved.size > 2048) this.resolved.delete(this.resolved.keys().next().value!);
    return entry;
  }
  readonly resolveAttempt = (result: TokenMeteringResult): Promise<Readonly<{ costUsd: number | null; costNanoUsd: number | null; pricingProvider: string | null }>> =>
    this.entryFor(result).attempt;
  readonly price: TokenPricingService['price'] = result =>
    this.entryFor(result).price;
}

/** In-memory provider & rule view with a bounded background refresh: never SQL per request. */
class MappingCache {
  private mappings: PriceModelMapping[] | undefined = undefined;
  private providers: PricingProvider[] | undefined = undefined;
  private loadedAt = 0;
  private inFlight = false;

  constructor(private readonly load: () => Promise<{ mappings: PriceModelMapping[]; providers: PricingProvider[] }>) {}

  current(): { mappings: PriceModelMapping[] | undefined; providers: PricingProvider[] | undefined } {
    return { mappings: this.mappings, providers: this.providers };
  }

  async refresh(now = Date.now()): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const loaded = await this.load();
      this.mappings = loaded.mappings;
      this.providers = loaded.providers;
      this.loadedAt = now;
    } catch {
      // A read/parse failure must keep pricing unknown, never select a fallback.
      this.mappings = undefined;
      this.providers = undefined;
    } finally {
      this.inFlight = false;
    }
  }

  maybeRefresh(now = Date.now()): void {
    if (this.inFlight || now - this.loadedAt < MAPPING_REFRESH_INTERVAL_MS) return;
    void this.refresh(now);
  }
}

export const TokenStatsPlugin = definePlugin(
  class implements Plugin {
    static readonly name = 'token-stats';
    static readonly version = '4.0.0';
    storage!: PluginStorage;
    logger!: PluginLogger;
    repository!: TokenStatsRepository;
    pricing!: TokenStatsPricing;
    reportingIncomplete = false;
    private unsubscribe?: () => void;
    private mappingRefresh?: ReturnType<typeof setInterval>;

    private markReportingIncomplete(): void {
      if (this.reportingIncomplete) return;
      this.reportingIncomplete = true;
      setTimeout(() => {
        const reportFailure = (error: unknown) => {
          try { this.logger.error('Unable to persist reporting incomplete status', { error: String(error) }); } catch {}
        };
        try {
          const persist = () => this.storage.set(REPORTING_INCOMPLETE_KEY, true);
          const pending = this.storage.observation
            ? this.storage.observation.withDatabase(db => withReportingWriteTimeout(db, persist))
            : persist();
          void pending.catch(reportFailure);
        } catch (error) { reportFailure(error); }
      }, 0);
    }

    constructor(_config: Record<string, unknown> = {}, private readonly pricingFactory?: () => TokenStatsPricing) {}

    private applyPricingConfig(state: { mappings: PriceModelMapping[] | undefined; providers: PricingProvider[] | undefined }): void {
      // Fixture doubles may not implement the extended surface; the real class does.
      if (typeof this.pricing.setMappings === 'function') this.pricing.setMappings(state.mappings);
      if (typeof this.pricing.setProviders === 'function') this.pricing.setProviders(state.providers);
    }

    async init(context: PluginInitContext): Promise<void> {
      if (!context.services) throw new Error('token-stats requires token-metering service');
      const metering = context.services.consume<TokenMeteringService>('token-metering', TOKEN_METERING_SERVICE_ID, TOKEN_METERING_CONTRACT_VERSION);
      // The catalog is optional for metering: without it token-stats still records
      // usage, but costs stay unknown instead of being blocked on a catalog.
      let catalog: ModelsDevCatalogService | null = null;
      try {
        catalog = context.services.consume<ModelsDevCatalogService>(
          'models-dev', MODELS_DEV_CATALOG_SERVICE_ID, MODELS_DEV_CATALOG_CONTRACT_VERSION,
        );
      } catch { catalog = null; }
      this.storage = context.storage.uncached?.() ?? context.storage;
      this.logger = context.logger;
      this.repository = new TokenStatsRepository(context.storage);
      this.pricing = this.pricingFactory?.() ?? new TokenStatsPricing(catalog);
      const mappings = new MappingCache(async () => {
        const [rules, providers] = await Promise.all([
          this.repository.mappings(),
          typeof this.repository.providers === 'function' ? this.repository.providers() : Promise.resolve([]),
        ]);
        return { mappings: rules, providers };
      });
      await mappings.refresh();
      this.applyPricingConfig(mappings.current());
      const pricingService = new TokenStatsPricingService(this.pricing);
      context.services.publish(TOKEN_PRICING_SERVICE_ID, TOKEN_PRICING_CONTRACT_VERSION, { canPrice: pricingService.canPrice, price: pricingService.price });
      this.unsubscribe = metering.subscribe({
        onResult: result => {
          const row = rowFromResult(result);
          // Pick up provider/alias edits without paying SQL per request.
          mappings.maybeRefresh();
          this.applyPricingConfig(mappings.current());
          const resolved = pricingService.resolveAttempt(result);
          void resolved.catch(() => {});
          const accepted = this.repository.enqueueAttempt(async () => {
            try {
              const settled = await resolved;
              return { ...row, cost_usd: settled.costUsd, pricing_provider: settled.pricingProvider };
            } catch (error) { this.markReportingIncomplete(); throw error; }
          }, {
            onFailure: () => this.markReportingIncomplete(),
            warn: (message, metadata) => { this.markReportingIncomplete(); this.logger.warn(message, metadata); },
            error: (message, metadata) => { this.markReportingIncomplete(); this.logger.error(message, metadata); },
          });
          if (!accepted) this.markReportingIncomplete();
        },
        onFailure: () => { this.markReportingIncomplete(); },
      });
      this.mappingRefresh = setInterval(() => { void mappings.refresh().then(() => this.applyPricingConfig(mappings.current())); }, MAPPING_REFRESH_INTERVAL_MS);
      if (typeof this.mappingRefresh.unref === 'function') this.mappingRefresh.unref();
      context.services.onDispose(() => { this.unsubscribe?.(); this.unsubscribe = undefined; });
      this.logger.info('TokenStatsPlugin initialized');
    }

    bodyRequirements(): import('@jeffusion/bungee-core/plugin').PluginBodyRequirements { return { request: 'none' }; }

    register(_hooks: PluginHooks): void {}

    async onDestroy(): Promise<void> {
      this.unsubscribe?.(); this.unsubscribe = undefined;
      if (this.mappingRefresh !== undefined) clearInterval(this.mappingRefresh);
      this.mappingRefresh = undefined;
      this.logger?.info('TokenStatsPlugin destroyed');
    }
  },
);
export default TokenStatsPlugin;
