import type { PriceModelOption } from '../server/model-mappings';
import { createModelSearch, type ModelPage, type ModelSearchState } from './model-search';

export type PricingModelPage = ModelPage<PriceModelOption>;
export type PricingModelSearchState = ModelSearchState<PriceModelOption>;

export function createPricingModelSearch(
  load: (path: string, signal: AbortSignal) => Promise<PricingModelPage>,
  publish: (state: PricingModelSearchState) => void,
  delayMs = 250,
  catalogPath = '/pricing/models',
  options: { pricedOnly?: boolean; pageSize?: number } = {},
) {
  return createModelSearch(load, publish, (query: { provider: string; search: string }, page) => {
    const params = new URLSearchParams({ search: query.search, page: String(page), pageSize: String(options.pageSize ?? 50) });
    if (query.provider) params.set('provider', query.provider);
    if (options.pricedOnly) params.set('pricedOnly', 'true');
    return `${catalogPath}?${params}`;
  }, delayMs);
}
