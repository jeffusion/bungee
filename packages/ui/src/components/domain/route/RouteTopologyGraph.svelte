<script lang="ts">
  import { untrack } from 'svelte';
  import { _, isLoading } from '$i18n';
  import { Button } from '$components/ui/button';
  import { LoadingIndicator } from '$components/industrial';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Layers from 'lucide-svelte/icons/layers';
  import Globe from 'lucide-svelte/icons/globe';
  import type { PluginSchema } from '$api/plugins';
  import type { Route, Service } from '$api/routes';
  import { runtimeStatus, type RuntimeUpstreamsResponse } from '$api/runtime';
  import type { RouteUpstreamAttemptsSnapshot, TimeRange, TopologyEdgeStatsSnapshot } from '$types';
  import type { TopologyNode, TopologyNodeSelection } from './RouteTopologyDetailDrawer.svelte';
  import RouteTopologyCompact, { compactLayout } from './RouteTopologyCompact.svelte';
  import RouteTopologyClients from './RouteTopologyClients.svelte';
  import {
    buildRouteTopology,
    createTopologyFlowDisplay,
    filterActiveTopology,
    getRelatedTopologyElements,
    layoutSchematicTopology,
    orderTopologyColumns,
    projectTopologyTargets,
    recentTopologyClients,
    topologyTargetLabel,
    type TopologyClient,
    type TopologyEdge,
    type TopologyEndpoint,
    type TopologyRoute,
    type TopologyService,
  } from '$utils/route-topology';

  let {
    routes,
    services,
    allRoutes,
    pluginSchemas = null,
    runtime,
    routeUpstreams = null,
    topologyEdges = null,
    range = '1h',
    statsLoading = false,
    statsUnavailable = false,
    configLoading = false,
    configUnavailable = false,
    autoHeight = false,
    defaultActiveOnly = false,
    selectedNodeId = null,
    onSelectNode,
  }: {
    routes: readonly Route[];
    services: readonly Service[];
    allRoutes?: readonly Route[];
    pluginSchemas?: Readonly<Record<string, PluginSchema>> | null;
    runtime: RuntimeUpstreamsResponse | null;
    routeUpstreams?: RouteUpstreamAttemptsSnapshot | null;
    topologyEdges?: TopologyEdgeStatsSnapshot | null;
    range?: TimeRange;
    statsLoading?: boolean;
    statsUnavailable?: boolean;
    configLoading?: boolean;
    configUnavailable?: boolean;
    autoHeight?: boolean;
    defaultActiveOnly?: boolean;
    selectedNodeId?: string | null;
    onSelectNode?: (selection: TopologyNodeSelection | null) => void;
  } = $props();

  type Node = TopologyNode;
  const healthDots = { healthy: 'ok', degraded: 'warn', mixed: 'warn', unhealthy: 'danger', unknown: 'idle', neutral: 'idle', empty: 'idle' } as const;
  const statusStripeBg = { ok: 'bg-emerald-500/80', warn: 'bg-amber-400', danger: 'bg-red-500', accent: 'bg-nexus-500', idle: 'bg-zinc-600' } as const;
  const legend = [['bg-emerald-500/80', 'healthy'], ['bg-amber-400', 'degraded'], ['bg-red-500', 'unhealthy'], ['bg-nexus-500', 'directResponse']] as const;
  const routeLimit = 12;
  const MIN_ZOOM = 0.35;
  const MAX_ZOOM = 2.5;

  let width = $state(0);
  let panelHeight = $state(0);
  let summaryOpen = $state(false);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let issuesOnly = $state(false);
  let activeOnly = $state(untrack(() => defaultActiveOnly));
  let expanded = $state(false);
  let localSelectedId = $state<string | null>(null);
  let hovered = $state<string | null>(null);
  let hoveredEdgeId = $state<string | null>(null);
  let hoverEnterTimer: ReturnType<typeof setTimeout> | null = null;
  let hoverLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  let viewportEl: HTMLDivElement | undefined = $state();

  function cancelHoverTimers() {
    if (hoverEnterTimer) { clearTimeout(hoverEnterTimer); hoverEnterTimer = null; }
    if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
  }

  function clearHoverImmediate() {
    cancelHoverTimers();
    hovered = null;
    hoveredEdgeId = null;
  }

  function scheduleHoverNode(id: string) {
    if (isPanning) return;
    if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
    if (hoverEnterTimer) { clearTimeout(hoverEnterTimer); hoverEnterTimer = null; }
    if (hovered === id && hoveredEdgeId === null) return;
    // Fast switch when already focused; deliberate 90ms intent delay from idle to prevent flicker while crossing nodes.
    const delay = hovered !== null || hoveredEdgeId !== null || selectedNode ? 30 : 90;
    hoverEnterTimer = setTimeout(() => {
      hoverEnterTimer = null;
      if (isPanning) return;
      hoveredEdgeId = null;
      hovered = id;
    }, delay);
  }

  function scheduleHoverEdge(id: string) {
    if (isPanning) return;
    if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
    if (hoverEnterTimer) { clearTimeout(hoverEnterTimer); hoverEnterTimer = null; }
    if (hoveredEdgeId === id && hovered === null) return;
    const delay = hovered !== null || hoveredEdgeId !== null || selectedNode ? 30 : 90;
    hoverEnterTimer = setTimeout(() => {
      hoverEnterTimer = null;
      if (isPanning) return;
      hovered = null;
      hoveredEdgeId = id;
    }, delay);
  }

  function scheduleHoverLeave() {
    if (hoverEnterTimer) { clearTimeout(hoverEnterTimer); hoverEnterTimer = null; }
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    // 140ms grace window so moving between a node and its adjacent edge transitions seamlessly without flashing back.
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = null;
      hovered = null;
      hoveredEdgeId = null;
    }, 140);
  }

  $effect(() => () => cancelHoverTimers());

  // Crisp 2D viewport pan & zoom (unified gesture state machine: mouse drag, Ctrl/⌘+wheel, trackpad & touch pinch)
  let view = $state({ x: 0, y: 0, k: 1 });
  let viewFrame: number | null = null;
  let zoomTarget: number | null = null;
  let isPanning = $state(false);
  let userAdjustedView = $state(false);
  let suppressNextClick = false;
  let lastAutoFitSig = '';

  const narrow = $derived(width > 0 && width < 640);
  const collapseSummary = $derived(!autoHeight && showGraph && panelHeight < (narrow ? 420 : 260));
  const flowDisplay = createTopologyFlowDisplay();
  const displayRuntime = $derived(flowDisplay(runtime));
  const receivedAt = $derived(displayRuntime?.receivedAt ?? performance.now());
  let clock = $state(performance.now());
  const model = $derived(buildRouteTopology({
    routes,
    services,
    allRoutes,
    pluginSchemas,
    runtime: displayRuntime,
    elapsedMs: Math.max(clock, performance.now()) - receivedAt,
    routeUpstreams,
    topologyEdges,
  }));
  const summary = $derived(model.summary);
  $effect(() => {
    if (!Number.isFinite(model.nextExpiryMs)) return;
    const wait = receivedAt + model.nextExpiryMs - performance.now();
    const timer = setTimeout(() => { clock = performance.now(); }, Math.max(1, Math.ceil(wait)));
    return () => clearTimeout(timer);
  });
  const primaryRoutes = $derived(model.routes.filter(route => !route.isDispatchContext));
  const hasIssues = $derived(primaryRoutes.some(route => route.hasIssue));
  function indexEdges(edges: readonly TopologyEdge[]) {
    const result = new Map<string, TopologyEdge[]>();
    for (const edge of edges) {
      const items = result.get(edge.fromId) ?? [];
      items.push(edge); result.set(edge.fromId, items);
    }
    return result;
  }
  const edgesBySource = $derived(indexEdges(model.edges));
  const activeSlice = $derived(filterActiveTopology(model));
  const activeFilterApplied = $derived(activeOnly && !issuesOnly);
  const statsRetained = $derived(Boolean(routeUpstreams ?? topologyEdges));
  const loading = $derived(configLoading || statsLoading);
  const canvasSize = $derived(autoHeight ? 'h-[min(70dvh,600px)] min-h-[420px]' : 'min-h-0 flex-1');
  // Active-only filter must run before the routeLimit slice so a route whose traffic first
  // appears beyond the 12th sorted slot is never misreported as "no active paths".
  const eligibleRoutes = $derived((activeFilterApplied
      ? primaryRoutes.filter(route => activeSlice.nodeIds.has(route.id))
      : issuesOnly && hasIssues ? primaryRoutes.filter(route => route.hasIssue)
      : primaryRoutes)
    .toSorted((a, b) => Number(b.hasIssue) - Number(a.hasIssue)
      || (b.directIngressActive + b.internalDispatchActive) - (a.directIngressActive + a.internalDispatchActive)
      || (b.directIngressRequests + b.internalDispatchRequests + (b.recordedSummary?.totalAttempts ?? 0))
        - (a.directIngressRequests + a.internalDispatchRequests + (a.recordedSummary?.totalAttempts ?? 0))));
  const selectedPrimaryRoutes = $derived(expanded ? eligibleRoutes : eligibleRoutes.slice(0, routeLimit));

  const visible = $derived.by(() => {
    const base = collect(selectedPrimaryRoutes.map(route => route.id));
    const filteredNodeIds = activeFilterApplied
      ? new Set([...base.nodeIds].filter(id => activeSlice.nodeIds.has(id)))
      : base.nodeIds;
    const filteredBaseEdges = activeFilterApplied
      ? base.edges.filter(edge => activeSlice.edgeIds.has(edge.id) && filteredNodeIds.has(edge.fromId) && filteredNodeIds.has(edge.toId))
      : base.edges;

    const clientEdges = model.edges.filter(edge => edge.kind === 'client_route' && edge.recent && filteredNodeIds.has(edge.toId));
    const clientIds = new Set(clientEdges.map(edge => edge.fromId));
    return {
      nodeIds: filteredNodeIds,
      clients: model.clients.filter(client => clientIds.has(client.id)),
      edges: [...clientEdges, ...filteredBaseEdges],
    };
  });

  const projected = $derived(projectTopologyTargets(model, visible.edges));
  const recentNodes = $derived(new Set(projected.edges.filter(edge => edge.recent).flatMap(edge => [edge.fromId, edge.toId])));
  const ordered = $derived(orderTopologyColumns(
    projected.routes.filter(route => visible.nodeIds.has(route.id)),
    projected.services.filter(service => visible.nodeIds.has(service.id)),
    projected.endpoints,
    projected.edges,
  ));
  const visibleClients = $derived(visible.clients);
  const visibleRoutes = $derived(ordered.routes);
  const showGraph = $derived(!loading && !configUnavailable && visibleRoutes.length > 0);
  const visibleServices = $derived(ordered.services);
  const visibleEndpoints = $derived(ordered.endpoints);
  const compact = $derived(narrow && showGraph ? compactLayout(visibleRoutes, visibleServices, visibleEndpoints, projected.edges) : null);
  const world = $derived(compact ?? schematic);
  const minZoom = $derived(compact && viewportWidth > 8 && viewportHeight > 50
    ? Math.min(MIN_ZOOM, (viewportWidth - 8) / compact.width, (viewportHeight - 50) / compact.height)
    : MIN_ZOOM);
  const clients = $derived(showGraph ? recentTopologyClients(model, new Set(visibleRoutes.map(route => route.id))) : []);
  let scope = $state<string | null>(null);
  let selectedIp = $state<string | null>(null);

  $effect(() => {
    if (selectedIp && !clients.some(client => client.ip === selectedIp)) selectedIp = null;
    if (!showGraph || (scope && scope !== '*' && (!compact || !visibleRoutes.some(route => route.id === scope)))) scope = null;
  });
  const instanceCount = $derived(visibleEndpoints.reduce((sum, ep) => sum + ep.instances.length, 0));
  const nodeById = $derived(new Map<string, Node>([...visibleClients, ...visibleRoutes, ...visibleServices, ...visibleEndpoints].map(node => [node.id, node])));

  const displayDispatchCount = $derived(activeFilterApplied
    ? projected.edges.filter(edge => Boolean(edge.dispatch)).length
    : summary.pluginDispatchCount);
  const displaySharedCount = $derived(activeFilterApplied
    ? visibleServices.filter(service => service.kind === 'service' && service.consumerCount > 1).length
    : summary.sharedServiceCount);

  const schematic = $derived(layoutSchematicTopology(
    visibleClients,
    visibleRoutes,
    visibleServices,
    visibleEndpoints,
    projected.edges,
    selectedIp,
  ));

  const effectiveSelectedId = $derived(onSelectNode ? selectedNodeId : localSelectedId);
  const selectedNode = $derived(effectiveSelectedId ? nodeById.get(effectiveSelectedId) : undefined);
  const pinnedClient = $derived(!compact && selectedIp ? visibleClients.find(client => client.label === selectedIp) : undefined);
  const focusId = $derived(pinnedClient?.id ?? selectedNode?.id ?? (hovered && nodeById.has(hovered) ? hovered : null));
  const focusRelated = $derived.by(() => {
    const focus = focusId && nodeById.get(focusId);
    if (!focus || !isClientNode(focus)) return getRelatedTopologyElements(projected, focusId);
    const direct = projected.edges.filter(edge => edge.kind === 'client_route' && edge.recent && edge.fromId === focus.id);
    return { nodeIds: new Set([focus.id, ...direct.map(edge => edge.toId)]), edgeIds: new Set(direct.map(edge => edge.id)) };
  });
  const hoveredEdge = $derived(!pinnedClient && hoveredEdgeId ? projected.edges.find(edge => edge.id === hoveredEdgeId) : undefined);

  const nodeStats = $derived.by(() => {
    const map = new Map<string, { total: number; duration: number; avgMs: number }>();
    function add(id: string, edge: TopologyEdge) {
      const cur = map.get(id) ?? { total: 0, duration: 0, avgMs: 0 };
      if (edge.stats && edge.stats.totalCount > 0) {
        cur.total += edge.stats.totalCount;
        cur.duration += edge.stats.avgDurationMs * edge.stats.totalCount;
      }
      map.set(id, cur);
    }
    // Routes measure outbound traffic; services and targets measure inbound traffic.
    for (const edge of projected.edges) {
      if (edge.kind.startsWith('route_')) add(edge.fromId, edge);
      if (edge.kind.endsWith('_service') || edge.kind.endsWith('_endpoint')) add(edge.toId, edge);
    }
    for (const row of map.values()) if (row.total) row.avgMs = Math.round(row.duration / row.total);
    return map;
  });

  function isClientNode(node: Node): node is TopologyClient { return 'ipCount' in node; }
  function isRouteNode(node: Node): node is TopologyRoute { return 'path' in node; }
  function isServiceNode(node: Node): node is TopologyService { return 'name' in node; }
  function isEndpointNode(node: Node): node is TopologyEndpoint { return 'target' in node; }

  function formatCompact(count: number): string {
    if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
    if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
    return String(count);
  }

  function labelOf(node: Node): string {
    if (isClientNode(node)) {
      if (node.kind === 'idle') return $_('routeTopology.clientIdle');
      if (node.kind === 'aggregate') return $_('routeTopology.clientOthers', { values: { count: node.ipCount } });
      return node.label;
    }
    if (isRouteNode(node)) return node.path;
    if (isServiceNode(node)) return node.name;
    return node.displayTarget;
  }

  function stateOf(node: Node) {
    if (isClientNode(node)) {
      if (recentNodes.has(node.id)) return { dot: 'accent' as const, key: 'routeTopology.liveFlow' };
      if (node.failedRequests > 0 && node.failedRequests === node.totalRequests) return { dot: 'danger' as const, key: 'routeTopology.unhealthy' };
      if (node.totalRequests > 0) return { dot: 'ok' as const, key: 'routeTopology.healthy' };
      return { dot: 'idle' as const, key: 'routeTopology.clientIdle' };
    }
    if (isEndpointNode(node) && node.instances.length === 1) return runtimeStatus[node.circuitState];
    if (isEndpointNode(node)) return { dot: healthDots[node.health], key: `routeTopology.${node.health}` };
    if (node.kind === 'missing_route') return { dot: 'danger' as const, key: 'routeTopology.dispatchMissingRoute' };
    if (node.kind === 'missing' || node.kind === 'missing_service') return { dot: 'danger' as const, key: 'routeTopology.missing' };
    if (node.kind === 'direct_response') return { dot: 'accent' as const, key: 'routeTopology.directResponse' };
    return { dot: healthDots[node.health], key: `routeTopology.${node.health}` };
  }

  function edgeOpacity(edge: TopologyEdge): number {
    if (hoveredEdge) return edge.id === hoveredEdge.id ? 1 : 0.16;
    if (!focusId) return 1;
    return focusRelated.edgeIds.has(edge.id) ? 1 : selectedNode ? 0.15 : 0.22;
  }

  function nodeDimmed(nodeId: string): boolean {
    if (hoveredEdge) return hoveredEdge.fromId !== nodeId && hoveredEdge.toId !== nodeId;
    if (!focusId) return false;
    return !focusRelated.nodeIds.has(nodeId);
  }

  function collect(ids: string[]) {
    const nodeIds = new Set(ids);
    const edges: TopologyEdge[] = [];
    for (const id of nodeIds) for (const edge of edgesBySource.get(id) ?? []) {
      edges.push(edge); nodeIds.add(edge.toId);
    }
    return { nodeIds, edges };
  }

  function measureWidth(element: HTMLElement) {
    const observer = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width;
      panelHeight = entry.contentRect.height;
    });
    observer.observe(element);
    return { destroy: () => observer.disconnect() };
  }

  function measureViewport(element: HTMLElement) {
    const observer = new ResizeObserver(([entry]) => {
      viewportWidth = entry.contentRect.width;
      viewportHeight = entry.contentRect.height;
    });
    observer.observe(element);
    return { destroy: () => observer.disconnect() };
  }

  let isZoomGesturing = $state(false);
  let zoomSettleTimer: ReturnType<typeof setTimeout> | null = null;

  function stopViewMotion() {
    if (viewFrame !== null) cancelAnimationFrame(viewFrame);
    viewFrame = null;
    zoomTarget = null;
    if (zoomSettleTimer !== null) clearTimeout(zoomSettleTimer);
    zoomSettleTimer = null;
    isZoomGesturing = false;
  }

  function markZoomGesturing() {
    stopViewMotion();
    isZoomGesturing = true;
    zoomSettleTimer = setTimeout(() => {
      zoomSettleTimer = null;
      isZoomGesturing = false;
    }, 120);
  }

  function moveView(target: typeof view, animate: boolean, buttonZoom = false) {
    stopViewMotion();
    if (!animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      view = target;
      return;
    }
    // Keep pan and scale on one timeline; CSS would interpolate from scale(1) when leaving native zoom.
    const start = untrack(() => view);
    const startedAt = performance.now();
    if (buttonZoom) zoomTarget = target.k;
    isZoomGesturing = true;
    function tick(now: number) {
      const t = Math.max(0, (now - startedAt) / 200);
      if (t >= 1) {
        view = target;
        viewFrame = null;
        zoomTarget = null;
        isZoomGesturing = false;
        return;
      }
      const progress = 1 - (1 - t) ** 3;
      view = {
        x: start.x + (target.x - start.x) * progress,
        y: start.y + (target.y - start.y) * progress,
        k: start.k + (target.k - start.k) * progress,
      };
      viewFrame = requestAnimationFrame(tick);
    }
    viewFrame = requestAnimationFrame(tick);
  }

  function fitView(animate = true, manual = false) {
    const vw = viewportWidth || viewportEl?.clientWidth || 1000;
    const vh = viewportHeight || viewportEl?.clientHeight || 460;
    const padX = narrow ? 4 : 10;
    const padY = 6;
    // Allow natural fit up to 1.15x on wide viewports when the graph is compact, and down to 0.52x so dense graphs stay completely visible without bottom clipping.
    const availableHeight = vh - (narrow ? 38 : 0);
    const fitK = Math.min((vw - padX * 2) / Math.max(1, world.width), (availableHeight - padY * 2) / Math.max(1, world.height));
    const k = narrow ? Math.max(manual ? minZoom : 0.8, Math.min(1, fitK)) : Math.max(0.52, Math.min(1.22, fitK));
    userAdjustedView = false;
    // A short card should open on a readable node. Explicit Fit still shows the whole graph.
    const first = compact?.nodes[0];
    if (!manual && collapseSummary && first && (first.y + 44) * k + padY > availableHeight) {
      moveView({ x: Math.round(vw / 2 - first.x * k), y: Math.round(availableHeight / 2 - (first.y + 10) * k), k }, animate);
      return;
    }
    const x = world.width * k < vw ? Math.round((vw - world.width * k) / 2) : padX;
    const y = world.height * k < availableHeight ? Math.round((availableHeight - world.height * k) / 2) : padY;
    moveView({ x, y, k }, animate);
  }

  function zoomTo(targetK: number, originX?: number, originY?: number, animate = false) {
    const vw = viewportWidth || viewportEl?.clientWidth || 1000;
    const vh = viewportHeight || viewportEl?.clientHeight || 460;
    const cx = originX ?? vw / 2;
    const cy = originY ?? vh / 2;
    const nextK = Math.min(MAX_ZOOM, Math.max(minZoom, targetK));
    const ratio = nextK / view.k;
    userAdjustedView = true;
    const target = { k: nextK, x: cx - (cx - view.x) * ratio, y: cy - (cy - view.y) * ratio };
    if (animate) moveView(target, true, true);
    else {
      markZoomGesturing();
      view = target;
    }
  }

  function zoomBy(factor: number, originX?: number, originY?: number, animate = true) {
    zoomTo((animate ? zoomTarget ?? view.k : view.k) * factor, originX, originY, animate);
  }

  /**
   * Unified single-source gesture controller on the canvas element.
   * Modes are strictly mutually exclusive:
   * - 'idle' -> 1 pointer down enters 'pan'
   * - 'pan' -> 2nd pointer down cancels pan and enters 'pinch'
   * - 'pinch' -> lifting 1 finger enters 'pinch-cooldown' (ignores stray movement until ALL fingers lift)
   * - any pointerup/pointercancel/blur cleans pointers deterministically so stale pointers can never leak.
   */
  function bindCanvasGestures(element: HTMLElement) {
    type Mode = 'idle' | 'pan' | 'pinch' | 'pinch-cooldown';
    let mode: Mode = 'idle';
    const pointers = new Map<number, { x: number; y: number; type: string }>();
    let panAnchor: { pointerId: number; startX: number; startY: number; origX: number; origY: number; startedOnCard: boolean; moved: boolean } | null = null;
    let pinchAnchor: { dist: number; midX: number; midY: number; origX: number; origY: number; origK: number } | null = null;

    const armSuppressClick = () => {
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 120);
    };

    const resetAll = () => {
      pointers.clear();
      panAnchor = null;
      pinchAnchor = null;
      mode = 'idle';
      isPanning = false;
    };

    const enterPinch = () => {
      const pts = [...pointers.values()];
      if (pts.length < 2) return;
      const rect = element.getBoundingClientRect();
      const [a, b] = pts;
      const dist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
      if (dist < 1) return;
      panAnchor = null;
      mode = 'pinch';
      isPanning = true;
      userAdjustedView = true;
      clearHoverImmediate();
      pinchAnchor = {
        dist,
        midX: (a!.x + b!.x) / 2 - rect.left,
        midY: (a!.y + b!.y) / 2 - rect.top,
        origX: view.x,
        origY: view.y,
        origK: view.k,
      };
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[data-topology-hud], a')) return;
      stopViewMotion();

      // Per W3C Pointer Events, isPrimary === true always starts a fresh primary interaction;
      // clear any orphaned pointers from OS-swallowed touch/mouse sequences so a later single-finger drag can never become a pinch.
      if (event.pointerType === 'mouse' || event.isPrimary) {
        resetAll();
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });

      if (pointers.size >= 2) {
        event.preventDefault();
        event.stopPropagation();
        enterPinch();
        return;
      }

      if (mode === 'pinch-cooldown') {
        // Only one finger left/re-entered while still cooling down; do not pan
        return;
      }

      const startedOnCard = Boolean(event.target.closest('[data-topology-card]'));
      if (!startedOnCard) event.preventDefault();
      event.stopPropagation();
      mode = 'pan';
      pinchAnchor = null;
      panAnchor = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origX: view.x,
        origY: view.y,
        startedOnCard,
        moved: false,
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      const tracked = pointers.get(event.pointerId);
      if (!tracked) return;
      tracked.x = event.clientX;
      tracked.y = event.clientY;

      if (mode === 'pinch') {
        if (pointers.size < 2 || !pinchAnchor) return;
        event.preventDefault();
        const rect = element.getBoundingClientRect();
        const [a, b] = [...pointers.values()];
        const nextDist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
        if (nextDist < 1) return;
        const nextMidX = (a!.x + b!.x) / 2 - rect.left;
        const nextMidY = (a!.y + b!.y) / 2 - rect.top;
        const nextK = Math.min(MAX_ZOOM, Math.max(minZoom, pinchAnchor.origK * (nextDist / pinchAnchor.dist)));
        const ratio = nextK / pinchAnchor.origK;
        markZoomGesturing();
        view = {
          k: nextK,
          x: nextMidX - (pinchAnchor.midX - pinchAnchor.origX) * ratio,
          y: nextMidY - (pinchAnchor.midY - pinchAnchor.origY) * ratio,
        };
        return;
      }

      if (mode === 'pinch-cooldown') {
        // Ignore residual single-finger movement after lifting one finger from a pinch
        event.preventDefault();
        return;
      }

      if (mode === 'pan' && panAnchor && event.pointerId === panAnchor.pointerId) {
        const dx = event.clientX - panAnchor.startX;
        const dy = event.clientY - panAnchor.startY;
        if (!panAnchor.moved) {
          if (Math.hypot(dx, dy) < 4) return;
          panAnchor.moved = true;
          isPanning = true;
          userAdjustedView = true;
          clearHoverImmediate();
        }
        event.preventDefault();
        view = { ...view, x: panAnchor.origX + dx, y: panAnchor.origY + dy };
      }
    };

    const onPointerEnd = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);

      if (mode === 'pinch') {
        pinchAnchor = null;
        armSuppressClick();
        if (pointers.size === 0) {
          resetAll();
        } else if (pointers.size === 1) {
          // Critical: DO NOT transition the remaining finger into a pan drag!
          mode = 'pinch-cooldown';
          isPanning = false;
        } else {
          enterPinch();
        }
        return;
      }

      if (mode === 'pinch-cooldown') {
        if (pointers.size === 0) {
          armSuppressClick();
          resetAll();
        }
        return;
      }

      if (mode === 'pan' && panAnchor && event.pointerId === panAnchor.pointerId) {
        const { moved, startedOnCard } = panAnchor;
        resetAll();
        if (moved) {
          armSuppressClick();
        } else if (event.type === 'pointerup' && !startedOnCard && effectiveSelectedId) {
          selectNode(null, null);
        }
        return;
      }

      if (pointers.size === 0) resetAll();
    };

    const onWheel = (event: WheelEvent) => {
      const isPinchOrModifier = event.ctrlKey || event.metaKey;
      if (!isPinchOrModifier && !autoHeight) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = element.getBoundingClientRect();
      const scaleUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1;
      const dy = Math.max(-120, Math.min(120, event.deltaY * scaleUnit));
      if (dy === 0) return;
      const sensitivity = isPinchOrModifier ? 0.0085 : 0.0022;
      const factor = Math.exp(-dy * sensitivity);
      zoomBy(factor, event.clientX - rect.left, event.clientY - rect.top, false);
    };

    // Safari macOS trackpad pinch-to-zoom sends non-standard GestureEvents
    type SafariGestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };
    let safariBaseK = 1;
    const onGestureStart = (raw: Event) => {
      const event = raw as SafariGestureEvent;
      event.preventDefault();
      resetAll();
      stopViewMotion();
      safariBaseK = view.k;
    };
    const onGestureChange = (raw: Event) => {
      const event = raw as SafariGestureEvent;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoomTo(safariBaseK * event.scale, event.clientX - rect.left, event.clientY - rect.top, false);
    };
    const onGestureEnd = (raw: Event) => { raw.preventDefault(); };

    const onVisibilityOrBlur = () => resetAll();

    element.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: false });
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    window.addEventListener('blur', onVisibilityOrBlur);
    document.addEventListener('visibilitychange', onVisibilityOrBlur);
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('gesturestart', onGestureStart, { passive: false });
    element.addEventListener('gesturechange', onGestureChange, { passive: false });
    element.addEventListener('gestureend', onGestureEnd, { passive: false });
    return {
      destroy() {
        stopViewMotion();
        resetAll();
        element.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointermove', onPointerMove, true);
        window.removeEventListener('pointerup', onPointerEnd, true);
        window.removeEventListener('pointercancel', onPointerEnd, true);
        window.removeEventListener('blur', onVisibilityOrBlur);
        document.removeEventListener('visibilitychange', onVisibilityOrBlur);
        element.removeEventListener('wheel', onWheel);
        element.removeEventListener('gesturestart', onGestureStart);
        element.removeEventListener('gesturechange', onGestureChange);
        element.removeEventListener('gestureend', onGestureEnd);
      },
    };
  }

  $effect(() => {
    if (!viewportWidth || !viewportHeight || !showGraph) return;
    const vpSig = `${Math.round(viewportWidth / 40)}x${Math.round(viewportHeight / 40)}`;
    const sig = `${narrow}|${world.width}x${world.height}|${vpSig}`;
    if (!lastAutoFitSig.startsWith(`${narrow}|`)) {
      lastAutoFitSig = sig;
      fitView(false);
    } else if (!userAdjustedView && sig !== lastAutoFitSig) {
      lastAutoFitSig = sig;
      // Smoothly animate layout shifts (e.g. dynamic live-client column entering/exiting) instead of snapping.
      fitView(true);
    }
  });

  function selectNode(id: string | null, trigger: HTMLElement | null) {
    if (suppressNextClick) return;
    if (!id) {
      if (onSelectNode) onSelectNode(null);
      else localSelectedId = null;
      return;
    }
    const node = nodeById.get(id);
    if (!node) return;
    if (onSelectNode) {
      onSelectNode({ nodeId: id, node, model: isEndpointNode(node) ? projected : model, range, statsLoading, trigger });
    } else {
      localSelectedId = localSelectedId === id ? null : id;
    }
  }

  const inspectorText = $derived.by(() => {
    if ($isLoading) return '';
    if (hoveredEdge) {
      const src = nodeById.get(hoveredEdge.fromId);
      const dst = nodeById.get(hoveredEdge.toId);
      const base = `${src ? labelOf(src) : hoveredEdge.fromId} → ${dst ? labelOf(dst) : hoveredEdge.toId}`;
      const extra: string[] = [];
      if (hoveredEdge.dispatch) extra.push(hoveredEdge.dispatch.pluginName);
      if (hoveredEdge.stats?.totalCount) {
        extra.push($_('routeTopology.requestCount', { values: { count: hoveredEdge.stats.totalCount.toLocaleString() } }));
        extra.push(`${$_('routeTopology.avgLatency')} ${hoveredEdge.stats.avgDurationMs}ms`);
        if (hoveredEdge.stats.failedCount > 0) extra.push($_('routeTopology.failedShort', { values: { count: hoveredEdge.stats.failedCount } }));
      }
      if (hoveredEdge.txBytes !== undefined) extra.push(`TX ${hoveredEdge.txBytes.toLocaleString()} B`);
      if (hoveredEdge.rxBytes !== undefined) extra.push(`RX ${hoveredEdge.rxBytes.toLocaleString()} B`);
      if (hoveredEdge.recent) extra.push($_('routeTopology.liveFlow'));
      return [base, ...extra].join(' · ');
    }
    const target = hovered ? nodeById.get(hovered) : selectedNode;
    if (!target) return '';
    if (isClientNode(target)) {
      if (target.kind === 'idle') return $_('routeTopology.clientIdleHelp');
      const parts = [labelOf(target)];
      if (target.totalRequests) parts.push($_('routeTopology.requestCount', { values: { count: target.totalRequests.toLocaleString() } }), `${$_('routeTopology.avgLatency')} ${target.avgDurationMs}ms`);
      if (target.activeRequests > 0) parts.push($_('routeTopology.active', { values: { count: target.activeRequests } }));
      return parts.join(' · ');
    }
    if (isRouteNode(target)) {
      const parts = [target.path, $_(stateOf(target).key)];
      if (target.directIngressRequests > 0) parts.push($_('routeTopology.directIngressCount', { values: { count: target.directIngressRequests.toLocaleString() } }));
      if (target.internalDispatchRequests > 0) parts.push($_('routeTopology.internalDispatchCount', { values: { count: target.internalDispatchRequests.toLocaleString() } }));
      return parts.join(' · ');
    }
    if (isServiceNode(target)) {
      const agg = nodeStats.get(target.id);
      const parts = [target.name, $_(stateOf(target).key)];
      if (target.consumerCount > 1) parts.push($_('routeTopology.sharedConsumers', { values: { count: target.consumerCount } }));
      if (agg?.total) parts.push($_('routeTopology.requestCount', { values: { count: agg.total.toLocaleString() } }), `${$_('routeTopology.avgLatency')} ${agg.avgMs}ms`);
      return parts.join(' · ');
    }
    return `${topologyTargetLabel(target.target)} · ${$_(stateOf(target).key)}`;
  });
