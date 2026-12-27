<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { BSelect } from '$components/industrial';
  import { createPricingModelSearch, type PricingModelSearchState, type PricingModelPage } from './pricing-catalog';

  type ModelOption = PricingModelSearchState['models'][number] & { contextWindow?: number };
  let { id, provider, catalogVersion, value, disabled = false, label, placeholder, searchLabel, emptyLabel,
    loadingLabel, errorLabel, retryLabel, loadedLabel, completeLabel, loadMoreLabel, onchange,
    catalogPlugin = 'token-stats', catalogPath = '/pricing/models', status, pricedOnly = false,
    localModels = [], excludeModel = '' }: {
    id?: string; provider: string; catalogVersion: number | null; value: string; disabled?: boolean;
    label: string; placeholder: string; searchLabel: string; emptyLabel: string;
    loadingLabel: string; errorLabel: string; retryLabel: string; loadedLabel: string;
    completeLabel: string; loadMoreLabel: string; onchange: (model: string, option?: ModelOption) => void;
    catalogPlugin?: string; catalogPath?: string; status?: 'error' | 'warning'; pricedOnly?: boolean;
    localModels?: ModelOption[]; excludeModel?: string;
  } = $props();
  let results = $state<PricingModelSearchState>({ models: [], total: 0, page: 1, pageSize: 50, loading: false, error: false });
  const optionsById = new Map<string, ModelOption>();
  const modelSearch = createPricingModelSearch(
    async (path, signal) => {
      const locals = untrack(() => localModels.filter(item => item.model !== excludeModel));
      if (!locals.length && !excludeModel) return requestPluginControl(catalogPlugin, path, 'GET', undefined, signal) as Promise<PricingModelPage>;
      const url = new URL(path, 'http://token-stats.local');
      const search = (url.searchParams.get('search') ?? '').trim().toLocaleLowerCase();
      const page = Number(url.searchParams.get('page') ?? '1');
      const matchedLocal = page === 1 ? locals.filter(item => !search || item.model.toLocaleLowerCase().includes(search) || item.name.toLocaleLowerCase().includes(search)) : [];
      try {
        const remote = await requestPluginControl<PricingModelPage>(catalogPlugin, path, 'GET', undefined, signal);
        const localIds = new Set(locals.map(item => item.model));
        const remoteModels = remote.models.filter(item => item.model !== excludeModel && !localIds.has(item.model));
        const models = page === 1 ? [...matchedLocal, ...remoteModels] : remoteModels;
        const done = remote.page * remote.pageSize >= remote.total;
        return { models, total: done && page === 1 ? models.length : done ? remote.page * remote.pageSize : remote.total + (page === 1 ? matchedLocal.length : locals.length), page: remote.page, pageSize: done && page === 1 ? Math.max(remote.pageSize, models.length) : remote.pageSize };
      } catch (error) {
        if (signal.aborted || page !== 1 || !matchedLocal.length) throw error;
        return { models: matchedLocal, total: matchedLocal.length, page: 1, pageSize: Math.max(50, matchedLocal.length) };
      }
    },
    state => { if (state.page === 1) optionsById.clear(); for (const model of state.models) optionsById.set(model.model, model); results = state; },
    250, untrack(() => catalogPath), { get pricedOnly() { return pricedOnly; } },
  );
  const options = $derived(results.models.map(model => ({ value: model.model, label: model.model })));
  const localSignature = $derived(localModels.map(item => `${item.model}:${item.price?.input ?? ''}:${item.price?.output ?? ''}:${item.price?.cacheRead ?? ''}:${item.price?.cacheWrite ?? ''}`).join('|'));
  onMount(() => () => modelSearch.destroy());
</script>

<BSelect {id} {value} {options} {status} disabled={disabled || !provider} ariaLabel={label} {placeholder}
  rootTestId="price-model-picker"
  searchLabels={{ search: searchLabel, loading: loadingLabel, error: errorLabel, empty: emptyLabel,
    retry: retryLabel, loaded: loadedLabel, complete: completeLabel, loadMore: loadMoreLabel }}
  remoteSearch={{ result: results, resetKey: JSON.stringify([provider, catalogVersion, pricedOnly, excludeModel, localSignature]),
    search: (search, page, debounce) => modelSearch.search({ provider, search }, page, debounce), cancel: () => modelSearch.cancel() }}
  onchange={next => onchange(String(next), optionsById.get(String(next)))} />
