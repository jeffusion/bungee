<script lang="ts">
  import { _ } from '$i18n';
  import * as Sheet from '$components/ui/sheet';
  import { StatusDot } from '$components/industrial';
  import { pluginList } from '$stores/plugins';
  import Monitor from 'lucide-svelte/icons/monitor';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Layers from 'lucide-svelte/icons/layers';
  import Globe from 'lucide-svelte/icons/globe';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import { runtimeStatus } from '$api/runtime';
  import type { TimeRange } from '$types';
  import {
    topologyTargetLabel,
    type RecordedRouteTarget,
    type RouteTopologyModel,
    type TopologyClient,
    type TopologyEdge,
    type TopologyEndpoint,
    type TopologyRoute,
    type TopologyService,
  } from '$utils/route-topology';

  export type TopologyNode = TopologyClient | TopologyRoute | TopologyService | TopologyEndpoint;

  export interface TopologyNodeSelection {
    readonly nodeId: string;
    readonly node: TopologyNode;
    readonly model: RouteTopologyModel;
    readonly range: TimeRange;
    readonly statsLoading: boolean;
    readonly trigger: HTMLElement | null;
  }

  let {
    selection = $bindable<TopologyNodeSelection | null>(null),
  }: {
    selection?: TopologyNodeSelection | null;
  } = $props();

  const healthDots = { healthy: 'ok', degraded: 'warn', mixed: 'warn', unhealthy: 'danger', unknown: 'idle', neutral: 'idle', empty: 'idle' } as const;

  let open = $state(false);
  let active = $state<TopologyNodeSelection | null>(null);

  $effect(() => {
    if (selection) {
      active = selection;
      open = true;
    } else {
      open = false;
    }
  });

  function handleOpenChange(next: boolean) {
    open = next;
    if (!next && selection !== null) selection = null;
  }

  const hasRequestLogsPage = $derived(
    $pluginList.some(plugin => plugin.name === 'request-logs' && plugin.enabled !== false
      && plugin.metadata?.contributes?.navigation?.some(page => page.path === '/logs')),
  );

  function isClientNode(node: TopologyNode): node is TopologyClient { return 'ipCount' in node; }
  function isRouteNode(node: TopologyNode): node is TopologyRoute { return 'path' in node; }
  function isServiceNode(node: TopologyNode): node is TopologyService { return 'name' in node; }
  function isEndpointNode(node: TopologyNode): node is TopologyEndpoint { return 'target' in node; }

  function splitTarget(target: string) {
    const slash = target.indexOf('/');
    return slash > 0 ? { host: target.slice(0, slash), path: target.slice(slash) } : { host: target, path: '' };
  }

  function labelOf(node: TopologyNode): string {
    if (isClientNode(node)) {
      if (node.kind === 'idle') return $_('routeTopology.clientIdle');
      if (node.kind === 'aggregate') return $_('routeTopology.clientOthers', { values: { count: node.ipCount } });
      return node.label;
    }
    if (isRouteNode(node)) return node.path;
    if (isServiceNode(node)) return node.name;
    return node.displayTarget;
  }

  function stateOf(node: TopologyNode) {
    if (isClientNode(node)) {
      if (node.activeRequests > 0) return { dot: 'idle' as const, key: 'routeTopology.inFlight' };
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

  function logsDrilldownHref(node: TopologyNode, range: TimeRange): string | null {
    if (!hasRequestLogsPage) return null;
    const hours = range === '24h' ? '24' : range === '12h' ? '12' : '1';
    if (isRouteNode(node) && node.kind !== 'missing_route') {
      return `/#/extensions/request-logs/logs?searchTerm=${encodeURIComponent(node.path)}&hours=${hours}`;
    }
    if (isEndpointNode(node)) {
      const host = splitTarget(topologyTargetLabel(node.target, true)).host;
      if (host) return `/#/extensions/request-logs/logs?searchTerm=${encodeURIComponent(host)}&hours=${hours}`;
    }
    return null;
  }

  const nodeById = $derived.by(() => {
    const model = active?.model;
    if (!model) return new Map<string, TopologyNode>();
    return new Map<string, TopologyNode>([...model.clients, ...model.routes, ...model.services, ...model.endpoints].map(n => [n.id, n]));
  });

  function focusPeer(peerId: string) {
    if (!active) return;
    const peer = nodeById.get(peerId);
    if (!peer) return;
    selection = { ...active, nodeId: peerId, node: peer };
  }
</script>

{#snippet records(rows: readonly RecordedRouteTarget[], showRoute: boolean, availability: 'complete' | 'truncated' | 'unavailable')}
  {#if rows.length}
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
    <p class="text-xs text-zinc-400">{$_(availability === 'truncated' ? 'routeTopology.noVisibleHistory' : 'routeTopology.noHistory')}</p>
  {/if}
{/snippet}

{#snippet dispatchRelationList(titleKey: string, items: readonly TopologyEdge[], directionMode: 'outgoing' | 'incoming')}
  {#if items.length}
    <div class="space-y-1.5">
      <h4 class="nx-label">{$_(titleKey)}</h4>
      <ul class="space-y-1.5">
        {#each items as edge (edge.id)}
          {@const peerId = directionMode === 'outgoing' ? edge.toId : edge.fromId}
          {@const peer = nodeById.get(peerId)}
          <li class="flex flex-wrap items-center gap-x-2 gap-y-1 border border-carbon-600/80 bg-carbon-900 px-2.5 py-1.5 font-mono text-2xs text-zinc-300">
            <span class="border border-carbon-500 bg-carbon-950 px-1.5 py-0.5 text-zinc-200">{edge.dispatch?.pluginName}</span>
            {#if peer}
              <button type="button" class="text-left text-zinc-100 underline-offset-2 hover:text-nexus-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
                onclick={() => focusPeer(peerId)}>
                {directionMode === 'outgoing' ? '→ ' : '← '}{labelOf(peer)}
              </button>
            {/if}
            {#if edge.dispatch}
              <span class="text-zinc-400">{$_('routeTopology.dispatchBindingCount', { values: { count: edge.dispatch.bindingCount } })}</span>
              {#if edge.dispatch.protocols.length}<span class="text-zinc-500">{edge.dispatch.protocols.join(', ')}</span>{/if}
            {/if}
            {#if edge.stats && edge.stats.totalCount > 0}
              <span class="border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 tabular-nums text-zinc-200">
                {edge.stats.totalCount.toLocaleString()} req · {edge.stats.avgDurationMs}ms{#if edge.stats.failedCount > 0}<span class="text-red-300"> · {edge.stats.failedCount} err</span>{/if}
              </span>
            {/if}
            {#if edge.missingTarget}<span class="text-red-300">{$_(edge.kind.endsWith('_route') ? 'routeTopology.dispatchMissingRoute' : 'routeTopology.missing')}</span>{/if}
            {#if edge.isCycle}<span class="text-red-300">{$_('routeTopology.cycle')}</span>{/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
{/snippet}

<Sheet.Root open={open} onOpenChange={handleOpenChange} preventScroll closeFocus={() => active?.trigger ?? null}>
  <Sheet.Content
    side="right"
    class="flex !h-dvh !w-full !max-w-2xl !gap-0 !p-0 flex-col overflow-hidden border-carbon-600 bg-carbon-950 shadow-industrial-lg"
    closeLabel={$_('common.close')}
    closeClass="!right-5 !top-3 flex h-8 w-8 items-center justify-center border border-carbon-500 text-zinc-400 !opacity-100"
    aria-label={$_('routeTopology.selectedDetails')}
    onClosed={() => { if (!open) active = null; }}
  >
    {#if active}
      {@const node = active.node}
      {@const model = active.model}
      {@const range = active.range}
      {@const health = stateOf(node)}
      {@const SelectedIcon = isClientNode(node) ? Monitor : isRouteNode(node) ? RouteIcon : isServiceNode(node) ? Layers : Globe}
      {@const historyRows = isRouteNode(node) ? node.recordedTargets : isEndpointNode(node) ? node.matchedRouteRecords : []}
      {@const outgoingDispatches = model.edges.filter(edge => edge.dispatch && edge.fromId === node.id)}
      {@const incomingDispatches = model.edges.filter(edge => edge.dispatch && edge.toId === node.id)}
      {@const routeClientEdges = isRouteNode(node) ? model.edges.filter(edge => edge.kind === 'client_route' && edge.toId === node.id) : []}
      {@const relatedEdgeStats = model.edges.filter(edge => edge.kind !== 'client_route' && (edge.fromId === node.id || edge.toId === node.id) && edge.stats && edge.stats.totalCount > 0)}
      {@const logsHref = logsDrilldownHref(node, range)}
      {@const titleText = isEndpointNode(node) ? topologyTargetLabel(node.target) : labelOf(node)}

      <header class="flex shrink-0 items-center justify-between gap-3 border-b border-carbon-600 bg-carbon-900 px-5 py-3 pr-16">
        <div class="flex min-w-0 items-center gap-2.5">
          <span class="nx-stripe" aria-hidden="true"></span>
          <SelectedIcon class="h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
          <div class="flex min-w-0 flex-col leading-tight">
            <span class="nx-label-sm">// {$_('routeTopology.selectedDetails')}</span>
            <Sheet.Title class="truncate font-mono text-sm font-semibold text-zinc-50" title={titleText}>{titleText}</Sheet.Title>
          </div>
        </div>
      </header>

      <div class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-carbon-600 bg-carbon-900/60 px-5 py-2.5 text-2xs text-zinc-400">
        <div class="flex flex-wrap items-center gap-2">
          <span class="inline-flex items-center gap-1.5 border border-carbon-600 bg-carbon-950 px-2 py-0.5 text-zinc-200">
            <StatusDot status={health.dot} />{$_(health.key)}
          </span>
          {#if isEndpointNode(node) && node.ownerLabel}<span class="break-all font-mono text-zinc-400">{node.ownerLabel}</span>{/if}
          {#if isServiceNode(node) && node.consumerCount > 1}
            <span class="font-mono">{$_('routeTopology.sharedConsumers', { values: { count: node.consumerCount } })}</span>
          {/if}
          {#if isEndpointNode(node) && node.instances.length > 1}
            <span class="font-mono">{$_('routeTopology.endpointPool', { values: { count: node.instances.length } })}</span>
          {/if}
          {#if isRouteNode(node) && (node.directIngressRequests > 0 || node.internalDispatchRequests > 0)}
            <span class="font-mono text-zinc-300">
              {$_('routeTopology.directIngressCount', { values: { count: node.directIngressRequests.toLocaleString() } })} · {$_('routeTopology.internalDispatchCount', { values: { count: node.internalDispatchRequests.toLocaleString() } })}
            </span>
          {/if}
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          {#if logsHref}
            <a class="inline-flex items-center gap-1 border border-carbon-500 bg-carbon-800 px-2.5 py-1 font-mono text-2xs text-zinc-200 transition-colors hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
              href={logsHref} onclick={() => handleOpenChange(false)}>
              <ExternalLink class="h-3 w-3" aria-hidden="true" />{$_('routeTopology.viewLogs')}
            </a>
          {/if}
          {#if node.editHref}
            <a class="inline-flex items-center gap-1 border border-carbon-500 bg-carbon-800 px-2.5 py-1 font-mono text-2xs text-zinc-200 transition-colors hover:border-nexus-500/70 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500"
              href={node.editHref} onclick={() => handleOpenChange(false)} aria-label={$_('routeTopology.edit', { values: { name: labelOf(node) } })}>
              <SquarePen class="h-3 w-3" aria-hidden="true" />{$_('common.edit')}
            </a>
          {/if}
        </div>
      </div>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {#if isClientNode(node) && node.memberIps?.length}
          <div class="space-y-1.5">
            <h4 class="nx-label">{$_('routeTopology.clientMembersTitle')} · {range}</h4>
            <div class="overflow-x-auto border border-carbon-600/80 bg-carbon-900">
              <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300">
                <thead class="border-b border-carbon-600 text-zinc-400"><tr>
                  <th scope="col" class="p-2">{$_('routeTopology.clientIp')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.attempts')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.failed')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.inFlight')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.avgLatency')}</th>
                </tr></thead>
                <tbody>
                  {#each node.memberIps as member (member.ip)}
                    <tr class="border-b border-carbon-700 last:border-b-0">
                      <td class="p-2">{member.ip}</td>
                      <td class="p-2 text-right">{member.totalRequests.toLocaleString()}</td>
                      <td class="p-2 text-right {member.failedRequests > 0 ? 'text-red-300' : ''}">{member.failedRequests.toLocaleString()}</td>
                      <td class="p-2 text-right {member.activeRequests > 0 ? 'text-nexus-300' : ''}">{member.activeRequests}</td>
                      <td class="p-2 text-right">{member.totalRequests ? `${member.avgDurationMs}ms` : '—'}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        {@render dispatchRelationList('routeTopology.dispatchesToTitle', outgoingDispatches, 'outgoing')}
        {@render dispatchRelationList('routeTopology.dispatchedByTitle', incomingDispatches, 'incoming')}

        {#if routeClientEdges.length}
          <div class="space-y-1.5">
            <h4 class="nx-label">{$_('routeTopology.routeClientsTitle')} · {range}</h4>
            <div class="overflow-x-auto border border-carbon-600/80 bg-carbon-900">
              <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300">
                <thead class="border-b border-carbon-600 text-zinc-400"><tr>
                  <th scope="col" class="p-2">{$_('routeTopology.clientIp')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.attempts')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.failed')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.avgLatency')}</th>
                </tr></thead>
                <tbody>
                  {#each routeClientEdges as edge (edge.id)}
                    {@const client = nodeById.get(edge.fromId)}
                    <tr class="border-b border-carbon-700 last:border-b-0">
                      <td class="p-2">{client ? labelOf(client) : edge.fromId}</td>
                      <td class="p-2 text-right">{(edge.stats?.totalCount ?? 0).toLocaleString()}</td>
                      <td class="p-2 text-right {(edge.stats?.failedCount ?? 0) > 0 ? 'text-red-300' : ''}">{(edge.stats?.failedCount ?? 0).toLocaleString()}</td>
                      <td class="p-2 text-right">{edge.stats?.totalCount ? `${edge.stats.avgDurationMs}ms` : '—'}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        {#if relatedEdgeStats.length}
          <div class="space-y-1.5">
            <h4 class="nx-label">{$_('routeTopology.edgeMetricsTitle')} · {range}</h4>
            <div class="overflow-x-auto border border-carbon-600/80 bg-carbon-900">
              <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300">
                <thead class="border-b border-carbon-600 text-zinc-400"><tr>
                  <th scope="col" class="p-2">{$_('routeTopology.edgePath')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.attempts')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.failed')}</th>
                  <th scope="col" class="p-2 text-right">{$_('routeTopology.avgLatency')}</th>
                </tr></thead>
                <tbody>
                  {#each relatedEdgeStats as edge (edge.id)}
                    {@const src = nodeById.get(edge.fromId)}
                    {@const dst = nodeById.get(edge.toId)}
                    <tr class="border-b border-carbon-700 last:border-b-0">
                      <td class="break-all p-2">
                        {src ? labelOf(src) : edge.fromId} → {dst ? labelOf(dst) : edge.toId}{#if edge.dispatch}<span class="ml-1.5 text-zinc-400">[{edge.dispatch.pluginName}]</span>{/if}
                      </td>
                      <td class="p-2 text-right">{edge.stats!.totalCount.toLocaleString()}</td>
                      <td class="p-2 text-right {edge.stats!.failedCount > 0 ? 'text-red-300' : ''}">{edge.stats!.failedCount.toLocaleString()}</td>
                      <td class="p-2 text-right">{edge.stats!.avgDurationMs}ms</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}

        {#if isEndpointNode(node) && node.instances.length > 1}
          <div class="space-y-1.5">
            <h4 class="nx-label">{$_('routeTopology.instancesTitle')}</h4>
            <div class="overflow-x-auto border border-carbon-600/80 bg-carbon-900">
              <table class="w-full border-collapse text-left font-mono text-2xs tabular-nums text-zinc-300" aria-label={$_('routeTopology.instancesTitle')}>
                <thead class="border-b border-carbon-600 text-zinc-400"><tr>
                  <th scope="col" class="p-2">{$_('routeTopology.instance')}</th>
                  <th scope="col" class="p-2">{$_('routeTopology.status')}</th>
                  {#each ['routeTopology.inFlight', 'upstream.weight', 'upstream.priority'] as key (key)}
                    <th scope="col" class="whitespace-nowrap p-2 text-right">{$_(key)}</th>
                  {/each}
                </tr></thead>
                {#each node.ownerType === 'shared' ? node.owners : [node] as owner (owner.id)}
                <tbody>
                  {#if node.ownerType === 'shared'}
                    {@const ownerName = `${$_(owner.ownerType === 'route' ? 'routeTopology.route' : 'routeTopology.service')} · ${owner.ownerLabel}`}
                    <tr class="border-y border-carbon-600 bg-carbon-800">
                      <th scope="rowgroup" colspan="5" class="p-2 font-normal">
                        <div class="flex items-center justify-between gap-2">
                          <span class="break-all text-zinc-200">{ownerName}</span>
                          {#if owner.editHref}
                            <a class="inline-flex shrink-0 items-center gap-1 text-nexus-300 hover:underline focus-visible:outline-nexus-500"
                              href={owner.editHref} onclick={() => handleOpenChange(false)} aria-label={$_('routeTopology.edit', { values: { name: ownerName } })}>
                              <SquarePen class="h-3 w-3" aria-hidden="true" />{$_('common.edit')}
                            </a>
                          {/if}
                        </div>
                      </th>
                    </tr>
                  {/if}
                  {#each owner.instances as instance, index (instance.id)}
                    {@const status = runtimeStatus[instance.circuitState]}
                    <tr class="border-b border-carbon-700 align-top last:border-b-0">
                      <th scope="row" class="break-all p-2 font-normal">#{index + 1}{instance.description ? ` · ${instance.description}` : ''}</th>
                      <td class="p-2"><span class="inline-flex items-center gap-1.5"><StatusDot status={status.dot} />{$_(status.key)}</span></td>
                      <td class="p-2 text-right">{instance.activeStatus === 'complete' ? instance.activeRequests : $_('runtime.unavailable')}</td>
                      <td class="p-2 text-right">{instance.weight ?? '—'}</td>
                      <td class="p-2 text-right">{instance.priority ?? '—'}</td>
                    </tr>
                  {/each}
                </tbody>
                {/each}
              </table>
            </div>
          </div>
        {/if}

        {#if isRouteNode(node) || isEndpointNode(node)}
          {#if model.summary.historyAvailability === 'unavailable'}
            <p class="text-xs text-zinc-400">{$_(active.statsLoading ? 'routeTopology.historyLoading' : 'routeTopology.historyUnavailable')}</p>
          {:else if historyRows.length}
            <div class="space-y-1.5">
              <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h4 class="nx-label" title={$_('routeTopology.historyHelp')}>{$_('routeTopology.historyTitle')} · {range}</h4>
                {#if isRouteNode(node)}
                  <p class="font-mono text-2xs text-zinc-300">
                    {$_(node.recordedSummary?.truncated ? 'routeTopology.partialAttempts' : 'routeTopology.routeAttempts', { values: { count: node.recordedSummary?.totalAttempts ?? 0 } })}
                    {#if node.recordedSummary?.failedAttempts}
                      <span class="text-red-300"> · {$_('routeTopology.failedShort', { values: { count: node.recordedSummary.failedAttempts } })}</span>
                    {/if}
                  </p>
                {/if}
              </div>
              <div class="border border-carbon-600/80 bg-carbon-900">
                {@render records(historyRows, isEndpointNode(node), model.summary.historyAvailability)}
              </div>
            </div>
          {:else if !relatedEdgeStats.length}
            <p class="text-xs text-zinc-400" title={$_('routeTopology.historyHelp')}>{$_('routeTopology.historyTitle')} · {range} · {$_(model.summary.historyAvailability === 'truncated' ? 'routeTopology.noVisibleHistory' : 'routeTopology.noHistory')}</p>
          {/if}
        {:else if isServiceNode(node) && !relatedEdgeStats.length}
          <p class="text-xs text-zinc-400">{$_('routeTopology.serviceHistory')}</p>
        {/if}
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>
