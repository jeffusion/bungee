<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { location, push, querystring } from 'svelte-spa-router';
  import Download from 'lucide-svelte/icons/download';
  import Upload from 'lucide-svelte/icons/upload';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { resolveRouteEndpoints, RoutesAPI } from '$api/routes';
  import type { Route, Service } from '$api/routes';
  import { PluginsAPI, type PluginSchema } from '$api/plugins';
  import { ConfigurationStaleError } from '$api/config';
  import { getDashboardStats } from '$api/stats';
  import type { RouteUpstreamAttemptsSnapshot, TopologyEdgeStatsSnapshot } from '$types';
  import { findRuntimeUpstream, runtimeAvailabilityKey } from '$api/runtime';
  import { pluginList, refreshPlugins } from '$stores/plugins';
  import { runtimeUpstreams } from '$stores/runtime';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import { getPluginBindingName } from '$components/domain/plugin/plugin-binding-model';
  import RouteInspectorDrawer from '$components/domain/route/RouteInspectorDrawer.svelte';
  import RouteRackItem, { type RouteConsoleRow } from '$components/domain/route/RouteRackItem.svelte';
  import RouteTelemetryBridge from '$components/domain/route/RouteTelemetryBridge.svelte';
  import RouteTopologyGraph from '$components/domain/route/RouteTopologyGraph.svelte';
  import RouteTopologyDetailDrawer, { type TopologyNodeSelection } from '$components/domain/route/RouteTopologyDetailDrawer.svelte';
  import { listEndpointProviders, loadProviderEndpointIndex, type EndpointProviderIndex } from '$api/endpoint-providers';
  import { toast } from '$stores/toast';
  import {
    buildServiceRouteShareMap,
    endpointSearchValues,
    getRouteFeatureBadges,
    getRouteHealthAggregate,
    getRouteHealthBand,
    getRouteHealthBreakdown,
    getRouteTargetSummary,
    getSharedRoutePeers,
    summarizeRouteHealthBands,
    summarizeServiceTargets,
    summarizeUpstreamFleet,
  } from '$utils/route-service-view-model';
  import type {
    RouteFeatureBadgeSection,
    RouteHealthBand,
    RouteTargetSummaryKind,
    ServiceEndpointPreviewGroup,
    ServiceHealthAggregate,
    ServiceReferencePreviewItem,
  } from '$utils/route-service-view-model';
  import {
    BSelect,
    CornerBrackets,
    LoadingIndicator,
    PanelCard,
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
  const healthBands = ['attention', 'healthy', 'standby'] as const satisfies readonly RouteHealthBand[];
  const sortKeys = ['match', 'health', 'activity', 'route'] as const;
  const healthPriorityOrder = ['unhealthy', 'degraded', 'mixed', 'unknown', 'empty', 'neutral', 'healthy'] as const satisfies readonly ServiceHealthAggregate['state'][];

  type SortMode = (typeof sortKeys)[number];
  type ViewMode = 'list' | 'topology';
  type DrawerMode = 'inspect' | 'full-table';

  const initialQuery = new URLSearchParams(typeof window === 'undefined' ? '' : get(querystring));
  function initialFacet<T extends string>(key: string, values: readonly T[]): T | 'all' {
    return values.find((value) => value === initialQuery.get(key)) ?? 'all';
  }
  function initialSort(): SortMode {
    const raw = initialQuery.get('sort');
    return sortKeys.find((value) => value === raw) ?? 'match';
  }

  let viewMode = $state<ViewMode>(initialQuery.get('view') === 'topology' ? 'topology' : 'list');
  let searchQuery = $state(initialQuery.get('q') ?? '');
  let filterBand = $state<RouteHealthBand | 'all'>(initialFacet('band', healthBands));
  let filterTargetType = $state<RouteTargetSummaryKind | 'all'>(initialFacet('target', targetKinds));
  let filterFeature = $state<RouteFeatureBadgeSection | 'all'>(initialFacet('feature', featureSections));
  let sortMode = $state<SortMode>(initialSort());

  $effect(() => {
    const filters = {
      view: viewMode === 'topology' ? 'topology' : null,
      q: searchQuery || null,
      band: filterBand === 'all' ? null : filterBand,
      target: filterTargetType === 'all' ? null : filterTargetType,
      feature: filterFeature === 'all' ? null : filterFeature,
      sort: sortMode === 'match' ? null : sortMode,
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

  let selectedRoutePath = $state<string | null>(null);
  let showDrawer = $state(false);
  let drawerMode = $state<DrawerMode>('inspect');
  let inspectorTrigger = $state<HTMLElement | null>(null);
  let rackContainer = $state<HTMLElement | null>(null);

  let providerIndex = $state.raw<EndpointProviderIndex>(new Map());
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
  // CRUD & Console selection handlers
  // ------------------------------------------------------------------
  function handleCreate() {
    push('/routes/new');
  }

  function handleEdit(path: string, section?: string) {
    showDrawer = false;
    const suffix = section ? `?section=${section}` : '';
    push(`/routes/edit/${encodeURIComponent(path)}${suffix}`);
  }

  function selectChannel(route: Route, trigger: HTMLElement | null) {
    selectedRoutePath = route.path;
    inspectorTrigger = trigger;
    drawerMode = 'inspect';
    showDrawer = true;
  }

  function openFullTable(route: Route, trigger: HTMLElement | null = null) {
    selectedRoutePath = route.path;
    if (trigger) inspectorTrigger = trigger;
    drawerMode = 'full-table';
    showDrawer = true;
  }

  function selectPeer(peer: Route) {
    selectedRoutePath = peer.path;
    drawerMode = 'inspect';
    showDrawer = true;
    scrollSelectedRowIntoView(peer.path);
  }

  function stepSelection(offset: number) {
    if (displayRoutes.length === 0) return;
    const current = selectedIndex >= 0 ? selectedIndex : 0;
    const nextIndex = Math.max(0, Math.min(displayRoutes.length - 1, current + offset));
    const next = displayRoutes[nextIndex];
    if (!next) return;
    selectedRoutePath = next.route.path;
    scrollSelectedRowIntoView(next.route.path);
  }

  function scrollSelectedRowIntoView(path: string) {
    if (!rackContainer) return;
    const rows = rackContainer.querySelectorAll<HTMLElement>('[data-route-path]');
    for (const el of rows) {
      if (el.dataset.routePath === path) {
        el.scrollIntoView({ block: 'nearest' });
        break;
      }
    }
  }

  function handleDelete(route: Route) {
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
        let successCount = 0;
        let failCount = 0;
        for (const route of imported) {
          try {
            await RoutesAPI.create(route);
            successCount++;
          } catch (err: any) {
            failCount++;
            console.error(`Failed to import route ${route.path}:`, err);
          }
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
  // Derived telemetry & view models
  // ------------------------------------------------------------------
  const serviceShareMap = $derived(buildServiceRouteShareMap(routes));
  const pathCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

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

  function collectRouteRuntimeActivity(targetRoutes: Route[], allServices: Service[], runtime: typeof $runtimeUpstreams) {
    const endpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined }>();
    const servicesById = new Map(allServices.map((service) => [service._uid, service]));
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
      if (count == null || count > Number.MAX_SAFE_INTEGER - activeRequests) {
        return { status: 'unavailable', reason: 'runtime.unavailable' } as const;
      }
      activeRequests += count;
      if (count > 0) activeEndpoints++;
    }
    return { status: 'complete', activeRequests, activeEndpoints } as const;
  }

  function resolvePluginDisplayName(name: string): string {
    if ($isLoading) return name;
    const metaName =
      pluginSchemas[name]?.metadata?.name ??
      $pluginList.find((plugin) => plugin.name === name)?.metadata?.name;
    return getPluginText(metaName, name, $_) || name;
  }

  const routeRows = $derived<RouteConsoleRow[]>(
    routes.map((route, index) => {
      const target = getRouteTargetSummary(route, services);
      const badges = getRouteFeatureBadges(route);
      const { items } = summarizeServiceTargets(route, services, $runtimeUpstreams, Number.MAX_SAFE_INTEGER, providerIndex);
      const healthAgg = getRouteHealthAggregate(route, services, $runtimeUpstreams);
      return {
        route,
        matchOrder: index + 1,
        target,
        badges,
        policyBadges: badges.filter((badge) => badge.section !== 'plugins'),
        pluginBindings: (route.plugins ?? []).map((binding) => {
          const name = getPluginBindingName(binding);
          return {
            name,
            label: resolvePluginDisplayName(name),
            disabled: typeof binding !== 'string' && binding.enabled === false,
          };
        }),
        healthAgg,
        healthBreakdown: getRouteHealthBreakdown(target.kind, healthAgg),
        healthBand: getRouteHealthBand(target.kind, healthAgg),
        serviceTargets: items.filter((item): item is ServiceReferencePreviewItem => item.kind === 'service'),
        endpointTargets: items.filter((item): item is ServiceEndpointPreviewGroup => item.kind === 'endpoint'),
        sharedPeers: getSharedRoutePeers(route, serviceShareMap),
        activity: collectRouteRuntimeActivity([route], services, $runtimeUpstreams),
        response: {
          status: route.direct_response?.enabled ? route.direct_response.status : undefined,
          redirect: route.redirect?.enabled
            ? { status: route.redirect.status ?? 302, target: redirectTargetLabel(route.redirect.url) }
            : undefined,
          ruleCount: route.response_rules?.filter((rule) => rule.enabled).length ?? 0,
        },
        pathRewrites: Object.entries(route.path_rewrite ?? {}),
      };
    })
  );

  const kindCounts = $derived.by(() => {
    const counts: Record<RouteTargetSummaryKind, number> = {
      service: 0,
      mixed: 0,
      custom_endpoints: 0,
      direct_response: 0,
      missing_service: 0,
      empty: 0,
    };
    for (const row of routeRows) counts[row.target.kind]++;
    return counts;
  });

  const bandCounts = $derived(
    summarizeRouteHealthBands(routeRows.map((row) => ({ targetKind: row.target.kind, health: row.healthAgg })))
  );

  const upstreamFleet = $derived(summarizeUpstreamFleet(routes, services, $runtimeUpstreams));
  const runtimeActivity = $derived(collectRouteRuntimeActivity(routes, services, $runtimeUpstreams));

  const filteredRoutes = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return routeRows.filter(({ route, target, badges, pluginBindings, healthBand }) => {
      const matchesSearch =
        !q ||
        route.path.toLowerCase().includes(q) ||
        (target.serviceName?.toLowerCase().includes(q) ?? false) ||
        pluginBindings.some(
          (binding) =>
            binding.name.toLowerCase().includes(q) ||
            binding.label.toLowerCase().includes(q)
        ) ||
        resolveRouteEndpoints(route, services).some((upstream) =>
          endpointSearchValues(upstream, providerIndex).some((value) => value.toLowerCase().includes(q))
        );
      return (
        matchesSearch &&
        (filterBand === 'all' || healthBand === filterBand) &&
        (filterTargetType === 'all' || target.kind === filterTargetType) &&
        (filterFeature === 'all' || badges.some((badge) => badge.section === filterFeature))
      );
    });
  });

  const displayRoutes = $derived.by(() => {
    if (sortMode === 'match') return filteredRoutes;
    return [...filteredRoutes].sort((a, b) => {
      if (sortMode === 'health') {
        const aRank = a.target.kind === 'missing_service' ? -1 : healthPriorityOrder.indexOf(a.healthAgg.state);
        const bRank = b.target.kind === 'missing_service' ? -1 : healthPriorityOrder.indexOf(b.healthAgg.state);
        return aRank - bRank || a.matchOrder - b.matchOrder;
      }
      if (sortMode === 'activity') {
        const aActive = a.activity.status === 'complete' ? (a.activity.activeRequests ?? 0) : -1;
        const bActive = b.activity.status === 'complete' ? (b.activity.activeRequests ?? 0) : -1;
        return bActive - aActive || a.matchOrder - b.matchOrder;
      }
      return pathCollator.compare(a.route.path, b.route.path);
    });
  });

  // Close the drawer if the inspected route was removed or all visible routes were cleared.
  $effect(() => {
    if (selectedRoutePath === null) return;
    const existsGlobally = routeRows.some((row) => row.route.path === selectedRoutePath);
    if (!existsGlobally || displayRoutes.length === 0) {
      selectedRoutePath = null;
      if (showDrawer) showDrawer = false;
    }
  });

  const selectedIndex = $derived(
    selectedRoutePath === null ? -1 : displayRoutes.findIndex((item) => item.route.path === selectedRoutePath)
  );
  const selectedRow = $derived(
    selectedRoutePath === null
      ? null
      : (routeRows.find((item) => item.route.path === selectedRoutePath) ?? null)
  );

  const topologyRoutes = $derived(displayRoutes.map((item) => item.route));

  const anyFiltersActive = $derived(
    Boolean(searchQuery) ||
      filterBand !== 'all' ||
      filterTargetType !== 'all' ||
      filterFeature !== 'all' ||
      sortMode !== 'match'
  );

  function clearFilters() {
    searchQuery = '';
    filterBand = 'all';
    filterTargetType = 'all';
    filterFeature = 'all';
    sortMode = 'match';
  }

  function toggleAttentionBand() {
    filterBand = filterBand === 'attention' ? 'all' : 'attention';
  }

  // ------------------------------------------------------------------
  // Filter & SegmentedControl options ($isLoading guarded)
  // ------------------------------------------------------------------
  const bandSegmentOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: $_('routes.bands.all'), count: bandCounts.total },
          { value: 'attention', label: $_('routes.bands.attention'), count: bandCounts.attention },
          { value: 'healthy', label: $_('routes.bands.healthy'), count: bandCounts.healthy },
          { value: 'standby', label: $_('routes.bands.standby'), count: bandCounts.standby },
        ]
  );

  const bandSelectOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: `${$_('routes.bands.all')} (${bandCounts.total})` },
          { value: 'attention', label: `${$_('routes.bands.attention')} (${bandCounts.attention})` },
          { value: 'healthy', label: `${$_('routes.bands.healthy')} (${bandCounts.healthy})` },
          { value: 'standby', label: `${$_('routes.bands.standby')} (${bandCounts.standby})` },
        ]
  );

  const viewOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'list', label: $_('routes.views.console') },
          { value: 'topology', label: $_('routes.views.topology') },
        ]
  );

  const targetKindLabels = {
    service: 'routes.filters.targetType.service',
    mixed: 'routes.filters.targetType.mixed',
    custom_endpoints: 'routes.filters.targetType.custom',
    direct_response: 'routes.filters.targetType.direct',
    missing_service: 'routes.filters.targetType.missing',
    empty: 'routes.filters.targetType.empty',
  } satisfies Record<RouteTargetSummaryKind, string>;

  const targetFilterOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: $_('routes.filters.targetType.all') },
          ...targetKinds.map((value) => ({ value, label: $_(targetKindLabels[value]) })),
        ]
  );

  const featureFilterOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'all', label: $_('routes.filters.feature.all') },
          { value: 'websocket', label: $_('routeFeatures.websocket') },
          { value: 'cors', label: $_('routeFeatures.cors') },
          { value: 'rateLimit', label: $_('routeFeatures.rateLimit') },
          { value: 'retry', label: $_('routeFeatures.retry') },
          { value: 'directResponse', label: $_('routeFeatures.directResponse') },
          { value: 'plugins', label: $_('routeFeatures.plugins') },
          { value: 'modification', label: $_('routeFeatures.modification') },
        ]
  );

  const sortOptions = $derived(
    $isLoading
      ? []
      : [
          { value: 'match', label: $_('routes.console.sortMatchOrder') },
          { value: 'health', label: $_('routes.console.sortHealth') },
          { value: 'activity', label: $_('routes.console.sortActivity') },
          { value: 'route', label: $_('routes.console.sortPath') },
        ]
  );

  function getEditorSectionForFeature(section: string): string {
    if (section === 'websocket') return 'forward';
    if (section === 'retry' || section === 'modification') return 'processing';
    if (section === 'rateLimit' || section === 'cors') return 'policy';
    if (section === 'directResponse') return 'response';
    if (section === 'plugins') return 'plugins';
    return 'match';
  }

  function gotoFeature(routePath: string, section: string) {
    handleEdit(routePath, getEditorSectionForFeature(section));
  }

  function serviceShareCountForRow(row: RouteConsoleRow): number {
    const first = row.serviceTargets[0];
    if (!first) return 0;
    return serviceShareMap.get(first.serviceId)?.length ?? 0;
  }

  onMount(() => {
    loadRoutes();
    if ($pluginList.length === 0) {
      void refreshPlugins(true);
    }
    const lifetime = new AbortController();

    // Provider labels are a display concern; a failing provider never blocks the route list.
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

    const refreshInterval = setInterval(() => loadRoutes(true), 5000);
    return () => {
      lifetime.abort();
      clearInterval(refreshInterval);
    };
  });
