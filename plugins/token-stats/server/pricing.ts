/**
 * Token-stats pricing.
 *
 * There is no download, scheduler or cache here: prices come from the models-dev
 * public catalog service, and explicit custom providers / alias mappings are owned
 * by token-stats. Matching a custom pricing provider strictly isolates pricing to
 * that provider's rules: missing models stay unknown instead of falling back.
 */

import type { ModelsDevCatalogService, ModelsDevModelMatch } from '../../models-dev/contract';
import {
  customMappingToMatch,
  normalizePricingHost,
  toCatalogPricingProviderId,
  toCustomPricingProviderId,
  type PriceModelMapping,
  type PricingProvider,
} from './model-mappings';

export interface TokenStatsPricingInput {
  readonly model?: string;
  readonly provider?: string;
  /** Real upstream URL, when the caller has it; used only for provider.api matching. */
  readonly url?: string;
  readonly routeId?: string;
  readonly serviceIds?: readonly string[];
  readonly upstreamId?: string;
  readonly upstreamHost?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type TokenStatsPricingResolution = Readonly<{
  cost: number | null;
  pricingProvider: string | null;
}>;

const TOKENS_PER_UNIT = 1_000_000;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function costOf(match: ModelsDevModelMatch, input: TokenStatsPricingInput): number | null {
  const inputTokens = input.inputTokens;
  const outputTokens = input.outputTokens;
  if (!isNonNegativeInteger(inputTokens) || !isNonNegativeInteger(outputTokens)) return null;
  const cacheReads = input.cacheReadTokens ?? 0;
  const cacheWrites = input.cacheWriteTokens ?? 0;
  if (!isNonNegativeInteger(cacheReads) || !isNonNegativeInteger(cacheWrites)
    || cacheReads + cacheWrites > inputTokens) return null;
  let rates: Pick<ModelsDevModelMatch, 'input' | 'output' | 'cacheRead' | 'cacheWrite'> = match;
  // Bands are ascending and apply to the entire request, including cached input.
  for (const tier of match.contextTiers ?? []) {
    if (inputTokens < tier.minimumInputTokens) break;
    rates = tier;
  }
  const cacheRead = rates.cacheRead ?? match.cacheRead ?? rates.input;
  const cacheWrite = rates.cacheWrite ?? match.cacheWrite ?? rates.input;
  const baseInput = inputTokens - cacheReads - cacheWrites;
  const total =
    baseInput * rates.input
    + outputTokens * rates.output
    + cacheReads * cacheRead
    + cacheWrites * cacheWrite;
  const cost = total / TOKENS_PER_UNIT;
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

export function costNanoUsdOf(cost: number | null): number | null {
  if (cost === null || !Number.isFinite(cost) || cost < 0) return null;
  const nano = Math.round(cost * 1e9);
  return Number.isSafeInteger(nano) ? nano : null;
}

function candidateHostOf(input: TokenStatsPricingInput): string | null {
  if (input.upstreamHost) {
    try { return normalizePricingHost(input.upstreamHost); } catch { /* ignore invalid host */ }
  }
  for (const raw of [input.url, input.provider]) {
    if (!raw || !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) continue;
    try {
      const parsed = new URL(raw);
      return parsed.port ? `${parsed.hostname.toLowerCase()}:${parsed.port}` : parsed.hostname.toLowerCase();
    } catch { /* ignore invalid url */ }
  }
  return null;
}

function hostMatches(configured: string, candidate: string): boolean {
  if (configured === candidate) return true;
  if (configured.includes(':')) return false;
  const candidateHostname = candidate.includes(':') && !candidate.startsWith('[')
    ? candidate.slice(0, candidate.lastIndexOf(':'))
    : candidate;
  return configured === candidateHostname;
}

/**
 * Priority: endpoint (upstreamId) > service (serviceIds) > route (routeId) > host (upstreamHost).
 */
export function matchCustomPricingProvider(
  providers: readonly PricingProvider[],
  input: TokenStatsPricingInput,
): PricingProvider | null {
  if (!providers.length) return null;
  if (input.upstreamId) {
    const match = providers.find(provider => provider.match.endpoints?.includes(input.upstreamId!));
    if (match) return match;
  }
  if (input.serviceIds?.length) {
    for (const serviceId of input.serviceIds) {
      const match = providers.find(provider => provider.match.services?.includes(serviceId));
      if (match) return match;
    }
  }
  if (input.routeId) {
    const match = providers.find(provider => provider.match.routes?.includes(input.routeId!));
    if (match) return match;
  }
  const host = candidateHostOf(input);
  if (host) {
    const match = providers.find(provider => provider.match.hosts?.some(configured => hostMatches(configured, host)));
    if (match) return match;
  }
  return null;
}

function detectCatalogProvider(catalog: ModelsDevCatalogService | null, input: TokenStatsPricingInput): string | null {
  if (catalog === null) return null;
  const hint = input.provider;
  const isUrl = typeof hint === 'string' && (hint.includes('://') || hint.includes('/'));
  if (hint && !isUrl) {
    return catalog.providers().some(provider => provider.provider === hint) ? toCatalogPricingProviderId(hint) : null;
  }
  const url = isUrl ? hint : input.url;
  if (url) {
    const resolved = catalog.resolveProvider({ url });
    if (resolved) return toCatalogPricingProviderId(resolved.provider);
  }
  if (input.upstreamHost) {
    const resolved = catalog.resolveProvider({ url: `https://${input.upstreamHost}/` });
    if (resolved) return toCatalogPricingProviderId(resolved.provider);
  }
  return null;
}

function applyMapping(catalog: ModelsDevCatalogService | null, mapping: PriceModelMapping, input: TokenStatsPricingInput): number | null {
  if (mapping.kind === 'custom') return costOf(customMappingToMatch(mapping), input);
  if (catalog === null) return null;
  const target = catalog.resolveModel({ model: mapping.model, pricingProvider: mapping.provider });
  return target === null ? null : costOf(target, input);
}

/**
 * Resolve both cost and pricing provider attribution.
 * When a custom pricing provider matches, ONLY its rules apply (strict isolation).
 */
export function resolveTokenStatsPricing(
  catalog: ModelsDevCatalogService | null,
  input: TokenStatsPricingInput,
  mappings: readonly PriceModelMapping[] = [],
  providers: readonly PricingProvider[] = [],
): TokenStatsPricingResolution {
  const customProvider = matchCustomPricingProvider(providers, input);
  const hasModel = typeof input.model === 'string' && input.model.length > 0;
  if (customProvider) {
    const pricingProvider = toCustomPricingProviderId(customProvider.id);
    if (!hasModel) return Object.freeze({ cost: null, pricingProvider });
    const mapping = mappings.find(item => item.pricingProvider === pricingProvider && item.source === input.model);
    if (!mapping) return Object.freeze({ cost: null, pricingProvider });
    return Object.freeze({ cost: applyMapping(catalog, mapping, input), pricingProvider });
  }

  const detectedProvider = detectCatalogProvider(catalog, input);
  if (!hasModel) return Object.freeze({ cost: null, pricingProvider: detectedProvider });

  const scopedMapping = detectedProvider === null ? undefined
    : mappings.find(item => item.pricingProvider === detectedProvider && item.source === input.model);
  if (scopedMapping) return Object.freeze({ cost: applyMapping(catalog, scopedMapping, input), pricingProvider: detectedProvider });

  const globalMapping = mappings.find(item => item.pricingProvider === undefined && item.source === input.model);
  if (globalMapping?.kind === 'custom') {
    return Object.freeze({
      cost: costOf(customMappingToMatch(globalMapping), input),
      pricingProvider: detectedProvider,
    });
  }
  if (globalMapping?.kind === 'catalog') {
    const pricingProvider = toCatalogPricingProviderId(globalMapping.provider);
    return Object.freeze({
      cost: applyMapping(catalog, globalMapping, input),
      pricingProvider,
    });
  }

  if (catalog === null) return Object.freeze({ cost: null, pricingProvider: null });
  const match = catalog.resolveModel({
    model: input.model!,
    mode: 'estimate',
    ...(input.provider === undefined ? {} : { pricingProvider: input.provider }),
    ...(input.url === undefined ? {} : { url: input.url }),
  });
  if (match !== null) {
    const pricingProvider = toCatalogPricingProviderId(match.provider);
    const inferredMapping = detectedProvider !== null ? undefined
      : mappings.find(item => item.pricingProvider === pricingProvider && item.source === input.model);
    return Object.freeze({ cost: inferredMapping ? applyMapping(catalog, inferredMapping, input) : costOf(match, input), pricingProvider });
  }
  return Object.freeze({ cost: null, pricingProvider: detectedProvider });
}

/**
 * Resolve one price. Explicit aliases are exact and case-sensitive and take
 * priority over every inferred match; a missing alias target stays unknown rather
 * than falling back to another provider.
 */
export function calculateTokenStatsCost(
  catalog: ModelsDevCatalogService | null,
  input: TokenStatsPricingInput,
  mappings: readonly PriceModelMapping[] = [],
  providers: readonly PricingProvider[] = [],
): number | null {
  return resolveTokenStatsPricing(catalog, input, mappings, providers).cost;
}

/** Reads the models-dev catalog service and applies token-stats custom providers & aliases. */
export class TokenStatsPricing {
  private mappings: PriceModelMapping[] | undefined = [];
  private providers: PricingProvider[] | undefined = [];

  constructor(private readonly catalog: ModelsDevCatalogService | null) {}

  /** Alias read failures must keep pricing unknown, not select a fallback price. */
  setMappings(mappings: PriceModelMapping[] | undefined): void { this.mappings = mappings; }

  /** Provider read failures must keep pricing unknown, not select a fallback price. */
  setProviders(providers: PricingProvider[] | undefined): void { this.providers = providers; }

  hasMappings(): boolean { return this.mappings !== undefined; }

  hasProviders(): boolean { return this.providers !== undefined; }

  resolve(input: TokenStatsPricingInput): TokenStatsPricingResolution {
    if (this.mappings === undefined || this.providers === undefined) {
      return Object.freeze({ cost: null, pricingProvider: null });
    }
    return resolveTokenStatsPricing(this.catalog, input, this.mappings, this.providers);
  }

  estimate(input: TokenStatsPricingInput): number | null {
    return this.resolve(input).cost;
  }

  /** Catalog availability is reported separately; nothing is awaited here. */
  ready(): Promise<void> { return Promise.resolve(); }
}
