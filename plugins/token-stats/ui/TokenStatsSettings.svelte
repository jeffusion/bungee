<script lang="ts">
  import { toast } from '$stores/toast';
  import { api } from '$api/client';
  import { AlertCircle, AlertTriangle, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-svelte';
  import { onMount } from 'svelte';
  import { pricingQuickAddFromUrl, urlWithoutPricingQuickAdd } from './key-filter';
  import { isLoading, locale } from 'svelte-i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { BSelect, IndustrialDialog, PanelCard, LoadingIndicator, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { requestPluginControl, _ } from '@bungee/plugin-sdk';
  import type { ModelsDevCatalogStatus, ModelsDevProviderSummary } from '../../models-dev/contract';
  import {
    MAX_PRICE_MODEL_MAPPINGS,
    MAX_PRICING_PROVIDERS,
    parseStoredPricingProvider,
    referenceTargetKey,
    isReferencePriceModelMapping,
    referenceTargetOf,
    toCatalogPricingProviderId,
    toCustomPricingProviderId,
    type PriceModelMappingView,
    type PriceModelMapping,
    type PriceModelOption,
    type PricingProvider,
  } from '../server/model-mappings';
  import CatalogPriceTable from './CatalogPriceTable.svelte';
  import PriceRuleDialog from './PriceRuleDialog.svelte';
  import PricingProviderDialog, { type ConfigOption, type EndpointOption } from './PricingProviderDialog.svelte';
  import { formatUsdPerMillion, mappingKey, toEditableMappingPayload } from './pricing-view';

  let { setHeaderMeta }: {
    setHeaderMeta?: (meta: { title?: string; description?: string } | undefined) => void;
  } = $props();

  let status = $state<ModelsDevCatalogStatus | null>(null);
  let catalogLoading = $state(true);
  let catalogError = $state(false);
  let providersError = $state(false);
  let providers = $state<ModelsDevProviderSummary[]>([]);
  let customProviders = $state<PricingProvider[]>([]);
  let customProvidersLoaded = $state(false);
  let customProvidersLoading = $state(false);
  let customProvidersError = $state(false);
  let providerFilter = $state('');
  let removingProvider = $state<PricingProvider | null>(null);
  let providerDialogOpen = $state(false);
  let editingProvider = $state<PricingProvider | null>(null);
  let deleteProviderOpen = $state(false);
  let deleteProviderError = $state(false);
  let serviceOptions = $state<ConfigOption[]>([]);
  let routeOptions = $state<ConfigOption[]>([]);
  let endpointOptions = $state<EndpointOption[]>([]);
  let mappings = $state<PriceModelMappingView[]>([]);
  let mappingsLoaded = $state(false);
  let mappingsLoading = $state(false);
  let mappingsError = $state(false);
  let saving = $state(false);
  let open = $state(false);
  let initialSource = $state('');
  let quickAdd = $state<ReturnType<typeof pricingQuickAddFromUrl>>(null);
  let editing = $state<PriceModelMappingView | null>(null);
  let selectedModel = $state<PriceModelOption | null>(null);
  let removing = $state<PriceModelMappingView | null>(null);
  let deleteOpen = $state(false);
  let deleteError = $state(false);
  let statusPending = false;
  let providerVersion: number | null | undefined;
  const controller = new AbortController();
  const catalogVersion = $derived(status?.version ?? null);
  const globalFilter = '__global__';
  const providerNameMap = $derived(new Map(customProviders.map(item => [item.id, item.name])));
  const catalogProviderNameMap = $derived(new Map(providers.map(item => [item.provider, item.name])));
  const ruleCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const { pricingProvider } of mappings) {
      if (pricingProvider) counts.set(pricingProvider, (counts.get(pricingProvider) ?? 0) + 1);
    }
    return counts;
  });
  const removingProviderRuleCount = $derived(removingProvider ? ruleCounts.get(toCustomPricingProviderId(removingProvider.id)) ?? 0 : 0);
  const mappingsByKey = $derived(new Map(mappings.map(item => [mappingKey(item), item])));
  const removingReferencingCount = $derived(removing ? mappings.filter(item => isReferencePriceModelMapping(item) && referenceTargetKey(item) === mappingKey(removing!) && mappingKey(item) !== mappingKey(removing!)).length : 0);
  const removingProviderScope = $derived(removingProvider ? toCustomPricingProviderId(removingProvider.id) : null);
  const removingProviderExternalRefCount = $derived(removingProviderScope ? mappings.filter(item => item.kind === 'rule'
    && referenceTargetOf(item).targetProvider === removingProviderScope && item.pricingProvider !== removingProviderScope
    && mappingsByKey.has(referenceTargetKey(item))).length : 0);
  const visibleMappings = $derived(providerFilter ? mappings.filter(
    item => (item.pricingProvider ?? globalFilter) === providerFilter,
  ) : mappings);
  const defaultRuleProviderId = $derived(providerFilter !== globalFilter ? providerFilter : '');
  const readyToWrite = $derived(mappingsLoaded && customProvidersLoaded && !saving && !mappingsLoading && !customProvidersLoading);
  const canAdd = $derived(readyToWrite && mappings.length < MAX_PRICE_MODEL_MAPPINGS);
  const canAddProvider = $derived(readyToWrite && customProviders.length < MAX_PRICING_PROVIDERS);
  const rateKeys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(`settings.${key}`, 'token-stats', (id, options) => $_(id, { ...options, values }));

  function pricingProviderDisplay(scopeId?: string) {
    const scope = parseStoredPricingProvider(scopeId);
    if (scope.kind === 'unassigned') return t('globalDefault');
    const names = scope.kind === 'custom' ? providerNameMap : catalogProviderNameMap;
    return names.get(scope.id) ?? scope.id;
  }
  const providerFilterOptions = $derived.by(() => {
    const catalogScopes = new Set([...ruleCounts.keys(), providerFilter].filter(id => parseStoredPricingProvider(id).kind === 'catalog'));
    return [
      { value: '', label: t('allProviders') },
      { value: globalFilter, label: t('globalDefault') },
      ...customProviders.map(item => toCustomPricingProviderId(item.id)).map(value => ({ value, label: pricingProviderDisplay(value) })),
      ...[...catalogScopes].map(value => ({ value, label: pricingProviderDisplay(value) })).sort((a, b) => a.label.localeCompare(b.label)),
    ];
  });

  const serviceLabel = (id: string) => serviceOptions.find(opt => opt.id === id)?.label ?? id;
  const routeLabel = (id: string) => routeOptions.find(opt => opt.id === id)?.label ?? id;
  const endpointLabel = (id: string) => {
    const found = endpointOptions.find(opt => opt.id === id);
    return found ? `${found.ownerLabel} · ${found.label}` : id;
  };

  async function loadConfigOptions() {
    try {
      const configRes = await api.get<{
        config?: {
          logical_configuration?: {
            routes?: Array<{ id: string; path: string; endpoints?: Array<{ id: string; target: string }> }>;
            services?: Array<{ id: string; name: string; endpoints?: Array<{ id: string; target: string }> }>;
          };
        };
      }>('/config');
      const logical = configRes.config?.logical_configuration;
      routeOptions = (logical?.routes ?? []).map(route => ({ id: route.id, label: route.path }));
      serviceOptions = (logical?.services ?? []).map(service => ({ id: service.id, label: service.name }));
      endpointOptions = [
        ...(logical?.routes ?? []).flatMap(route =>
          (route.endpoints ?? []).map(endpoint => ({ id: endpoint.id, label: endpoint.target, ownerLabel: route.path })),
        ),
        ...(logical?.services ?? []).flatMap(service =>
          (service.endpoints ?? []).map(endpoint => ({ id: endpoint.id, label: endpoint.target, ownerLabel: service.name })),
        ),
      ];
    } catch { /* Pickers fall back to raw IDs when config cannot be read. */ }
  }

  async function loadMappings() {
    if (mappingsLoading || saving) return;
    mappingsLoading = true;
    mappingsError = false;
    try {
      const result = await requestPluginControl<{ mappings: PriceModelMappingView[] }>('token-stats', '/pricing/mappings', 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) {
        mappings = result.mappings;
        mappingsLoaded = true;
      }
    } catch {
      if (!controller.signal.aborted) {
        mappingsLoaded = false;
        mappingsError = true;
      }
    } finally {
      mappingsLoading = false;
    }
  }

  async function loadProviders() {
    if (customProvidersLoading || saving) return;
    customProvidersLoading = true;
    customProvidersError = false;
    try {
      const result = await requestPluginControl<{ providers: PricingProvider[] }>('token-stats', '/pricing/providers', 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) {
        customProviders = result.providers;
        customProvidersLoaded = true;
        const selected = parseStoredPricingProvider(providerFilter);
        if (selected.kind === 'custom' && !result.providers.some(item => item.id === selected.id)) providerFilter = '';
      }
    } catch {
      if (!controller.signal.aborted) {
        customProvidersLoaded = false;
        customProvidersError = true;
      }
    } finally {
      customProvidersLoading = false;
    }
  }

  async function loadCatalog() {
    if (statusPending) return;
    statusPending = true;
    try {
      const next = await requestPluginControl<ModelsDevCatalogStatus>('token-stats', '/pricing', 'GET', undefined, controller.signal);
      if (controller.signal.aborted) return;
      const changed = status !== null && status.version !== next.version;
      status = next;
      catalogError = false;
      if (changed) void loadMappings();
    } catch { if (!controller.signal.aborted) catalogError = true; }
    finally { catalogLoading = false; }
    try {
      const version = status?.version ?? null;
      if (providerVersion === version && !providersError) return;
      const result = await requestPluginControl<{ providers: ModelsDevProviderSummary[] }>('models-dev', '/catalog/providers', 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) { providers = result.providers; providerVersion = version; providersError = false; }
    } catch { if (!controller.signal.aborted) providersError = true; }
    finally { statusPending = false; }
  }

  async function persist(payload: PriceModelMapping[]) {
    if (!readyToWrite) throw new Error('not_ready');
    saving = true;
    try {
      const result = await requestPluginControl<{ mappings: PriceModelMappingView[] }>('token-stats', '/pricing/mappings', 'PUT', payload, controller.signal);
      if (!controller.signal.aborted) { mappings = result.mappings; toast.show(t('mappingsSaved'), 'success'); }
    } finally { saving = false; }
  }

  async function persistProviders(payload: PricingProvider[], successKey: 'providerSaved' | 'providerRemoved') {
    if (!readyToWrite) throw new Error('not_ready');
    saving = true;
    try {
      const result = await requestPluginControl<{ providers: PricingProvider[]; mappings: PriceModelMappingView[] }>(
        'token-stats', '/pricing/providers', 'PUT', payload, controller.signal,
      );
      if (!controller.signal.aborted) {
        customProviders = result.providers;
        mappings = result.mappings;
        toast.show(t(successKey), 'success');
      }
    } finally { saving = false; }
  }

  async function saveProvider(next: PricingProvider, editingId: string | null) {
    const payload = editingId
      ? customProviders.map(item => item.id === editingId ? next : item)
      : [...customProviders, next];
    await persistProviders(payload, 'providerSaved');
  }

  async function removeProvider() {
    if (!removingProvider || !readyToWrite) return;
    const id = removingProvider.id;
    deleteProviderError = false;
    try {
      await persistProviders(customProviders.filter(item => item.id !== id), 'providerRemoved');
      if (providerFilter === toCustomPricingProviderId(id)) providerFilter = '';
      deleteProviderOpen = false;
    } catch {
      deleteProviderError = true;
    }
  }

  async function saveMapping(mapping: PriceModelMapping) {
    const next = toEditableMappingPayload(mappings);
    if (editing) {
      const targetKey = mappingKey(editing);
      const index = next.findIndex(item => mappingKey(item) === targetKey);
      if (index < 0) throw new Error('not_ready');
      next[index] = mapping;
    } else next.push(mapping);
    await persist(next);
  }

  async function removeMapping() {
    if (!removing || saving) return;
    deleteError = false;
    const targetKey = mappingKey(removing);
    try {
      await persist(toEditableMappingPayload(mappings.filter(item => mappingKey(item) !== targetKey)));
      deleteOpen = false;
    } catch { deleteError = true; }
  }

  function addRule(model: PriceModelOption | null = null) {
    if (!readyToWrite) return;
    if (model) {
      const scope = toCatalogPricingProviderId(model.provider);
      const existing = mappings.find(row => row.source === model.model && row.pricingProvider === scope);
      if (existing) { editRule(existing); return; }
    }
    if (!canAdd) return;
    initialSource = ''; editing = null; selectedModel = model; open = true;
  }
  function editRule(row: PriceModelMappingView) { initialSource = ''; editing = row; selectedModel = null; open = true; }
  function openAddProvider() { editingProvider = null; providerDialogOpen = true; }
  function openEditProvider(item: PricingProvider) { editingProvider = item; providerDialogOpen = true; }
  function openRemoveProvider(item: PricingProvider) {
    removingProvider = item;
    deleteProviderError = false;
    deleteProviderOpen = true;
  }

  $effect(() => {
    const updateHeader = setHeaderMeta;
    if (!updateHeader || $isLoading) return;
    updateHeader({ title: t('title'), description: t('description') });
    return () => updateHeader(undefined);
  });

  $effect(() => {
    if (!quickAdd || !readyToWrite || open) return;
    const { model, provider } = quickAdd;
    quickAdd = null;
    window.history.replaceState(window.history.state, '', urlWithoutPricingQuickAdd(window.location.href));
    const scope = parseStoredPricingProvider(provider);
    if (provider && (!scope.id || scope.kind === 'custom' && !providerNameMap.has(scope.id))) return;
    const existing = mappings.find(row => row.source === model && (row.pricingProvider ?? '') === provider);
    if (!existing && !canAdd) return;
    providerFilter = provider;
    initialSource = model;
    editing = existing ?? null;
    selectedModel = null;
    open = true;
  });

  onMount(() => {
    quickAdd = pricingQuickAddFromUrl(window.location.href);
    void loadCatalog(); void loadMappings(); void loadProviders(); void loadConfigOptions();
    const timer = setInterval(() => void loadCatalog(), 3000);
    return () => { clearInterval(timer); controller.abort(); };
  });
