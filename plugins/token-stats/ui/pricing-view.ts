import { MAX_CUSTOM_PRICE_USD_PER_MILLION, type PriceModelMapping, type PriceModelMappingView, type PricingProvider } from '../server/model-mappings';

export function formatUsdPerMillion(value: number | null, locale?: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 6, useGrouping: true }).format(value);
  return `$${formatted}`;
}

export function formatContextThreshold(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '—';
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(2))}K`;
  return String(tokens);
}

export function parseRateInput(raw: string, required: boolean): { ok: true; value: number | null } | { ok: false; reason: 'required' | 'invalid' | 'range' } {
  if (!raw.trim()) return required ? { ok: false, reason: 'required' } : { ok: true, value: null };
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(raw.trim())) return { ok: false, reason: 'invalid' };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { ok: false, reason: 'invalid' };
  if (value < 0 || value > MAX_CUSTOM_PRICE_USD_PER_MILLION) return { ok: false, reason: 'range' };
  return { ok: true, value: Object.is(value, -0) ? 0 : value };
}

export function toEditableMappingPayload(rows: readonly PriceModelMappingView[]): PriceModelMapping[] {
  return rows.map(({ resolved: _resolved, ...mapping }) => mapping);
}

export function mappingKey(mapping: Pick<PriceModelMapping, 'source' | 'pricingProvider'>): string {
  return `${mapping.pricingProvider ?? ''}\0${mapping.source}`;
}

export function parseHostListInput(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
}

export function formatHostListInput(hosts?: readonly string[]): string {
  return hosts?.length ? hosts.join('\n') : '';
}

export function slugifyProviderId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return /^[a-z0-9]/.test(slug) ? slug : '';
}

export function providerSummaryCount(provider: PricingProvider): number {
  return (provider.match.services?.length ?? 0)
    + (provider.match.routes?.length ?? 0)
    + (provider.match.endpoints?.length ?? 0)
    + (provider.match.hosts?.length ?? 0);
}