</script>

{#snippet nodeCount(node: TopologyRoute | TopologyService | TopologyEndpoint)}
  {@const requests = isRouteNode(node) ? node.directIngressRequests + node.internalDispatchRequests : 0}
  {@const count = isRouteNode(node) ? requests || node.recordedSummary?.totalAttempts || 0 : isServiceNode(node) ? node.consumerCount : node.instances.length}
  {#if count > (isRouteNode(node) ? 0 : 1)}
    {@const key = isRouteNode(node) ? (requests ? 'requestCount' : 'attemptCount') : isServiceNode(node) ? 'sourceCount' : 'endpointPool'}
    <span class="shrink-0 border border-carbon-600 bg-carbon-900/85 px-0.5 font-mono text-3xs tabular-nums text-zinc-200"
      title={isServiceNode(node) ? $_('routeTopology.sharedConsumers', { values: { count } }) : undefined}>
      {$_(`routeTopology.${key}`, { values: { count: isRouteNode(node) ? formatCompact(count) : count } })}
    </span>
  {/if}
{/snippet}

{#snippet nodeDetails(node: TopologyRoute | TopologyService | TopologyEndpoint)}
  {@const active = isRouteNode(node) ? node.directIngressActive + node.internalDispatchActive : isEndpointNode(node) && node.activeStatus !== 'complete' ? null : node.activeRequests}
  {@const health = stateOf(node)}
  {@const stats = nodeStats.get(node.id)}
  {@const dispatchIssue = isRouteNode(node) && node.hasDispatchIssue}
  <span class="flex w-full items-center gap-2 font-mono text-2xs tabular-nums">
    {#if isRouteNode(node) && node.kind === 'direct_response'}
      <span class="mr-auto truncate text-nexus-300">{$_('routeTopology.directResponseLocal')}</span>
    {:else}
      <span class="mr-auto truncate {health.dot === 'danger' ? 'text-red-300' : health.dot === 'warn' || dispatchIssue ? 'text-amber-300' : 'text-zinc-400'}">
        {$_(health.key)}{dispatchIssue ? ` · ${$_('routeTopology.dispatchIssue')}` : ''}
      </span>
    {/if}
    {#if stats?.total}<span class="shrink-0 text-zinc-400" title="{$_('routeTopology.avgLatency')} {stats.avgMs}ms">{$_('routeTopology.average')} {stats.avgMs}ms</span>{/if}
    {#if active && active > 0}<span class="shrink-0 font-semibold text-nexus-300">{$_('routeTopology.active', { values: { count: active } })}</span>{/if}
  </span>
{/snippet}

<div class="flex min-w-0 flex-col gap-2 {autoHeight ? '' : 'h-full min-h-0 overflow-hidden'}" use:measureWidth data-testid="route-topology" data-view={narrow ? 'compact' : 'graph'}>
  {#if !$isLoading}
    {@const targetCounts = $_('routeTopology.targetCounts', { values: { targets: visibleEndpoints.length, instances: instanceCount } })}
    {#if collapseSummary}
      <Button variant="ghost" size="sm" class="shrink-0 self-start" aria-expanded={summaryOpen} onclick={() => summaryOpen = !summaryOpen}>
        {$_('routeTopology.summaryFilters')}
      </Button>
    {/if}
    <div class="shrink-0 space-y-1.5" hidden={collapseSummary && !summaryOpen} class:bounded-summary={!autoHeight && showGraph}>
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-carbon-600/80 pb-2">
        <div class="{loading || configUnavailable || (activeFilterApplied && statsUnavailable && !showGraph) ? 'hidden' : 'flex'} flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-zinc-300">
          <span>{$_('routeTopology.counts', { values: {
            routes: visibleRoutes.filter(r => r.kind !== 'missing_route').length,
            services: visibleServices.filter(s => s.kind === 'service').length,
          } })} · {targetCounts}</span>
          {#if displayDispatchCount}<span class="text-zinc-400">{$_('routeTopology.dispatchCount', { values: { count: displayDispatchCount } })}</span>{/if}
          {#if displaySharedCount}<span class="text-zinc-400">{$_('routeTopology.shared', { values: { count: displaySharedCount } })}</span>{/if}
          {#if summary.unhealthyEndpointCount}<span class="text-red-300">{$_('routeTopology.unhealthyCount', { values: { count: summary.unhealthyEndpointCount } })}</span>{/if}
          {#if summary.degradedEndpointCount}<span class="text-amber-300">{$_('routeTopology.degradedCount', { values: { count: summary.degradedEndpointCount } })}</span>{/if}
          {#if summary.missingServiceCount}<span class="text-red-300">{$_('routeTopology.missingCount', { values: { count: summary.missingServiceCount } })}</span>{/if}
          {#if summary.missingRouteCount}<span class="text-red-300">{$_('routeTopology.missingRouteCount', { values: { count: summary.missingRouteCount } })}</span>{/if}
          {#if summary.cycleCount}<span class="text-red-300">{$_('routeTopology.cycleCount', { values: { count: summary.cycleCount } })}</span>{/if}
        </div>
        <div class="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
          {#if showGraph}
            <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs text-zinc-400">
              {#each legend as [stripe, key] (key)}
                <span class="inline-flex items-center gap-1"><span aria-hidden="true" class="inline-block h-2.5 w-0.5 shrink-0 {stripe}"></span>{$_(`routeTopology.${key}`)}</span>
              {/each}
                {#if summary.pluginDispatchCount > 0}
                  <span class="inline-flex items-center gap-1" title={$_('routeTopology.pluginDispatchHelp')}>
                    <svg class="h-2 w-5 text-zinc-400" viewBox="0 0 20 8" aria-hidden="true">
                      <path d="M0 4H20" stroke="currentColor" stroke-width="1.4" stroke-dasharray="4 3" />
                    </svg>
                    {$_('routeTopology.pluginDispatch')}
                  </span>
                {/if}
                <span class="inline-flex items-center gap-1" title={$_('routeTopology.liveFlowHelp')}>
                  <svg class="h-2 w-5 text-nexus-400" viewBox="0 0 20 8" aria-hidden="true">
                    <path d="M0 4H20" stroke="currentColor" stroke-width="1.8" stroke-dasharray="6 6" />
                  </svg>
                  {$_('routeTopology.liveFlow')}
                </span>
            </div>
          {/if}
          {#if primaryRoutes.length}
            <div class="flex flex-wrap items-center gap-1">
              <Button size="sm" variant={activeFilterApplied ? 'outline' : 'ghost'} aria-pressed={activeFilterApplied} onclick={() => { activeOnly = !activeOnly; if (activeOnly) issuesOnly = false; selectNode(null, null); }}>
                {$_('routeTopology.activeTrafficOnly')}
              </Button>
              {#if hasIssues}
                <Button size="sm" variant={issuesOnly ? 'outline' : 'ghost'} aria-pressed={issuesOnly} onclick={() => { issuesOnly = !issuesOnly; if (issuesOnly) activeOnly = false; selectNode(null, null); }}>{$_('routeTopology.onlyIssues')}</Button>
              {/if}
              {#if eligibleRoutes.length > routeLimit}
                <Button size="sm" variant="ghost" aria-expanded={expanded} onclick={() => { expanded = !expanded; selectNode(null, null); }}>
                  {expanded ? $_('routeTopology.collapse', { values: { count: routeLimit } }) : $_('routeTopology.expand', { values: { count: eligibleRoutes.length } })}
                </Button>
              {/if}
            </div>
          {/if}
        </div>
      </div>
      {#if showGraph && !expanded && eligibleRoutes.length > routeLimit}
        <p class="text-2xs text-zinc-400">{$_('routeTopology.clipped', { values: { count: routeLimit } })}</p>
      {/if}
      {#if showGraph && statsUnavailable && statsRetained}
        <p class="text-xs text-amber-300">{$_('routeTopology.statsRefreshFailed')}</p>
      {:else if showGraph && (statsUnavailable || summary.historyAvailability === 'unavailable')}
        <p class="text-xs text-zinc-400">{$_('routeTopology.historyUnavailable')}</p>
      {:else if showGraph && summary.historyAvailability === 'truncated'}
        <p class="text-xs text-amber-300">{$_('routeTopology.historyTruncated', { values: { limit: summary.historyLimit ?? 0 } })}</p>
      {/if}
    </div>

    {#if !showGraph}
      <div class="flex flex-col items-center justify-center gap-2 text-center text-sm {canvasSize}">
        {#if loading}
          <LoadingIndicator height="none" label={$_(configLoading ? 'routeTopology.configLoading' : 'routeTopology.historyLoading')} />
        {:else if configUnavailable}
          <p class="text-red-300">{$_('routeTopology.configUnavailable')}</p>
        {:else if !primaryRoutes.length}
          <p class="text-zinc-400">{$_('routeTopology.noRoutes')}</p>
        {:else if statsUnavailable}
          <p class="text-amber-300">{$_(statsRetained ? 'routeTopology.statsRefreshFailed' : 'routeTopology.activeStatsUnavailable')}</p>
          <Button variant="ghost" size="sm" onclick={() => { activeOnly = false; selectNode(null, null); }}>{$_('routeTopology.viewAll')}</Button>
        {:else}
          <p class="text-zinc-400">{$_('routeTopology.noActivePaths')}</p>
        {/if}
      </div>
    {:else}
      <div class="relative flex flex-col {autoHeight ? '' : 'min-h-0 flex-1 overflow-hidden'}">
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={viewportEl}
            use:measureViewport
            use:bindCanvasGestures
            role="application"
            aria-label={$_('dashboard.routeTopology')}
            class="topology-viewport relative min-w-0 select-none touch-none overflow-hidden bg-transparent {isPanning ? 'cursor-grabbing' : 'cursor-grab'} {canvasSize}"
            ondragstart={(event) => event.preventDefault()}
          >
            <div class="topology-schematic-grid pointer-events-none absolute inset-0" aria-hidden="true"></div>

            <div class="topology-pan absolute left-0 top-0"
              style="transform: translate({isZoomGesturing || isPanning ? view.x : Math.round(view.x)}px, {isZoomGesturing || isPanning ? view.y : Math.round(view.y)}px);">
              <div class="topology-world relative origin-top-left"
                style="{isZoomGesturing ? `transform: scale(${view.k});` : `zoom: ${view.k};`} width: {world.width}px; height: {world.height}px;">
              {#if compact}
                <RouteTopologyCompact layout={compact} centerX={(viewportWidth / 2 - view.x) / view.k}
                  {clients} {selectedIp} selectedId={effectiveSelectedId} {stateOf} {selectNode}
                  openClients={(id) => { if (!suppressNextClick) scope = id; }} />
              {:else}

              <!-- Industrial Schematic Layer Headers (24px INGRESS bus rail permanently anchored on left, zero layout shift) -->
              <div class="pointer-events-none absolute left-0 right-0 top-0 z-10 flex items-center border-b border-carbon-600/60 pb-1.5 pt-2 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">
                <span class="absolute transition-colors duration-200 {visibleClients.length > 0 ? 'text-nexus-300' : 'text-zinc-500'}" style="left: {schematic.columns.clients.x}px;">
                  // IN{#if clients.length > 0} · {schematic.ingressTraces.length}{/if}
                  {#if clients.length > schematic.ingressTraces.length}
                    <button type="button" data-topology-card class="pointer-events-auto px-1 text-nexus-300 hover:underline"
                      title={$_('routeTopology.allClients')} onclick={() => { if (!suppressNextClick) scope = '*'; }}>+{clients.length - schematic.ingressTraces.length}</button>
                  {/if}
                </span>
                <span class="absolute" style="left: {schematic.columns.routes.x}px;">// 01 {$_('routeTopology.routes')} · {visibleRoutes.length}</span>
                {#if schematic.columns.services}
                  <span class="absolute" style="left: {schematic.columns.services.x}px;">// 02 {$_('routeTopology.services')} · {visibleServices.length}</span>
                {/if}
                <span class="absolute" style="left: {schematic.columns.endpoints.x}px;">// {schematic.columns.services ? '03' : '02'} {$_('routeTopology.endpoints')} · {visibleEndpoints.length}</span>
              </div>

              <!-- Layer 1 SVG: Sharp 90-Degree Orthogonal Bus Traces & Horizontal Ingress Traces -->
              <svg class="pointer-events-none absolute left-0 top-0 z-0 overflow-visible" width={schematic.width} height={schematic.height} aria-hidden="true">
                {#each schematic.ingressTraces as trace (trace.clientId)}
                  {@const isFocused = focusRelated.nodeIds.has(trace.clientId)}
                  {@const opacity = focusId && !isFocused ? 0.16 : 1}
                  <g style="opacity: {opacity}" class="topology-edge-group">
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <path d={trace.path} fill="none" stroke="transparent" stroke-width="6" class="pointer-events-auto"
                      onpointerenter={() => scheduleHoverNode(trace.clientId)} onpointerleave={scheduleHoverLeave} />
                    <rect x={trace.startX - 2} y={trace.y - 5} width="4" height="10" class="fill-nexus-400" />
                    <path d={trace.path} fill="none" stroke="currentColor" stroke-width={isFocused ? 3.8 : 3} class="pointer-events-none topology-edge-stroke text-nexus-500/30" />
                    <path d={trace.path} fill="none" stroke="currentColor" stroke-width={isFocused ? 2 : 1.7}
                      stroke-dasharray="7 9" class="pointer-events-none topology-live-flow topology-edge-stroke text-nexus-400" />
                  </g>
                {/each}
                {#each schematic.edgePaths as item (item.edge.id)}
                  {@const { edge } = item}
                  {@const isLive = edge.recent}
                  {@const isFocused = Boolean(hoveredEdgeId === edge.id || (focusId && focusRelated.edgeIds.has(edge.id)))}
                  {@const opacity = edgeOpacity(edge)}
                  {@const hasHighFailure = Boolean(edge.stats && edge.stats.failedCount > 0 && edge.stats.failureRate !== null && edge.stats.failureRate >= 50)}
                  {@const isAlert = edge.isCycle || edge.missingTarget || hasHighFailure}
                  <g style="opacity: {opacity}" class="topology-edge-group">
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <path d={item.path} fill="none" stroke="transparent" stroke-width="10" class="pointer-events-auto"
                      onpointerenter={() => scheduleHoverEdge(edge.id)}
                      onpointerleave={scheduleHoverLeave} />
                    {#if isLive}
                      <path d={item.path} fill="none" stroke="currentColor" stroke-width={isFocused ? 3.8 : 3} stroke-linejoin="miter" class="topology-edge-stroke text-nexus-500/30" />
                      <path d={item.path} fill="none" stroke="currentColor" stroke-width={isFocused ? 2 : 1.7} stroke-linejoin="miter"
                        stroke-dasharray="7 9" class="topology-live-flow topology-edge-stroke text-nexus-400" />
                    {:else}
                      <path d={item.path} fill="none" stroke="currentColor" stroke-linejoin="miter"
                        stroke-width={isFocused ? 1.8 : 1.45}
                        stroke-dasharray={edge.dispatch ? '4 3' : edge.isCycle ? '4 4' : undefined}
                        class="topology-edge-stroke {isAlert ? 'text-red-400' : isFocused ? 'text-nexus-400' : 'text-zinc-400/90'}" />
                    {/if}
                  </g>
                {/each}
              </svg>

              <!-- Layer 2 HTML: 24px Vertical Hardware INGRESS Bus Rail + Frameless Silkscreen IP Callouts -->
              <button
                type="button"
                data-topology-card
                data-topology-ingress-rail
                disabled={visibleClients.length === 0}
                class="topology-node-card absolute z-10 flex items-center justify-center border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500
                  {visibleClients.length > 0 ? 'cursor-pointer border-nexus-500/70 bg-nexus-500/10 text-nexus-300 hover:border-nexus-400' : 'cursor-default border-carbon-500/70 bg-carbon-800/70 text-zinc-500'}"
                style="left: {schematic.columns.clients.x}px; top: {schematic.columns.clients.y}px; width: {schematic.columns.clients.w}px; height: {schematic.columns.clients.h}px;"
                title="{$_('routeTopology.liveClientsColumn')} · {clients.length} · {$_('routeTopology.allClients')}"
                aria-label="{$_('routeTopology.allClients')} · {clients.length}"
                onclick={() => { if (!suppressNextClick) scope = '*'; }}
              >
                <span class="select-none font-mono text-2xs font-semibold tracking-[0.22em] [writing-mode:vertical-rl] rotate-180">INGRESS</span>
              </button>

              {#each schematic.ingressTraces as trace (trace.clientId)}
                {@const isSelected = (pinnedClient ?? selectedNode)?.id === trace.clientId}
                {@const dim = Boolean(focusId && !focusRelated.nodeIds.has(trace.clientId))}
                <button
                  type="button"
                  data-topology-card
                  data-topology-node={trace.clientId}
                  aria-pressed={isSelected}
                  class="topology-node-card absolute z-20 flex -translate-y-full gap-0.5 bg-carbon-900/90 py-0.5 text-left font-mono text-2xs font-semibold leading-none tracking-tight tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500
                    text-nexus-300 hover:text-nexus-200
                    {dim ? 'opacity-20' : ''}"
                  style="left: {trace.startX + 4}px; top: {trace.y - 3}px; max-width: 102px;"
                  title={trace.label}
                  onpointerenter={(event) => { if (event.pointerType !== 'touch') scheduleHoverNode(trace.clientId); }}
                  onpointerleave={scheduleHoverLeave}
                  onclick={(event) => selectNode(trace.clientId, event.currentTarget)}
                >
                  <span class="truncate">{trace.label}</span>
                </button>
              {/each}

              <!-- Layer 2 HTML: Column 1 — All Routes (Uniform 48px Compact Industrial Cards, Rectangular Left Bar) -->
              {#each visibleRoutes as route (route.id)}
                {@const box = schematic.boxes.get(route.id)}
                {#if box}
                  {@const health = stateOf(route)}
                  {@const isSelected = selectedNode?.id === route.id}
                  {@const live = route.recentIngress || recentNodes.has(route.id)}
                  {@const isRelated = Boolean(focusId && focusRelated.nodeIds.has(route.id))}
                  {@const dim = nodeDimmed(route.id)}
                  <button
                    type="button"
                    data-topology-card
                    data-topology-node={route.id}
                    aria-pressed={isSelected}
                    class="topology-node-card absolute z-10 flex flex-col justify-center gap-0 border py-1 pl-2.5 pr-2 text-left focus-visible:z-20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500
                      {isSelected ? 'border-nexus-500 bg-nexus-500/15' : live ? 'border-nexus-500/80 bg-carbon-700 hover:border-nexus-400 hover:bg-carbon-600/75' : isRelated ? 'border-nexus-500/75 bg-carbon-600/75 hover:border-nexus-400' : 'border-carbon-500/65 bg-carbon-700 hover:border-nexus-500/85 hover:bg-carbon-600/75'}
                      {dim ? 'opacity-20' : ''}"
                    class:border-dashed={route.kind === 'missing_route'}
                    style="left: {box.x}px; top: {box.y}px; width: {box.w}px; height: {box.h}px;"
                    onpointerenter={(event) => { if (event.pointerType !== 'touch') scheduleHoverNode(route.id); }}
                    onpointerleave={scheduleHoverLeave}
                    onclick={(event) => selectNode(route.id, event.currentTarget)}
                  >
                    <span aria-hidden="true" class="topology-status-bar pointer-events-none absolute -bottom-px -left-px -top-px w-[2px] {isSelected ? 'bg-nexus-400' : live || isRelated ? 'bg-nexus-500' : statusStripeBg[health.dot]}"></span>
                    <span class="flex w-full min-w-0 items-center justify-between gap-2">
                      <span class="flex min-w-0 items-center gap-1.5">
                        <RouteIcon class="h-3.5 w-3.5 shrink-0 {live ? 'text-nexus-400' : 'text-zinc-400'}" aria-hidden="true" />
                        <span class="truncate font-mono text-label font-semibold text-zinc-100" title={route.path}>{route.path}</span>
                      </span>
                      {@render nodeCount(route)}
                    </span>
                    {@render nodeDetails(route)}
                  </button>
                {/if}
              {/each}

              <!-- Layer 2 HTML: Column 2 — All Services (Uniform 48px Compact Industrial Cards, Rectangular Left Bar) -->
              {#each visibleServices as service (service.id)}
                {@const box = schematic.boxes.get(service.id)}
                {#if box}
                  {@const health = stateOf(service)}
                  {@const isSelected = selectedNode?.id === service.id}
                  {@const live = recentNodes.has(service.id)}
                  {@const isRelated = Boolean(focusId && focusRelated.nodeIds.has(service.id))}
                  {@const dim = nodeDimmed(service.id)}
                  <button
                    type="button"
                    data-topology-card
                    data-topology-node={service.id}
                    aria-pressed={isSelected}
                    class="topology-node-card absolute z-10 flex flex-col justify-center gap-0 border py-1 pl-2.5 pr-2 text-left focus-visible:z-20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500
                      {isSelected ? 'border-nexus-500 bg-nexus-500/15' : live ? 'border-nexus-500/80 bg-carbon-600/65 hover:border-nexus-400 hover:bg-carbon-600/90' : isRelated ? 'border-nexus-500/75 bg-carbon-600/90 hover:border-nexus-400' : 'border-carbon-500/90 bg-carbon-600/65 hover:border-nexus-500/85 hover:bg-carbon-600/90'}
                      {dim ? 'opacity-20' : ''}"
                    class:border-dashed={service.kind === 'missing'}
                    style="left: {box.x}px; top: {box.y}px; width: {box.w}px; height: {box.h}px;"
                    onpointerenter={(event) => { if (event.pointerType !== 'touch') scheduleHoverNode(service.id); }}
                    onpointerleave={scheduleHoverLeave}
                    onclick={(event) => selectNode(service.id, event.currentTarget)}
                  >
                    <span aria-hidden="true" class="topology-status-bar pointer-events-none absolute -bottom-px -left-px -top-px w-[2px] {isSelected ? 'bg-nexus-400' : live || isRelated ? 'bg-nexus-500' : statusStripeBg[health.dot]}"></span>
                    <span class="flex w-full min-w-0 items-center justify-between gap-1.5">
                      <span class="flex min-w-0 items-center gap-1.5">
                        <Layers class="h-3.5 w-3.5 shrink-0 {live ? 'text-nexus-400' : 'text-zinc-400'}" aria-hidden="true" />
                        <span class="truncate font-mono text-label font-semibold text-zinc-100" title={service.name}>{service.name}</span>
                      </span>
                      {@render nodeCount(service)}
                    </span>
                    {@render nodeDetails(service)}
                  </button>
                {/if}
              {/each}

              <!-- Layer 2 HTML: Column 3 — Upstream Endpoints (Uniform 48px, Full Host + Path + Latency, Rectangular Left Bar) -->
              {#each visibleEndpoints as endpoint (endpoint.id)}
                {@const box = schematic.boxes.get(endpoint.id)}
                {#if box}
                  {@const health = stateOf(endpoint)}
                  {@const isSelected = selectedNode?.id === endpoint.id}
                  {@const live = recentNodes.has(endpoint.id)}
                  {@const isRelated = Boolean(focusId && focusRelated.nodeIds.has(endpoint.id))}
                  {@const dim = nodeDimmed(endpoint.id)}
                  <button
                    type="button"
                    data-topology-card
                    data-topology-node={endpoint.id}
                    aria-pressed={isSelected}
                    class="topology-node-card absolute z-10 flex flex-col justify-center gap-0 border py-1 pl-2.5 pr-2 text-left focus-visible:z-20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500
                      {isSelected ? 'border-nexus-500 bg-nexus-500/15' : live ? 'border-nexus-500/80 bg-carbon-700 hover:border-nexus-400 hover:bg-carbon-600/75' : isRelated ? 'border-nexus-500/75 bg-carbon-600/75 hover:border-nexus-400' : 'border-carbon-500/65 bg-carbon-700 hover:border-nexus-500/85 hover:bg-carbon-600/75'}
                      {dim ? 'opacity-20' : ''}"
                    style="left: {box.x}px; top: {box.y}px; width: {box.w}px; height: {box.h}px;"
                    onpointerenter={(event) => { if (event.pointerType !== 'touch') scheduleHoverNode(endpoint.id); }}
                    onpointerleave={scheduleHoverLeave}
                    onclick={(event) => selectNode(endpoint.id, event.currentTarget)}
                  >
                    <span aria-hidden="true" class="topology-status-bar pointer-events-none absolute -bottom-px -left-px -top-px w-[2px] {isSelected ? 'bg-nexus-400' : live || isRelated ? 'bg-nexus-500' : statusStripeBg[health.dot]}"></span>
                    <span class="flex w-full min-w-0 items-center justify-between gap-2">
                      <span class="flex min-w-0 items-center gap-1.5">
                        <Globe class="h-3.5 w-3.5 shrink-0 {live ? 'text-nexus-400' : 'text-zinc-400'}" aria-hidden="true" />
                        <span class="truncate font-mono text-label font-semibold text-zinc-100" title={endpoint.displayTarget}>{endpoint.displayTarget}</span>
                      </span>
                      {@render nodeCount(endpoint)}
                    </span>
                    {@render nodeDetails(endpoint)}
                  </button>
                {/if}
              {/each}

              <!-- Layer 3 SVG: Hardware Port Dots -->
              <svg class="pointer-events-none absolute left-0 top-0 z-20 overflow-visible" width={schematic.width} height={schematic.height} aria-hidden="true">
                {#each schematic.ingressTraces as trace (trace.clientId)}
                  {#each trace.branches as branch (branch.edgeId)}
                    <circle cx={trace.endX} cy={branch.y} r="2.5" style="opacity: {focusId && !focusRelated.edgeIds.has(branch.edgeId) ? 0.16 : 1}"
                      class="topology-port-dot fill-nexus-400 stroke-nexus-400" stroke-width="1.3" />
                  {/each}
                {/each}
                {#each schematic.edgePaths as item (item.edge.id)}
                  {@const isLive = item.edge.recent}
                  {@const opacity = edgeOpacity(item.edge)}
                  <circle cx={item.startX} cy={item.startY} r={isLive ? 3.2 : 2.6} style="opacity: {opacity}"
                    class="topology-port-dot {isLive ? 'fill-nexus-500 text-nexus-400' : 'fill-carbon-900 text-zinc-400'}" stroke="currentColor" />
                  <circle cx={item.endX} cy={item.endY} r={isLive ? 3.2 : 2.6} style="opacity: {opacity}"
                    class="topology-port-dot {isLive ? 'fill-nexus-500 text-nexus-400' : 'fill-carbon-900 text-zinc-400'}" stroke="currentColor" />
                {/each}
              </svg>
              {/if}
              </div>
            </div>

            {#if selectedIp}
                <button type="button" data-topology-hud class="absolute bottom-2.5 left-2 z-30 flex max-w-[48%] items-center gap-1 border border-nexus-500 bg-carbon-900 px-2 py-1.5 font-mono text-2xs text-nexus-300"
                  aria-label="{$_('routeTopology.clearClient')} · {selectedIp}" onclick={() => selectedIp = null}>
                  <span class="truncate">{selectedIp}</span> ×
                </button>
            {:else if !compact}
            <div class="topology-inspector pointer-events-none absolute bottom-2.5 left-2.5 z-30 max-w-[65%] truncate border border-carbon-500 bg-carbon-900/95 px-2.5 py-1 font-mono text-2xs text-zinc-200 {inspectorText ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-1'}"
              aria-hidden={!inspectorText}>
              {inspectorText || '\u00a0'}
            </div>
            {/if}

            <div data-topology-hud class="absolute bottom-2.5 right-2.5 z-30 flex items-center gap-1 border border-carbon-600 bg-carbon-900/95 p-1 font-mono text-2xs text-zinc-300" role="toolbar" aria-label={$_('routeTopology.canvasControls')}>
              <button type="button" class="border border-carbon-600 bg-carbon-800 px-1.5 py-0.5 hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500" aria-label={$_('routeTopology.zoomOut')} onclick={() => zoomBy(0.86)}>−</button>
              <span class="min-w-[36px] text-center tabular-nums text-zinc-300">{Math.round(view.k * 100)}%</span>
              <button type="button" class="border border-carbon-600 bg-carbon-800 px-1.5 py-0.5 hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500" aria-label={$_('routeTopology.zoomIn')} onclick={() => zoomBy(1.16)}>+</button>
              <button type="button" class="border border-carbon-600 bg-carbon-800 px-1.5 py-0.5 hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500" onclick={() => fitView(true, true)}>{$_('routeTopology.fitView')}</button>
            </div>
          </div>
        <RouteTopologyClients {clients} routes={visibleRoutes} bind:scope bind:selectedIp />
      </div>
    {/if}
  {/if}
</div>

<style>
  .bounded-summary { max-height: 50%; overflow-y: auto; }
  .topology-schematic-grid {
    background-image: radial-gradient(circle, rgba(161, 161, 170, 0.14) 1px, transparent 1px);
    background-size: 24px 24px;
  }

  .topology-node-card {
    transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1),
      border-color 200ms cubic-bezier(0.22, 1, 0.36, 1),
      background-color 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-status-bar {
    transition: background-color 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-edge-group {
    transition: opacity 240ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-edge-stroke {
    transition: color 200ms cubic-bezier(0.22, 1, 0.36, 1),
      stroke-width 200ms cubic-bezier(0.22, 1, 0.36, 1),
      fill 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-port-dot {
    transition: opacity 240ms cubic-bezier(0.22, 1, 0.36, 1),
      color 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-inspector {
    transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1),
      transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .topology-live-flow {
    animation: topology-live-flow 1.05s linear infinite;
  }

  @keyframes topology-live-flow {
    from { stroke-dashoffset: 32; }
    to { stroke-dashoffset: 0; }
  }

  @media (prefers-reduced-motion: reduce) {
    .topology-live-flow { animation: none; }
    .topology-node-card,
    .topology-edge-group,
    .topology-edge-stroke,
    .topology-port-dot,
    .topology-inspector { transition: none; }
  }
</style>
