<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { location, push, querystring } from 'svelte-spa-router';
  import Search from 'lucide-svelte/icons/search';
  import { _, isLoading } from '$i18n';
  import { ServiceReferencedError, ServicesAPI, type Service } from '$api/services';
  import { duplicateEditorService } from '$api/config-adapters';
  import { RoutesAPI, type Route } from '$api/routes';
  import { PluginsAPI, type PluginSchema } from '$api/plugins';
  import { findRuntimeUpstream, runtimeAvailabilityKey } from '$api/runtime';
  import { listEndpointProviders, loadProviderEndpointIndex, type EndpointProviderIndex } from '$api/endpoint-providers';
  import { pluginList, refreshPlugins } from '$stores/plugins';
  import { runtimeUpstreams } from '$stores/runtime';
  import { toast } from '$stores/toast';
  import { getPluginText } from '$utils/plugin-i18n';
  import { getPluginBindingName } from '$components/domain/plugin/plugin-binding-model';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import ServiceTelemetryBar, { type ServicePoolActivity } from '$components/domain/service/ServiceTelemetryBar.svelte';
  import ServiceModuleCard, { type ServiceModuleRow } from '$components/domain/service/ServiceModuleCard.svelte';
  import ServiceInspectorDrawer from '$components/domain/service/ServiceInspectorDrawer.svelte';
  import {
    collectServiceNodeCells,
    endpointSearchValues,
    getServiceConsumers,
    getServiceFeatureBadges,
    getServiceHealthAggregate,
    hasMissingChildService,
    summarizeServicePoolFleet,
    type ServiceHealthAggregate,
  } from '$utils/route-service-view-model';
  import {
    BSelect,
    IconButton,
    LoadingIndicator,
    PanelCard,
    SegmentedControl,
  } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import { Button } from '$components/ui/button';

  // ----- state ---------------------------------------------------------
  let services: Service[] = $state([]);
  let routes: Route[] = $state([]);
  let pluginSchemas: Record<string, PluginSchema> = $state({});
  let loading = $state(true);
  let error: string | null = $state(null);

  const statusBands = ['attention', 'healthy', 'unreferenced'] as const;
  type ServiceBand = (typeof statusBands)[number];

  const features = [
    { id: 'failover', labelKey: 'serviceFeatures.failover' },
    { id: 'health-check', labelKey: 'serviceFeatures.healthCheck' },
    { id: 'load-balancing', labelKey: 'serviceFeatures.loadBalancing' },
    { id: 'plugins', labelKey: 'routeFeatures.plugins' },
  ] as const;

  const sortKeys = ['health', 'activity', 'consumers', 'name'] as const;
  type SortMode = (typeof sortKeys)[number];

  const healthPriorityOrder = [
    'unhealthy',
    'degraded',
    'mixed',
    'unknown',
    'empty',
    'neutral',
    'healthy',
  ] as const satisfies readonly ServiceHealthAggregate['state'][];

  const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const initialQuery = new URLSearchParams(typeof window === 'undefined' ? '' : get(querystring));
  function initialFacet<T extends string>(key: string, values: readonly T[]): T | 'all' {
    return values.find((value) => value === initialQuery.get(key)) ?? 'all';
  }
  function initialSort(): SortMode {
    const raw = initialQuery.get('sort');
    return sortKeys.find((value) => value === raw) ?? 'health';
  }

  let searchQuery = $state(initialQuery.get('q') ?? '');
  let filterBand = $state<ServiceBand | 'all'>(initialFacet('band', statusBands));
  let filterFeature = $state(initialFacet('feature', features.map((feature) => feature.id)));
  let sortMode = $state<SortMode>(initialSort());

  $effect(() => {
    const filters = {
      q: searchQuery || null,
      band: filterBand === 'all' ? null : filterBand,
      feature: filterFeature === 'all' ? null : filterFeature,
      sort: sortMode === 'health' ? null : sortMode,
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
    window.history.replaceState(
      window.history.state,
      '',
      `${pathname}${search}#/services${query ? `?${query}` : ''}`
    );
  });

  let isInitialLoad = true;
  let providerIndex = $state.raw<EndpointProviderIndex>(new Map());

  // Delete confirmation state (custom modal due to friction-input)
  let showDeleteDialog = $state(false);
  let serviceToDelete: Service | null = $state(null);
  let deleteConfirmationInput = $state('');

  let isReferenced = $derived(
    serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).count > 0 : false
  );
  let referencingRoutes = $derived(
    serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).routes : []
  );
  let referencingServices = $derived(
    serviceToDelete ? getServiceConsumers(serviceToDelete._uid ?? '', routes, services).services : []
  );
  let canConfirmDelete = $derived(
    Boolean(serviceToDelete && !isReferenced && deleteConfirmationInput === serviceToDelete.name)
  );

  // Inspector drawer
  let showInspectorDrawer = $state(false);
  let selectedServiceName: string | null = $state(null);
  let inspectorTrigger = $state<HTMLElement | null>(null);

  let deletingNames = $state(new Set<string>());
  let duplicatingNames = $state(new Set<string>());

  async function loadData(silent = false) {
    const shouldShowLoading = !silent && isInitialLoad;
    try {
      if (shouldShowLoading) loading = true;
      const [s, r, schemas] = await Promise.all([
        ServicesAPI.list(),
        RoutesAPI.list(),
        PluginsAPI.getEnabledSchemas().catch(() => null),
      ]);
      services = s;
      routes = r;
      if (schemas) pluginSchemas = schemas;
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
      if (selectedServiceName === name) {
        showInspectorDrawer = false;
        selectedServiceName = null;
      }
      await loadData();
    } catch (e: unknown) {
      if (e instanceof ServiceReferencedError) {
        toast.show(
          $_('services.deleteBlockedByReferences', {
            values: { name: e.serviceName, routes: [...e.routePaths, ...e.serviceNames].join(', ') },
          }),
          'error'
        );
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
    showInspectorDrawer = false;
    push(`/services/edit/${encodeURIComponent(name)}${section ? `?section=${section}` : ''}`);
  }

  async function handleDuplicate(service: Service) {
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

  function openInspector(service: Service, trigger: HTMLElement | null) {
    inspectorTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    selectedServiceName = service.name;
    showInspectorDrawer = true;
  }

  function stepInspector(offset: number) {
    if (displayViewModels.length === 0) return;
    const current = selectedServiceIndex >= 0 ? selectedServiceIndex : 0;
    const nextIndex = Math.max(0, Math.min(displayViewModels.length - 1, current + offset));
    const next = displayViewModels[nextIndex];
    if (!next) return;
    selectedServiceName = next.service.name;
  }

  function resolvePluginDisplayName(name: string): string {
    if ($isLoading) return name;
    const metaName =
      pluginSchemas[name]?.metadata?.name ??
      $pluginList.find((plugin) => plugin.name === name)?.metadata?.name;
    if (metaName) {
      return getPluginText(metaName, name, $_) || name;
    }
    const translated = getPluginText('metadata.name', name, $_);
    return translated && translated !== 'metadata.name' ? translated : name;
  }

  function getServiceActivity(service: Service, runtime: typeof $runtimeUpstreams): ServicePoolActivity {
    const enabled = service.endpoints.filter((endpoint) => !endpoint.is_disabled);
    if (enabled.length === 0) return { status: 'none' };
    if (runtime?.availability !== 'complete') {
      return { status: 'unavailable', reason: runtimeAvailabilityKey(runtime) };
    }
    let activeRequests = 0;
    let activeEndpoints = 0;
    for (const endpoint of enabled) {
      const count = findRuntimeUpstream(runtime, service._uid ?? '', endpoint._uid)?.active_request_count;
      if (count == null || count > Number.MAX_SAFE_INTEGER - activeRequests) {
        return { status: 'unavailable', reason: 'runtime.unavailable' };
      }
      activeRequests += count;
      if (count > 0) activeEndpoints++;
    }
    return { status: 'complete', activeRequests, activeEndpoints };
  }

  function isAttentionRow(row: Pick<ServiceModuleRow, 'hasMissingChild' | 'health'>): boolean {
    return (
      row.hasMissingChild ||
      row.health.state === 'unhealthy' ||
      row.health.state === 'degraded' ||
      row.health.state === 'mixed'
    );
  }

  function isHealthyRow(row: Pick<ServiceModuleRow, 'hasMissingChild' | 'health'>): boolean {
    return !row.hasMissingChild && row.health.state === 'healthy';
  }

  const serviceViewModels = $derived<ServiceModuleRow[]>(
    services.map((service) => {
      const consumers = getServiceConsumers(service._uid ?? '', routes, services);
      const health = getServiceHealthAggregate(service, $runtimeUpstreams, services);
      const hasMissingChild = hasMissingChildService(service, services);
      const cells = collectServiceNodeCells(service, services, $runtimeUpstreams, providerIndex);
      const badges = getServiceFeatureBadges(service);
      const consumerLinks = [
        ...consumers.services.map((item) => ({ type: 'service' as const, name: item.name })),
        ...consumers.routes.map((route) => ({ type: 'route' as const, name: route.path })),
      ];
      return {
        service,
        health,
        hasMissingChild,
        cells,
        activity: getServiceActivity(service, $runtimeUpstreams),
        badges,
        policyBadges: badges.filter((badge) => badge.section !== 'plugins'),
        pluginBindings: (service.plugins ?? []).map((binding) => {
          const name = getPluginBindingName(binding);
          return {
            name,
            label: resolvePluginDisplayName(name),
            disabled: typeof binding !== 'string' && binding.enabled === false,
          };
        }),
        consumerLinks,
        isUnreferenced: consumers.count === 0,
      };
    })
  );

  const poolFleet = $derived(summarizeServicePoolFleet(services, $runtimeUpstreams));

  const runtimeActivity = $derived.by<ServicePoolActivity>(() => {
    const endpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined }>();
    for (const service of services) {
      const ownerUid = service._uid ?? '';
      for (const endpoint of service.endpoints) {
        if (!endpoint.is_disabled) {
          endpoints.set(JSON.stringify([ownerUid, endpoint._uid]), {
            ownerUid,
            endpointUid: endpoint._uid,
          });
        }
      }
    }
    if (!endpoints.size) return { status: 'none' };
    const runtime = $runtimeUpstreams;
    if (runtime?.availability !== 'complete') {
      return { status: 'unavailable', reason: runtimeAvailabilityKey(runtime) };
    }
    let activeRequests = 0;
    let activeEndpoints = 0;
    for (const { ownerUid, endpointUid } of endpoints.values()) {
      const count = findRuntimeUpstream(runtime, ownerUid, endpointUid)?.active_request_count;
      if (count == null || count > Number.MAX_SAFE_INTEGER - activeRequests) {
        return { status: 'unavailable', reason: 'runtime.unavailable' };
      }
      activeRequests += count;
      if (count > 0) activeEndpoints++;
    }
    return { status: 'complete', activeRequests, activeEndpoints };
  });

  const bandCounts = $derived.by(() => {
    let attention = 0;
    let healthy = 0;
    let unreferenced = 0;
    for (const row of serviceViewModels) {
      if (isAttentionRow(row)) attention++;
      if (isHealthyRow(row)) healthy++;
      if (row.isUnreferenced) unreferenced++;
    }
    return {
      total: serviceViewModels.length,
      attention,
      healthy,
      unreferenced,
      referenced: serviceViewModels.length - unreferenced,
    };
  });

  const filteredViewModels = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return serviceViewModels.filter((row) => {
      const { service, badges, pluginBindings, consumerLinks, isUnreferenced } = row;
      const matchesSearch =
        !q ||
        service.name.toLowerCase().includes(q) ||
        (service.description?.toLowerCase().includes(q) ?? false) ||
        (service.service_references ?? []).some((reference) =>
          (services.find((item) => item._uid === reference.service_id)?.name ?? reference.service_id)
            .toLowerCase()
            .includes(q)
        ) ||
        consumerLinks.some((link) => link.name.toLowerCase().includes(q)) ||
        pluginBindings.some(
          (binding) =>
            binding.name.toLowerCase().includes(q) || binding.label.toLowerCase().includes(q)
        ) ||
        service.endpoints.some((endpoint) =>
          endpointSearchValues(endpoint, providerIndex).some((value) =>
            value.toLowerCase().includes(q)
          )
        );
      const matchesBand =
        filterBand === 'all' ||
        (filterBand === 'attention' && isAttentionRow(row)) ||
        (filterBand === 'healthy' && isHealthyRow(row)) ||
        (filterBand === 'unreferenced' && isUnreferenced);
      const matchesFeature =
        filterFeature === 'all' || badges.some((badge) => badge.id === filterFeature);
      return matchesSearch && matchesBand && matchesFeature;
    });
  });

  const displayViewModels = $derived.by(() => {
    return [...filteredViewModels].sort((a, b) => {
      if (sortMode === 'health') {
        const aRank = a.hasMissingChild ? -1 : healthPriorityOrder.indexOf(a.health.state);
        const bRank = b.hasMissingChild ? -1 : healthPriorityOrder.indexOf(b.health.state);
        return aRank - bRank || nameCollator.compare(a.service.name, b.service.name);
      }
      if (sortMode === 'activity') {
        const aActive = a.activity.status === 'complete' ? (a.activity.activeRequests ?? 0) : -1;
        const bActive = b.activity.status === 'complete' ? (b.activity.activeRequests ?? 0) : -1;
        return bActive - aActive || nameCollator.compare(a.service.name, b.service.name);
      }
      if (sortMode === 'consumers') {
        return (
          b.consumerLinks.length - a.consumerLinks.length ||
          nameCollator.compare(a.service.name, b.service.name)
        );
      }
      return nameCollator.compare(a.service.name, b.service.name);
    });
  });

  const selectedServiceRow = $derived(
    selectedServiceName === null
      ? null
      : (serviceViewModels.find((row) => row.service.name === selectedServiceName) ?? null)
  );
  const selectedServiceIndex = $derived(
    selectedServiceName === null
      ? -1
      : displayViewModels.findIndex((row) => row.service.name === selectedServiceName)
  );

  $effect(() => {
    if (showInspectorDrawer && !selectedServiceRow) {
      showInspectorDrawer = false;
    }
  });

  const anyFiltersActive = $derived(
    Boolean(searchQuery) ||
      filterBand !== 'all' ||
      filterFeature !== 'all' ||
      sortMode !== 'health'
  );

  function clearFilters() {
    searchQuery = '';
    filterBand = 'all';
    filterFeature = 'all';
    sortMode = 'health';
  }

  function toggleUnreferencedBand() {
    filterBand = filterBand === 'unreferenced' ? 'all' : 'unreferenced';
  }

  // ----- Options ($isLoading guarded) ----------------------------------
  const bandSegmentOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: $_('services.bands.all'), count: bandCounts.total },
          { value: 'attention', label: $_('services.bands.attention'), count: bandCounts.attention },
          { value: 'healthy', label: $_('services.bands.healthy'), count: bandCounts.healthy },
          { value: 'unreferenced', label: $_('services.bands.unreferenced'), count: bandCounts.unreferenced },
        ]
  );

  const bandSelectOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: `${$_('services.bands.all')} (${bandCounts.total})` },
          { value: 'attention', label: `${$_('services.bands.attention')} (${bandCounts.attention})` },
          { value: 'healthy', label: `${$_('services.bands.healthy')} (${bandCounts.healthy})` },
          { value: 'unreferenced', label: `${$_('services.bands.unreferenced')} (${bandCounts.unreferenced})` },
        ]
  );

  const featureFilterOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: $_('services.filters.feature.all') },
          ...features.map((feature) => ({ value: feature.id, label: $_(feature.labelKey) })),
        ]
  );

  const sortOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'health', label: $_('services.sort.health') },
          { value: 'activity', label: $_('services.sort.activity') },
          { value: 'consumers', label: $_('services.sort.consumers') },
          { value: 'name', label: $_('services.sort.name') },
        ]
  );

  onMount(() => {
    loadData();
    if ($pluginList.length === 0) {
      void refreshPlugins(true);
    }
    const lifetime = new AbortController();
    // Provider labels are a display concern; a failing provider never blocks the service list.
    void (async () => {
      try {
        const providers = await listEndpointProviders({ enabledOnly: true });
        if (lifetime.signal.aborted) return;
        const index = await loadProviderEndpointIndex(providers, lifetime.signal);
        if (!lifetime.signal.aborted) providerIndex = index;
      } catch {
        /* labels fall back to raw refs */
      }
    })();
    const refreshInterval = setInterval(() => loadData(true), 5000);
    return () => {
      lifetime.abort();
      clearInterval(refreshInterval);
    };
  });

  function handleEsc(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    if (showDeleteDialog) {
      e.stopPropagation();
      cancelDelete();
    }
  }
