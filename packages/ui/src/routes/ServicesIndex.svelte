<script lang="ts">

  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { location, push, querystring } from 'svelte-spa-router';
  import Search from 'lucide-svelte/icons/search';
  import { _, isLoading } from '$i18n';
  import { ServiceReferencedError, ServicesAPI, type Service } from '$api/services';
  import { duplicateEditorService } from '$api/config-adapters';
  import { RoutesAPI, type Route } from '$api/routes';
  import { findRuntimeUpstream, runtimeAvailabilityKey } from '$api/runtime';
  import { runtimeUpstreams } from '$stores/runtime';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import HealthSummary from '$components/domain/service/HealthSummary.svelte';
  import EntityCardActions from '$components/domain/service/EntityCardActions.svelte';
  import ServiceTargetPreviewList, { dotStatus, statusLabelKey } from '$components/domain/service/ServiceTargetPreviewList.svelte';
  import TargetsDrawer from '$components/domain/service/TargetsDrawer.svelte';
  import { listEndpointProviders, loadProviderEndpointIndex, type EndpointProviderIndex } from '$api/endpoint-providers';
  import {
    endpointSearchValues,
    getServiceConsumers,
    getServiceFeatureBadges,
    getServiceHealthAggregate,
    summarizeServiceTargets,
    type ServiceHealthAggregate,
    type ServiceTargetPreviewState,
  } from '$utils/route-service-view-model';
  import { toast } from '$stores/toast';
  import {
    PanelCard,
    BSelect,
    StatusDot,
    IconButton,
    LoadingIndicator,
  } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import { Button } from '$components/ui/button';

  // ----- state ---------------------------------------------------------
  let services: Service[] = $state([]);
  let routes: Route[] = $state([]);
  let loading = $state(true);
  let error: string | null = $state(null);
  type HealthState = ServiceHealthAggregate['state'];
  const healthStates = ['healthy', 'degraded', 'unhealthy', 'mixed', 'unknown', 'neutral', 'empty'] as const satisfies readonly HealthState[];
  const usageStates = ['referenced', 'unreferenced'] as const;
  const features = [
    { id: 'failover', labelKey: 'serviceFeatures.failover' },
    { id: 'health-check', labelKey: 'serviceFeatures.healthCheck' },
    { id: 'load-balancing', labelKey: 'serviceFeatures.loadBalancing' },
    { id: 'plugins', labelKey: 'routeFeatures.plugins' },
  ] as const;
  const initialQuery = new URLSearchParams(typeof window === 'undefined' ? '' : get(querystring));
  function initialFacet<T extends string>(key: string, values: readonly T[]): T | 'all' {
    return values.find(value => value === initialQuery.get(key)) ?? 'all';
  }
  let searchQuery = $state(initialQuery.get('q') ?? '');
  let filterUsage = $state(initialFacet('usage', usageStates));
  let filterFeature = $state(initialFacet('feature', features.map(feature => feature.id)));
  let filterHealth = $state(initialFacet('health', healthStates));

  $effect(() => {
    const filters = {
      q: searchQuery || null,
      usage: filterUsage === 'all' ? null : filterUsage,
      feature: filterFeature === 'all' ? null : filterFeature,
      health: filterHealth === 'all' ? null : filterHealth,
    };
    if (typeof window === 'undefined' || get(location) !== '/services') return;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    if ((queryStart < 0 ? hash : hash.slice(0, queryStart)) !== '/services') return;
    const currentQuery = queryStart < 0 ? '' : hash.slice(queryStart + 1);
    const params = new URLSearchParams(currentQuery);
    for (const [key, value] of Object.entries(filters)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    const query = params.toString();
    if (query === currentQuery) return;
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, '', `${pathname}${search}#/services${query ? `?${query}` : ''}`);
  });
  let isInitialLoad = true;
  let providerIndex = $state.raw<EndpointProviderIndex>(new Map());

  // Delete confirmation state (custom modal due to friction-input)
  let showDeleteDialog = $state(false);
  let serviceToDelete: Service | null = $state(null);
  let deleteConfirmationInput = $state('');

  let isReferenced = $derived(serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).count > 0 : false);
  let referencingRoutes = $derived(serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).routes : []);
  let referencingServices = $derived(serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).services : []);
  let canConfirmDelete = $derived(serviceToDelete && !isReferenced && deleteConfirmationInput === serviceToDelete.name);

  // Endpoint drawer
  let showEndpointsDrawer = $state(false);
  let selectedServiceName: string | null = $state(null);
  const selectedServiceForEndpoints = $derived(services.find(service => service.name === selectedServiceName));
  $effect(() => {
    if (showEndpointsDrawer && !selectedServiceForEndpoints) showEndpointsDrawer = false;
  });
  let endpointsDrawerTrigger = $state<HTMLElement | null>(null);

  let deletingNames = $state(new Set<string>());

  let duplicatingNames = $state(new Set<string>());
  let openMenuFor: string | null = $state(null);

  async function loadData(silent = false) {
    const shouldShowLoading = !silent && isInitialLoad;
    try {
      if (shouldShowLoading) loading = true;
      const [s, r] = await Promise.all([ServicesAPI.list(), RoutesAPI.list()]);
      services = s; routes = r;
      error = null;
      isInitialLoad = false;
    } catch (e: any) {
      error = e.message;
      if (!silent) toast.show(e.message, 'error');
    } finally {
      if (shouldShowLoading) loading = false;
    }
  }

  function handleDelete(service: Service) {
    openMenuFor = null;
    serviceToDelete = service;
    deleteConfirmationInput = '';
    showDeleteDialog = true;
  }

  async function confirmDelete() {
    if (!serviceToDelete || !canConfirmDelete || deletingNames.has(serviceToDelete.name)) return;
    const name = serviceToDelete.name;
    deletingNames.add(name);
    deletingNames = new Set(deletingNames);
    try {
      await ServicesAPI.delete(name);
      toast.show($_('services.deleted'), 'success');
      showDeleteDialog = false;
      await loadData();
    } catch (e: unknown) {
      if (e instanceof ServiceReferencedError) {
        toast.show($_('services.deleteBlockedByReferences', {
          values: { name: e.serviceName, routes: [...e.routePaths, ...e.serviceNames].join(', ') }
        }), 'error');
      } else {
        toast.show(e instanceof Error ? e.message : $_('services.deleteFailed'), 'error');
      }
    } finally {
      deletingNames.delete(name);
      deletingNames = new Set(deletingNames);
      serviceToDelete = null;
      deleteConfirmationInput = '';
    }
  }

  function cancelDelete() {
    showDeleteDialog = false;
    serviceToDelete = null;
    deleteConfirmationInput = '';
  }

  function handleCreate() {
    push('/services/new');
  }

  function handleEdit(name: string, section?: string) {
    push(`/services/edit/${encodeURIComponent(name)}${section ? `?section=${section}` : ''}`);
  }

  async function handleDuplicate(service: Service) {
    openMenuFor = null;
    if (duplicatingNames.has(service.name)) return;
    duplicatingNames = new Set(duplicatingNames).add(service.name);
    try {
      const newName = `${service.name}-copy`;
      const duplicatedService = { ...duplicateEditorService(service), name: newName };
      await ServicesAPI.create(duplicatedService);
      toast.show($_('serviceEditor.serviceSaved'), 'success');
      await loadData();
    } catch (e: any) {
      toast.show(e.message, 'error');
    } finally {
      duplicatingNames.delete(service.name);
      duplicatingNames = new Set(duplicatingNames);
    }
  }

  function openEndpointsDrawer(service: Service) {
    endpointsDrawerTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    selectedServiceName = service.name;
    showEndpointsDrawer = true;
  }


  function getServiceActivity(service: Service, runtime: typeof $runtimeUpstreams) {
    const enabled = service.endpoints.filter(endpoint => !endpoint.is_disabled);
    if (enabled.length === 0) return { status: 'none' } as const;
    if (runtime?.availability !== 'complete') return { status: 'unavailable', reason: runtimeAvailabilityKey(runtime) } as const;
    let activeRequests = 0;
    for (const endpoint of enabled) {
      const count = findRuntimeUpstream(runtime, service._uid ?? '', endpoint._uid)?.active_request_count;
      if (count == null || count > Number.MAX_SAFE_INTEGER - activeRequests) return { status: 'unavailable', reason: 'runtime.unavailable' } as const;
      activeRequests += count;
    }
    return { status: 'complete', activeRequests } as const;
  }

  const serviceViewModels = $derived(services.map(service => {
    const consumers = getServiceConsumers(service._uid ?? '', routes, services);
    const health = getServiceHealthAggregate(service, $runtimeUpstreams, services);
    const consumerLinks: { type: 'service' | 'route'; name: string }[] = [
      ...consumers.services.map(item => ({ type: 'service' as const, name: item.name })),
      ...consumers.routes.map(route => ({ type: 'route' as const, name: route.path })),
    ];
    return { service, consumerLinks, health, activity: getServiceActivity(service, $runtimeUpstreams), badges: getServiceFeatureBadges(service),
      preview: summarizeServiceTargets(service, services, $runtimeUpstreams, 3, providerIndex), isUnreferenced: consumers.count === 0 };
  }));

  const summary = $derived.by(() => {
    const counts: Record<HealthState, number> = { healthy: 0, degraded: 0, unhealthy: 0, mixed: 0, unknown: 0, neutral: 0, empty: 0 };
    let unreferenced = 0;
    for (const vm of serviceViewModels) {
      counts[vm.health.state]++;
      if (vm.isUnreferenced) unreferenced++;
    }
    return { counts, unreferenced };
  });
  const healthSegments = $derived([
    { count: summary.counts.healthy, color: 'bg-emerald-500' },
    { count: summary.counts.degraded + summary.counts.mixed, color: 'bg-amber-400' },
    { count: summary.counts.unhealthy, color: 'bg-red-500' },
    { count: summary.counts.unknown + summary.counts.neutral + summary.counts.empty, color: 'bg-zinc-600' },
  ]);
  const healthChips = $derived($isLoading ? [] : healthStates
    .filter(state => state === 'healthy' || summary.counts[state] > 0 || filterHealth === state)
    .map(state => ({ state, count: summary.counts[state], label: $_(statusLabelKey[state]) })));

  const filteredViewModels = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return serviceViewModels.filter(({ service, health, badges, consumerLinks, isUnreferenced }) => {
      const matchesSearch = !q || service.name.toLowerCase().includes(q) ||
        (service.description?.toLowerCase().includes(q) ?? false) ||
        (service.service_references ?? []).some(reference => (services.find(item => item._uid === reference.service_id)?.name ?? reference.service_id).toLowerCase().includes(q)) ||
        consumerLinks.some(link => link.name.toLowerCase().includes(q)) ||
        service.endpoints.some(endpoint => endpointSearchValues(endpoint, providerIndex).some(value => value.toLowerCase().includes(q)));
      return matchesSearch &&
        (filterUsage === 'all' || (filterUsage === 'unreferenced') === isUnreferenced) &&
        (filterFeature === 'all' || badges.some(badge => badge.id === filterFeature)) &&
        (filterHealth === 'all' || health.state === filterHealth);
    });
  });
  const anyFiltersActive = $derived(!!searchQuery || filterUsage !== 'all' || filterFeature !== 'all' || filterHealth !== 'all');
  const usageFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('services.filters.usage.all') },
    { value: 'referenced', label: $_('services.filters.usage.referenced') },
    { value: 'unreferenced', label: $_('services.filters.usage.unreferenced') },
  ]);
  const featureFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('services.filters.feature.all') },
    ...features.map(feature => ({ value: feature.id, label: $_(feature.labelKey) })),
  ]);
  const healthFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('services.filters.health.all') },
    ...healthStates.map(state => ({ value: state, label: $_(statusLabelKey[state]) })),
  ]);
  function clearFilters() {
    searchQuery = '';
    filterUsage = 'all';
    filterFeature = 'all';
    filterHealth = 'all';
  }

  const runtimeActivity = $derived.by(() => {
    const endpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined }>();
    for (const service of services) {
      const ownerUid = service._uid ?? '';
      for (const endpoint of service.endpoints) {
        if (!endpoint.is_disabled) endpoints.set(JSON.stringify([ownerUid, endpoint._uid]), { ownerUid, endpointUid: endpoint._uid });
      }
    }
    if (!endpoints.size) return { status: 'none' } as const;
    const runtime = $runtimeUpstreams;
    if (runtime?.availability !== 'complete') return { status: 'unavailable', reason: runtimeAvailabilityKey(runtime) } as const;
    let activeRequests = 0;
    let activeEndpoints = 0;
    for (const { ownerUid, endpointUid } of endpoints.values()) {
      const count = findRuntimeUpstream(runtime, ownerUid, endpointUid)?.active_request_count;
      if (count == null || count > Number.MAX_SAFE_INTEGER - activeRequests) return { status: 'unavailable', reason: 'runtime.unavailable' } as const;
      activeRequests += count;
      if (count > 0) activeEndpoints++;
    }
    return { status: 'complete', activeRequests, activeEndpoints } as const;
  });

  onMount(() => {
    loadData();
    const lifetime = new AbortController();
    // Provider labels are a display concern; a failing provider never blocks the service list.
    void (async () => {
      try {
        const providers = await listEndpointProviders({ enabledOnly: true });
        if (lifetime.signal.aborted) return;
        const index = await loadProviderEndpointIndex(providers, lifetime.signal);
        if (!lifetime.signal.aborted) providerIndex = index;
      } catch { /* labels fall back to raw refs */ }
    })();
    const refreshInterval = setInterval(() => loadData(true), 5000);
    return () => { lifetime.abort(); clearInterval(refreshInterval); };
  });

  function handleDocClick(e: MouseEvent) {
    if (openMenuFor && !(e.target instanceof Element && e.target.closest('[data-row-menu]'))) {
      openMenuFor = null;
    }
  }

  function handleEsc(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    if (openMenuFor) {
      e.stopPropagation();
      openMenuFor = null;
    } else if (showDeleteDialog) {
      e.stopPropagation();
      cancelDelete();
    }
  }
