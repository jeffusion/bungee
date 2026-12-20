<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { location, push, querystring } from 'svelte-spa-router';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import Download from 'lucide-svelte/icons/download';
  import Plug from 'lucide-svelte/icons/plug';
  import Upload from 'lucide-svelte/icons/upload';
  import { _, isLoading } from '$i18n';
  import { resolveRouteEndpoints, RoutesAPI } from '$api/routes';
  import type { Route, Service } from '$api/routes';
  import { PluginsAPI, type PluginSchema } from '$api/plugins';
  import { ConfigurationStaleError } from '$api/config';
  import { getDashboardStats } from '$api/stats';
  import type { RouteUpstreamAttemptsSnapshot, TopologyEdgeStatsSnapshot } from '$types';
  import { findRuntimeUpstream, runtimeAvailabilityKey } from '$api/runtime';
  import { runtimeUpstreams } from '$stores/runtime';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import { getPluginBindingName } from '$components/domain/plugin/plugin-binding-model';
  import { getPluginText } from '$utils/plugin-i18n';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RouteTopologyGraph from '$components/domain/route/RouteTopologyGraph.svelte';
  import RouteTopologyDetailDrawer, { type TopologyNodeSelection } from '$components/domain/route/RouteTopologyDetailDrawer.svelte';
  import EntityCardActions from '$components/domain/service/EntityCardActions.svelte';
  import HealthSummary from '$components/domain/service/HealthSummary.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import { dotStatus, statusLabelKey } from '$components/domain/service/ServiceTargetPreviewList.svelte';
  import TargetsDrawer from '$components/domain/service/TargetsDrawer.svelte';
  import { listEndpointProviders, loadProviderEndpointIndex, type EndpointProviderIndex } from '$api/endpoint-providers';
  import { toast } from '$stores/toast';
  import {
    endpointSearchValues,
    getRouteTargetSummary,
    getRouteFeatureBadges,
    getRouteHealthAggregate,
    summarizeServiceTargets,
  } from '$utils/route-service-view-model';
  import type {
    RouteTargetSummaryKind,
    RouteFeatureBadgeSection,
    RouteFeatureBadgeDescriptor,
    ServiceHealthAggregate,
    ServiceEndpointPreviewGroup,
    ServiceReferencePreviewItem,
  } from '$utils/route-service-view-model';
	import {
		PanelCard,
		StatusBadge,
		StatusDot,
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
  let pluginSchemas: Record<string, PluginSchema> = $state({});
  let loading = $state(true);
  let error: string | null = $state(null);
  const targetKinds = ['service', 'mixed', 'custom_endpoints', 'direct_response', 'missing_service', 'empty'] as const satisfies readonly RouteTargetSummaryKind[];
  const featureSections = ['websocket', 'cors', 'rateLimit', 'retry', 'directResponse', 'plugins', 'modification'] as const satisfies readonly RouteFeatureBadgeSection[];
  const healthOrder = ['unhealthy', 'degraded', 'mixed', 'unknown', 'empty', 'neutral', 'healthy'] as const satisfies readonly ServiceHealthAggregate['state'][];
  type RouteSort = 'default' | 'path-asc' | 'path-desc' | 'health-asc' | 'health-desc';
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
  let sortBy = $state<RouteSort>('default');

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
  let loadedRevision = $state<number | null>(null);
  let importing = $state(false);
  let openMenuFor = $state<string | null>(null);
  let showTargetsDrawer = $state(false);
  let selectedRoutePath = $state<string | null>(null);
  let targetsDrawerTrigger = $state<HTMLElement | null>(null);
  let providerIndex = $state.raw<EndpointProviderIndex>(new Map());
  const selectedRouteForTargets = $derived(routes.find(route => route.path === selectedRoutePath));
  $effect(() => {
    if (showTargetsDrawer && !selectedRouteForTargets) showTargetsDrawer = false;
  });
  let topologyStats = $state<RouteUpstreamAttemptsSnapshot | null>(null);
  let topologyEdgeStats = $state<TopologyEdgeStatsSnapshot | null>(null);
  let topologySelection = $state<TopologyNodeSelection | null>(null);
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
      const [snapshot, schemas] = await Promise.all([
        RoutesAPI.listSnapshot(),
        PluginsAPI.getEnabledSchemas().catch(() => null),
      ]);
      routes = snapshot.routes;
      services = snapshot.services;
      if (schemas) pluginSchemas = schemas;
      loadedRevision = snapshot.revision;
      error = null;
      isInitialLoad = false;
    } catch (e: any) {
      error = e.message;
      if (!silent) toast.show(e.message, 'error');
    } finally {
      if (shouldShowLoading) loading = false;
    }
  }

  async function loadTopologyStats() {
    if (viewMode !== 'topology') return;
    const requestId = ++topologyStatsRequestId;
    try {
      const snapshot = await getDashboardStats('1h');
      if (requestId !== topologyStatsRequestId || viewMode !== 'topology') return;
      topologyStats = snapshot.routeUpstreams && Array.isArray(snapshot.routeUpstreams.rows) ? snapshot.routeUpstreams : null;
      topologyEdgeStats = snapshot.topologyEdges && Array.isArray(snapshot.topologyEdges.rows) ? snapshot.topologyEdges : null;
      topologyStatsUnavailable = topologyStats === null;
    } catch {
      if (requestId !== topologyStatsRequestId || viewMode !== 'topology') return;
      topologyStatsUnavailable = true;
    }
  }

  $effect(() => {
    if (!canLoadTopologyStats) {
      topologyStatsRequestId++;
      return;
    }
    void loadTopologyStats();
    const interval = setInterval(loadTopologyStats, 30000);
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

  function handleEdit(path: string) {
    openMenuFor = null;
    push(`/routes/edit/${encodeURIComponent(path)}`);
  }

  function openTargetsDrawer(route: Route, trigger: HTMLButtonElement) {
    targetsDrawerTrigger = trigger;
    selectedRoutePath = route.path;
    showTargetsDrawer = true;
  }

  function handleWindowClick(event: MouseEvent) {
    if (openMenuFor !== null && !(event.target instanceof Element && event.target.closest('[data-row-menu]'))) openMenuFor = null;
  }

  function handleMenuEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && openMenuFor !== null) {
      event.stopPropagation();
      openMenuFor = null;
    }
  }

  function handleDelete(route: Route) {
    openMenuFor = null;
    if (deletingPaths.has(route.path)) return;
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
    openMenuFor = null;
    if (duplicatingPaths.has(route.path) || loadedRevision === null) return;
    duplicatingPaths.add(route.path);
    duplicatingPaths = new Set(duplicatingPaths);
    try {
      await RoutesAPI.duplicate(route.path, loadedRevision);
      toast.show($_('routes.duplicated', { values: { path: route.path } }), 'success');
      await loadRoutes();
    } catch (e: any) {
      if (e instanceof ConfigurationStaleError) {
        toast.show($_('routes.duplicateStale'), 'error');
        await loadRoutes(true);
      } else {
        toast.show($_('routes.duplicateFailed', { values: { error: e.message } }), 'error');
      }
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
  const routeRows = $derived(routes.map(route => {
    const badges = getRouteFeatureBadges(route);
    const { items } = summarizeServiceTargets(route, services, $runtimeUpstreams, Number.MAX_SAFE_INTEGER, providerIndex);
    return {
      route,
      target: getRouteTargetSummary(route, services),
      badges,
      policyBadges: badges.filter(badge => badge.section !== 'plugins'),
      pluginBindings: (route.plugins ?? []).map(binding => ({
        name: getPluginBindingName(binding),
        disabled: typeof binding !== 'string' && binding.enabled === false,
      })),
      healthAgg: getRouteHealthAggregate(route, services, $runtimeUpstreams),
      serviceTargets: items.filter((item): item is ServiceReferencePreviewItem => item.kind === 'service'),
      endpointTargets: items.filter((item): item is ServiceEndpointPreviewGroup => item.kind === 'endpoint'),
      activity: collectRouteRuntimeActivity([route], services, $runtimeUpstreams),
      response: {
        status: route.direct_response?.enabled ? route.direct_response.status : undefined,
        redirect: route.redirect?.enabled ? { status: route.redirect.status ?? 302, target: redirectTargetLabel(route.redirect.url) } : undefined,
        ruleCount: route.response_rules?.filter(rule => rule.enabled).length ?? 0,
      },
      pathRewrites: Object.entries(route.path_rewrite ?? {}),
    };
  }));

  const filteredRoutes = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return routeRows.filter(({ route, target, badges, healthAgg }) => {
      const matchesSearch = !q || route.path.toLowerCase().includes(q) ||
        (target.serviceName?.toLowerCase().includes(q) ?? false) ||
        resolveRouteEndpoints(route, services).some(upstream => endpointSearchValues(upstream, providerIndex).some(value => value.toLowerCase().includes(q)));
      return matchesSearch &&
        (filterTargetType === 'all' || target.kind === filterTargetType) &&
        (filterFeature === 'all' || badges.some(badge => badge.section === filterFeature)) &&
        (filterHealth === 'all' || healthAgg.state === filterHealth);
    });
  });

  const displayRoutes = $derived.by(() => {
    if (sortBy === 'default') return filteredRoutes;
    const direction = sortBy.endsWith('-asc') ? 1 : -1;
    return [...filteredRoutes].sort((a, b) => direction * (sortBy.startsWith('health-')
      ? healthOrder.indexOf(a.healthAgg.state) - healthOrder.indexOf(b.healthAgg.state)
      : a.route.path.localeCompare(b.route.path)));
  });

  const topologyRoutes = $derived(displayRoutes.map(item => item.route));
  const viewOptions = $derived($isLoading ? [] : [
    { value: 'list', label: $_('routes.views.list') },
    { value: 'topology', label: $_('routes.views.topology') },
  ]);

  const sortOptions = $derived($isLoading ? [] : [
    { value: 'default', label: $_('routes.sort.default') },
    { value: 'path-asc', label: $_('routes.sort.pathAsc') },
    { value: 'path-desc', label: $_('routes.sort.pathDesc') },
    { value: 'health-asc', label: $_('routes.sort.healthIssuesFirst') },
    { value: 'health-desc', label: $_('routes.sort.healthHealthyFirst') },
  ]);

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

  function collectRouteRuntimeActivity(targetRoutes: Route[], allServices: Service[], runtime: typeof $runtimeUpstreams) {
    const endpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined }>();
    const servicesById = new Map(allServices.map(service => [service._uid, service]));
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
    for (const route of targetRoutes) collect(route);
    if (!endpoints.size) return { status: 'none' } as const;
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
  }
  const runtimeActivity = $derived(collectRouteRuntimeActivity(routes, services, $runtimeUpstreams));

  let anyFiltersActive =
    $derived(!!searchQuery ||
    filterTargetType !== 'all' ||
    filterFeature !== 'all' ||
    filterHealth !== 'all');

  const targetKindLabels = {
    service: 'routes.filters.targetType.service',
    mixed: 'routes.filters.targetType.mixed',
    custom_endpoints: 'routes.filters.targetType.custom',
    direct_response: 'routes.filters.targetType.direct',
    missing_service: 'routes.filters.targetType.missing',
    empty: 'routes.filters.targetType.empty',
  } satisfies Record<RouteTargetSummaryKind, string>;
  const targetFilterOptions = $derived($isLoading ? [] : [
    { value: 'all', label: $_('routes.filters.targetType.all') },
    ...targetKinds.map(value => ({ value, label: $_(targetKindLabels[value]) })),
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
    gotoEditorSection(routePath, getEditorSectionForFeature(section));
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
  function cardStripe(kind: RouteTargetSummaryKind, state: HealthState) {
    if (kind === 'direct_response') return 'orange';
    if (kind === 'missing_service' || state === 'unhealthy') return 'red';
    if (state === 'degraded' || state === 'mixed') return 'amber';
    return state === 'healthy' ? 'emerald' : 'zinc';
  }

  const modeBadgeVariants = {
    service: 'info', mixed: 'info', direct_response: 'online', missing_service: 'fault',
    custom_endpoints: 'muted', empty: 'muted',
  } as const satisfies Record<RouteTargetSummaryKind, 'info' | 'online' | 'fault' | 'muted'>;
  const routeFlowStripe = {
    service: 'border-l-carbon-400', mixed: 'border-l-carbon-400', custom_endpoints: 'border-l-carbon-400',
    direct_response: 'border-l-nexus-500', missing_service: 'border-l-red-500/80', empty: 'border-dashed border-l-carbon-500',
  } satisfies Record<RouteTargetSummaryKind, string>;
  const cardActionClass = 'shrink-0 font-mono text-2xs text-nexus-300 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500';
  const flowActionClass = 'flex w-full min-w-0 items-center gap-2 text-left font-mono text-xs text-zinc-300 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500';

  function gotoEditorSection(path: string, section: string) {
    push(`/routes/edit/${encodeURIComponent(path)}?section=${section}`);
  }

  // Show the destination without user information, query values or fragments.
  function redirectTargetLabel(target: string): string {
    const base = 'https://redirect.invalid';
    try {
      const url = new URL(target, base);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      if (url.origin === base) return url.pathname;
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return '';
    }
  }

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
    const lifetime = new AbortController();
    // Provider labels are a display concern; a failing provider never blocks the route list.
    void (async () => {
      try {
        const providers = await listEndpointProviders({ enabledOnly: true });
        if (lifetime.signal.aborted) return;
        const index = await loadProviderEndpointIndex(providers, lifetime.signal);
        if (!lifetime.signal.aborted) providerIndex = index;
      } catch { /* labels fall back to raw refs */ }
    })();
    const refreshInterval = setInterval(() => loadRoutes(true), 5000);
    return () => { lifetime.abort(); clearInterval(refreshInterval); };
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
  {#if viewMode === 'list'}
    <BSelect options={sortOptions} bind:value={sortBy} placeholder={$_('routes.sort.default')}
      ariaLabel={$_('routes.sort.label')} {autoWidth} size="small" class="min-w-0 {sortBy !== 'default' ? 'ring-1 ring-nexus-500' : ''}" />
  {/if}
{/snippet}

{#snippet resetFilters()}
  {#if anyFiltersActive}
    <Button variant="ghost" size="sm" onclick={clearFilters} class="shrink-0">{$_('common.reset')}</Button>
  {/if}
{/snippet}

{#snippet featureBadges(route: Route, badges: RouteFeatureBadgeDescriptor[])}
  <div class="flex flex-wrap gap-1">
    {#each badges as badge (badge.id)}
      <FeatureBadge {badge} className="shrink-0 whitespace-nowrap" onclick={() => gotoFeature(route.path, badge.section)} title={featureTooltip(badge)} />
    {/each}
  </div>
{/snippet}

{#snippet summaryChip(label: string, count: number, selected: boolean, onclick: () => void, dot: (typeof healthDotStatus)[HealthState])}
  <button type="button" aria-pressed={selected} {onclick}
    class="inline-flex items-center gap-1.5 whitespace-nowrap border px-2 py-0.5 font-mono text-2xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {selected ? 'border-nexus-500 bg-nexus-500/10 text-zinc-100' : 'border-carbon-600 bg-carbon-900/60 text-zinc-400 hover:border-carbon-500 hover:text-zinc-200'}">
    <StatusDot status={dot} />
    {label} <span class="tabular-nums">{count}</span>
  </button>
{/snippet}

<svelte:window onclick={handleWindowClick} onkeydown={handleMenuEscape} />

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
          <div class="grid gap-2 {viewMode === 'list' ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'}">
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
          <RouteTopologyGraph routes={topologyRoutes} allRoutes={routes} {services} {pluginSchemas} runtime={$runtimeUpstreams}
            routeUpstreams={topologyStats} topologyEdges={topologyEdgeStats} range="1h" statsLoading={!topologyStats && !topologyStatsUnavailable}
            statsUnavailable={topologyStatsUnavailable} autoHeight
            selectedNodeId={topologySelection?.nodeId ?? null} onSelectNode={(sel) => { topologySelection = sel; }} />
        </div>
      {:else}
        <div class="grid grid-cols-1 gap-3 bg-carbon-950/60 p-3 md:grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))]" data-testid="routes-board">
          {#each displayRoutes as { route, target, healthAgg, policyBadges, pluginBindings, serviceTargets, endpointTargets, activity, response, pathRewrites } (route._uid ?? route.path)}
            {@const endpointLimit = serviceTargets.length ? 1 : 2}
            {@const endpointCount = target.endpointCount}
            <PanelCard title={route.path} titleClass="font-mono normal-case tracking-tight" stripe={cardStripe(target.kind, healthAgg.state)}
              variant="flat" corners={false} fillBody>
              <svelte:fragment slot="actions">
                <EntityCardActions
                  open={openMenuFor === route.path}
                  editTitle={$_('common.edit')}
                  moreTitle={$_('common.show')}
                  copyLabel={$_('common.copy')}
                  deleteLabel={$_('common.delete')}
                  copyDisabled={duplicatingPaths.has(route.path)}
                  deleteDisabled={deletingPaths.has(route.path)}
                  onedit={() => handleEdit(route.path)}
                  ontoggle={() => (openMenuFor = openMenuFor === route.path ? null : route.path)}
                  oncopy={() => handleDuplicate(route)}
                  ondelete={() => handleDelete(route)}
                />
              </svelte:fragment>
              <div class="flex flex-1 flex-col gap-3" data-testid="route-card">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <StatusBadge variant={modeBadgeVariants[target.kind]}>{$_(targetKindLabels[target.kind])}</StatusBadge>
                  {#if target.kind === 'direct_response'}
                    <button type="button" class={cardActionClass} onclick={() => gotoEditorSection(route.path, 'response')}>
                      {$_('routes.card.editResponse')} <span aria-hidden="true">→</span>
                    </button>
                  {:else if target.kind === 'empty'}
                    <button type="button" class={cardActionClass} onclick={() => gotoEditorSection(route.path, 'target')}>
                      {$_('routes.card.configureTarget')} <span aria-hidden="true">→</span>
                    </button>
                  {:else}
                    <button type="button" data-testid="view-all-endpoints" class={cardActionClass} onclick={(event) => openTargetsDrawer(route, event.currentTarget)}>
                      {$_('services.viewTargets')} <span aria-hidden="true">→</span>
                    </button>
                  {/if}
                </div>
                <div class="min-w-0 space-y-2 border border-carbon-600/90 border-l-2 bg-carbon-950/60 px-3 py-2.5 {routeFlowStripe[target.kind]}" data-testid="route-flow">
                  {#if pathRewrites.length}
                    {@const [pattern, replacement] = pathRewrites[0]}
                    <div class="border-b border-dashed border-carbon-600 pb-2">
                      <button type="button" class={flowActionClass} onclick={() => gotoEditorSection(route.path, 'match')}
                        title={pathRewrites.map(([from, to]) => `${from} → ${to}`).join('\n')}>
                        <span class="nx-label-sm shrink-0">{$_('routes.card.rewriteTag')}</span>
                        <code class="min-w-0 truncate">{pattern} → {replacement}</code>
                        {#if pathRewrites.length > 1}<span class="shrink-0 text-2xs text-zinc-400">+{pathRewrites.length - 1}</span>{/if}
                      </button>
                    </div>
                  {/if}
                  {#if target.kind === 'direct_response'}
                    <button type="button" class={flowActionClass} onclick={() => gotoEditorSection(route.path, 'response')} title={$_('routes.card.editResponse')}>
                      <ArrowRight class="h-3.5 w-3.5 shrink-0 text-nexus-400" aria-hidden="true" />
                      <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        {#if response.status !== undefined}<span>HTTP {response.status}</span>{/if}
                        {#if response.redirect}
                          <span class="min-w-0 break-all">{$_('routeEditor.redirectMode')} · HTTP {response.redirect.status}{response.redirect.target ? ` → ${response.redirect.target}` : ''}</span>
                        {/if}
                        {#if response.ruleCount}<span>{$_('routes.card.responseRulesCount', { values: { count: response.ruleCount } })}</span>{/if}
                      </span>
                    </button>
                  {:else if target.kind === 'empty'}
                    <button type="button" class={flowActionClass} onclick={() => gotoEditorSection(route.path, 'target')} title={$_('routes.card.configureTarget')}>
                      <ArrowRight class="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
                      <span>{$_('routes.card.noTargetConfigured')}</span>
                    </button>
                  {:else}
                    {#if serviceTargets.length}
                      <div class="flex min-w-0 items-start gap-2">
                        <ArrowRight class="mt-1 h-3.5 w-3.5 shrink-0 text-nexus-400" aria-hidden="true" />
                        <div class="flex min-w-0 flex-wrap items-center gap-1">
                          {#each serviceTargets.slice(0, 3) as item (item.key)}
                            {#if item.name !== undefined}
                              <span class="inline-flex min-w-0 max-w-full items-center gap-1.5 border border-carbon-600 bg-carbon-900 px-1.5 py-0.5" class:opacity-55={item.state === 'disabled'}>
                                <span class="inline-flex shrink-0" title={$_(statusLabelKey[item.state])}><StatusDot status={dotStatus[item.state]} /></span>
                                <RelationshipLink type="service" name={item.name} className="min-w-0 max-w-full" />
                              </span>
                            {:else}
                              {@const warning = $_('services.brokenServiceWarning', { values: { name: item.serviceId } })}
                              <span class="inline-flex min-w-0 max-w-full items-center gap-1.5 border border-red-500/40 bg-red-500/10 px-1.5 py-0.5 font-mono text-xs text-red-300" class:opacity-55={item.state === 'disabled'} title={warning}>
                                <StatusDot status="danger" /><span class="truncate">{warning}</span>
                              </span>
                            {/if}
                          {/each}
                          {#if serviceTargets.length > 3}
                            {@const count = serviceTargets.length - 3}
                            <button type="button" class={cardActionClass} aria-label={$_('services.targetsOverflow', { values: { count } })}
                              onclick={(event) => openTargetsDrawer(route, event.currentTarget)}>+{count}</button>
                          {/if}
                        </div>
                      </div>
                    {/if}
                    {#each endpointTargets.slice(0, endpointLimit) as item (item.key)}
                      <button type="button" class={flowActionClass} class:opacity-55={item.state === 'disabled'} onclick={(event) => openTargetsDrawer(route, event.currentTarget)}
                        title={$_('services.endpointGroupTooltip', { values: { target: item.target, count: item.count, healthy: item.healthy, unhealthy: item.unhealthy, disabled: item.disabledCount } })}>
                        {#if serviceTargets.length}
                          <span aria-hidden="true" class="w-3.5 shrink-0 text-center text-zinc-500">+</span>
                        {:else}
                          <ArrowRight class="h-3.5 w-3.5 shrink-0 text-nexus-400" aria-hidden="true" />
                        {/if}
                        <span class="inline-flex shrink-0" title={$_(statusLabelKey[item.state])}><StatusDot status={dotStatus[item.state]} /></span>
                        {#if item.provider}
                          <span class="shrink-0 border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-nexus-300" title={item.provider.plugin}>{$isLoading ? '' : getPluginText(item.provider.source, item.provider.plugin, $_)}</span>
                          {#if item.provider.badge}<span class="shrink-0 border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{item.provider.badge}</span>{/if}
                        {/if}
                        <code class="min-w-0 flex-1 truncate" class:text-amber-300={item.provider?.unresolved} title={item.provider?.unresolved ? $_('upstream.providerUnresolvedHelp') : undefined}>{item.target}</code>
                        <span class="flex shrink-0 items-center gap-1.5 text-2xs tabular-nums text-zinc-400">
                          {#if item.state === 'disabled'}<span>{$_('upstream.disabled')}</span>
                          {:else if item.unhealthy > 0}<span class="text-red-300" title={$_('upstreamsModal.statusUnhealthy')}>{item.unhealthy}/{item.enabledCount}</span>
                          {:else if item.disabledCount > 0}<span>{$_('services.disabledCount', { values: { count: item.disabledCount } })}</span>{/if}
                          {#if item.count > 1}<span>×{item.count}</span>{/if}
                        </span>
                      </button>
                    {/each}
                    {#if endpointTargets.length > endpointLimit}
                      {@const rest = endpointTargets.slice(endpointLimit)}
                      <button type="button" class="ml-5 {cardActionClass}" onclick={(event) => openTargetsDrawer(route, event.currentTarget)}>
                        {$_('services.targetsOverflowSummary', { values: { groups: rest.length, total: rest.reduce((count, item) => count + item.count, 0) } })} <span aria-hidden="true">→</span>
                      </button>
                    {/if}
                  {/if}
                </div>
                {#if policyBadges.length || pluginBindings.length}
                  <div class="space-y-2">
                    {#if policyBadges.length}{@render featureBadges(route, policyBadges)}{/if}
                    {#if pluginBindings.length}
                      <div class="flex min-w-0 items-start gap-2" title={$_('routeEditor.builder.plugins')}>
                        <Plug class="mt-1 h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                        <div class="flex min-w-0 flex-wrap items-center gap-1">
                          {#each pluginBindings.slice(0, 3) as binding}
                            <button type="button" class="nx-feature-tag-interactive min-w-0 max-w-full truncate normal-case"
                              class:line-through={binding.disabled} class:opacity-55={binding.disabled}
                              title={binding.disabled ? `${binding.name} · ${$_('upstream.disabled')}` : binding.name}
                              onclick={() => gotoEditorSection(route.path, 'plugins')}>{binding.name}</button>
                          {/each}
                          {#if pluginBindings.length > 3}
                            <button type="button" class={cardActionClass} title={pluginBindings.map(binding => binding.name).join(', ')}
                              onclick={() => gotoEditorSection(route.path, 'plugins')}>+{pluginBindings.length - 3}</button>
                          {/if}
                        </div>
                      </div>
                    {/if}
                  </div>
                {/if}
              </div>
              <div slot="foot" class="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                {#if target.kind === 'direct_response'}
                  <span class="inline-flex items-center gap-2 font-mono text-label uppercase tracking-command text-nexus-300" title={$_('routes.health.directResponseTooltip')}>
                    <StatusDot status="accent" />{$_('routes.filters.targetType.direct')}
                  </span>
                {:else}
                  <HealthSummary aggregate={healthAgg} />
                {/if}
                {#if serviceTargets.length || endpointCount}
                  <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-2xs tabular-nums text-zinc-400">
                    {#if serviceTargets.length}<span>{serviceTargets.length} {$_('services.serviceLabel')}</span>{/if}
                    {#if serviceTargets.length && endpointCount}<span aria-hidden="true">·</span>{/if}
                    {#if endpointCount}<span>{endpointCount} {$_('services.endpointLabel')}</span>{/if}
                    {#if activity.status === 'complete' && activity.activeRequests > 0}
                      <span class="font-semibold text-nexus-300" title={$_('routes.cardActiveTooltip')}>
                        {$_('routeTopology.active', { values: { count: activity.activeRequests } })}
                      </span>
                    {/if}
                  </div>
                {/if}
              </div>
            </PanelCard>
          {/each}
        </div>
      {/if}
    </PanelCard>
  {/if}

  <TargetsDrawer bind:open={showTargetsDrawer} owner={selectedRouteForTargets}
    title={selectedRouteForTargets?.path ?? ''} {services} trigger={targetsDrawerTrigger} {providerIndex} />

  <RouteTopologyDetailDrawer bind:selection={topologySelection} />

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