</script>

{#snippet serviceSearch(id: string)}
  <div class="relative min-w-0 flex-1">
    <Search
      class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400"
      aria-hidden="true"
    />
    <Input
      {id}
      type="search"
      size="sm"
      placeholder={$isLoading ? '' : $_('services.searchPlaceholder')}
      aria-label={$isLoading ? '' : $_('services.searchPlaceholder')}
      class="pl-8"
      bind:value={searchQuery}
    />
  </div>
{/snippet}

{#snippet resetFilters()}
  {#if anyFiltersActive && !$isLoading}
    <Button variant="ghost" size="sm" onclick={clearFilters} class="shrink-0">
      {$_('common.reset')}
    </Button>
  {/if}
{/snippet}

<svelte:window onkeydown={handleEsc} />

<div class="nx-page space-y-4 py-5" data-testid="page-services">
  <!-- ===== 1. Page header ============================================ -->
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// {$isLoading ? '' : $_('services.subtitle')}</span>
        <h1 class="nx-display text-xl tracking-[0.02em] text-zinc-50">
          {$isLoading ? '' : $_('services.title')}
        </h1>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <Button onclick={handleCreate} data-testid="service-new-button">
        <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
        </svg>
        {$isLoading ? '' : $_('services.newService')}
      </Button>
    </div>
  </div>

  {#if loading}
    <PanelCard title={$isLoading ? '' : $_('services.listTitle')}>
      <LoadingIndicator label={$isLoading ? '' : $_('common.loading')} />
    </PanelCard>
  {:else if error}
    <PanelCard title={$isLoading ? '' : $_('common.error')} stripe="red">
      <p class="text-sm text-red-300">{error}</p>
    </PanelCard>
  {:else if services.length === 0}
    <PanelCard title={$isLoading ? '' : $_('services.noServices')} stripe="zinc">
      <div class="space-y-4 py-10 text-center">
        <p class="mx-auto max-w-md text-sm text-zinc-400">
          {$isLoading ? '' : $_('services.noServicesMessage')}
        </p>
        <Button onclick={handleCreate} data-testid="service-new-button">
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          {$isLoading ? '' : $_('services.createFirst')}
        </Button>
      </div>
    </PanelCard>
  {:else}
    <!-- ===== 2. Full-width Cluster Telemetry Bar (Sole nx-bracketed) === -->
    <ServiceTelemetryBar
      totalServices={services.length}
      visibleServices={displayViewModels.length}
      referencedServices={bandCounts.referenced}
      unreferencedServices={bandCounts.unreferenced}
      filtered={anyFiltersActive}
      fleet={poolFleet}
      activity={runtimeActivity}
      unreferencedActive={filterBand === 'unreferenced'}
      onToggleUnreferenced={toggleUnreferencedBand}
    />

    <!-- ===== 3. Compact Filter Control Rail (Zero brackets) ============ -->
    <div
      class="border border-carbon-600 bg-carbon-900/75 px-3.5 py-2.5 sm:px-4"
      role="group"
      aria-label={$isLoading ? '' : $_('common.filter')}
      data-testid="service-control-rail"
    >
      <!-- >= sm: 4-band SegmentedControl + Search + Feature + Sort + Reset -->
      <div class="hidden flex-wrap items-center gap-2 sm:flex">
        <SegmentedControl
          size="sm"
          options={bandSegmentOptions}
          value={filterBand}
          ariaLabel={$isLoading ? '' : $_('services.bands.label')}
          onchange={(next) => {
            if (next === 'all' || next === 'attention' || next === 'healthy' || next === 'unreferenced') {
              filterBand = next;
            }
          }}
        />
        <div class="flex min-w-48 flex-1 items-center gap-2">
          {@render serviceSearch('services-search')}
        </div>
        <BSelect
          options={featureFilterOptions}
          bind:value={filterFeature}
          placeholder={$isLoading ? '' : $_('services.filters.feature.all')}
          ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.features')}
          autoWidth
          size="small"
          class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
        />
        <BSelect
          options={sortOptions}
          bind:value={sortMode}
          placeholder={$isLoading ? '' : $_('services.sort.label')}
          ariaLabel={$isLoading ? '' : $_('services.sort.label')}
          autoWidth
          size="small"
          class="min-w-0 {sortMode !== 'health' ? 'ring-1 ring-nexus-500' : ''}"
        />
        {@render resetFilters()}
      </div>

      <!-- < sm (390px mobile safe): Search + 2x2 equal-width controls -->
      <div class="space-y-2 sm:hidden">
        <div class="flex items-center gap-2">
          {@render serviceSearch('services-mobile-search')}
          {@render resetFilters()}
        </div>
        <div class="grid grid-cols-2 gap-2">
          <BSelect
            options={bandSelectOptions}
            bind:value={filterBand}
            placeholder={$isLoading ? '' : $_('services.bands.all')}
            ariaLabel={$isLoading ? '' : $_('services.bands.label')}
            autoWidth={false}
            size="small"
            class="min-w-0 {filterBand !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
          />
          <BSelect
            options={featureFilterOptions}
            bind:value={filterFeature}
            placeholder={$isLoading ? '' : $_('services.filters.feature.all')}
            ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.features')}
            autoWidth={false}
            size="small"
            class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
          />
          <div class="col-span-2">
            <BSelect
              options={sortOptions}
              bind:value={sortMode}
              placeholder={$isLoading ? '' : $_('services.sort.label')}
              ariaLabel={$isLoading ? '' : $_('services.sort.label')}
              autoWidth={false}
              size="small"
              class="w-full min-w-0 {sortMode !== 'health' ? 'ring-1 ring-nexus-500' : ''}"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- ===== 4. 2-Column Wide Industrial Module Cards Grid ============= -->
    {#if displayViewModels.length === 0}
      <div class="border border-carbon-600 bg-carbon-800 px-4 py-10 text-center space-y-2">
        <h2 class="text-base font-semibold text-zinc-100">
          {$isLoading ? '' : $_('services.noMatchingServices')}
        </h2>
        <p class="text-sm text-zinc-400">
          {$isLoading ? '' : $_('services.noMatchingMessage')}
        </p>
        <Button variant="ghost" size="sm" onclick={clearFilters}>
          {$isLoading ? '' : $_('services.resetFilters')}
        </Button>
      </div>
    {:else}
      <div class="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="services-board">
        {#each displayViewModels as row (row.service._uid ?? row.service.name)}
          <ServiceModuleCard
            {row}
            duplicating={duplicatingNames.has(row.service.name)}
            deleting={deletingNames.has(row.service.name)}
            onInspect={openInspector}
            onEdit={handleEdit}
            onDuplicate={handleDuplicate}
            onDelete={handleDelete}
          />
        {/each}
      </div>
    {/if}
  {/if}

  <!-- ===== 5. On-demand P1/P2 Service Inspector Drawer ================= -->
  <ServiceInspectorDrawer
    bind:open={showInspectorDrawer}
    row={selectedServiceRow}
    {services}
    runtime={$runtimeUpstreams}
    {providerIndex}
    index={selectedServiceIndex}
    total={displayViewModels.length}
    trigger={inspectorTrigger}
    duplicating={selectedServiceRow ? duplicatingNames.has(selectedServiceRow.service.name) : false}
    deleting={selectedServiceRow ? deletingNames.has(selectedServiceRow.service.name) : false}
    onStep={stepInspector}
    onEdit={handleEdit}
    onDuplicate={handleDuplicate}
    onDelete={handleDelete}
  />

  <!-- ===== 6. Safe Delete Confirmation Modal =========================== -->
  {#if showDeleteDialog && serviceToDelete}
    <div
      class="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onclick={(e) => {
        if (e.target === e.currentTarget) cancelDelete();
      }}
      onkeydown={handleEsc}
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      data-testid="delete-service-modal"
    >
      <PanelCard
        class="relative w-full max-w-lg"
        title={$isLoading ? '' : isReferenced ? $_('services.deleteReferencedTitle') : $_('services.deleteUnreferencedTitle')}
        stripe={isReferenced ? 'amber' : 'red'}
      >
        <svelte:fragment slot="actions">
          <IconButton title={$isLoading ? '' : $_('common.cancel')} on:click={cancelDelete}>
            <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2.4">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </IconButton>
        </svelte:fragment>

        <div class="space-y-4">
          {#if isReferenced}
            <div class="flex items-start gap-3 border border-amber-500/40 bg-amber-500/10 px-4 py-3">
              <svg viewBox="0 0 24 24" class="mt-0.5 h-5 w-5 shrink-0 text-amber-400" fill="none" stroke="currentColor" stroke-width="1.8">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              <span class="text-sm text-amber-200">
                {$isLoading ? '' : $_('services.deleteReferencedMessage', { values: { name: serviceToDelete.name } })}
              </span>
            </div>

            <div class="space-y-2">
              <span class="nx-label">// {$isLoading ? '' : $_('services.referencedBy')}</span>
              <div class="flex flex-wrap gap-2" data-testid="referenced-routes-container">
                {#each referencingServices as consumer (consumer._uid ?? consumer.name)}
                  <RelationshipLink type="service" name={consumer.name} />
                {/each}
                {#each referencingRoutes as route (route._uid ?? route.path)}
                  <RelationshipLink type="route" name={route.path} />
                {/each}
              </div>
            </div>
          {:else}
            <p class="text-sm text-zinc-300">
              {$isLoading ? '' : $_('services.deleteUnreferencedMessage', { values: { name: serviceToDelete.name } })}
            </p>

            <label class="block space-y-1.5">
              <span class="nx-field-label">
                {$isLoading ? '' : $_('services.deleteUnreferencedFriction')}
              </span>
              <Input
                type="text"
                value={deleteConfirmationInput}
                oninput={(e) => {
                  deleteConfirmationInput = (e.target as HTMLInputElement).value;
                }}
                placeholder={serviceToDelete.name}
                data-testid="delete-confirm-input"
              />
            </label>
          {/if}
        </div>

        <svelte:fragment slot="foot">
          <div class="flex justify-end gap-2">
            <Button variant="ghost" onclick={cancelDelete}>
              {$isLoading ? '' : $_('common.cancel')}
            </Button>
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
                {$isLoading ? '' : $_('common.delete')}
              </Button>
            {/if}
          </div>
        </svelte:fragment>
      </PanelCard>
    </div>
  {/if}
</div>
