import type { ModelsDevContextTier, ModelsDevModelMatch } from '../../models-dev/contract';

/** Exact client-model pricing rule, either from the catalog or explicit rates. */
export interface PriceRates { input: number; output: number; cacheRead: number | null; cacheWrite: number | null; tiered?: boolean; contextTiers?: readonly ModelsDevContextTier[] }
export interface CatalogPriceModelMapping { source: string; pricingProvider?: string; kind: 'catalog'; provider: string; model: string }
export interface CustomPriceModelMapping { source: string; pricingProvider?: string; kind: 'custom'; input: number; output: number; cacheRead: number | null; cacheWrite: number | null }
export interface RulePriceModelMapping { source: string; pricingProvider?: string; kind: 'rule'; targetProvider?: string; targetModel: string }
export type PriceModelMapping = CatalogPriceModelMapping | CustomPriceModelMapping | RulePriceModelMapping;
export type ReferencePriceModelMapping = CatalogPriceModelMapping | RulePriceModelMapping;
export type PriceModelMappingView = PriceModelMapping & { resolved: PriceRates | null };
export interface PriceModelOption { provider: string; providerName: string; model: string; name: string; price?: PriceRates | null }

export interface PricingProviderMatch {
  endpoints?: string[];
  services?: string[];
  routes?: string[];
  hosts?: string[];
}
export interface PricingProvider {
  id: string;
  name: string;
  match: PricingProviderMatch;
}
export type StoredPricingProvider =
  | { kind: 'custom'; id: string; stored: string }
  | { kind: 'catalog'; id: string; stored: string }
  | { kind: 'unassigned'; id: null; stored: string };

export const PRICE_MODEL_MAPPINGS_KEY = 'pricing:rules:v1';
export const PRICING_PROVIDERS_KEY = 'pricing:providers:v1';
export const MAX_PRICING_PROVIDERS = 50;
export const MAX_PRICE_MODEL_MAPPINGS = 500;
export const MAX_CUSTOM_PRICE_USD_PER_MILLION = 1_000_000;
export const MAX_PROVIDER_MATCH_ITEMS = 100;
export const CUSTOM_PRICING_PROVIDER_PREFIX = 'custom:';
export const CATALOG_PRICING_PROVIDER_PREFIX = 'catalog:';
export const UNASSIGNED_PRICING_PROVIDER = '__unassigned__';

const PRICING_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const VALID_MATCH_KEYS = ['endpoints', 'services', 'routes', 'hosts'] as const;

export function toCustomPricingProviderId(id: string): string {
  return `${CUSTOM_PRICING_PROVIDER_PREFIX}${id}`;
}

export function toCatalogPricingProviderId(id: string): string {
  return `${CATALOG_PRICING_PROVIDER_PREFIX}${id}`;
}

export function parseStoredPricingProvider(value: string | null | undefined): StoredPricingProvider {
  if (!value || value === UNASSIGNED_PRICING_PROVIDER) return { kind: 'unassigned', id: null, stored: UNASSIGNED_PRICING_PROVIDER };
  if (value.startsWith(CUSTOM_PRICING_PROVIDER_PREFIX)) {
    return { kind: 'custom', id: value.slice(CUSTOM_PRICING_PROVIDER_PREFIX.length), stored: value };
  }
  if (value.startsWith(CATALOG_PRICING_PROVIDER_PREFIX)) {
    return { kind: 'catalog', id: value.slice(CATALOG_PRICING_PROVIDER_PREFIX.length), stored: value };
  }
  return { kind: 'unassigned', id: null, stored: UNASSIGNED_PRICING_PROVIDER };
}

export function normalizePricingHost(raw: string): string {
  if (typeof raw !== 'string') throw new Error('invalid_input');
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253 || CONTROL_CHAR_PATTERN.test(trimmed) || /\s/.test(trimmed)) throw new Error('invalid_input');
  if (trimmed.includes('://') || /[/\\?#@]/.test(trimmed)) throw new Error('invalid_input');
  let parsed: URL;
  try { parsed = new URL(`http://${trimmed}`); } catch { throw new Error('invalid_input'); }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('invalid_input');
  }
  return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
}

