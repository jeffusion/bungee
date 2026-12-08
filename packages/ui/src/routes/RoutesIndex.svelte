<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import { location, push, querystring } from 'svelte-spa-router';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import ArrowDownUp from 'lucide-svelte/icons/arrow-down-up';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import Download from 'lucide-svelte/icons/download';
  import Upload from 'lucide-svelte/icons/upload';
  import { _, isLoading } from '$i18n';
  import { resolveRouteEndpoints, RoutesAPI } from '$api/routes';
  import type { Route, Service } from '$api/routes';
  import { ServicesAPI } from '$api/services';
  import { getDashboardStats } from '$api/stats';
  import type { RouteUpstreamAttemptsSnapshot } from '$types';
  import { findRuntimeUpstream, runtimeAvailabilityKey } from '$api/runtime';
  import { runtimeUpstreams } from '$stores/runtime';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RouteTopologyGraph from '$components/domain/route/RouteTopologyGraph.svelte';
  import ServiceTargets from '$components/domain/service/ServiceTargets.svelte';
  import { toast } from '$stores/toast';
  import {
    getRouteTargetSummary,
    getRouteFeatureBadges,
    getRouteHealthAggregate,
  } from '$utils/route-service-view-model';
  import type {
    RouteTargetSummaryKind,
    RouteFeatureBadgeSection,
    RouteFeatureBadgeDescriptor,
    ServiceHealthAggregate,
  } from '$utils/route-service-view-model';
	import {
		PanelCard,
		StatusDot,
		IconButton,
		LoadingIndicator,
		BSelect,
		SegmentedControl,
	} from '$components/industrial';
	import { Input } from '$components/ui/input';
	import { Button } from '$components/ui/button';

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  let routes: Route[] = $state([]);
  let services: Service[] = $state([]);
  let loading = $state(true);
  let error: string | null = $state(null);
  const targetKinds = ['service', 'custom_endpoints', 'mixed', 'direct_response', 'missing_service', 'empty'] as const satisfies readonly RouteTargetSummaryKind[];
  const featureSections = ['websocket', 'cors', 'rateLimit', 'retry', 'directResponse', 'plugins', 'modification'] as const satisfies readonly RouteFeatureBadgeSection[];
  const healthOrder = ['unhealthy', 'degraded', 'mixed', 'unknown', 'empty', 'neutral', 'healthy'] as const satisfies readonly ServiceHealthAggregate['state'][];
  type SortKey = 'route' | 'health';
  type ViewMode = 'list' | 'topology';

  const initialQuery = new URLSearchParams(typeof window === 'undefined' ? '' : get(querystring));
  function initialFacet<T extends string>(key: string, values: readonly T[]): T | 'all' {
    return values.find(value => value === initialQuery.get(key)) ?? 'all';
  }
  let viewMode = $state<ViewMode>(initialQuery.get('view') === 'topology' ? 'topology' : 'list');
  let searchQuery = $state(initialQuery.get('q') ?? '');
  let filterTargetType = $state(initialFacet('target', targetKinds));
  let filterFeature = $state(initialFacet('feature', featureSections));
  let filterHealth = $state(initialFacet('health', healthOrder));
  let sortKey = $state<SortKey | null>(null);
  let sortDir = $state<'asc' | 'desc'>('asc');

  $effect(() => {
    const filters = {
      view: viewMode === 'topology' ? 'topology' : null,
      q: searchQuery || null,
      target: filterTargetType === 'all' ? null : filterTargetType,
      feature: filterFeature === 'all' ? null : filterFeature,
      health: filterHealth === 'all' ? null : filterHealth,
    };
    if (typeof window === 'undefined' || get(location) !== '/routes') return;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    if ((queryStart < 0 ? hash : hash.slice(0, queryStart)) !== '/routes') return;
    const currentQuery = queryStart < 0 ? '' : hash.slice(queryStart + 1);
    const params = new URLSearchParams(currentQuery);
    for (const [key, value] of Object.entries(filters)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    const query = params.toString();
    if (query === currentQuery) return;
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, '', `${pathname}${search}#/routes${query ? `?${query}` : ''}`);
  });

  let isInitialLoad = true;
  let showDeleteDialog = $state(false);
  let routeToDelete: Route | null = $state(null);
  let deletingPaths = $state(new Set<string>());
  let duplicatingPaths = $state(new Set<string>());
  let importing = $state(false);
  let topologyStats = $state<RouteUpstreamAttemptsSnapshot | null>(null);
  let topologyStatsLoading = $state(false);
  let topologyStatsUnavailable = $state(false);
  let topologyStatsRequestId = 0;
  const canLoadTopologyStats = $derived(viewMode === 'topology' && !loading && routes.length > 0);

  // ------------------------------------------------------------------
  // Data loading
  // ------------------------------------------------------------------
  async function loadRoutes(silent = false) {
    const shouldShowLoading = !silent && isInitialLoad;
    try {
      if (shouldShowLoading) loading = true;
      const [loadedRoutes, loadedServices] = await Promise.all([RoutesAPI.list(), ServicesAPI.list()]);
      routes = loadedRoutes;
      services = loadedServices;
      error = null;
      isInitialLoad = false;
    } catch (e: any) {
      error = e.message;
      if (!silent) toast.show(e.message, 'error');
    } finally {
      if (shouldShowLoading) loading = false;
    }
  }

  async function loadTopologyStats(silent = false) {
    if (viewMode !== 'topology') return;
    const requestId = ++topologyStatsRequestId;
    if (!silent) {
      topologyStatsLoading = true;
      topologyStatsUnavailable = false;
    }
    try {
      const snapshot = await getDashboardStats('1h');
      if (requestId !== topologyStatsRequestId || viewMode !== 'topology') return;
      topologyStats = snapshot.routeUpstreams && Array.isArray(snapshot.routeUpstreams.rows) ? snapshot.routeUpstreams : null;
      topologyStatsUnavailable = topologyStats === null;
    } catch {
      if (requestId !== topologyStatsRequestId || viewMode !== 'topology') return;
      topologyStats = null;
      topologyStatsUnavailable = true;
    } finally {
      if (requestId === topologyStatsRequestId) topologyStatsLoading = false;
    }
  }

  $effect(() => {
    if (!canLoadTopologyStats) {
      topologyStatsRequestId++;
      topologyStatsLoading = false;
      return;
    }
    untrack(() => { void loadTopologyStats(topologyStats !== null); });
    const interval = setInterval(() => void loadTopologyStats(true), 30000);
    return () => {
      topologyStatsRequestId++;
      clearInterval(interval);
    };
  });

  // ------------------------------------------------------------------
  // CRUD handlers
  // ------------------------------------------------------------------
  function handleCreate() {
    push('/routes/new');
  }

  async function handleDelete(route: Route) {
    routeToDelete = route;
    showDeleteDialog = true;
  }

  async function confirmDelete() {
    if (!routeToDelete) return;
    deletingPaths.add(routeToDelete.path);
    deletingPaths = new Set(deletingPaths);
    try {
      await RoutesAPI.delete(routeToDelete.path);
      toast.show($_('routes.deleted', { values: { path: routeToDelete.path } }), 'success');
      await loadRoutes();
    } catch (e: any) {
      toast.show($_('routes.deleteFailed', { values: { error: e.message } }), 'error');
    } finally {
      deletingPaths.delete(routeToDelete.path);
      deletingPaths = new Set(deletingPaths);
      routeToDelete = null;
    }
  }

  function cancelDelete() {
    routeToDelete = null;
  }

  async function handleDuplicate(route: Route) {
    duplicatingPaths.add(route.path);
    duplicatingPaths = new Set(duplicatingPaths);
    try {
      await RoutesAPI.duplicate(route.path);
      toast.show($_('routes.duplicated', { values: { path: route.path } }), 'success');
      await loadRoutes();
    } catch (e: any) {
      toast.show($_('routes.duplicateFailed', { values: { error: e.message } }), 'error');
    } finally {
      duplicatingPaths.delete(route.path);
      duplicatingPaths = new Set(duplicatingPaths);
    }
  }

  function handleExportAll() {
    if (routes.length === 0) {
      toast.show($_('routes.noRoutesToExport'), 'warning');
      return;
    }
    const dataStr = JSON.stringify(routes, null, 2);
    const dataUri = 'data:application/json;charset=utf-8,' + encodeURIComponent(dataStr);
    const filename = `bungee-routes-${new Date().toISOString().split('T')[0]}.json`;
    const a = document.createElement('a');
    a.setAttribute('href', dataUri);
    a.setAttribute('download', filename);
    a.click();
    toast.show($_('routes.exported'), 'success');
  }

  function handleImportRoutes() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async (e: any) => {
      const file = e.target.files[0];
      if (!file) return;
      importing = true;
      try {
        const text = await file.text();
        const imported = JSON.parse(text);
        if (!Array.isArray(imported)) throw new Error($_('routes.importMustBeArray'));
        let successCount = 0, failCount = 0;
        for (const route of imported) {
          try { await RoutesAPI.create(route); successCount++; }
          catch (err: any) { failCount++; console.error(`Failed to import route ${route.path}:`, err); }
        }
        if (successCount > 0) {
          const msg = failCount > 0
            ? $_('routes.importPartialSuccess', { values: { success: successCount, failed: failCount } })
            : $_('routes.importSuccess', { values: { success: successCount } });
          toast.show(msg, 'success');
          await loadRoutes();
        } else {
          toast.show($_('routes.importAllFailed', { values: { failed: failCount } }), 'error');
        }
      } catch (err: any) {
        toast.show($_('routes.importFailed', { values: { error: err.message } }), 'error');
      } finally {
        importing = false;
      }
    };
    input.click();
  }

  // ------------------------------------------------------------------
  // Derived data
  // ------------------------------------------------------------------
  const routeRows = $derived(routes.map(route => ({
    route,
    target: getRouteTargetSummary(route, services),
    badges: getRouteFeatureBadges(route),
    healthAgg: getRouteHealthAggregate(route, services, $runtimeUpstreams),
  })));

  const filteredRoutes = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return routeRows.filter(({ route, target, badges, healthAgg }) => {
      const matchesSearch = !q || route.path.toLowerCase().includes(q) ||
        (target.serviceName?.toLowerCase().includes(q) ?? false) ||
        resolveRouteEndpoints(route, services).some(upstream => upstream.target.toLowerCase().includes(q));
      return matchesSearch &&
        (filterTargetType === 'all' || target.kind === filterTargetType) &&
        (filterFeature === 'all' || badges.some(badge => badge.section === filterFeature)) &&
        (filterHealth === 'all' || healthAgg.state === filterHealth);
    });
  });

  const displayRoutes = $derived.by(() => {
    if (sortKey === null) return filteredRoutes;
    const direction = sortDir === 'asc' ? 1 : -1;
    return [...filteredRoutes].sort((a, b) => direction * (sortKey === 'health'
      ? healthOrder.indexOf(a.healthAgg.state) - healthOrder.indexOf(b.healthAgg.state)
      : a.route.path.localeCompare(b.route.path)));
  });

  const topologyRoutes = $derived(displayRoutes.map(item => item.route));
  const viewOptions = $derived($isLoading ? [] : [
    { value: 'list', label: $_('routes.views.list') },
    { value: 'topology', label: $_('routes.views.topology') },
  ]);

  function toggleSort(key: SortKey) {
    if (sortKey !== key) {
      sortKey = key;
      sortDir = 'asc';
    } else if (sortDir === 'asc') sortDir = 'desc';
    else sortKey = null;
  }

  const healthChipOrder = ['healthy', 'degraded', 'unhealthy', 'mixed', 'unknown', 'neutral', 'empty'] as const;
  const healthDistribution = $derived.by(() => {
    const counts: Record<HealthState, number> = { healthy: 0, degraded: 0, unhealthy: 0, mixed: 0, unknown: 0, neutral: 0, empty: 0 };
    for (const { healthAgg } of routeRows) counts[healthAgg.state]++;
    return counts;
  });
  const healthSegments = $derived([
    { count: healthDistribution.healthy, color: 'bg-emerald-500' },
    { count: healthDistribution.degraded + healthDistribution.mixed, color: 'bg-amber-400' },
    { count: healthDistribution.unhealthy, color: 'bg-red-500' },
    { count: healthDistribution.unknown + healthDistribution.neutral + healthDistribution.empty, color: 'bg-zinc-600' },
  ]);
  const healthChips = $derived($isLoading ? [] : healthChipOrder
    .filter(state => state === 'healthy' || healthDistribution[state] > 0 || filterHealth === state)
    .map(state => ({ state, count: healthDistribution[state], label: healthLabel(state) })));

  const runtimeActivity = $derived.by(() => {
    const endpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined }>();
    const servicesById = new Map(services.map(service => [service._uid, service]));
    const seenServices = new Set<string>();
    function collect(owner: Pick<Route, '_uid' | 'endpoints' | 'service_references'>) {
      const ownerUid = owner._uid ?? '';
      for (const endpoint of owner.endpoints ?? []) {
        if (endpoint.is_disabled) continue;
        endpoints.set(JSON.stringify([ownerUid, endpoint._uid]), { ownerUid, endpointUid: endpoint._uid });
      }
      for (const reference of owner.service_references ?? []) {
        if (reference.is_disabled || seenServices.has(reference.service_id)) continue;
        const service = servicesById.get(reference.service_id);
        if (!service) continue;
        seenServices.add(reference.service_id);
        collect(service);
      }
    }
    for (const route of routes) collect(route);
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

  let anyFiltersActive =
    $derived(!!searchQuery ||
    filterTargetType !== 'all' ||
    filterFeature !== 'all' ||
    filterHealth !== 'all');

  const targetFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('routes.filters.targetType.all') },
    { value: 'service', label: $_('routes.filters.targetType.service') },
    { value: 'mixed', label: $_('routes.filters.targetType.mixed') },
    { value: 'custom_endpoints', label: $_('routes.filters.targetType.custom') },
    { value: 'direct_response', label: $_('routes.filters.targetType.direct') },
    { value: 'missing_service', label: $_('routes.filters.targetType.missing') },
    { value: 'empty', label: $_('routes.filters.targetType.empty') },
  ]);
  const featureFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('routes.filters.feature.all') },
    { value: 'websocket', label: $_('routeFeatures.websocket') },
    { value: 'cors', label: $_('routeFeatures.cors') },
    { value: 'rateLimit', label: $_('routeFeatures.rateLimit') },
    { value: 'retry', label: $_('routeFeatures.retry') },
    { value: 'directResponse', label: $_('routeFeatures.directResponse') },
    { value: 'plugins', label: $_('routeFeatures.plugins') },
    { value: 'modification', label: $_('routeFeatures.modification') },
  ]);
  const healthFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('routes.filters.health.all') },
    { value: 'healthy', label: $_('routes.filters.health.healthy') },
    { value: 'degraded', label: $_('routes.filters.health.degraded') },
    { value: 'mixed', label: $_('runtime.mixed') },
    { value: 'unknown', label: $_('upstreamsModal.statusUnknown') },
    { value: 'unhealthy', label: $_('routes.filters.health.unhealthy') },
    { value: 'neutral', label: $_('routes.filters.health.neutral') },
    { value: 'empty', label: $_('routes.filters.health.empty') },
  ]);
  function clearFilters() {
    searchQuery = '';
    filterTargetType = 'all';
    filterFeature = 'all';
    filterHealth = 'all';
  }

  // ------------------------------------------------------------------
  // Feature → editor section deep-link
  // ------------------------------------------------------------------
  function getEditorSectionForFeature(section: string): string {
    if (section === 'websocket') return 'forward';
    if (section === 'retry' || section === 'modification') return 'processing';
    if (section === 'rateLimit' || section === 'cors') return 'policy';
    if (section === 'directResponse') return 'response';
    if (section === 'plugins') return 'plugins';
    return 'match';
  }

  function featureTooltip(badge: RouteFeatureBadgeDescriptor) {
    const feature = !$isLoading && badge.labelKey ? $_(badge.labelKey) : badge.label;
    return $isLoading ? feature : $_('routes.featureJumpTooltip', { values: { feature } });
  }

  function gotoFeature(routePath: string, section: string) {
    const targetSection = getEditorSectionForFeature(section);
    push(`/routes/edit/${encodeURIComponent(routePath)}?section=${targetSection}`);
  }

  // ------------------------------------------------------------------
  // Status helpers
  // ------------------------------------------------------------------
  type HealthState = ServiceHealthAggregate['state'];
  const healthDotStatus: Record<HealthState, 'ok' | 'warn' | 'danger' | 'idle' | 'accent'> = {
    healthy: 'ok',
    degraded: 'warn',
    mixed: 'warn',
    unknown: 'idle',
    unhealthy: 'danger',
    neutral: 'idle',
    empty: 'idle',
  };
  const healthTextClass: Record<HealthState, string> = {
    healthy: 'text-emerald-300',
    degraded: 'text-amber-300',
    mixed: 'text-amber-300',
    unknown: 'text-zinc-400',
    unhealthy: 'text-red-300',
    neutral: 'text-zinc-500',
    empty: 'text-zinc-500',
  };
  function healthLabel(s: HealthState): string {
    if (s === 'healthy') return $_('upstreamsModal.statusHealthy');
    if (s === 'degraded') return $_('serviceReferences.degraded');
    if (s === 'mixed') return $_('runtime.mixed');
    if (s === 'unknown') return $_('upstreamsModal.statusUnknown');
    if (s === 'unhealthy') return $_('upstreamsModal.statusUnhealthy');
    if (s === 'neutral') return $_('runtime.notApplicable');
    return $_('healthSummary.empty');
  }

  onMount(() => {
    loadRoutes();
    const refreshInterval = setInterval(() => loadRoutes(true), 5000);
    return () => clearInterval(refreshInterval);
  });
