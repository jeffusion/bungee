<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { BSelect } from '$components/industrial';
  import { createPricingModelSearch, type PricingModelSearchState } from './pricing-catalog';

  type ModelOption = PricingModelSearchState['models'][number] & { contextWindow?: number };

  let { id, provider, catalogVersion, value, disabled = false, label, placeholder, searchLabel, emptyLabel,
    loadingLabel, errorLabel, retryLabel, loadedLabel, completeLabel, loadMoreLabel, onchange,
    catalogPlugin = 'token-stats', catalogPath = '/pricing/models', status, pricedOnly = false }: {
    id?: string; provider: string; catalogVersion: number | null; value: string; disabled?: boolean;
    label: string; placeholder: string; searchLabel: string; emptyLabel: string;
    loadingLabel: string; errorLabel: string; retryLabel: string;
    loadedLabel: string; completeLabel: string; loadMoreLabel: string; onchange: (model: string, option?: ModelOption) => void;
    catalogPlugin?: string; catalogPath?: string; status?: 'error' | 'warning'; pricedOnly?: boolean;
  } = $props();
  let results = $state<PricingModelSearchState>({ models: [], total: 0, page: 1, pageSize: 50, loading: false, error: false });
  const optionsById = new Map<string, ModelOption>();
  const modelSearch = createPricingModelSearch(
    (path, signal) => requestPluginControl(catalogPlugin, path, 'GET', undefined, signal),
    state => {
      if (state.page === 1) optionsById.clear();
      for (const model of state.models) optionsById.set(model.model, model);
      results = state;
    }, 250, untrack(() => catalogPath), { get pricedOnly() { return pricedOnly; } },
  );
  const options = $derived(results.models.map(model => ({ value: model.model, label: model.model })));
  onMount(() => () => modelSearch.destroy());
</script>

<BSelect {id} {value} {options} {status} disabled={disabled || !provider} ariaLabel={label} {placeholder}
  rootTestId="price-model-picker"
  searchLabels={{ search: searchLabel, loading: loadingLabel, error: errorLabel, empty: emptyLabel,
    retry: retryLabel, loaded: loadedLabel, complete: completeLabel, loadMore: loadMoreLabel }}
  remoteSearch={{ result: results, resetKey: JSON.stringify([provider, catalogVersion, pricedOnly]),
    search: (search, page, debounce) => modelSearch.search({ provider, search }, page, debounce), cancel: () => modelSearch.cancel() }}
  onchange={next => onchange(String(next), optionsById.get(String(next)))} />