function validateProviderId(value: unknown): string {
  if (typeof value !== 'string' || !PRICING_PROVIDER_ID_PATTERN.test(value)) throw new Error('invalid_input');
  return value;
}

function validateText(input: unknown, limit: number): string {
  if (typeof input !== 'string' || !input.trim() || input !== input.trim() || input.length > limit || CONTROL_CHAR_PATTERN.test(input)) {
    throw new Error('invalid_input');
  }
  return input;
}

function validateRulePricingProvider(value: unknown): string {
  if (typeof value !== 'string') throw new Error('invalid_input');
  const parsed = parseStoredPricingProvider(value);
  if (parsed.kind === 'custom') return toCustomPricingProviderId(validateProviderId(parsed.id));
  if (parsed.kind === 'catalog') return toCatalogPricingProviderId(validateText(parsed.id, 128));
  throw new Error('invalid_input');
}

function parseMatchList(raw: unknown, normalize: (item: unknown) => string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_PROVIDER_MATCH_ITEMS) throw new Error('invalid_input');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const normalized = normalize(item);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.length ? out : undefined;
}

export function parsePricingProviders(value: unknown): PricingProvider[] {
  if (!Array.isArray(value) || value.length > MAX_PRICING_PROVIDERS) throw new Error('invalid_input');
  const ids = new Set<string>();
  const claimed: Record<typeof VALID_MATCH_KEYS[number], Set<string>> = {
    endpoints: new Set(), services: new Set(), routes: new Set(), hosts: new Set(),
  };
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid_input');
    const row = item as Record<string, unknown>;
    if (Object.keys(row).some(key => !['id', 'name', 'match'].includes(key))) throw new Error('invalid_input');
    const id = validateProviderId(row.id);
    if (ids.has(id)) throw new Error('invalid_input');
    ids.add(id);
    const name = validateText(row.name, 64);
    if (!row.match || typeof row.match !== 'object' || Array.isArray(row.match)) throw new Error('invalid_input');
    const rawMatch = row.match as Record<string, unknown>;
    if (Object.keys(rawMatch).some(key => !(VALID_MATCH_KEYS as readonly string[]).includes(key))) throw new Error('invalid_input');
    const endpoints = parseMatchList(rawMatch.endpoints, value => validateText(value, 128));
    const services = parseMatchList(rawMatch.services, value => validateText(value, 128));
    const routes = parseMatchList(rawMatch.routes, value => validateText(value, 128));
    const hosts = parseMatchList(rawMatch.hosts, value => normalizePricingHost(value as string));
    const match: PricingProviderMatch = {
      ...(endpoints ? { endpoints } : {}), ...(services ? { services } : {}),
      ...(routes ? { routes } : {}), ...(hosts ? { hosts } : {}),
    };
    if (!endpoints && !services && !routes && !hosts) throw new Error('invalid_input');
    for (const key of VALID_MATCH_KEYS) for (const target of match[key] ?? []) {
      if (claimed[key].has(target)) throw new Error('invalid_input');
      claimed[key].add(target);
    }
    return { id, name, match };
  });
}

export function priceMappingKey(mapping: Pick<PriceModelMapping, 'source' | 'pricingProvider'>): string {
  return `${mapping.pricingProvider ?? ''}\0${mapping.source}`;
}

export function isReferencePriceModelMapping(mapping: PriceModelMapping): mapping is ReferencePriceModelMapping {
  return mapping.kind !== 'custom';
}

export function referenceTargetOf(mapping: ReferencePriceModelMapping): { targetProvider: string | undefined; targetModel: string } {
  return mapping.kind === 'catalog'
    ? { targetProvider: toCatalogPricingProviderId(mapping.provider), targetModel: mapping.model }
    : { targetProvider: mapping.targetProvider, targetModel: mapping.targetModel };
}