</script>

{#snippet routeSearch(id: string)}
  <div class="relative min-w-0 flex-1">
    <svg class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
    </svg>
    <Input
      {id}
      type="search"
      size="sm"
      placeholder={$isLoading ? '' : $_('routes.searchPlaceholder')}
      aria-label={$isLoading ? '' : $_('routes.searchPlaceholder')}
      class="pl-8"
      bind:value={searchQuery}
    />
  </div>
{/snippet}

<div class="nx-page space-y-4 py-5" data-testid="page-routes">
  <!-- ===== 1. Page header nameplate ================================ -->
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// {$isLoading ? '' : $_('routes.subtitle')}</span>
        <h1 class="nx-display text-xl tracking-[0.02em] text-zinc-50">
          {$isLoading ? '' : $_('routes.title')}
        </h1>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <Button variant="ghost" onclick={handleExportAll}>
        <Download class="h-3.5 w-3.5" aria-hidden="true" />
        {$isLoading ? '' : $_('routes.export')}
      </Button>
      <Button variant="ghost" onclick={handleImportRoutes} disabled={importing} aria-busy={importing}>
        {#if importing}
          <LoadingIndicator label="" size="xs" centered={false} />
        {:else}
          <Upload class="h-3.5 w-3.5" aria-hidden="true" />
        {/if}
        {$isLoading ? '' : $_('routes.import')}
      </Button>
      <Button onclick={handleCreate} data-testid="route-new-button">
        <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
        </svg>
        {$isLoading ? '' : $_('routes.newRoute')}
      </Button>
    </div>
  </div>

  {#if loading}
    <PanelCard title={$isLoading ? '' : $_('routes.listTitle')}>
      <LoadingIndicator label={$isLoading ? '' : $_('common.loading')} />
    </PanelCard>
  {:else if error}
    <PanelCard title={$isLoading ? '' : $_('common.error')} stripe="red">
      <p class="text-sm text-red-300">{error}</p>
    </PanelCard>
  {:else if routes.length === 0}
    <PanelCard title={$isLoading ? '' : $_('routes.noRoutes')} stripe="zinc">
      <div class="space-y-4 py-10 text-center">
        <p class="mx-auto max-w-md text-sm text-zinc-400">{$isLoading ? '' : $_('routes.noRoutesMessage')}</p>
        <Button onclick={handleCreate} data-testid="route-new-button">
          <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
          </svg>
          {$isLoading ? '' : $_('routes.createFirstRoute')}
        </Button>
      </div>
    </PanelCard>
  {:else}
    <!-- ===== 2. 4-bay orthogonal Orbitron telemetry bridge (CornerBrackets #1) ===== -->
    <RouteTelemetryBridge
      totalRoutes={routes.length}
      visibleRoutes={displayRoutes.length}
      filtered={anyFiltersActive}
      {kindCounts}
      fleet={upstreamFleet}
      activity={runtimeActivity}
      bands={bandCounts}
      attentionActive={filterBand === 'attention'}
      onToggleAttention={toggleAttentionBand}
    />

    <!-- ===== 3. Unified Dispatch Console Chassis (CornerBrackets #2, NO overflow-hidden) ===== -->
    <section
      class="nx-bracketed relative border border-carbon-600 bg-carbon-800"
      aria-label={$isLoading ? '' : $_(viewMode === 'topology' ? 'routes.views.topologyTitle' : 'routes.listTitle')}
      data-testid="route-console-chassis"
    >
      <CornerBrackets />

      <!-- Full-width control deck (remains stationary across Console <-> Topology) -->
      <div
        class="border-b border-carbon-600 bg-carbon-900/75 px-3.5 py-2.5 sm:px-4"
        role="group"
        aria-label={$isLoading ? '' : $_('routes.filters.label')}
        data-testid="route-control-deck"
      >
        <!-- >= sm (640px+): Band SegmentedControl + View Switch | Search + 3 BSelects + Reset -->
        <div class="hidden space-y-2 sm:block">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              size="sm"
              options={bandSegmentOptions}
              value={filterBand}
              ariaLabel={$isLoading ? '' : $_('routes.bands.label')}
              onchange={(next) => {
                if (next === 'all' || next === 'attention' || next === 'healthy' || next === 'standby') {
                  filterBand = next;
                }
              }}
            />
            <SegmentedControl
              size="sm"
              options={viewOptions}
              value={viewMode}
              ariaLabel={$isLoading ? '' : $_('routes.views.label')}
              onchange={(next) => {
                if (next === 'list' || next === 'topology') viewMode = next;
              }}
            />
          </div>

          <div class="flex flex-wrap items-center gap-2">
            {@render routeSearch('routes-search')}
            <BSelect
              options={targetFilterOptions}
              bind:value={filterTargetType}
              placeholder={$isLoading ? '' : $_('routes.filters.targetType.all')}
              ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.target')}
              autoWidth
              size="small"
              class="min-w-0 {filterTargetType !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
            />
            <BSelect
              options={featureFilterOptions}
              bind:value={filterFeature}
              placeholder={$isLoading ? '' : $_('routes.filters.feature.all')}
              ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.features')}
              autoWidth
              size="small"
              class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
            />
            <BSelect
              options={sortOptions}
              bind:value={sortMode}
              placeholder={$isLoading ? '' : $_('routes.console.sortMatchOrder')}
              ariaLabel={$isLoading ? '' : $_('routes.sort.label')}
              autoWidth
              size="small"
              class="min-w-0 {sortMode !== 'match' ? 'ring-1 ring-nexus-500' : ''}"
            />
            {#if anyFiltersActive}
              <Button variant="ghost" size="sm" onclick={clearFilters} class="shrink-0">
                {$isLoading ? '' : $_('common.reset')}
              </Button>
            {/if}
          </div>
        </div>

        <!-- < sm (390px safe): Row 1 Search + 2-option View Switch | Row 2 2x2 equal-width BSelects -->
        <div class="space-y-2 sm:hidden">
          <div class="flex items-center gap-2">
            {@render routeSearch('routes-mobile-search')}
            <SegmentedControl
              size="sm"
              options={viewOptions}
              value={viewMode}
              ariaLabel={$isLoading ? '' : $_('routes.views.label')}
              class="shrink-0"
              onchange={(next) => {
                if (next === 'list' || next === 'topology') viewMode = next;
              }}
            />
          </div>

          <div class="grid grid-cols-2 gap-2">
            <BSelect
              options={bandSelectOptions}
              bind:value={filterBand}
              placeholder={$isLoading ? '' : $_('routes.bands.label')}
              ariaLabel={$isLoading ? '' : $_('routes.bands.label')}
              autoWidth={false}
              size="small"
              class="min-w-0 {filterBand !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
            />
            <BSelect
              options={targetFilterOptions}
              bind:value={filterTargetType}
              placeholder={$isLoading ? '' : $_('routes.filters.targetType.all')}
              ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.target')}
              autoWidth={false}
              size="small"
              class="min-w-0 {filterTargetType !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
            />
            <BSelect
              options={featureFilterOptions}
              bind:value={filterFeature}
              placeholder={$isLoading ? '' : $_('routes.filters.feature.all')}
              ariaLabel={$isLoading ? '' : $_('routes.tableHeaders.features')}
              autoWidth={false}
              size="small"
              class="min-w-0 {filterFeature !== 'all' ? 'ring-1 ring-nexus-500' : ''}"
            />
            <BSelect
              options={sortOptions}
              bind:value={sortMode}
              placeholder={$isLoading ? '' : $_('routes.console.sortMatchOrder')}
              ariaLabel={$isLoading ? '' : $_('routes.sort.label')}
              autoWidth={false}
              size="small"
              class="min-w-0 {sortMode !== 'match' ? 'ring-1 ring-nexus-500' : ''}"
            />
          </div>

          {#if anyFiltersActive}
            <div class="flex justify-end">
              <Button variant="ghost" size="sm" onclick={clearFilters}>
                {$isLoading ? '' : $_('common.reset')}
              </Button>
            </div>
          {/if}
        </div>
      </div>

      <!-- Workspace body -->
      {#if displayRoutes.length === 0}
        <div class="space-y-2 px-4 py-10 text-center" data-testid="routes-empty-filtered">
          <h2 class="text-base font-semibold text-zinc-100">{$isLoading ? '' : $_('routes.noMatchingRoutes')}</h2>
          <p class="text-sm text-zinc-400">{$isLoading ? '' : $_('routes.noMatchingMessage')}</p>
          <Button variant="ghost" size="sm" onclick={clearFilters}>
            {$isLoading ? '' : $_('routes.resetFilters')}
          </Button>
        </div>
      {:else if viewMode === 'topology'}
        <div class="p-4" data-testid="routes-topology-panel">
          <RouteTopologyGraph
            routes={topologyRoutes}
            allRoutes={routes}
            {services}
            {pluginSchemas}
            runtime={$runtimeUpstreams}
            routeUpstreams={topologyStats}
            topologyEdges={topologyEdgeStats}
            range="1h"
            statsLoading={!topologyStats && !topologyStatsUnavailable}
            statsUnavailable={topologyStatsUnavailable}
            autoHeight
            selectedNodeId={topologySelection?.nodeId ?? null}
            onSelectNode={(sel) => { topologySelection = sel; }}
          />
        </div>
      {:else}
        <!-- Full-width Industrial Channel Rack (100% chassis width across all viewports) -->
        <div
          bind:this={rackContainer}
          class="min-w-0"
          data-testid="route-channel-rack"
        >
          <!-- Desktop column header aligned with 6-zone RouteRackItem grid -->
          <div class="hidden items-center gap-x-4 border-b border-carbon-600 bg-carbon-900/50 px-4 py-2 lg:grid lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1.45fr)_minmax(0,1.15fr)_minmax(8.25rem,0.78fr)_4.75rem_4.75rem]">
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.route')}</span>
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.target')}</span>
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.features')}</span>
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.health')}</span>
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400 text-center">{$isLoading ? '' : $_('routes.tableHeaders.activity')}</span>
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400 text-right">{$isLoading ? '' : $_('routes.tableHeaders.actions')}</span>
          </div>

          <!-- Compact header for < lg viewports -->
          <div class="flex items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900/50 px-3.5 py-2 lg:hidden">
            <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.console.rackTitle')}</span>
          </div>

          <div class="divide-y divide-carbon-600/70">
            {#each displayRoutes as row (row.route._uid ?? row.route.path)}
              <RouteRackItem
                {row}
                selected={showDrawer && selectedRow?.route.path === row.route.path}
                serviceShareCount={serviceShareCountForRow(row)}
                duplicating={duplicatingPaths.has(row.route.path)}
                deleting={deletingPaths.has(row.route.path)}
                canDuplicate={loadedRevision !== null}
                onSelect={selectChannel}
                onEdit={handleEdit}
                onGotoFeature={gotoFeature}
                onOpenFullTable={openFullTable}
                onDuplicate={(route) => void handleDuplicate(route)}
                onDelete={handleDelete}
              />
            {/each}
          </div>
        </div>
      {/if}
    </section>
  {/if}

  <RouteInspectorDrawer
    bind:open={showDrawer}
    mode={drawerMode}
    row={selectedRow}
    {services}
    runtime={$runtimeUpstreams}
    {providerIndex}
    index={selectedIndex}
    total={displayRoutes.length}
    trigger={inspectorTrigger}
    duplicating={selectedRow ? duplicatingPaths.has(selectedRow.route.path) : false}
    deleting={selectedRow ? deletingPaths.has(selectedRow.route.path) : false}
    canDuplicate={loadedRevision !== null}
    onStep={stepSelection}
    onSelectPeer={selectPeer}
    onOpenFullTable={(route) => openFullTable(route, inspectorTrigger)}
    onEdit={handleEdit}
    onGotoFeature={gotoFeature}
    onDuplicate={(route) => void handleDuplicate(route)}
    onDelete={handleDelete}
  />

  <RouteTopologyDetailDrawer bind:selection={topologySelection} />

  <!-- ===== Delete confirm dialog ================================= -->
  <ConfirmDialog
    bind:open={showDeleteDialog}
    title={$isLoading ? '' : $_('routes.confirmDelete')}
    message={routeToDelete && !$isLoading ? $_('routes.confirmDeleteMessage', { values: { path: routeToDelete.path } }) : ''}
    confirmText={$isLoading ? '' : $_('common.delete')}
    cancelText={$isLoading ? '' : $_('common.cancel')}
    confirmVariant="destructive"
    on:confirm={confirmDelete}
    on:cancel={cancelDelete}
  />
</div>
