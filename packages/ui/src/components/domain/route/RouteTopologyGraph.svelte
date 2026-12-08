<script lang="ts">
  import { tick } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { _, isLoading } from '$i18n';
  import { Button } from '$components/ui/button';
  import { StatusDot } from '$components/industrial';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Layers from 'lucide-svelte/icons/layers';
  import Globe from 'lucide-svelte/icons/globe';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import type { Route, Service } from '$api/routes';
  import { runtimeStatus, type RuntimeUpstreamsResponse } from '$api/runtime';
  import type { RouteUpstreamAttemptsSnapshot, TimeRange } from '$types';
  import { buildRouteTopology, getRelatedTopologyElements, getStrictActiveEdgeIds, orderTopologyColumns, topologyTargetLabel,
    type RecordedRouteTarget, type TopologyEdge, type TopologyRoute, type TopologyService, type TopologyEndpoint } from '$utils/route-topology';

  let { routes, services, runtime, routeUpstreams = null, range = '1h', statsLoading = false, statsUnavailable = false, partialGraph = false, autoHeight = false }: {
    routes: readonly Route[]; services: readonly Service[]; runtime: RuntimeUpstreamsResponse | null;
    routeUpstreams?: RouteUpstreamAttemptsSnapshot | null; range?: TimeRange; statsLoading?: boolean; statsUnavailable?: boolean; partialGraph?: boolean; autoHeight?: boolean;
  } = $props();

  type Node = TopologyRoute | TopologyService | TopologyEndpoint;
  const healthDots = { healthy: 'ok', degraded: 'warn', mixed: 'warn', unhealthy: 'danger', unknown: 'idle', neutral: 'idle', empty: 'idle' } as const;
  const statusStripes = { ok: 'border-l-emerald-500/70', warn: 'border-l-amber-400', danger: 'border-l-red-500', accent: 'border-l-nexus-500', idle: 'border-l-zinc-600' } as const;
  const legend = [['bg-emerald-500/80', 'healthy'], ['bg-amber-400', 'degraded'], ['bg-red-500', 'unhealthy'], ['bg-nexus-500', 'directResponse']] as const;
  const routeLimit = 12;
  let width = $state(0);
  let viewportHeight = $state(0);
  let issuesOnly = $state(false);
  let expanded = $state(false);
  let selected = $state<string | null>(null);
  let detailTrigger: HTMLElement | null = null;
  let hovered = $state<string | null>(null);
  let root: HTMLDivElement | undefined = $state();
  let details: HTMLElement | undefined = $state();
  let canvas: HTMLDivElement | undefined = $state();
  let lines: { edge: TopologyEdge; path: string; x1: number; y1: number; x2: number; y2: number }[] = $state.raw([]);
  const narrow = $derived(width < 640);
  const model = $derived(buildRouteTopology({ routes, services, runtime, routeUpstreams: statsUnavailable ? null : routeUpstreams }));
  const summary = $derived(model.summary);
  const activeEdges = $derived(getStrictActiveEdgeIds(model, !partialGraph));
  const hasIssues = $derived(model.routes.some(route => route.hasIssue));
  const nodeById = $derived(new Map<string, Node>([...model.routes, ...model.services, ...model.endpoints].map(node => [node.id, node])));
  const edgesBySource = $derived.by(() => {
    const result = new Map<string, TopologyEdge[]>();
    for (const edge of model.edges) {
      const items = result.get(edge.fromId) ?? [];
      items.push(edge); result.set(edge.fromId, items);
    }
    return result;
  });
  const eligibleRoutes = $derived((issuesOnly && hasIssues ? model.routes.filter(route => route.hasIssue) : model.routes)
    .toSorted((a, b) => Number(b.hasIssue) - Number(a.hasIssue)
      || (b.recordedSummary?.totalAttempts ?? 0) - (a.recordedSummary?.totalAttempts ?? 0)));
  const visibleRoutes = $derived(expanded ? eligibleRoutes : eligibleRoutes.slice(0, routeLimit));
  const visible = $derived(collect(visibleRoutes.map(route => route.id)));
  const visibleServices = $derived(model.services.filter(node => visible.nodeIds.has(node.id)));
  const visibleEndpoints = $derived(model.endpoints.filter(node => visible.nodeIds.has(node.id)));
  const ordered = $derived(orderTopologyColumns(visibleRoutes, visibleServices, visibleEndpoints, visible.edges));
  const maxRows = $derived(Math.max(ordered.routes.length, ordered.services.length, ordered.endpoints.length));
  const compact = $derived(!autoHeight && !narrow && viewportHeight > 0 && maxRows > 0 && viewportHeight + 4 < 48 + maxRows * 50);
  const selectedNode = $derived(selected && visible.nodeIds.has(selected) ? nodeById.get(selected) : undefined);
  const focusId = $derived(selectedNode?.id ?? hovered);
  const focusRelated = $derived(getRelatedTopologyElements(model, focusId));
  const ports = $derived.by(() => {
    const result = new Map<string, { x: number; y: number; rank: number; opacity: number }>();
    for (const { edge, x1, y1, x2, y2 } of lines) {
      const focused = focusRelated.edgeIds.has(edge.id);
      const rank = activeEdges.has(edge.id) ? 3 : edge.isCycle || edge.missingTarget ? 2 : focused ? 1 : 0;
      const opacity = edgeOpacity(focused);
      for (const [x, y] of [[x1, y1], [x2, y2]]) {
        const key = `${x}:${y}`;
        const previous = result.get(key);
        if (!previous || rank > previous.rank || (rank === previous.rank && opacity > previous.opacity)) {
          result.set(key, { x, y, rank, opacity });
        }
      }
    }
    return [...result];
  });

  function edgeOpacity(focused: boolean) {
    return focusId && !focused ? selectedNode ? 0.2 : 0.35 : 1;
  }

  function trackHover(element: HTMLElement, id: string | null) {
    if (id === null) return;
    const enter = (event: PointerEvent) => { if (event.pointerType !== 'touch') hovered = id; };
    const leave = () => { if (hovered === id) hovered = null; };
    element.addEventListener('pointerenter', enter);
    element.addEventListener('pointerleave', leave);
    return { destroy() {
      element.removeEventListener('pointerenter', enter);
      element.removeEventListener('pointerleave', leave);
      leave();
    } };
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
    const observer = new ResizeObserver(([entry]) => { width = entry.contentRect.width; });
    observer.observe(element);
    return { destroy: () => observer.disconnect() };
  }

  function measureViewport(element: HTMLElement) {
    const observer = new ResizeObserver(([entry]) => { viewportHeight = entry.contentRect.height; });
    observer.observe(element);
    return { destroy: () => observer.disconnect() };
  }

  $effect(() => {
    if (!selected) return;
    function handleClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element) || window.getSelection()?.toString() || details?.contains(target)) return;
      if (root?.contains(target) && target.closest('[data-topology-card], button, a, summary, input, select, textarea')) return;
      void closeSelected();
    }
    function handleKeydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        void closeSelected(true);
      }
    }
    document.addEventListener('click', handleClick, true);
    document.addEventListener('keydown', handleKeydown);
    return () => {
      document.removeEventListener('click', handleClick, true);
      document.removeEventListener('keydown', handleKeydown);
    };
  });

  $effect(() => {
    const element = canvas, edges = visible.edges;
    void compact;
    if (narrow || !element || !ordered.routes.length) return;
    let current = true, frame = 0;
    const queue = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = element.getBoundingClientRect();
        const rects = new Map([...element.querySelectorAll<HTMLElement>('[data-topology-node]')]
          .map(node => [node.dataset.topologyNode, node.getBoundingClientRect()]));
        lines = edges.flatMap(edge => {
          const from = rects.get(edge.fromId), to = rects.get(edge.toId);
          if (!from || !to) return [];
          const x1 = from.right - box.left, y1 = from.top - box.top + from.height / 2;
          const y2 = to.top - box.top + to.height / 2;
          if (Math.abs(from.left - to.left) < 1) {
            const x2 = to.right - box.left;
            const bend = x1 + 15 + Math.min(28, Math.abs(y2 - y1) / 8);
            return [{ edge, x1, y1: y1 - 4, x2, y2: y2 + 4,
              path: `M ${x1} ${y1 - 4} C ${bend} ${y1 - 10}, ${bend} ${y2 + 10}, ${x2} ${y2 + 4}` }];
          }
          const x2 = to.left - box.left;
          const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
          return [{ edge, x1, y1, x2, y2, path: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}` }];
        });
      });
    };
    const observer = new ResizeObserver(queue);
    void tick().then(() => {
      if (!current) return;
      observer.observe(element);
      for (const node of element.querySelectorAll<HTMLElement>('[data-topology-node]')) observer.observe(node);
      queue();
    });
    return () => { current = false; observer.disconnect(); cancelAnimationFrame(frame); };
  });

  const labelOf = (node: Node) => 'path' in node ? node.path : 'name' in node ? node.name : node.displayTarget;
  function stateOf(node: Node) {
    if ('target' in node && node.instances.length === 1) return runtimeStatus[node.circuitState];
    if ('target' in node) return { dot: healthDots[node.health], key: `routeTopology.${node.health}` };
    if (node.kind === 'missing' || node.kind === 'missing_service') return { dot: 'danger', key: 'routeTopology.missing' } as const;
    if (node.kind === 'direct_response') return { dot: 'accent', key: 'routeTopology.directResponse' } as const;
    return { dot: healthDots[node.health], key: `routeTopology.${node.health}` };
  }
  function splitTarget(target: string) {
    const slash = target.indexOf('/');
    return slash > 0 ? { host: target.slice(0, slash), path: target.slice(slash) } : { host: target, path: '' };
  }
  async function closeSelected(restoreFocus = false) {
    const trigger = restoreFocus ? detailTrigger : null;
    selected = null;
    detailTrigger = null;
    if (!trigger) return;
    await tick();
    if (selected === null && trigger.isConnected) trigger.focus({ preventScroll: true });
  }
  function toggleNode(id: string, trigger: HTMLElement) {
    if (selected === id) {
      void closeSelected();
    } else {
      detailTrigger = trigger;
      selected = id;
    }
  }
  function openHistory(id: string, trigger: HTMLElement | null) {
    detailTrigger = trigger;
    selected = id;
    void showHistory();
  }
  const detailsSurface = 'border border-carbon-500 bg-carbon-900 shadow-industrial-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500';
  function slideSheet(_node: Element) {
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    return {
      duration: reduced ? 0 : 200,
      easing: cubicOut,
      css: (t: number) => `transform: translateY(${(1 - t) * 100}%); opacity: ${Math.min(1, t * 1.4)};`,
    };
  }
  async function showHistory() {
    await tick();
    details?.focus({ preventScroll: true });
  }
</script>

{#snippet active(node: Node, detail = false)}
  {#if 'target' in node}
    {@const count = node.activeRequests ?? 0}
    {#if node.activeStatus === 'complete' && (detail || count > 0)}
      <span class="whitespace-nowrap {count > 0 ? 'text-nexus-300' : 'text-zinc-300'}">{$_('routeTopology.active', { values: { count } })}</span>
    {:else if detail && node.activeStatus === 'unavailable'}
      <span>{$_('runtime.unavailable')}</span>
    {/if}
  {:else if detail}
    {#if node.reachableActiveStatus === 'complete' && (node.reachableActiveRequests ?? 0) > 0}
      <span class="text-zinc-300" title={$_('routeTopology.reachableHelp')}>{$_('routeTopology.reachableActive', { values: { count: node.reachableActiveRequests } })}</span>
    {:else if node.reachableActiveStatus === 'unavailable'}
      <span title={$_('routeTopology.reachableHelp')}>{$_('runtime.unavailable')}</span>
    {/if}
  {/if}
{/snippet}

{#snippet metric(value: string, label: string, tint = 'text-zinc-200')}
  <span class="border border-carbon-600 bg-carbon-900/85 px-1 font-mono text-2xs tabular-nums {tint}" title={label}>
    <span aria-hidden="true">{value}</span><span class="sr-only">{label}</span>
  </span>
{/snippet}

{#snippet columnTitle(Icon: typeof RouteIcon, key: string, count: number)}
  <h3 class="flex items-center gap-2 {compact ? 'mb-1.5' : 'mb-2'}">
    <span class="inline-flex shrink-0 items-center gap-1.5 border border-carbon-600/80 bg-carbon-900 px-2 py-1 text-xs font-semibold text-zinc-200">
      <Icon class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
      <span>{$_(key)}</span>
    </span>
    <span class="h-px flex-1 bg-carbon-600/70" aria-hidden="true"></span>
    <span class="shrink-0 font-mono text-2xs tabular-nums text-zinc-400">{count}</span>
  </h3>
{/snippet}

{#snippet nodeView(node: Node, anchor = false)}
  {@const health = stateOf(node)}
  {@const isSelected = selectedNode?.id === node.id}
  {@const isRelated = focusRelated.nodeIds.has(node.id)}
  {@const icon = 'path' in node ? RouteIcon : 'name' in node ? Layers : null}
  <div data-topology-card data-topology-node={anchor ? node.id : undefined} use:trackHover={anchor ? node.id : null}
    class="relative z-10 flex min-w-0 items-center border border-l-2 motion-safe:transition-colors
      {compact && anchor ? 'min-h-control-lg' : 'min-h-control-touch'}
      {isSelected ? 'border-nexus-500 border-l-nexus-400 bg-nexus-500/15' : `${statusStripes[health.dot]} ${'name' in node ? 'border-carbon-500/90 bg-carbon-600/65 hover:border-carbon-500 hover:bg-carbon-600/90' : 'border-carbon-500/65 bg-carbon-700 hover:border-carbon-500 hover:bg-carbon-600/75'}`}
      {focusId && !isRelated ? selectedNode ? 'opacity-40' : 'opacity-75' : ''}"
    class:border-dashed={'kind' in node && node.kind === 'missing'}>
    <button type="button" class="flex min-w-0 flex-1 self-stretch flex-col justify-center gap-0.5 px-2.5 text-left focus-visible:z-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500 {compact && anchor ? 'py-1.5' : 'py-2'}"
      aria-pressed={isSelected} onclick={(event) => toggleNode(node.id, event.currentTarget)}>
      <span class="flex w-full min-w-0 items-center gap-1.5">
        {#if icon}{@const Icon = icon}<Icon class="h-3 w-3 shrink-0 text-zinc-400" aria-hidden="true" />{/if}
        <span class="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-zinc-100" title={labelOf(node)}>
          {#if 'displayTarget' in node}
            {@const target = splitTarget(node.displayTarget)}
            {target.host}<span class="font-normal text-zinc-400">{target.path}</span>
          {:else}{labelOf(node)}{/if}
        </span>
        <span class="flex shrink-0 items-center gap-1 whitespace-nowrap empty:hidden">
          {#if 'recordedSummary' in node && node.recordedSummary && node.recordedSummary.totalAttempts > 0}
            {@const records = node.recordedSummary}
            {@const suffix = records.truncated ? '+' : ''}
            {@const total = records.totalAttempts.toLocaleString() + suffix}
            {@render metric(total, $_('routeTopology.routeShortAttempts', { values: { range, count: total } }))}
            {#if records.failedAttempts > 0}
              {@const failed = records.failedAttempts.toLocaleString() + suffix}
              {@render metric(failed, $_('routeTopology.failedShort', { values: { count: failed } }), 'text-red-300')}
            {/if}
          {:else if 'consumerCount' in node}
            {#if node.consumerCount > 1}{@render metric(`${node.consumerCount}×`, $_('routeTopology.sharedConsumers', { values: { count: node.consumerCount } }))}{/if}
            {#if node.depth > 1}{@render metric(`L${node.depth}`, $_('routeTopology.depth', { values: { count: node.depth } }))}{/if}
          {:else if 'instances' in node}
            {#if node.instances.length > 1}{@render metric(`×${node.instances.length}`, $_('routeTopology.endpointPool', { values: { count: node.instances.length } }))}{/if}
            {#if node.activeStatus === 'complete' && (node.activeRequests ?? 0) > 0}
              {@render metric($_('routeTopology.active', { values: { count: node.activeRequests } }), $_('routeTopology.active', { values: { count: node.activeRequests } }), 'text-nexus-300')}
            {/if}
          {/if}
        </span>
      </span>
      {#if health.dot === 'ok'}<span class="sr-only">{$_(health.key)}</span>
      {:else}
        {@const status = [$_(health.key), ...('instances' in node ? [
          ...(node.unhealthyCount > 0 && node.unhealthyCount < node.instances.length ? [$_('routeTopology.unhealthyCount', { values: { count: node.unhealthyCount } })] : []),
          ...(node.degradedCount > 0 && node.degradedCount < node.instances.length ? [$_('routeTopology.degradedCount', { values: { count: node.degradedCount } })] : []),
        ] : [])].join(' · ')}
        <span class="block w-full truncate text-2xs {health.dot === 'danger' ? 'text-red-300' : health.dot === 'warn' ? 'text-amber-300' : 'text-zinc-400'}" title={status}>{status}</span>
      {/if}
    </button>
  </div>
{/snippet}

{#snippet records(rows: readonly RecordedRouteTarget[], showRoute: boolean, stacked = false)}
  {#if rows.length && stacked}
    <ul class="space-y-1.5">
      {#each rows as row (JSON.stringify([row.routePath, row.upstream]))}
        <li class="space-y-1.5 border border-carbon-600/80 bg-carbon-800/80 p-2">
          <div class="flex items-start justify-between gap-2 text-2xs">
            <div class="min-w-0 break-all font-mono">
              <p class="text-zinc-200">{topologyTargetLabel(row.upstream)}</p>
              {#if showRoute}<p class="text-zinc-400">{row.routePath}</p>{/if}
            </div>
            <span class="max-w-[40%] text-right text-zinc-400">{$_(`routeTopology.${row.matchStatus}`)}</span>
          </div>
          <dl class="grid grid-cols-3 gap-x-2 gap-y-1 font-mono text-2xs tabular-nums">
            {#each [['attempts', row.totalAttempts], ['succeeded', row.successAttempts], ['failed', row.failedAttempts], ['cancelled', row.cancelledAttempts], ['pending', row.pendingAttempts], ['failureRate', row.failureRate]] as [key, value] (key)}
              <div class="min-w-0">
                <dt class="text-zinc-500">{$_(`routeTopology.${key}`)}</dt>
                <dd class="break-words {key === 'failed' && typeof value === 'number' && value > 0 ? 'text-red-300' : 'text-zinc-200'}">
                  {typeof value !== 'number' ? '—' : key === 'failureRate' ? `${value.toFixed(1)}%` : value.toLocaleString()}
                </dd>
              </div>
            {/each}
          </dl>
        </li>
      {/each}
    </ul>
  {:else if rows.length}
    <div class="overflow-x-auto">
      <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300">
        <thead class="border-b border-carbon-600 text-zinc-400"><tr>
          {#if showRoute}<th scope="col" class="p-1.5">{$_('routeTopology.route')}</th>{/if}
          <th scope="col" class="p-1.5">{$_('routeTopology.recordedTarget')}</th>
          {#each ['attempts', 'succeeded', 'failed', 'cancelled', 'pending', 'failureRate'] as key (key)}
            <th scope="col" class="whitespace-nowrap p-1.5 text-right">{$_(`routeTopology.${key}`)}</th>
          {/each}
          <th scope="col" class="p-1.5">{$_('routeTopology.configMatch')}</th>
        </tr></thead>
        <tbody>
          {#each rows as row (JSON.stringify([row.routePath, row.upstream]))}
            <tr class="border-b border-carbon-700 align-top">
              {#if showRoute}<td class="break-all p-1.5">{row.routePath}</td>{/if}
              <td class="break-all p-1.5">{topologyTargetLabel(row.upstream)}</td>
              {#each [row.totalAttempts, row.successAttempts, row.failedAttempts, row.cancelledAttempts, row.pendingAttempts] as count}
                <td class="p-1.5 text-right">{count.toLocaleString()}</td>
              {/each}
              <td class="p-1.5 text-right">{row.failureRate == null ? '—' : `${row.failureRate.toFixed(1)}%`}</td>
              <td class="p-1.5">{$_(`routeTopology.${row.matchStatus}`)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="text-xs text-zinc-400">{$_(summary.historyAvailability === 'truncated' ? 'routeTopology.noVisibleHistory' : 'routeTopology.noHistory')}</p>
  {/if}
{/snippet}

{#snippet selectedDetails(node: Node)}
  {@const health = stateOf(node)}
  {@const SelectedIcon = 'path' in node ? RouteIcon : 'name' in node ? Layers : Globe}
  {@const historyRows = 'path' in node ? node.recordedTargets : 'target' in node ? node.matchedRouteRecords : []}
  <header class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-carbon-600/80 bg-carbon-950/75 px-3 py-2">
    <div class="flex min-w-0 items-start gap-2">
      <SelectedIcon class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
      <div class="min-w-0">
        <h3 class="break-all font-mono text-xs font-semibold text-zinc-100">{'target' in node ? topologyTargetLabel(node.target) : labelOf(node)}</h3>
        {#if 'ownerLabel' in node}<p class="break-all text-2xs text-zinc-400">{node.ownerLabel}</p>{/if}
      </div>
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-zinc-400">
      <span class="inline-flex items-center gap-1.5 border border-carbon-600 bg-carbon-900 px-2 py-0.5 text-2xs text-zinc-200"><StatusDot status={health.dot} />{$_(health.key)}</span>
      {#if 'consumerCount' in node && node.consumerCount > 1}
        <span>{$_('routeTopology.sharedConsumers', { values: { count: node.consumerCount } })}</span>
      {/if}
      {#if 'instances' in node && node.instances.length > 1}
        <span>{$_('routeTopology.endpointPool', { values: { count: node.instances.length } })}</span>
      {/if}
      {@render active(node, true)}
      {#if 'target' in node && node.weight !== undefined}<span>{$_('routeTopology.weight', { values: { count: node.weight } })}</span>{/if}
      {#if 'target' in node && node.priority !== undefined}<span>{$_('routeTopology.priority', { values: { count: node.priority } })}</span>{/if}
      {#if node.editHref}
        <a class="inline-flex items-center gap-1 border border-carbon-600 bg-carbon-800 px-2 py-0.5 font-mono text-2xs text-zinc-200 transition-colors hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500" href={node.editHref} aria-label={$_('routeTopology.edit', { values: { name: labelOf(node) } })}>
          <SquarePen class="h-3 w-3" aria-hidden="true" />{$_('common.edit')}
        </a>
      {/if}
    </div>
  </header>
  <div class="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2">
    {#if 'instances' in node && node.instances.length > 1}
      <h4 class="nx-label">{$_('routeTopology.instancesTitle')}</h4>
      {#if narrow}
        <ul class="space-y-1.5" aria-label={$_('routeTopology.instancesTitle')}>
          {#each node.instances as instance, index (instance.id)}
            {@const status = runtimeStatus[instance.circuitState]}
            <li class="space-y-1.5 border border-carbon-600 p-2 font-mono text-2xs text-zinc-300">
              <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                <p class="min-w-0 break-all">#{index + 1}{instance.description ? ` · ${instance.description}` : ''}</p>
                <span class="inline-flex items-center gap-1.5"><StatusDot status={status.dot} />{$_(status.key)}</span>
              </div>
              <dl class="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                <div><dt class="text-zinc-400">{$_('routeTopology.inFlight')}</dt><dd>{instance.activeStatus === 'complete' ? instance.activeRequests : $_('runtime.unavailable')}</dd></div>
                <div><dt class="text-zinc-400">{$_('upstream.weight')}</dt><dd>{instance.weight ?? '—'}</dd></div>
                <div><dt class="text-zinc-400">{$_('upstream.priority')}</dt><dd>{instance.priority ?? '—'}</dd></div>
              </dl>
            </li>
          {/each}
        </ul>
      {:else}
        <div class="overflow-x-auto">
          <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300" aria-label={$_('routeTopology.instancesTitle')}>
            <thead class="border-b border-carbon-600 text-zinc-400"><tr>
              <th scope="col" class="p-1.5">{$_('routeTopology.instance')}</th>
              <th scope="col" class="p-1.5">{$_('routeTopology.status')}</th>
              {#each ['routeTopology.inFlight', 'upstream.weight', 'upstream.priority'] as key (key)}
                <th scope="col" class="whitespace-nowrap p-1.5 text-right">{$_(key)}</th>
              {/each}
            </tr></thead>
            <tbody>
              {#each node.instances as instance, index (instance.id)}
                {@const status = runtimeStatus[instance.circuitState]}
                <tr class="border-b border-carbon-700 align-top">
                  <th scope="row" class="break-all p-1.5 font-normal">#{index + 1}{instance.description ? ` · ${instance.description}` : ''}</th>
                  <td class="p-1.5"><span class="inline-flex items-center gap-1.5"><StatusDot status={status.dot} />{$_(status.key)}</span></td>
                  <td class="p-1.5 text-right">{instance.activeStatus === 'complete' ? instance.activeRequests : $_('runtime.unavailable')}</td>
                  <td class="p-1.5 text-right">{instance.weight ?? '—'}</td>
                  <td class="p-1.5 text-right">{instance.priority ?? '—'}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {/if}
    {#if 'path' in node || 'target' in node}
      {#if summary.historyAvailability === 'unavailable'}
        <p class="text-2xs text-zinc-400">{$_(statsLoading ? 'routeTopology.historyLoading' : 'routeTopology.historyUnavailable')}</p>
      {:else if historyRows.length}
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h4 class="nx-label" title={$_('routeTopology.historyHelp')}>{$_('routeTopology.historyTitle')} · {range}</h4>
          {#if 'path' in node}
            <p class="text-2xs text-zinc-300">{$_(node.recordedSummary?.truncated ? 'routeTopology.partialAttempts' : 'routeTopology.routeAttempts', { values: { count: node.recordedSummary?.totalAttempts ?? 0 } })}</p>
          {/if}
        </div>
        {@render records(historyRows, 'target' in node, narrow)}
      {:else}
        <p class="text-2xs text-zinc-400" title={$_('routeTopology.historyHelp')}>{$_('routeTopology.historyTitle')} · {range} · {$_(summary.historyAvailability === 'truncated' ? 'routeTopology.noVisibleHistory' : 'routeTopology.noHistory')}</p>
      {/if}
    {:else}
      <p class="text-2xs text-zinc-400">{$_('routeTopology.serviceHistory')}</p>
    {/if}
  </div>
{/snippet}

<div class="flex min-w-0 flex-col gap-2 {autoHeight ? '' : 'h-full min-h-0 overflow-hidden'}" bind:this={root} use:measureWidth data-testid="route-topology" data-view={narrow ? 'details' : 'graph'}>
  {#if !$isLoading}
    <div class="shrink-0 space-y-1.5">
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-carbon-600/80 pb-2">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-zinc-300">
          <span>{$_('routeTopology.counts', { values: { routes: summary.routeCount, services: summary.serviceCount, endpoints: summary.endpointCount } })}</span>
          {#if summary.sharedServiceCount}<span class="text-zinc-400">{$_('routeTopology.shared', { values: { count: summary.sharedServiceCount } })}</span>{/if}
          {#if summary.unhealthyEndpointCount}<span class="text-red-300">{$_('routeTopology.unhealthyCount', { values: { count: summary.unhealthyEndpointCount } })}</span>{/if}
          {#if summary.degradedEndpointCount}<span class="text-amber-300">{$_('routeTopology.degradedCount', { values: { count: summary.degradedEndpointCount } })}</span>{/if}
          {#if summary.missingServiceCount}<span class="text-red-300">{$_('routeTopology.missingCount', { values: { count: summary.missingServiceCount } })}</span>{/if}
          {#if summary.cycleCount}<span class="text-red-300">{$_('routeTopology.cycleCount', { values: { count: summary.cycleCount } })}</span>{/if}
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          {#if visibleRoutes.length}
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-zinc-400">
              {#each legend as [stripe, key] (key)}
                <span class="inline-flex items-center gap-1.5"><span aria-hidden="true" class="inline-block h-2.5 w-0.5 shrink-0 {stripe}"></span>{$_(`routeTopology.${key}`)}</span>
              {/each}
              {#if !narrow}
                <span class="inline-flex items-center gap-1.5" title={$_('routeTopology.liveFlowHelp')}>
                  <svg class="h-2 w-5 text-nexus-400" viewBox="0 0 20 8" aria-hidden="true">
                    <path d="M0 4H20" stroke="currentColor" stroke-width="1.8" stroke-dasharray="6 6" />
                  </svg>
                  {$_('routeTopology.liveFlow')}
                </span>
              {:else}
                <span>{$_('routeTopology.detailsMode')}</span>
              {/if}
            </div>
          {/if}
          {#if hasIssues || eligibleRoutes.length > routeLimit}
            <div class="flex flex-wrap items-center gap-1">
              {#if hasIssues}
                <Button size="sm" variant={issuesOnly ? 'outline' : 'ghost'} aria-pressed={issuesOnly} onclick={() => { issuesOnly = !issuesOnly; void closeSelected(); }}>{$_('routeTopology.onlyIssues')}</Button>
              {/if}
              {#if eligibleRoutes.length > routeLimit}
                <Button size="sm" variant="ghost" aria-expanded={expanded} onclick={() => { expanded = !expanded; void closeSelected(); }}>
                  {expanded ? $_('routeTopology.collapse', { values: { count: routeLimit } }) : $_('routeTopology.expand', { values: { count: eligibleRoutes.length } })}
                </Button>
              {/if}
            </div>
          {/if}
        </div>
      </div>
      {#if !expanded && eligibleRoutes.length > routeLimit}
        <p class="text-2xs text-zinc-400">{$_('routeTopology.clipped', { values: { count: routeLimit } })}</p>
      {/if}
      {#if statsLoading && summary.historyAvailability === 'unavailable'}
        <p class="text-xs text-zinc-400">{$_('routeTopology.historyLoading')}</p>
      {:else if summary.historyAvailability === 'unavailable'}
        <p class="text-xs text-zinc-400">{$_('routeTopology.historyUnavailable')}</p>
      {:else if summary.historyAvailability === 'truncated'}
        <p class="text-xs text-amber-300">{$_('routeTopology.historyTruncated', { values: { limit: summary.historyLimit ?? 0 } })}</p>
      {:else if !model.routes.some(route => route.recordedTargets.length)}
        <p class="text-xs text-zinc-400">{$_('routeTopology.noHistory')}</p>
      {/if}
      {#if summary.unattributedAttempts}
        <p class="text-xs text-zinc-400">{$_('routeTopology.unattributed', { values: { count: summary.unattributedAttempts } })}</p>
      {/if}
    </div>

    {#if !visibleRoutes.length}
      <p class="py-3 text-sm text-zinc-400">{$_('routeTopology.noRoutes')}</p>
    {:else}
      <div class="relative flex flex-col {autoHeight ? '' : 'min-h-0 flex-1 overflow-hidden'}">
        {#if narrow}
          <div class="pr-0.5 {autoHeight ? '' : 'min-h-0 flex-1 overflow-y-auto'}">
            <div class="grid gap-1.5">
              {#each visibleRoutes as route (route.id)}
                <details class="border border-carbon-600 bg-carbon-900/40">
                  <summary class="cursor-pointer break-all px-2.5 py-2 font-mono text-xs text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500">
                    {route.path} · {$_(stateOf(route).key)}
                  </summary>
                  <div class="space-y-2 px-2.5 pb-2.5">
                    {@render nodeView(route)}
                    {#each collect([route.id]).edges as edge (edge.id)}
                      {@const source = nodeById.get(edge.fromId)}
                      {@const target = nodeById.get(edge.toId)}
                      {#if source && target}
                        <div>
                          <p class="mb-0.5 break-all text-2xs {edge.missingTarget || edge.isCycle ? 'text-red-300' : 'text-zinc-400'}">
                            {labelOf(source)} → {labelOf(target)}{edge.isCycle ? ` · ${$_('routeTopology.cycle')}` : ''}
                          </p>
                          {@render nodeView(target)}
                        </div>
                      {/if}
                    {/each}
                    {#if route.recordedTargets.length}
                      <Button size="sm" variant="ghost" onclick={(event) => openHistory(route.id, event.currentTarget instanceof HTMLElement ? event.currentTarget : null)}>{$_('routeTopology.historyTitle')} · {range}</Button>
                    {/if}
                  </div>
                </details>
              {/each}
            </div>
          </div>
        {:else}
          <div class="relative flex min-w-0 flex-col px-1 py-1.5 {autoHeight ? '' : 'min-h-0 flex-1 overflow-auto'}" use:measureViewport>
            <div bind:this={canvas} class="relative mx-auto {autoHeight ? '' : 'my-auto'} grid w-full shrink-0 items-start justify-between {visibleServices.length
              ? 'max-w-[1080px] grid-cols-[minmax(0,232px)_minmax(0,208px)_minmax(0,304px)] gap-x-8'
              : 'max-w-[820px] grid-cols-[minmax(0,248px)_minmax(0,320px)] gap-x-10'}">
              <svg class="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible" aria-hidden="true">
                {#each lines as line (line.edge.id)}
                  {@const emphasized = focusRelated.edgeIds.has(line.edge.id)}
                  {@const { isCycle, missingTarget } = line.edge}
                  {@const opacity = edgeOpacity(emphasized)}
                  {#if activeEdges.has(line.edge.id)}
                    <g {opacity}>
                      <path d={line.path} fill="none" stroke="currentColor" stroke-width={emphasized ? 2.4 : 1.8} class="text-nexus-500/35" />
                      <path d={line.path} fill="none" stroke="currentColor" stroke-width={emphasized ? 2.4 : 1.8}
                        stroke-dasharray="6 6" class="topology-live-flow text-nexus-400" />
                    </g>
                  {:else}
                    <path d={line.path} fill="none" stroke="currentColor" stroke-width={emphasized ? 2 : 1.25}
                      stroke-dasharray={isCycle ? '4 4' : undefined}
                      class={isCycle || missingTarget ? 'text-red-400' : emphasized ? 'text-nexus-400' : 'text-zinc-500/75'}
                      {opacity} />
                  {/if}
                {/each}
              </svg>
              <div class="min-w-0 {compact ? 'space-y-1' : 'space-y-1.5'}">
                {@render columnTitle(RouteIcon, 'routeTopology.routes', ordered.routes.length)}
                {#each ordered.routes as route (route.id)}{@render nodeView(route, true)}{/each}
              </div>
              {#if visibleServices.length}
                <div class="min-w-0 {compact ? 'space-y-1' : 'space-y-1.5'}">
                  {@render columnTitle(Layers, 'routeTopology.services', ordered.services.length)}
                  {#each ordered.services as service (service.id)}{@render nodeView(service, true)}{/each}
                </div>
              {/if}
              <div class="min-w-0 {compact ? 'space-y-1' : 'space-y-1.5'}">
                {@render columnTitle(Globe, 'routeTopology.endpoints', ordered.endpoints.length)}
                {#each ordered.endpoints as endpoint (endpoint.id)}{@render nodeView(endpoint, true)}{/each}
                {#if !visibleEndpoints.length}<p class="text-xs text-zinc-500">{$_('runtime.notApplicable')}</p>{/if}
              </div>
              <svg class="pointer-events-none absolute inset-0 z-20 h-full w-full overflow-visible" aria-hidden="true">
                {#each ports as [key, port] (key)}
                  <circle cx={port.x} cy={port.y} r="2.5" stroke="currentColor" opacity={port.opacity}
                    class={port.rank === 3 ? 'fill-current text-nexus-400' : port.rank === 2 ? 'fill-carbon-800 text-red-400' : port.rank === 1 ? 'fill-carbon-800 text-nexus-400' : 'fill-carbon-800 text-zinc-400/80'} />
                {/each}
              </svg>
            </div>
          </div>
        {/if}

        {#if autoHeight}
          <div class="pointer-events-none fixed inset-x-0 bottom-0 z-30 overflow-hidden px-4 pb-3 pt-2 sm:px-6">
            <div class="mx-auto w-full max-w-screen-xl px-4">
              {#if selectedNode}
                <section bind:this={details} transition:slideSheet tabindex="-1" aria-label={$_('routeTopology.selectedDetails')}
                  class="pointer-events-auto flex max-h-[min(55dvh,28rem)] min-h-0 flex-col overflow-hidden {detailsSurface}">
                  {@render selectedDetails(selectedNode)}
                </section>
              {/if}
            </div>
          </div>
        {:else if selectedNode}
          <section bind:this={details} transition:slideSheet tabindex="-1" aria-label={$_('routeTopology.selectedDetails')}
            class="absolute inset-x-2 bottom-2 z-30 flex max-h-[55%] min-h-0 flex-col overflow-hidden {detailsSurface}">
            {@render selectedDetails(selectedNode)}
          </section>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .topology-live-flow {
    animation: topology-live-flow 0.9s linear infinite;
  }

  @keyframes topology-live-flow {
    from { stroke-dashoffset: 12; }
    to { stroke-dashoffset: 0; }
  }

  @media (prefers-reduced-motion: reduce) {
    .topology-live-flow { animation: none; }
  }
</style>