export function referenceTargetKey(mapping: ReferencePriceModelMapping): string {
  const target = referenceTargetOf(mapping);
  return priceMappingKey({ pricingProvider: target.targetProvider, source: target.targetModel });
}

export function customMappingToMatch(mapping: CustomPriceModelMapping): ModelsDevModelMatch {
  return Object.freeze({ provider: mapping.pricingProvider ?? 'custom', model: mapping.source, input: mapping.input, output: mapping.output,
    cacheRead: mapping.cacheRead, cacheWrite: mapping.cacheWrite, tiered: false, contextTiers: Object.freeze([]) });
}

export function isUnchangedPriceModelMapping(mapping: PriceModelMapping, existing: readonly PriceModelMapping[]): boolean {
  return existing.some(item => {
    if (priceMappingKey(item) !== priceMappingKey(mapping)) return false;
    switch (mapping.kind) {
      case 'catalog': return item.kind === 'catalog' && item.provider === mapping.provider && item.model === mapping.model;
      case 'custom': return item.kind === 'custom' && item.input === mapping.input && item.output === mapping.output
        && item.cacheRead === mapping.cacheRead && item.cacheWrite === mapping.cacheWrite;
      case 'rule': return item.kind === 'rule' && referenceTargetKey(item) === referenceTargetKey(mapping);
    }
  });
}

export function parsePriceModelMappings(value: unknown): PriceModelMapping[] {
  if (!Array.isArray(value) || value.length > MAX_PRICE_MODEL_MAPPINGS) throw new Error('invalid_input');
  const keys = new Set<string>();
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid_input');
    const row = item as Record<string, unknown>;
    const source = validateText(row.source, 256);
    const pricingProvider = row.pricingProvider === undefined ? undefined : validateRulePricingProvider(row.pricingProvider);
    const uniqueKey = `${pricingProvider ?? ''}\0${source}`;
    if (keys.has(uniqueKey)) throw new Error('invalid_input');
    keys.add(uniqueKey);
    const providerField = pricingProvider === undefined ? {} : { pricingProvider };
    if (row.kind === 'catalog') {
      if (Object.keys(row).some(key => !['source', 'pricingProvider', 'kind', 'provider', 'model'].includes(key))) throw new Error('invalid_input');
      const provider = validateText(row.provider, 128);
      const model = validateText(row.model, 256);
      if (pricingProvider === toCatalogPricingProviderId(provider) && model === source) throw new Error('invalid_input');
      return { source, ...providerField, kind: 'catalog', provider, model };
    }
    if (row.kind === 'rule') {
      if (Object.keys(row).some(key => !['source', 'pricingProvider', 'kind', 'targetProvider', 'targetModel'].includes(key))) throw new Error('invalid_input');
      const targetProvider = row.targetProvider === undefined ? undefined : validateRulePricingProvider(row.targetProvider);
      if (targetProvider?.startsWith(CATALOG_PRICING_PROVIDER_PREFIX)) throw new Error('invalid_input');
      const targetModel = validateText(row.targetModel, 256);
      if (targetProvider === pricingProvider && targetModel === source) throw new Error('invalid_input');
      return { source, ...providerField, kind: 'rule', ...(targetProvider === undefined ? {} : { targetProvider }), targetModel };
    }
    if (row.kind === 'custom') {
      if (Object.keys(row).some(key => !['source', 'pricingProvider', 'kind', 'input', 'output', 'cacheRead', 'cacheWrite'].includes(key))) throw new Error('invalid_input');
      const rate = (input: unknown, optional = false): number | null => {
        if (input === undefined && optional) return null;
        if (input === null) return null;
        if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || input > MAX_CUSTOM_PRICE_USD_PER_MILLION) throw new Error('invalid_input');
        return Object.is(input, -0) ? 0 : input;
      };
      const input = rate(row.input), output = rate(row.output);
      if (input === null || output === null) throw new Error('invalid_input');
      return { source, ...providerField, kind: 'custom', input, output, cacheRead: rate(row.cacheRead, true), cacheWrite: rate(row.cacheWrite, true) };
    }
    throw new Error('invalid_input');
  });
}