</script>

{#snippet serviceSearch(id: string)}
  <div class="relative min-w-0 flex-1">
    <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
    <Input {id} type="search" size="sm" placeholder={$_('services.searchPlaceholder')} aria-label={$_('services.searchPlaceholder')} class="pl-8" bind:value={searchQuery} />
  </div>
{/snippet}

{#snippet serviceFilters(autoWidth: boolean)}
  <BSelect options={usageFilterOptions} bind:value={filterUsage} placeholder={$_('services.filters.usage.all')}
    ariaLabel={$_('services.filters.usage.all')} {autoWidth} size="small" class="min-w-0 {filterUsage !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
  <BSelect options={featureFilterOptions} bind:value={filterFeature} placeholder={$_('services.filters.feature.all')}
    ariaLabel={$_('routes.tableHeaders.features')} {autoWidth} size="small" class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
  <BSelect options={healthFilterOptions} bind:value={filterHealth} placeholder={$_('services.filters.health.all')}
    ariaLabel={$_('routes.tableHeaders.health')} {autoWidth} size="small" class="min-w-0 {filterHealth !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
{/snippet}

{#snippet resetFilters()}
  {#if anyFiltersActive}
    <Button variant="ghost" size="sm" onclick={clearFilters} class="shrink-0">{$_('common.reset')}</Button>
  {/if}
{/snippet}

{#snippet summaryChip(label: string, count: number, selected: boolean, onclick: () => void, dot: (typeof dotStatus)[ServiceTargetPreviewState])}
  <button type="button" aria-pressed={selected} {onclick}
    class="inline-flex items-center gap-1.5 whitespace-nowrap border px-2 py-0.5 font-mono text-2xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {selected ? 'border-nexus-500 bg-nexus-500/10 text-zinc-100' : 'border-carbon-600 bg-carbon-900/60 text-zinc-400 hover:border-carbon-500 hover:text-zinc-200'}">
    <StatusDot status={dot} />
    {label} <span class="tabular-nums">{count}</span>
  </button>
{/snippet}

<svelte:window onclick={handleDocClick} onkeydown={handleEsc} />

<div class="nx-page py-5 space-y-5" data-testid="page-services">
  <!-- ===== Page header ============================================= -->
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// {$_('services.subtitle')}</span>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">
          {$_('services.title')}
        </h1>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <Button onclick={handleCreate} data-testid="service-new-button">
        <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
        </svg>
        {$_('services.newService')}
      </Button>
    </div>
  </div>

  {#if loading}
    <PanelCard title={$_('services.listTitle')}>
      <LoadingIndicator label={$_('common.loading')} />
    </PanelCard>
  {:else if error}
    <PanelCard title={$_('common.error')} stripe="red">
      <p class="text-sm text-red-300">{error}</p>
    </PanelCard>
  {:else if services.length === 0}
    <PanelCard title={$_('services.noServices')} stripe="zinc">
      <div class="space-y-4 py-10 text-center">
        <p class="mx-auto max-w-md text-sm text-zinc-400">{$_('services.noServicesMessage')}</p>
        <Button onclick={handleCreate} data-testid="service-new-button">
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          {$_('services.createFirst')}
        </Button>
      </div>
    </PanelCard>
  {:else}
    <PanelCard title={$_('services.listTitle')}
      class="[&>.nx-panel-head]:flex-wrap [&>.nx-panel-head]:gap-y-2 [&>.nx-panel-head>div:last-child]:ml-auto [&_.nx-panel-head-title]:basis-auto [&_.nx-panel-head-title]:flex-wrap [&_.nx-panel-head-title>.truncate]:shrink-0"
      flush>
      <div slot="title-extra" class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-normal normal-case tracking-normal"
        role="group" aria-label={$_('services.summary.label')} data-testid="service-summary-strip">
        <span class="whitespace-nowrap border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-zinc-300">{anyFiltersActive ? `${filteredViewModels.length} / ${services.length}` : services.length}</span>
        <div class="hidden h-1.5 w-12 shrink-0 overflow-hidden bg-carbon-700 sm:flex" aria-hidden="true">
          {#each healthSegments as segment (segment.color)}
            <span class={segment.color} style:width={`${segment.count / services.length * 100}%`}></span>
          {/each}
        </div>
        {#each healthChips as chip (chip.state)}
          {@render summaryChip(chip.label, chip.count, filterHealth === chip.state, () => { filterHealth = filterHealth === chip.state ? 'all' : chip.state; }, dotStatus[chip.state])}
        {/each}
        {#if summary.unreferenced > 0 || filterUsage === 'unreferenced'}
          {@render summaryChip($_('services.summary.unreferenced'), summary.unreferenced, filterUsage === 'unreferenced', () => { filterUsage = filterUsage === 'unreferenced' ? 'all' : 'unreferenced'; }, 'warn')}
        {/if}
      </div>
      <div slot="actions" class="flex flex-wrap items-center gap-x-2 gap-y-1"
        title={$_('services.summary.activeTooltip') + (runtimeActivity.status === 'unavailable' ? ` ${$_(runtimeActivity.reason)}` : '')}>
        <span class="nx-label">{$_('services.summary.activeRequests')}</span>
        {#if runtimeActivity.status === 'complete'}
          <span class="font-mono text-sm tabular-nums {runtimeActivity.activeRequests > 0 ? 'font-semibold text-nexus-300' : 'text-zinc-200'}">{runtimeActivity.activeRequests}</span>
          {#if runtimeActivity.activeEndpoints > 0}
            <span class="font-mono text-2xs text-zinc-400">· {$_('services.summary.activeEndpoints', { values: { count: runtimeActivity.activeEndpoints } })}</span>
          {/if}
        {:else}
          <span class="font-mono text-sm text-zinc-400" aria-label={$_(runtimeActivity.status === 'none' ? 'runtime.notApplicable' : runtimeActivity.reason)}>—</span>
        {/if}
      </div>
      <div class="border-b border-carbon-600 bg-carbon-900/40 px-4 py-2.5" role="group" aria-label={$_('common.filter')}>
        <div class="hidden flex-wrap items-center gap-2 lg:flex">
          {@render serviceSearch('services-search')}
          {@render serviceFilters(true)}
          {@render resetFilters()}
        </div>
        <div class="space-y-2 lg:hidden">
          <div class="flex items-center gap-2">
            {@render serviceSearch('services-mobile-search')}
            {@render resetFilters()}
          </div>
          <div class="grid grid-cols-3 gap-2">{@render serviceFilters(false)}</div>
        </div>
      </div>
      {#if filteredViewModels.length === 0}
        <div class="space-y-2 px-4 py-8 text-center">
          <h2 class="text-base font-semibold text-zinc-100">{$_('services.noMatchingServices')}</h2>
          <p class="text-sm text-zinc-400">{$_('services.noMatchingMessage')}</p>
          <Button variant="ghost" size="sm" onclick={clearFilters}>{$_('services.resetFilters')}</Button>
        </div>
      {:else}
        <div class="grid grid-cols-1 gap-3 bg-carbon-950/60 p-3 md:grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]" data-testid="services-board">
          {#each filteredViewModels as { service, health, activity, badges, preview, consumerLinks, isUnreferenced } (service._uid ?? service.name)}
            {@const childCount = service.service_references?.length ?? 0}
            {@const pluginCount = service.plugins?.length ?? 0}
            <PanelCard
              title={service.name}
              stripe={health.state === 'unhealthy' ? 'red' : health.state === 'degraded' || health.state === 'mixed' ? 'amber' : health.state === 'healthy' ? 'emerald' : 'zinc'}
              variant="flat"
              corners={false}
              fillBody
            >
              <svelte:fragment slot="actions">
                <EntityCardActions
                  open={openMenuFor === service.name}
                  editTitle={$_('common.edit')}
                  moreTitle={$_('common.show')}
                  copyLabel={$_('common.copy')}
                  deleteLabel={$_('common.delete')}
                  copyDisabled={duplicatingNames.has(service.name)}
                  deleteDisabled={deletingNames.has(service.name)}
                  onedit={() => handleEdit(service.name)}
                  ontoggle={() => (openMenuFor = openMenuFor === service.name ? null : service.name)}
                  oncopy={() => handleDuplicate(service)}
                  ondelete={() => handleDelete(service)}
                />
              </svelte:fragment>
              <div class="flex flex-1 flex-col gap-3" data-testid="service-card">
                {#if service.description}
                  <p class="line-clamp-2 text-xs text-zinc-400" title={service.description}>{service.description}</p>
                {/if}
                <div class="flex flex-wrap items-center justify-between gap-3 border border-carbon-600 bg-carbon-950/60 px-3 py-2" data-testid="service-stats">
                  <HealthSummary aggregate={health} />
                  <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 font-mono">
                    <div class="flex flex-col items-end gap-0.5">
                      <span class="text-xs text-zinc-400">{$_('services.endpointLabel')}</span>
                      <span class="text-sm tabular-nums text-zinc-200">{service.endpoints.length}</span>
                    </div>
                    {#if childCount > 0}
                      <div class="flex flex-col items-end gap-0.5">
                        <span class="text-xs text-zinc-400">{$_('services.serviceLabel')}</span>
                        <span class="text-sm tabular-nums text-zinc-200">{childCount}</span>
                      </div>
                    {/if}
                    {#if consumerLinks.length > 0}
                      <div class="flex flex-col items-end gap-0.5">
                        <span class="text-xs text-zinc-400">{$_('services.consumerLabel')}</span>
                        <span class="text-sm tabular-nums text-zinc-200">{consumerLinks.length}</span>
                      </div>
                    {/if}
                    {#if pluginCount > 0}
                      <div class="flex flex-col items-end gap-0.5">
                        <span class="text-xs text-zinc-400">{$_('services.pluginLabel')}</span>
                        <span class="text-sm tabular-nums text-nexus-300">{pluginCount}</span>
                      </div>
                    {/if}
                    {#if activity.status === 'complete' && activity.activeRequests > 0}
                      <div class="flex flex-col items-end gap-0.5" title={$_('services.cardActiveTooltip')}>
                        <span class="text-xs text-zinc-400">{$_('services.summary.activeRequests')}</span>
                        <span class="text-sm tabular-nums font-semibold text-nexus-300">{activity.activeRequests}</span>
                      </div>
                    {/if}
                  </div>
                </div>
                {#if badges.length}
                  <div class="flex flex-wrap gap-1.5">
                    {#each badges as badge (badge.id)}
                      <FeatureBadge {badge} className="shrink-0 whitespace-nowrap" onclick={() => handleEdit(service.name, badge.section)}
                        title={$isLoading || !badge.labelKey ? badge.label : $_('routes.featureJumpTooltip', { values: { feature: $_(badge.labelKey) } })} />
                    {/each}
                  </div>
                {/if}
                <ServiceTargetPreviewList {preview} onopen={() => openEndpointsDrawer(service)} />
              </div>
              <div slot="foot" class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" data-testid="consumer-tags">
                {#if isUnreferenced}
                  <span class="inline-flex items-center gap-1.5 font-mono text-label text-amber-300"><StatusDot status="warn" />{$_('services.unreferenced')}</span>
                {:else}
                  <span class="nx-label shrink-0">// {$_('services.referencedBy')}</span>
                  {#each consumerLinks.slice(0, 4) as { type, name } (`${type}:${name}`)}
                    <RelationshipLink {type} {name} className="min-w-0 max-w-full text-label" />
                  {/each}
                  {#if consumerLinks.length > 4}
                    <span class="font-mono text-label tabular-nums text-zinc-400" title={consumerLinks.map(link => link.name).join(', ')}>+{consumerLinks.length - 4}</span>
                  {/if}
                {/if}
              </div>
            </PanelCard>
          {/each}
        </div>
      {/if}
    </PanelCard>
  {/if}

  <!-- ===== Endpoints drawer ===================================== -->
  <TargetsDrawer
    bind:open={showEndpointsDrawer}
    owner={selectedServiceForEndpoints}
    title={selectedServiceForEndpoints?.name ?? ''}
    {services}
    trigger={endpointsDrawerTrigger}
    {providerIndex}
  />

  <!-- ===== Delete confirmation (custom modal — has friction input) ==== -->
  {#if showDeleteDialog && serviceToDelete}
    <div
      class="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
      onclick={(e) => { if (e.target === e.currentTarget) cancelDelete(); }}
      onkeydown={handleEsc}
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      data-testid="delete-service-modal"
    >
      <PanelCard
        class="relative w-full max-w-lg"
        title={isReferenced ? $_('services.deleteReferencedTitle') : $_('services.deleteUnreferencedTitle')}
        stripe={isReferenced ? 'amber' : 'red'}
      >
        <svelte:fragment slot="actions">
          <IconButton title={$_('common.cancel')} on:click={cancelDelete}>
            <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2.4">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </IconButton>
        </svelte:fragment>

        <div class="space-y-4">
          {#if isReferenced}
            <div class="border-l-2 border-l-amber-500 bg-amber-500/5 px-4 py-3 flex items-start gap-3">
              <svg viewBox="0 0 24 24" class="h-5 w-5 shrink-0 text-amber-400 mt-0.5" fill="none" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              <span class="text-sm text-amber-200">
                {$_('services.deleteReferencedMessage', { values: { name: serviceToDelete.name } })}
              </span>
            </div>

            <div class="space-y-2">
              <span class="nx-label">// {$_('services.referencedBy')}</span>
              <div class="flex flex-wrap gap-2" data-testid="referenced-routes-container">
                {#each referencingServices as consumer}<RelationshipLink type="service" name={consumer.name} />{/each}
                {#each referencingRoutes as route}
                  <RelationshipLink type="route" name={route.path} />
                {/each}
              </div>
            </div>
          {:else}
            <p class="text-sm text-zinc-300">
              {$_('services.deleteUnreferencedMessage', { values: { name: serviceToDelete.name } })}
            </p>

            <label class="block space-y-1.5">
              <span class="nx-field-label">{$_('services.deleteUnreferencedFriction')}</span>
              <Input
                type="text"
                value={deleteConfirmationInput}
                oninput={(e) => { deleteConfirmationInput = (e.target as HTMLInputElement).value; }}
                placeholder={serviceToDelete.name}
                data-testid="delete-confirm-input"
              />
            </label>
          {/if}
        </div>

        <svelte:fragment slot="foot">
          <div class="flex justify-end gap-2">
            <Button variant="ghost" onclick={cancelDelete}>{$_('common.cancel')}</Button>
            {#if !isReferenced}
              <Button
                variant="destructive"
                disabled={!canConfirmDelete || deletingNames.has(serviceToDelete.name)}
                onclick={confirmDelete}
                data-testid="confirm-delete-btn"
              >
                {#if deletingNames.has(serviceToDelete.name)}
                  <LoadingIndicator label="" size="xs" tone="light" centered={false} />
                {/if}
                {$_('common.delete')}
              </Button>
            {/if}
          </div>
        </svelte:fragment>
      </PanelCard>
    </div>
  {/if}
</div>