</script>

<div class="min-w-0 space-y-5" data-testid="token-stats-settings">
  <PanelCard title={t('catalog')} corners={false}>
    {#if catalogLoading}<LoadingIndicator />{/if}
    {#if status}
      <dl class="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4" data-testid="pricing-catalog-status">
        <div><dt class="nx-field-label">{t('catalogState')}</dt><dd class="mt-1" data-testid="pricing-catalog-state"><StatusBadge variant={status.state === 'ready' ? 'active' : status.state === 'stale' ? 'standby' : status.state === 'failed' ? 'fault' : 'muted'}>{t(status.state)}</StatusBadge></dd></div>
        <div><dt class="nx-field-label">{t('catalogVersion')}</dt><dd class="mt-1 font-mono" data-testid="pricing-catalog-version">{status.version ?? t('never')}</dd></div>
        <div><dt class="nx-field-label">{t('lastSuccess')}</dt><dd class="mt-1 font-mono" data-testid="price-last-success">{status.fetchedAt === null ? t('never') : new Date(status.fetchedAt).toLocaleString($locale ?? undefined)}</dd></div>
        <div><dt class="nx-field-label">{t('catalogCounts')}</dt><dd class="mt-1 font-mono">{status.providerCount} / {status.modelCount}</dd></div>
      </dl>
      {#if status.error}<div class="mt-3 rounded-sm border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-950/20 px-3 py-2 text-sm text-amber-200">
        <p role="status" data-testid="pricing-catalog-error" class="flex min-w-0 items-start gap-2"><AlertTriangle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('catalogFailure')}</span></p>
      </div>{/if}
    {/if}
    {#if catalogError || providersError}
      <div class="my-2 rounded-sm border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-950/20 px-3 py-2 text-sm text-amber-200 flex flex-wrap items-center justify-between gap-2">
        <p role="alert" class="flex min-w-0 items-start gap-2"><AlertTriangle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('mappingsNoCatalog')}</span></p>
        <Button size="sm" variant="outline" onclick={() => void loadCatalog()}><RefreshCw size={14} aria-hidden="true" />{t('retry')}</Button>
      </div>
    {/if}
    <p class="mt-3 border-t border-carbon-600 pt-3 text-sm text-zinc-400">{t('history')}</p>
  </PanelCard>

  <PanelCard title={t('providersTitle')} tag={customProvidersLoaded ? `${customProviders.length} / ${MAX_PRICING_PROVIDERS}` : ''} stripe={customProvidersError ? 'red' : 'orange'}>
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p class="text-sm text-zinc-300">{t('providersDescription')}</p>
        <Button size="sm" disabled={!canAddProvider} data-testid="pricing-provider-add" onclick={openAddProvider}>
          <Plus size={14} aria-hidden="true" />{t('addProvider')}
        </Button>
      </div>
      {#if customProvidersError}
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-red-500/30 bg-red-950/20 px-3 py-2 text-sm text-red-200">
          <p role="alert">{t('error')}</p>
          <Button size="sm" variant="outline" onclick={() => void loadProviders()}><RefreshCw size={14} aria-hidden="true" />{t('retry')}</Button>
        </div>
      {:else if customProvidersLoading && !customProvidersLoaded}<LoadingIndicator />
      {:else if customProvidersLoaded && !customProviders.length}
        <p class="rounded-sm border border-dashed border-carbon-600 bg-carbon-900 px-4 py-6 text-center text-sm text-zinc-400">{t('noProviders')}</p>
      {:else if customProvidersLoaded}
        <div class="providers-region">
          <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics in card layout.) -->
          <table class="w-full text-sm" role="table" data-testid="pricing-providers-table">
            <caption class="sr-only">{t('providersTitle')}</caption>
            <thead><tr>
              <th scope="col">{t('providerColumn')}</th>
              <th scope="col">{t('providerBindings')}</th>
              <th scope="col" class="rule-count">{t('providerRuleCount')}</th>
              <th scope="col" class="actions">{t('actions')}</th>
            </tr></thead>
            <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics in card layout.) -->
            <tbody role="rowgroup">
              {#each customProviders as item (item.id)}
                <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics in card layout.) -->
                <tr role="row" data-testid="pricing-provider-row" data-provider-id={item.id}>
                  <th scope="row" role="rowheader" class="identity">
                    <span class="block font-medium text-zinc-100">{item.name}</span>
                    <span class="block font-mono text-xs font-normal text-zinc-400">{item.id}</span>
                  </th>
                  <td role="cell" class="bindings">
                    <div class="flex flex-wrap gap-1.5">
                      {#each item.match.services ?? [] as id}<StatusBadge variant="info" class="binding">{t('providerMatchServices')}: {serviceLabel(id)}</StatusBadge>{/each}
                      {#each item.match.routes ?? [] as id}<StatusBadge variant="info" class="binding">{t('providerMatchRoutes')}: {routeLabel(id)}</StatusBadge>{/each}
                      {#each item.match.endpoints ?? [] as id}<StatusBadge variant="info" class="binding">{t('providerMatchEndpoints')}: {endpointLabel(id)}</StatusBadge>{/each}
                      {#each item.match.hosts ?? [] as host}<StatusBadge variant="online" class="binding">{t('providerMatchHosts')}: {host}</StatusBadge>{/each}
                    </div>
                  </td>
                  <td role="cell" class="rule-count font-mono tabular-nums"><span class="rule-count-label" aria-hidden="true">{t('providerRuleCount')} · </span>{mappingsLoaded ? ruleCounts.get(toCustomPricingProviderId(item.id)) ?? 0 : '—'}</td>
                  <td role="cell" class="actions"><div class="flex flex-wrap justify-end gap-1.5">
                    <Button size="sm" variant="outline" disabled={!readyToWrite} data-testid="pricing-provider-edit" onclick={() => openEditProvider(item)}><Pencil size={14} aria-hidden="true" />{t('editProvider')}</Button>
                    <Button size="sm" variant="ghost" disabled={!readyToWrite} data-testid="pricing-provider-remove" onclick={() => openRemoveProvider(item)}><Trash2 size={14} aria-hidden="true" />{t('removeProvider')}</Button>
                  </div></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  </PanelCard>

  <PanelCard title={t('mappingsTitle')} tag={mappingsLoaded ? `${mappings.length} / ${MAX_PRICE_MODEL_MAPPINGS}` : ''} stripe={mappingsError ? 'red' : 'orange'}>
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="space-y-1">
          <p class="text-sm text-zinc-300">{t('mappingsDescription')}</p>
          <p class="text-xs text-zinc-400">{t('customPriceUnit')}</p>
        </div>
        <div class="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <BSelect size="small" searchable={providerFilterOptions.length > 8} value={providerFilter} options={providerFilterOptions} ariaLabel={t('currentProvider')}
            disabled={!customProvidersLoaded} width="w-44 max-w-full shrink-0" rootTestId="pricing-rules-provider-filter" onchange={value => { providerFilter = String(value); }} />
          <Button size="sm" disabled={!canAdd} onclick={() => addRule()}><Plus size={14} aria-hidden="true" />{t('mappingAdd')}</Button>
        </div>
      </div>
      {#if mappingsError}
      <div class="rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200 flex flex-wrap items-center justify-between gap-2">
        <p role="alert" data-testid="mappings-error" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('error')}</span></p>
        <Button size="sm" variant="outline" onclick={() => void loadMappings()}><RefreshCw size={14} aria-hidden="true" />{t('mappingRetry')}</Button>
      </div>
      {/if}
      {#if mappingsLoading && !mappingsLoaded}<LoadingIndicator />{:else if mappingsLoaded && !visibleMappings.length}<p class="rounded-sm border border-dashed border-carbon-600 bg-carbon-900 px-4 py-6 text-center text-sm text-zinc-400">{t(mappings.length ? 'noFilteredRules' : 'noRules')}</p>{:else if mappingsLoaded}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="rules-region" role="region" aria-label={t('mappingsTitle')} tabindex="0">
          <table class="w-full text-sm" role="table">
            <caption class="sr-only">{t('mappingsTitle')} · {t('customPriceUnit')}</caption>
            <thead><tr>
              <th scope="col" role="columnheader">{t('mappingSource')}</th>
              <th scope="col" role="columnheader">{t('currentProvider')}</th>
              <th scope="col" role="columnheader">{t('pricingMode')}</th>
              {#each rateKeys as key}<th scope="col" role="columnheader" class="rate">{t(`${key}Price`)}</th>{/each}
              <th scope="col" role="columnheader" class="actions">{t('actions')}</th>
            </tr></thead>
            <!-- svelte-ignore a11y_no_redundant_roles (Keep table semantics when CSS changes the display on narrow containers.) -->
            <tbody role="rowgroup">{#each visibleMappings as row (mappingKey(row))}
              <!-- svelte-ignore a11y_no_redundant_roles (Keep table semantics when CSS changes the display on narrow containers.) -->
              {@const explicitRates = row.kind === 'custom' || (isReferencePriceModelMapping(row) && mappingsByKey.get(referenceTargetKey(row))?.kind === 'custom')}
              <tr role="row" data-testid="price-model-mapping">
                <th scope="row" role="rowheader" class="identity">
                  <span class="block font-mono text-zinc-100">{row.source}</span>
                  {#if isReferencePriceModelMapping(row)}
                    <span class="mt-1 block font-mono text-xs font-normal text-zinc-400">{pricingProviderDisplay(referenceTargetOf(row).targetProvider)} · {referenceTargetOf(row).targetModel}</span>
                    {#if !row.resolved}<p class="mt-1 text-xs font-normal text-amber-400">{t('mappingUnavailable')}</p>{/if}
                    {#if row.resolved?.tiered}<span class="mt-1 inline-block text-xs font-normal text-zinc-400" title={t('tieredPricing')}>{t('contextPricing')}</span>{/if}
                  {/if}
                </th>
                <td role="cell" class="provider"><StatusBadge variant={row.pricingProvider ? 'info' : 'muted'} class="binding">
                  {pricingProviderDisplay(row.pricingProvider)}
                </StatusBadge></td>
                <td role="cell" class="mode"><StatusBadge variant={row.kind === 'custom' ? 'online' : 'info'}>{t(row.kind === 'custom' ? 'customPrice' : 'referenceMapping')}</StatusBadge></td>
                {#each rateKeys as key}
                  {@const rawRate = row.resolved?.[key] ?? null}
                  {@const inherited = explicitRates && row.resolved !== null && rawRate === null}
                  {@const rate = inherited ? row.resolved?.input ?? null : rawRate}
                  <td role="cell" class="rate">
                    <span class="rate-label text-xs text-zinc-400" aria-hidden="true">{t(`${key}Price`)}</span>
                    <span class="block font-mono tabular-nums" class:text-zinc-400={rate === null}>{formatUsdPerMillion(rate, $locale ?? undefined)}</span>
                    {#if inherited}<span class="block text-xs text-zinc-400">{t('inheritInputPrice')}</span>{/if}
                  </td>
                {/each}
                <td role="cell" class="actions">
                  <div class="flex flex-wrap justify-end gap-1.5">
                    <Button size="sm" variant="outline" disabled={!readyToWrite} onclick={() => editRule(row)}><Pencil size={14} aria-hidden="true" />{t('mappingEdit')}</Button>
                    <Button size="sm" variant="ghost" disabled={!readyToWrite} onclick={() => { removing = row; deleteError = false; deleteOpen = true; }}><Trash2 size={14} aria-hidden="true" />{t('mappingRemove')}</Button>
                  </div>
                </td>
              </tr>
            {/each}</tbody>
          </table>
        </div>
      {/if}
    </div>
  </PanelCard>

  <CatalogPriceTable {providers} {catalogVersion} {t} canConfigure={model => readyToWrite && (canAdd || mappings.some(row => row.pricingProvider === toCatalogPricingProviderId(model.provider) && row.source === model.model))} onConfigure={addRule} />
  <PriceRuleDialog bind:open row={editing} model={selectedModel} {initialSource} {customProviders} defaultProviderId={defaultRuleProviderId} rows={mappings} {providers} {catalogVersion} {t} onSave={saveMapping} />
  <PricingProviderDialog bind:open={providerDialogOpen} provider={editingProvider} providers={customProviders} {serviceOptions} {routeOptions} {endpointOptions} {t} onSave={saveProvider} />
  <IndustrialDialog bind:open={deleteOpen} title={t('mappingRemove')} description={removingReferencingCount ? t(parseStoredPricingProvider(removing?.pricingProvider).kind === 'catalog' ? 'removeReferencedCatalogRuleDescription' : 'removeReferencedRuleDescription', { count: removingReferencingCount }) : t('removeRuleDescription')} busy={saving} closeLabel={t('close')}>
    {#snippet body()}<p class="break-all font-mono">{removing?.source}</p>{#if deleteError}<div class="mt-2 rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200">
        <p role="alert" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('error')}</span></p>
      </div>{/if}{/snippet}
    {#snippet footer()}<Button variant="ghost" disabled={saving} onclick={() => deleteOpen = false}>{t('cancel')}</Button><Button variant="destructive" pending={saving} pendingLabel={t('saving')} onclick={() => void removeMapping()}>{t('mappingRemove')}</Button>{/snippet}
  </IndustrialDialog>
  <IndustrialDialog bind:open={deleteProviderOpen} title={t('removeProvider')} description={removingProviderExternalRefCount ? t('removeProviderWithRefsDescription', { count: removingProviderRuleCount, refs: removingProviderExternalRefCount }) : t('removeProviderDescription', { count: removingProviderRuleCount })} busy={saving} closeLabel={t('close')}>
    {#snippet body()}<p class="break-all font-medium text-zinc-100">{removingProvider?.name} <span class="font-mono text-xs text-zinc-400">({removingProvider?.id})</span></p>{#if deleteProviderError}<div class="mt-2 rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200">
        <p role="alert" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('error')}</span></p>
      </div>{/if}{/snippet}
    {#snippet footer()}<Button variant="ghost" disabled={saving} onclick={() => deleteProviderOpen = false}>{t('cancel')}</Button><Button variant="destructive" pending={saving} pendingLabel={t('saving')} onclick={() => void removeProvider()}>{t('removeProvider')}</Button>{/snippet}
  </IndustrialDialog>
</div>

<style>
  .providers-region { container: pricing-providers / inline-size; }
  .rules-region { overflow-x: auto; container: price-rules / inline-size; }
  table { border: 1px solid theme('colors.carbon.600'); border-radius: 2px; border-collapse: separate; border-spacing: 0; background: theme('colors.carbon.900'); text-align: start; }
  th, td { padding: .75rem; vertical-align: middle; text-align: start; }
  thead th { background: theme('colors.carbon.800'); color: theme('colors.zinc.400'); font-size: .75rem; white-space: nowrap; }
  tbody th, tbody td { border-block-start: 1px solid theme('colors.carbon.600'); }
  tbody tr:hover, tbody tr:focus-within { background: theme('colors.carbon.800' / 55%); }
  .identity { overflow-wrap: anywhere; }
  .mode, .rate, .actions { white-space: nowrap; }
  .rate, .actions { text-align: end; }
  .rate-label { display: none; }

  .rule-count { text-align: end; }
  .rule-count-label { display: none; }
  .providers-region :global(.binding), .provider :global(.binding) { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; }

  @container pricing-providers (width < 48rem) {
    thead { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
    table, tbody, tbody th, td { display: block; }
    table { border: 0; background: transparent; }
    tbody { display: grid; gap: .75rem; }
    tbody tr { display: grid; gap: .5rem; padding: .75rem; border: 1px solid theme('colors.carbon.600'); border-radius: 2px; background: theme('colors.carbon.900'); }
    tbody th, td { border: 0; padding: 0; }
    .rule-count { text-align: start; }
    .rule-count-label { display: inline; }
    .actions { border-block-start: 1px solid theme('colors.carbon.600'); padding-block-start: .5rem; white-space: normal; }
  }

  @container price-rules (width < 56rem) {
    thead { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
    table, tbody, tbody th, td { display: block; }
    table { border: 0; background: transparent; }
    tbody { display: grid; gap: .75rem; }
    tbody tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; padding: .75rem; border: 1px solid theme('colors.carbon.600'); border-radius: 2px; background: theme('colors.carbon.900'); }
    tbody th, td { border: 0; padding: 0; }
    .identity { grid-column: 1 / -1; }
    .mode { justify-self: end; align-self: start; white-space: normal; }
    .rate { background: theme('colors.carbon.800'); padding: .5rem .625rem; text-align: start; white-space: normal; overflow-wrap: anywhere; }
    .rate-label { display: block; }
    .actions { grid-column: 1 / -1; border-block-start: 1px solid theme('colors.carbon.600'); padding-block-start: .5rem; }
  }
</style>
