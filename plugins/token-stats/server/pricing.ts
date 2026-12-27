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
  CATALOG_PRICING_PROVIDER_PREFIX,
  customMappingToMatch,
  priceMappingKey,
  referenceTargetOf,
  parseStoredPricingProvider,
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
 * Priority: endpoint (upstreamId) > service (serviceIds, innermost first) > route (routeId) > host (upstreamHost).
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
    for (let i = input.serviceIds.length - 1; i >= 0; i--) {
      const serviceId = input.serviceIds[i]!;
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

export function resolvePriceMappingMatch(
  catalog: ModelsDevCatalogService | null, mapping: PriceModelMapping, mappings: readonly PriceModelMapping[],
): ModelsDevModelMatch | null {
  if (mapping.kind === 'custom') return customMappingToMatch(mapping);
  const { targetProvider, targetModel } = referenceTargetOf(mapping);
  const selfKey = priceMappingKey(mapping);
  const targetKey = priceMappingKey({ pricingProvider: targetProvider, source: targetModel });
  if (targetKey !== selfKey) {
    const targetRule = findMapping(mappings, targetModel, targetProvider);
    if (targetRule) return targetRule.kind === 'custom' ? customMappingToMatch(targetRule) : null;
  }
  if (mapping.kind === 'catalog') {
    return catalog?.resolveModel({ model: mapping.model, pricingProvider: mapping.provider }) ?? null;
  }
  return null;
}

type ResolvedPricingRule = { match: ModelsDevModelMatch | null; pricingProvider: string | null };

function extractModelPrefix(model: string): string | null {
  return /^([^:/]+)[:/].+/.exec(model)?.[1]?.toLowerCase() ?? null;
}

function inferOriginalCatalogLab(model: string): string | null {
  const name = model.trim().toLowerCase()
    .replace(/^(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/google\/models\//, '').replace(/^models\//, '');
  if (/^(?:gpt-|o\d+(?:-|$))/.test(name)) return 'openai';
  if (name.startsWith('claude-')) return 'anthropic';
  if (name.startsWith('gemini-')) return 'google';
  if (name.startsWith('grok-')) return 'xai';
  return null;
}

function findMapping(mappings: readonly PriceModelMapping[], model: string, pricingProvider?: string): PriceModelMapping | undefined {
  return mappings.find(item => item.pricingProvider === pricingProvider && item.source === model);
}

function resolveGlobalMapping(catalog: ModelsDevCatalogService | null, mapping: PriceModelMapping, detected: string | null, mappings: readonly PriceModelMapping[]): ResolvedPricingRule {
  return { match: resolvePriceMappingMatch(catalog, mapping, mappings), pricingProvider: mapping.kind === 'catalog' ? toCatalogPricingProviderId(mapping.provider) : detected };
}

export function resolveUnassignedModelPricing(
  catalog: ModelsDevCatalogService | null, model: string, mappings: readonly PriceModelMapping[], url?: string,
): ResolvedPricingRule {
  const global = findMapping(mappings, model);
  if (global) return resolveGlobalMapping(catalog, global, null, mappings);
  const lab = inferOriginalCatalogLab(model);
  const exact = catalog?.resolveModel({ model, mode: 'exact', url })
    ?? (lab === null ? null : catalog?.resolveModel({ model, pricingProvider: lab, mode: 'exact' }) ?? null);
  const attributed = (match: ModelsDevModelMatch): ResolvedPricingRule => {
    const pricingProvider = toCatalogPricingProviderId(match.provider);
    const rule = findMapping(mappings, model, pricingProvider);
    return { match: rule ? resolvePriceMappingMatch(catalog, rule, mappings) : match, pricingProvider };
  };
  if (exact) return attributed(exact);

  const candidates = mappings.filter(item => item.source === model && item.pricingProvider?.startsWith(CATALOG_PRICING_PROVIDER_PREFIX));
  const uniqueFor = (hint: string | null, ignoreCase = false) => {
    if (hint === null) return undefined;
    const matches = candidates.filter(item => {
      const { id } = parseStoredPricingProvider(item.pricingProvider);
      return (ignoreCase ? id?.toLowerCase() : id) === hint;
    });
    return matches.length === 1 ? matches[0] : undefined;
  };
  const selected = candidates.length === 1 ? candidates[0] : uniqueFor(extractModelPrefix(model), true) ?? uniqueFor(lab);
  if (selected) return { match: resolvePriceMappingMatch(catalog, selected, mappings), pricingProvider: selected.pricingProvider! };
  const estimate = catalog?.resolveModel({ model, mode: 'estimate', url });
  return estimate ? attributed(estimate) : { match: null, pricingProvider: null };
}

export function resolveStoredProviderModelPricing(
  catalog: ModelsDevCatalogService | null, storedProvider: string, model: string, mappings: readonly PriceModelMapping[],
): ModelsDevModelMatch | null {
  const provider = parseStoredPricingProvider(storedProvider);
  if (provider.kind === 'unassigned') return resolveUnassignedModelPricing(catalog, model, mappings).match;
  const mapped = findMapping(mappings, model, provider.stored)
    ?? (provider.kind === 'custom' ? undefined : findMapping(mappings, model));
  if (mapped) return resolvePriceMappingMatch(catalog, mapped, mappings);
  return provider.kind === 'catalog' ? catalog?.resolveModel({ model, pricingProvider: provider.id, mode: 'estimate' }) ?? null : null;
}

/** Resolve cost and attribution without leaking fallback prices into matching custom scopes. */
export function resolveTokenStatsPricing(
  catalog: ModelsDevCatalogService | null,
  input: TokenStatsPricingInput,
  mappings: readonly PriceModelMapping[] = [],
  providers: readonly PricingProvider[] = [],
): TokenStatsPricingResolution {
  const settle = ({ match, pricingProvider }: ResolvedPricingRule) => Object.freeze({
    cost: match === null ? null : costOf(match, input), pricingProvider,
  });
  const customProvider = matchCustomPricingProvider(providers, input);
  const model = input.model;
  if (customProvider) {
    const pricingProvider = toCustomPricingProviderId(customProvider.id);
    const rule = model ? findMapping(mappings, model, pricingProvider) : undefined;
    return settle({ match: rule ? resolvePriceMappingMatch(catalog, rule, mappings) : null, pricingProvider });
  }

  const detected = detectCatalogProvider(catalog, input);
  if (!model) return settle({ match: null, pricingProvider: detected });
  const hint = input.provider;
  const hintIsUrl = hint?.includes('://') || hint?.includes('/');
  if (detected === null && (!hint || hintIsUrl)) {
    return settle(resolveUnassignedModelPricing(catalog, model, mappings, hintIsUrl ? hint : input.url));
  }
  const scoped = detected === null ? undefined : findMapping(mappings, model, detected);
  if (scoped) return settle({ match: resolvePriceMappingMatch(catalog, scoped, mappings), pricingProvider: detected });
  const global = findMapping(mappings, model);
  if (global) return settle(resolveGlobalMapping(catalog, global, detected, mappings));
  const match = detected === null ? null : catalog?.resolveModel({ model, mode: 'estimate', pricingProvider: hint, url: input.url }) ?? null;
  return settle({ match, pricingProvider: match ? toCatalogPricingProviderId(match.provider) : detected });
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
