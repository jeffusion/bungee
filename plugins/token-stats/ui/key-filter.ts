import type { TokenPageRange } from './labels';

export const UNATTRIBUTED_KEY_ID = '__unattributed__';
export const UNASSIGNED_PROVIDER_ID = '__unassigned__';

function queryParamFromUrl(value: string, name: string): string {
  const url = new URL(value, 'http://localhost');
  const hashQuery = url.hash.includes('?') ? url.hash.slice(url.hash.indexOf('?') + 1) : '';
  return new URLSearchParams(hashQuery).get(name) ?? url.searchParams.get(name) ?? '';
}

function urlWithQueryParam(value: string, name: string, paramValue: string): string {
  const url = new URL(value, 'http://localhost');
  // Clear a stale regular query so selecting all actually removes the filter.
  url.searchParams.delete(name);
  if (url.hash.startsWith('#/')) {
    const [path, query = ''] = url.hash.slice(1).split('?');
    const params = new URLSearchParams(query);
    if (paramValue) params.set(name, paramValue); else params.delete(name);
    url.hash = `${path}${params.size ? `?${params}` : ''}`;
  } else if (paramValue) url.searchParams.set(name, paramValue);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Hash-route query takes precedence; regular query supports direct page URLs too. */
export function keyIdFromUrl(value: string): string {
  return queryParamFromUrl(value, 'keyId');
}

export function urlWithKeyId(value: string, keyId: string): string {
  return urlWithQueryParam(value, 'keyId', keyId);
}

export function pricingProviderFromUrl(value: string): string {
  return queryParamFromUrl(value, 'pricingProvider');
}

export function urlWithPricingProvider(value: string, pricingProvider: string): string {
  return urlWithQueryParam(value, 'pricingProvider', pricingProvider);
}

export function keyFilterOptions(keys: readonly { id: string; name: string }[], selected: string,
  labels: { all: string; unattributed: string; missing: string }) {
  return [
    { value: '', label: labels.all },
    { value: UNATTRIBUTED_KEY_ID, label: labels.unattributed },
    ...keys.map(key => ({ value: key.id, label: key.name })),
    ...(selected && selected !== UNATTRIBUTED_KEY_ID && !keys.some(key => key.id === selected)
      ? [{ value: selected, label: labels.missing }] : []),
  ];
}

export interface StatsProviderOption {
  id: string;
  kind: 'custom' | 'catalog';
  name: string;
  missing?: boolean;
}

export function providerFilterOptions(
  providers: readonly StatsProviderOption[],
  hasUnassigned: boolean,
  selected: string,
  labels: { all: string; unassigned: string; missing: string },
) {
  return [
    { value: '', label: labels.all },
    ...(hasUnassigned || selected === UNASSIGNED_PROVIDER_ID ? [{ value: UNASSIGNED_PROVIDER_ID, label: labels.unassigned }] : []),
    ...providers.map(item => ({
      value: item.id,
      label: item.kind === 'custom' && item.missing
        ? `${item.name} (${labels.missing})`
        : item.name,
    })),
    ...(selected && selected !== UNASSIGNED_PROVIDER_ID && !providers.some(item => item.id === selected)
      ? [{ value: selected, label: labels.missing }] : []),
  ];
}

export const PAGE_RANGES = ['day', 'week', 'month', '1d', '7d', '30d'] as const;
export function rangeFromUrl(value: string): TokenPageRange {
  const range = queryParamFromUrl(value, 'range');
  return PAGE_RANGES.find(item => item === range) ?? 'day';
}
export function urlWithRange(value: string, range: TokenPageRange): string {
  return urlWithQueryParam(value, 'range', range === 'day' ? '' : range);
}
export type StatsBreakdownGroup = 'model' | 'provider' | 'key';

export function groupByFromUrl(value: string): StatsBreakdownGroup {
  const group = queryParamFromUrl(value, 'groupBy');
  return group === 'provider' || group === 'key' ? group : 'model';
}
export function urlWithGroupBy(value: string, group: StatsBreakdownGroup): string {
  return urlWithQueryParam(value, 'groupBy', group === 'model' ? '' : group);
}
export function pricingQuickAddUrl(pluginName: string, model: string, provider?: string | null): string {
  const query = new URLSearchParams({ addModel: model });
  if (provider?.startsWith('custom:') || provider?.startsWith('catalog:')) query.set('provider', provider);
  return `/#/plugins/${encodeURIComponent(pluginName)}/pricing?${query}`;
}
export function pricingQuickAddFromUrl(value: string) {
  const model = queryParamFromUrl(value, 'addModel');
  const provider = queryParamFromUrl(value, 'provider');
  return model && model.trim() === model && model.length <= 256 && !/[\x00-\x1f\x7f]/.test(model) ? { model, provider } : null;
}
export function urlWithoutPricingQuickAdd(value: string): string {
  return urlWithQueryParam(urlWithQueryParam(value, 'addModel', ''), 'provider', '');
}