</script>

{#snippet routeSearch(id: string)}
  <div class="relative min-w-0 flex-1">
    <svg class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
    </svg>
    <Input {id} type="search" size="sm" placeholder={$_('routes.searchPlaceholder')} aria-label={$_('routes.searchPlaceholder')} class="pl-8" bind:value={searchQuery} />
  </div>
{/snippet}

{#snippet routeFilters(autoWidth: boolean)}
  <BSelect options={targetFilterOptions} bind:value={filterTargetType} placeholder={$_('routes.filters.targetType.all')}
    ariaLabel={$_('routes.tableHeaders.target')} {autoWidth} size="small" class="min-w-0 {filterTargetType !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
  <BSelect options={featureFilterOptions} bind:value={filterFeature} placeholder={$_('routes.filters.feature.all')}
    ariaLabel={$_('routes.tableHeaders.features')} {autoWidth} size="small" class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
  <BSelect options={healthFilterOptions} bind:value={filterHealth} placeholder={$_('routes.filters.health.all')}
    ariaLabel={$_('routes.tableHeaders.health')} {autoWidth} size="small" class="min-w-0 {filterHealth !== 'all' ? 'ring-1 ring-nexus-500' : ''}" />
{/snippet}

{#snippet resetFilters()}
  {#if anyFiltersActive}
    <Button variant="ghost" size="sm" onclick={clearFilters} class="shrink-0">{$_('common.reset')}</Button>
  {/if}
{/snippet}

{#snippet targetPreview(route: Route, kind: RouteTargetSummaryKind)}
  {#if route.endpoints?.length || route.service_references?.length}
    <ServiceTargets service={route} {services} compact inline onshowall={() => push(`/routes/edit/${encodeURIComponent(route.path)}?section=target`)} />
  {:else if kind === 'direct_response'}
    <div class="flex items-center gap-2">
      <StatusDot status="accent" />
      <span class="font-mono text-sm text-nexus-300">{$_('routes.targetTypes.directResponse')}</span>
    </div>
  {:else}
    <span class="text-sm text-zinc-400">— {$_('routes.targetTypes.empty')}</span>
  {/if}
{/snippet}

{#snippet featureBadges(route: Route, badges: RouteFeatureBadgeDescriptor[])}
  <div class="flex flex-wrap gap-1">
    {#each badges as badge (badge.id)}
      <FeatureBadge {badge} className="shrink-0 whitespace-nowrap" onclick={() => gotoFeature(route.path, badge.section)} title={featureTooltip(badge)} />
    {/each}
  </div>
{/snippet}

{#snippet healthSummary(kind: RouteTargetSummaryKind, health: ServiceHealthAggregate)}
  {#if kind === 'direct_response'}
    <div class="inline-flex items-center gap-2" title={$_('routes.health.directResponseTooltip')}>
      <StatusDot status="idle" />
      <span class="font-mono text-label text-zinc-400">{$_('routes.health.notApplicable')}</span>
    </div>
  {:else}
    {@const activeCount = health.total - health.disabled}
    <div class="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5" title={$_('services.referenceHealthCounts', { values: { ...health } })}>
      <span class="inline-flex items-center gap-1.5">
        <StatusDot status={healthDotStatus[health.state]} />
        <span class="font-mono text-label {healthTextClass[health.state]}">{healthLabel(health.state)}</span>
      </span>
      {#if activeCount > 0}
        <span class="font-mono text-2xs tabular-nums text-zinc-400">· {health.healthy}/{activeCount}</span>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet sortHeader(key: SortKey, label: string, title: string)}
  <button type="button" class="inline-flex items-center gap-1.5 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500" {title} onclick={() => toggleSort(key)}>
    {label}
    {#if sortKey !== key}
      <ArrowDownUp class="h-3 w-3 text-zinc-400" aria-hidden="true" />
    {:else if sortDir === 'asc'}
      <ArrowUp class="h-3 w-3 text-nexus-300" aria-hidden="true" />
    {:else}
      <ArrowDown class="h-3 w-3 text-nexus-300" aria-hidden="true" />
    {/if}
  </button>
{/snippet}

{#snippet summaryChip(label: string, count: number, selected: boolean, onclick: () => void, dot: (typeof healthDotStatus)[HealthState])}
  <button type="button" aria-pressed={selected} {onclick}
    class="inline-flex items-center gap-1.5 whitespace-nowrap border px-2 py-0.5 font-mono text-2xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {selected ? 'border-nexus-500 bg-nexus-500/10 text-zinc-100' : 'border-carbon-600 bg-carbon-900/60 text-zinc-400 hover:border-carbon-500 hover:text-zinc-200'}">
    <StatusDot status={dot} />
    {label} <span class="tabular-nums">{count}</span>
  </button>
{/snippet}

<div class="nx-page py-5 space-y-5" data-testid="page-routes">
  <!-- ===== Page header ============================================= -->
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// {$_('routes.subtitle')}</span>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">
          {$_('routes.title')}
        </h1>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <Button variant="ghost" onclick={handleExportAll}>
        <Download class="h-3.5 w-3.5" aria-hidden="true" />{$_('routes.export')}
      </Button>
      <Button variant="ghost" onclick={handleImportRoutes} disabled={importing} aria-busy={importing}>
        {#if importing}
          <LoadingIndicator label="" size="xs" centered={false} />
        {:else}
          <Upload class="h-3.5 w-3.5" aria-hidden="true" />
        {/if}
        {$_('routes.import')}
      </Button>
      <Button onclick={handleCreate} data-testid="route-new-button">
        <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
        </svg>
        {$_('routes.newRoute')}
      </Button>
    </div>
  </div>

  {#if loading}
    <PanelCard title={$_('routes.listTitle')}>
      <LoadingIndicator label={$_('common.loading')} />
    </PanelCard>
  {:else if error}
    <PanelCard title={$_('common.error')} stripe="red">
      <p class="text-sm text-red-300">{error}</p>
    </PanelCard>
  {:else if routes.length === 0}
    <PanelCard title={$_('routes.noRoutes')} stripe="zinc">
      <div class="space-y-4 py-10 text-center">
        <p class="mx-auto max-w-md text-sm text-zinc-400">{$_('routes.noRoutesMessage')}</p>
        <Button onclick={handleCreate} data-testid="route-new-button">
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          {$_('routes.createFirstRoute')}
        </Button>
      </div>
    </PanelCard>
  {:else}
    <PanelCard title={viewMode === 'topology' ? $_('routes.views.topologyTitle') : $_('routes.listTitle')}
      class="[&>.nx-panel-head]:flex-wrap [&>.nx-panel-head]:gap-y-2 [&>.nx-panel-head>div:last-child]:ml-auto [&_.nx-panel-head-title]:basis-auto [&_.nx-panel-head-title]:flex-wrap [&_.nx-panel-head-title>.truncate]:shrink-0"
      flush>
      <div slot="title-extra" class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 normal-case tracking-normal font-normal"
        role="group" aria-label={$_('routes.summary.label')} data-testid="route-summary-strip">
        <span class="whitespace-nowrap border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-zinc-300">{anyFiltersActive ? `${displayRoutes.length} / ${routes.length}` : routes.length}</span>
        <div class="hidden h-1.5 w-12 shrink-0 overflow-hidden bg-carbon-700 sm:flex" aria-hidden="true">
          {#each healthSegments as segment (segment.color)}
            <span class={segment.color} style:width={`${segment.count / routes.length * 100}%`}></span>
          {/each}
        </div>
        {#each healthChips as chip (chip.state)}
          {@render summaryChip(chip.label, chip.count, filterHealth === chip.state, () => { filterHealth = filterHealth === chip.state ? 'all' : chip.state; }, healthDotStatus[chip.state])}
        {/each}
      </div>
      <div slot="actions" class="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1"
          title={$_('routes.summary.activeTooltip') + (runtimeActivity.status === 'unavailable' ? ` ${$_(runtimeActivity.reason)}` : '')}>
          <span class="nx-label">{$_('routes.summary.activeRequests')}</span>
          {#if runtimeActivity.status === 'complete'}
            <span class="font-mono text-sm tabular-nums {runtimeActivity.activeRequests > 0 ? 'font-semibold text-nexus-300' : 'text-zinc-200'}">{runtimeActivity.activeRequests}</span>
            {#if runtimeActivity.activeEndpoints > 0}
              <span class="font-mono text-2xs text-zinc-400">· {$_('routes.summary.activeEndpoints', { values: { count: runtimeActivity.activeEndpoints } })}</span>
            {/if}
          {:else}
            <span class="font-mono text-sm text-zinc-500" aria-label={$_(runtimeActivity.status === 'none' ? 'runtime.notApplicable' : 'runtime.unavailable')}>—</span>
          {/if}
        </div>
        <SegmentedControl size="sm" options={viewOptions} value={viewMode} ariaLabel={$_('routes.views.label')}
          onchange={(next) => { if (next === 'list' || next === 'topology') viewMode = next; }} />
      </div>
      <div class="border-b border-carbon-600 bg-carbon-900/40 px-4 py-2.5" role="group" aria-label={$_('routes.filters.label')}>
        <div class="hidden flex-wrap items-center gap-2 lg:flex">
          {@render routeSearch('routes-search')}
          {@render routeFilters(true)}
          {@render resetFilters()}
        </div>
        <div class="space-y-2 lg:hidden">
          <div class="flex items-center gap-2">
            {@render routeSearch('routes-mobile-search')}
            {@render resetFilters()}
          </div>
          <div class="grid grid-cols-3 gap-2">
            {@render routeFilters(false)}
          </div>
        </div>
      </div>
      {#if displayRoutes.length === 0}
        <div class="space-y-2 px-4 py-8 text-center">
          <h2 class="text-base font-semibold text-zinc-100">{$_('routes.noMatchingRoutes')}</h2>
          <p class="text-sm text-zinc-400">{$_('routes.noMatchingMessage')}</p>
          <Button variant="ghost" size="sm" onclick={clearFilters}>{$_('routes.resetFilters')}</Button>
        </div>
      {:else if viewMode === 'topology'}
        <div class="p-4" data-testid="routes-topology-panel">
          <RouteTopologyGraph routes={topologyRoutes} {services} runtime={$runtimeUpstreams}
            routeUpstreams={topologyStats} range="1h" statsLoading={topologyStatsLoading && !topologyStats}
            statsUnavailable={topologyStatsUnavailable} autoHeight partialGraph={anyFiltersActive || topologyRoutes.length < routes.length} />
        </div>
      {:else}
        <!-- ===== Desktop table ========================== -->
        <div class="hidden overflow-x-auto xl:block">
          <table class="w-full min-w-[60rem] table-fixed" data-testid="route-rules-table">
            <colgroup>
              <col class="w-[20%]" />
              <col />
              <col class="w-52" />
              <col class="w-36" />
              <col class="w-32" />
            </colgroup>
            <thead class="border-b border-carbon-600 bg-carbon-900/60">
              <tr>
                <th scope="col" class="text-left nx-label font-bold py-2.5 px-4 first:pl-6 whitespace-nowrap"
                  aria-sort={sortKey === 'route' ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
                  {@render sortHeader('route', $_('routes.tableHeaders.route'), $_('routes.sortByRoute'))}
                </th>
                <th class="text-left nx-label font-bold py-2.5 px-4 whitespace-nowrap">{$_('routes.tableHeaders.target')}</th>
                <th class="text-left nx-label font-bold py-2.5 px-4 whitespace-nowrap">{$_('routes.tableHeaders.features')}</th>
                <th scope="col" class="text-left nx-label font-bold py-2.5 px-4 whitespace-nowrap"
                  aria-sort={sortKey === 'health' ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
                  {@render sortHeader('health', $_('routes.tableHeaders.health'), $_('routes.sortByHealth'))}
                </th>
                <th class="text-right nx-label font-bold py-2.5 px-4 last:pr-6 whitespace-nowrap">{$_('routes.tableHeaders.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {#each displayRoutes as { route, target, badges, healthAgg } (route._uid ?? route.path)}
                <tr
                  class="group border-b border-carbon-600/70 hover:bg-carbon-700/40 transition-colors"
                  data-testid="route-row"
                >
                  <!-- Path -->
                  <td class="py-2.5 px-4 first:pl-6 align-middle">
                    <button
                      class="inline-flex min-w-0 max-w-full items-center gap-1.5 font-mono text-sm text-nexus-300 hover:text-nexus-200 hover:underline tracking-tight focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                      onclick={() => push(`/routes/edit/${encodeURIComponent(route.path)}`)}
                      title={route.path}
                      data-testid="route-path-link"
                    >
                      <span class="nx-caret-left shrink-0" aria-hidden="true"></span>
                      <span class="truncate">{route.path}</span>
                    </button>
                  </td>

                  <!-- Target -->
                  <td class="px-4 py-2.5 align-middle" data-testid="target-cell">
                    {@render targetPreview(route, target.kind)}
                  </td>

                  <!-- Features -->
                  <td class="px-4 py-2.5 align-middle" data-testid="feature-cell">
                    {#if badges.length > 0}
                      {@render featureBadges(route, badges)}
                    {:else}
                      <span class="font-mono text-label text-zinc-500">—</span>
                    {/if}
                  </td>

                  <!-- Health -->
                  <td class="px-4 py-2.5 align-middle" data-testid="health-cell">
                    {@render healthSummary(target.kind, healthAgg)}
                  </td>

                  <!-- Actions -->
                  <td class="py-2.5 px-4 last:pr-6 text-right align-middle whitespace-nowrap">
                    <div
                      class="inline-flex flex-nowrap gap-1"
                      data-testid="action-controls"
                    >
                      <IconButton
                        size="sm"
                        title={$_('common.edit')}
                        on:click={() => push(`/routes/edit/${encodeURIComponent(route.path)}`)}
                      >
                        <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8">
                          <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                        </svg>
                      </IconButton>
                      <IconButton
                        size="sm"
                        title={$_('routeCard.duplicate')}
                        disabled={duplicatingPaths.has(route.path)}
                        on:click={() => handleDuplicate(route)}
                      >
                        {#if duplicatingPaths.has(route.path)}
                          <LoadingIndicator label="" size="xs" centered={false} />
                        {:else}
                          <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" />
                          </svg>
                        {/if}
                      </IconButton>
                      <IconButton
                        size="sm"
                        variant="danger"
                        title={$_('common.delete')}
                        disabled={deletingPaths.has(route.path)}
                        on:click={() => handleDelete(route)}
                      >
                        {#if deletingPaths.has(route.path)}
                          <LoadingIndicator label="" size="xs" centered={false} />
                        {:else}
                          <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                          </svg>
                        {/if}
                      </IconButton>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>

        <!-- ===== Mobile cards ============================ -->
        <div class="xl:hidden divide-y divide-carbon-600" data-testid="route-rules-list">
          {#each displayRoutes as { route, target, badges, healthAgg } (route._uid ?? route.path)}
            <div class="px-4 py-3 space-y-3" data-testid="route-row">
              <div class="flex items-start justify-between gap-3">
                <button
                  class="inline-flex min-w-0 flex-1 items-center gap-1.5 font-mono text-sm text-nexus-300 hover:text-nexus-200 hover:underline tracking-tight"
                  onclick={() => push(`/routes/edit/${encodeURIComponent(route.path)}`)}
                  title={route.path}
                  data-testid="route-path-link"
                >
                  <span class="nx-caret-left shrink-0"></span>
                  <span class="truncate">{route.path}</span>
                </button>
                <div class="inline-flex shrink-0 gap-1" data-testid="action-controls">
                  <IconButton size="sm" title={$_('common.edit')}  on:click={() => push(`/routes/edit/${encodeURIComponent(route.path)}`)}>
                    <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" /></svg>
                  </IconButton>
                  <IconButton size="sm" title={$_('routeCard.duplicate')} on:click={() => handleDuplicate(route)} disabled={duplicatingPaths.has(route.path)}>
                    <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2" /></svg>
                  </IconButton>
                  <IconButton size="sm" variant="danger" title={$_('common.delete')} on:click={() => handleDelete(route)} disabled={deletingPaths.has(route.path)}>
                    <svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.8"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                  </IconButton>
                </div>
              </div>

              <div class="grid min-w-0 gap-2">
                <div class="min-w-0" data-testid="target-cell">
                  <span class="nx-label mb-1 block">{$_('routes.tableHeaders.target')}</span>
                  {@render targetPreview(route, target.kind)}
                </div>
                <div class="flex items-center justify-between gap-2" data-testid="health-cell">
                  <span class="nx-label">{$_('routes.tableHeaders.health')}</span>
                  {@render healthSummary(target.kind, healthAgg)}
                </div>
              </div>
              {#if badges.length > 0}
                <div data-testid="feature-cell">
                  <span class="nx-label mb-1 block">{$_('routes.tableHeaders.features')}</span>
                  {@render featureBadges(route, badges)}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </PanelCard>
  {/if}

  <!-- ===== Delete confirm dialog ================================= -->
  <ConfirmDialog
    bind:open={showDeleteDialog}
    title={$_('routes.confirmDelete')}
    message={routeToDelete ? $_('routes.confirmDeleteMessage', { values: { path: routeToDelete.path } }) : ''}
    confirmText={$_('common.delete')}
    cancelText={$_('common.cancel')}
    confirmVariant="destructive"
    on:confirm={confirmDelete}
    on:cancel={cancelDelete}
  />
</div>
