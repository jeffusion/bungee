<!--
  RouteInspectorBay — Border-flat, zero-nested-card live oscilloscope inspector
  rendered inside the on-demand RouteInspectorDrawer across all viewports.
  Uses hairline carbon dividers, authentic MetricBar scale, and native Tabs to keep
  the default overview scannable within one viewport even for 16+ endpoint routes.
-->
<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import Check from 'lucide-svelte/icons/check';
  import Copy from 'lucide-svelte/icons/copy';
  import EllipsisVertical from 'lucide-svelte/icons/ellipsis-vertical';
  import Plug from 'lucide-svelte/icons/plug';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import Table2 from 'lucide-svelte/icons/table-2';
  import { _, isLoading } from '$i18n';
  import type { Route, Service } from '$api/routes';
  import type { EndpointProviderIndex } from '$api/endpoint-providers';
  import type { RuntimeUpstreamsResponse } from '$api/runtime';
  import { formatLastUsed } from '$api/runtime-presentation';
  import { getPluginText } from '$utils/plugin-i18n';
  import { copyToClipboard } from '$utils/clipboard';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import type { RouteConsoleRow } from '$components/domain/route/RouteRackItem.svelte';
  import { BDropdownAction, MetricBar, StatusBadge, StatusDot } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import * as Tabs from '$components/ui/tabs';
  import {
    collectRouteInspectorTargets,
    type RouteInspectorNodeState,
    type RouteInspectorTargetNode,
    type ServiceHealthAggregate,
  } from '$utils/route-service-view-model';

  interface Props {
    row: RouteConsoleRow;
    services: Service[];
    runtime: RuntimeUpstreamsResponse | null;
    providerIndex?: EndpointProviderIndex;
    duplicating?: boolean;
    deleting?: boolean;
    canDuplicate?: boolean;
    headerExtra?: Snippet;
    onEdit: (path: string, section?: string) => void;
    onGotoFeature: (path: string, section: string) => void;
    onSelectPeer: (route: Route) => void;
    onOpenFullTable: (route: Route) => void;
    onDuplicate: (route: Route) => void;
    onDelete: (route: Route) => void;
  }

  let {
    row,
    services,
    runtime,
    providerIndex = new Map(),
    duplicating = false,
    deleting = false,
    canDuplicate = true,
    headerExtra,
    onEdit,
    onGotoFeature,
    onSelectPeer,
    onOpenFullTable,
    onDuplicate,
    onDelete,
  }: Props = $props();

  onDestroy(() => {
    clearTimeout(copyTimer);
  });

  type InspectorTab = 'overview' | 'upstreams';
  type NodeFilter = 'all' | 'issues' | 'active' | 'disabled';

  const OVERVIEW_NODE_LIMIT = 5;

  let activeTab = $state<InspectorTab>('overview');
  let nodeFilter = $state<NodeFilter>('all');
  let copyState = $state<'idle' | 'copied' | 'failed'>('idle');
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const targetKindLabelKeys = {
    service: 'routes.filters.targetType.service',
    mixed: 'routes.filters.targetType.mixed',
    custom_endpoints: 'routes.filters.targetType.custom',
    direct_response: 'routes.filters.targetType.direct',
    missing_service: 'routes.filters.targetType.missing',
    empty: 'routes.filters.targetType.empty',
  } as const;

  const modeBadgeVariants = {
    service: 'info',
    mixed: 'info',
    direct_response: 'info',
    missing_service: 'fault',
    custom_endpoints: 'muted',
    empty: 'muted',
  } as const;

  const healthDotStatus = {
    healthy: 'ok',
    degraded: 'warn',
    mixed: 'warn',
    unknown: 'idle',
    unhealthy: 'danger',
    neutral: 'idle',
    empty: 'idle',
  } as const;

  const healthTextClass = {
    healthy: 'text-emerald-300',
    degraded: 'text-amber-300',
    mixed: 'text-amber-300',
    unknown: 'text-zinc-400',
    unhealthy: 'text-red-300',
    neutral: 'text-zinc-400',
    empty: 'text-zinc-500',
  } as const;

  const nodeDotStatus: Record<RouteInspectorNodeState, 'ok' | 'warn' | 'danger' | 'idle'> = {
    missing: 'danger',
    unhealthy: 'danger',
    halfOpen: 'warn',
    mixed: 'warn',
    unknown: 'idle',
    healthy: 'ok',
    disabled: 'idle',
  };

  const nodeStateTextClass: Record<RouteInspectorNodeState, string> = {
    missing: 'text-red-300',
    unhealthy: 'text-red-300',
    halfOpen: 'text-amber-300',
    mixed: 'text-amber-300',
    unknown: 'text-zinc-400',
    healthy: 'text-emerald-300',
    disabled: 'text-zinc-500',
  };

  const inspectorNodes = $derived(
    collectRouteInspectorTargets(row.route, services, runtime, providerIndex)
  );

  const hasUpstreamsTab = $derived(
    row.target.kind !== 'direct_response' &&
      row.target.kind !== 'empty' &&
      inspectorNodes.length > 0
  );

  const hasIssueNodes = $derived(
    inspectorNodes.some((node) => node.state === 'missing' || node.state === 'unhealthy' || node.state === 'halfOpen' || node.state === 'mixed')
  );
  const hasActiveNodes = $derived(inspectorNodes.some((node) => (node.activeRequests ?? 0) > 0));
  const hasDisabledNodes = $derived(inspectorNodes.some((node) => node.state === 'disabled'));
  const showNodeFilterBar = $derived(
    inspectorNodes.length > OVERVIEW_NODE_LIMIT || hasIssueNodes || hasDisabledNodes || hasActiveNodes
  );

  const filteredInspectorNodes = $derived.by(() => {
    if (nodeFilter === 'all') return inspectorNodes;
    if (nodeFilter === 'issues') {
      return inspectorNodes.filter(
        (node) => node.state === 'missing' || node.state === 'unhealthy' || node.state === 'halfOpen' || node.state === 'mixed'
      );
    }
    if (nodeFilter === 'active') {
      return inspectorNodes.filter((node) => (node.activeRequests ?? 0) > 0);
    }
    return inspectorNodes.filter((node) => node.state === 'disabled');
  });

  const missingServiceRefs = $derived(
    row.serviceTargets.filter((item) => item.name === undefined)
  );

  const stripeClass = $derived.by(() => {
    if (row.target.kind === 'missing_service' || row.healthAgg.state === 'unhealthy') return 'nx-stripe-red';
    if (row.healthAgg.state === 'degraded' || row.healthAgg.state === 'mixed') return 'nx-stripe-amber';
    if (row.healthAgg.state === 'healthy') return 'nx-stripe-emerald';
    return 'nx-stripe-zinc';
  });

  const metricSegments = $derived.by(() => {
    if ($isLoading) return [] as { value: number; tone: 'ok' | 'danger' | 'warn' | 'neutral'; label: string }[];
    return row.healthBreakdown.segments.map((segment) => ({
      value: segment.count,
      tone: segment.tone === 'disabled' ? ('neutral' as const) : segment.tone,
      label:
        segment.tone === 'ok'
          ? $_('upstreamsModal.statusHealthy')
          : segment.tone === 'danger'
            ? $_('upstreamsModal.statusUnhealthy')
            : segment.tone === 'warn'
              ? $_('upstreamsModal.statusUnknown')
              : $_('upstream.disabled'),
    }));
  });

  const menuItems = $derived.by(() => {
    if ($isLoading) return [];
    return [
      ...(hasUpstreamsTab ? [{ value: 'full-table', label: $_('routes.console.fullTableAction') }] : []),
      { value: 'copy', label: $_('common.copy'), disabled: duplicating || !canDuplicate },
      { value: 'delete', label: $_('common.delete'), disabled: deleting },
    ];
  });

  $effect(() => {
    row.route.path;
    copyState = 'idle';
    nodeFilter = 'all';
    if (!hasUpstreamsTab && activeTab === 'upstreams') {
      activeTab = 'overview';
    }
  });

  function healthStateLabel(state: ServiceHealthAggregate['state']): string {
    if ($isLoading) return '';
    if (state === 'healthy') return $_('upstreamsModal.statusHealthy');
    if (state === 'degraded') return $_('serviceReferences.degraded');
    if (state === 'mixed') return $_('runtime.mixed');
    if (state === 'unknown') return $_('upstreamsModal.statusUnknown');
    if (state === 'unhealthy') return $_('upstreamsModal.statusUnhealthy');
    if (state === 'neutral') return $_('runtime.notApplicable');
    return $_('healthSummary.empty');
  }

  function healthSummaryText(current: RouteConsoleRow): string {
    if ($isLoading) return '';
    if (current.target.kind === 'direct_response') return $_('routes.filters.targetType.direct');
    if (current.target.kind === 'missing_service') return $_('routes.filters.targetType.missing');
    if (current.target.kind === 'empty') return $_('healthSummary.empty');
    const agg = current.healthAgg;
    const bd = current.healthBreakdown;
    if (bd.allEnabledHealthy && bd.disabledCount === 0) {
      return `${healthStateLabel(agg.state)} · ${agg.healthy}/${agg.total}`;
    }
    const parts: string[] = [healthStateLabel(agg.state)];
    if (bd.allEnabledHealthy && bd.disabledCount > 0) {
      parts.push($_('routes.health.enabledCount', { values: { count: agg.healthy } }));
      parts.push($_('services.disabledCount', { values: { count: bd.disabledCount } }));
      return parts.join(' · ');
    }
    if (agg.healthy > 0) parts.push($_('routes.health.healthyCount', { values: { count: agg.healthy } }));
    if (agg.unhealthy > 0) parts.push($_('routes.health.unhealthyCount', { values: { count: agg.unhealthy } }));
    if (agg.halfOpen > 0) parts.push($_('routes.health.halfOpenCount', { values: { count: agg.halfOpen } }));
    if (agg.mixed > 0) parts.push($_('routes.health.mixedCount', { values: { count: agg.mixed } }));
    if (agg.unknown > 0) parts.push($_('routes.health.unknownCount', { values: { count: agg.unknown } }));
    if (agg.disabled > 0) parts.push($_('services.disabledCount', { values: { count: agg.disabled } }));
    return parts.join(' · ');
  }

  function nodeStateLabel(state: RouteInspectorNodeState): string {
    if ($isLoading) return '';
    if (state === 'missing') return $_('services.missingReference');
    if (state === 'unhealthy') return $_('upstreamsModal.statusUnhealthy');
    if (state === 'halfOpen') return $_('upstreamsModal.statusHalfOpen');
    if (state === 'mixed') return $_('runtime.mixed');
    if (state === 'healthy') return $_('upstreamsModal.statusHealthy');
    if (state === 'disabled') return $_('upstream.disabled');
    return $_('upstreamsModal.statusUnknown');
  }

  async function handleCopyPath() {
    clearTimeout(copyTimer);
    const copied = await copyToClipboard(row.route.path);
    copyState = copied ? 'copied' : 'failed';
    copyTimer = setTimeout(() => { copyState = 'idle'; }, 1800);
  }

  function handleMenuAction(value: string) {
    if (value === 'full-table') onOpenFullTable(row.route);
    else if (value === 'copy') onDuplicate(row.route);
    else if (value === 'delete') onDelete(row.route);
  }
</script>

{#snippet upstreamNodeRow(node: RouteInspectorTargetNode, detailed: boolean)}
  <div
    class="flex flex-col gap-1 py-2 {node.state === 'disabled' ? 'opacity-55' : ''}"
    data-testid="inspector-upstream-node"
    data-node-state={node.state}
  >
    <div class="flex min-w-0 items-center justify-between gap-2 font-mono text-xs">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span class="inline-flex shrink-0">
          <StatusDot status={nodeDotStatus[node.state]} />
        </span>
        {#if node.provider}
          <span class="shrink-0 text-label font-semibold uppercase tracking-command text-sky-300" title={node.provider.plugin}>
            {$isLoading ? '' : getPluginText(node.provider.source, node.provider.plugin, $_)}
          </span>
        {/if}
        <code
          class="min-w-0 truncate text-sm {node.state === 'missing' ? 'text-red-300' : node.provider?.unresolved ? 'text-amber-300' : 'text-zinc-100'}"
          title={node.rawTarget ?? node.label}
        >
          {node.label}
        </code>
        {#if node.provider?.badge}
          <span class="shrink-0 text-label text-zinc-400">{node.provider.badge}</span>
        {/if}
        {#if node.provider?.unresolved && !$isLoading}
          <span class="shrink-0 text-label text-amber-300">{$_('routes.inspector.providerUnresolvedHint')}</span>
        {/if}
        {#if node.viaService && !$isLoading}
          <span class="hidden shrink-0 text-label text-zinc-400 sm:inline">
            {$_('routes.inspector.viaService', { values: { service: node.viaService } })}
          </span>
        {/if}
      </div>

      <div class="flex shrink-0 items-center gap-2.5 text-label tabular-nums">
        <span class="uppercase tracking-command {nodeStateTextClass[node.state]}">
          {nodeStateLabel(node.state)}
        </span>
        <span class="hidden text-zinc-400 sm:inline">
          {$isLoading ? '' : $_('routes.inspector.weightShort', { values: { weight: node.weight } })}
          {' '}
          {$isLoading ? '' : $_('routes.inspector.priorityShort', { values: { priority: node.priority } })}
        </span>
        {#if node.activeRequests !== null && node.activeRequests > 0 && !$isLoading}
          <span class="font-semibold text-nexus-300">
            {$_('routes.inspector.activeReqShort', { values: { count: node.activeRequests } })}
          </span>
        {:else if detailed && node.kind === 'endpoint' && node.state !== 'disabled'}
          <span class="text-zinc-500">0</span>
        {/if}
      </div>
    </div>

    {#if detailed && node.kind === 'endpoint' && (node.provider || node.description || node.viaService)}
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 pl-4 font-mono text-label text-zinc-400">
        <div class="min-w-0 truncate">
          {#if node.provider && node.rawTarget}
            <span class="break-all" title={node.rawTarget}>{node.rawTarget}</span>
          {/if}
          {#if node.description}
            <span>{node.provider && node.rawTarget ? ' · ' : ''}{node.description}</span>
          {/if}
        </div>
        {#if !$isLoading && node.endpointUid}
          <span class="shrink-0 tabular-nums">
            {formatLastUsed(runtime, node.ownerUid, node.endpointUid, $_)}
          </span>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<div
  class="flex min-h-0 min-w-0 flex-1 flex-col"
  data-testid="route-inspector-bay"
  data-inspected-path={row.route.path}
>
    <!-- Header nameplate -->
    <header class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900 px-4 py-3">
      <div class="flex min-w-0 flex-1 items-center gap-2.5">
        <span class="nx-stripe shrink-0 {stripeClass}" aria-hidden="true"></span>
        <span class="shrink-0 font-mono text-sm font-semibold tabular-nums text-zinc-400">
          {String(row.matchOrder).padStart(2, '0')}
        </span>
        <h2 class="min-w-0 truncate font-mono text-base font-semibold text-zinc-50" title={row.route.path}>
          {row.route.path}
        </h2>
        <Button
          variant="ghost"
          size="icon-sm"
          title={$isLoading ? '' : $_('logs.detail.copyPath')}
          aria-label={$isLoading ? '' : $_('logs.detail.copyPath')}
          onclick={handleCopyPath}
        >
          {#if copyState === 'copied'}
            <Check class="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
          {:else}
            <Copy class="h-3.5 w-3.5" aria-hidden="true" />
          {/if}
        </Button>
        <span role="status" class="sr-only">
          {copyState === 'copied' ? ($isLoading ? '' : $_('common.copied')) : copyState === 'failed' ? ($isLoading ? '' : $_('common.copyFailed')) : ''}
        </span>
      </div>

      <div class="flex shrink-0 items-center gap-1.5">
        <Button size="sm" onclick={() => onEdit(row.route.path)} data-testid="inspector-edit-button">
          <SquarePen class="h-3.5 w-3.5" aria-hidden="true" />
          {$isLoading ? '' : $_('routes.editRoute')}
        </Button>
        <BDropdownAction
          items={menuItems}
          triggerVariant="ghost"
          triggerSize="icon-sm"
          width="w-40"
          onselect={handleMenuAction}
        >
          {#snippet trigger()}
            <EllipsisVertical class="h-3.5 w-3.5" aria-hidden="true" />
            <span class="sr-only">{$isLoading ? '' : $_('routes.inspector.moreActions')}</span>
          {/snippet}
        </BDropdownAction>
        {@render headerExtra?.()}
      </div>
    </header>

    <!-- 3-bay live telemetry bar -->
    <dl class="grid shrink-0 grid-cols-1 border-b border-carbon-600 bg-carbon-900/60 sm:grid-cols-3">
      <div class="border-b border-carbon-600 px-4 py-2.5 sm:border-b-0 sm:border-r">
        <dt class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.target')}</dt>
        <dd class="flex flex-wrap items-center gap-1.5">
          <StatusBadge variant={modeBadgeVariants[row.target.kind]}>
            {$isLoading ? '' : $_(targetKindLabelKeys[row.target.kind])}
          </StatusBadge>
          {#if inspectorNodes.length > 0 && !$isLoading}
            <span class="font-mono text-label tabular-nums text-zinc-400">
              {$_('routes.inspector.upstreamCountUnit', { values: { count: inspectorNodes.length } })}
            </span>
          {/if}
        </dd>
      </div>

      <div class="border-b border-carbon-600 px-4 py-2.5 sm:border-b-0 sm:border-r">
        <dt class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.tableHeaders.health')}</dt>
        <dd class="space-y-1.5">
          <div class="flex items-center gap-1.5">
            <StatusDot
              status={row.target.kind === 'direct_response'
                ? 'idle'
                : row.target.kind === 'missing_service'
                  ? 'danger'
                  : healthDotStatus[row.healthAgg.state]}
            />
            <span
              class="min-w-0 truncate font-mono text-label {row.target.kind === 'direct_response'
                ? 'text-sky-300'
                : row.target.kind === 'missing_service'
                  ? 'text-red-300'
                  : healthTextClass[row.healthAgg.state]}"
              title={healthSummaryText(row)}
            >
              {healthSummaryText(row)}
            </span>
          </div>
          {#if metricSegments.length > 0}
            <MetricBar
              headless
              label={row.route.path}
              value={row.healthAgg.healthy}
              max={row.healthAgg.total}
              segments={metricSegments}
            />
          {/if}
        </dd>
      </div>

      <div class="px-4 py-2.5" title={$isLoading ? '' : $_('routes.cardActiveTooltip')}>
        <dt class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.summary.activeRequests')}</dt>
        <dd class="flex flex-wrap items-baseline gap-1.5">
          {#if row.activity.status === 'complete'}
            {@const reqs = row.activity.activeRequests ?? 0}
            <span class="nx-display text-lg tabular-nums {reqs > 0 ? 'text-nexus-400' : 'text-zinc-300'}">
              {reqs}
            </span>
            {#if (row.activity.activeEndpoints ?? 0) > 0 && !$isLoading}
              <span class="font-mono text-label text-zinc-400">
                · {$_('routes.summary.activeEndpoints', { values: { count: row.activity.activeEndpoints } })}
              </span>
            {/if}
            {#if row.sharedPeers.length > 0 && !$isLoading}
              <span class="font-mono text-label text-zinc-400">
                · {$_('routes.sharedActivityTag')}
              </span>
            {/if}
          {:else}
            <span class="font-mono text-sm text-zinc-500">—</span>
          {/if}
        </dd>
      </div>
    </dl>

    <!-- Tabs bar & body (zero nested PanelCards) -->
    <Tabs.Root bind:value={activeTab} class="flex min-h-0 flex-1 flex-col">
      <div class="flex shrink-0 items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900/40 px-4">
        <Tabs.List
          aria-label={$isLoading ? '' : $_('routes.inspector.tabsLabel')}
          class="flex h-auto justify-start gap-4 overflow-x-auto bg-transparent p-0"
        >
          <Tabs.Trigger
            value="overview"
            class="shrink-0 gap-1.5 border-b-2 border-transparent bg-transparent px-0.5 py-2.5 font-mono text-xs font-semibold uppercase tracking-command text-zinc-400 shadow-none data-[state=active]:border-nexus-500 data-[state=active]:bg-transparent data-[state=active]:text-zinc-100 data-[state=active]:shadow-none focus-visible:ring-inset focus-visible:ring-offset-0"
          >
            {$isLoading ? '' : $_('routes.inspector.overviewTab')}
          </Tabs.Trigger>
          {#if hasUpstreamsTab}
            <Tabs.Trigger
              value="upstreams"
              class="shrink-0 gap-1.5 border-b-2 border-transparent bg-transparent px-0.5 py-2.5 font-mono text-xs font-semibold uppercase tracking-command text-zinc-400 shadow-none data-[state=active]:border-nexus-500 data-[state=active]:bg-transparent data-[state=active]:text-zinc-100 data-[state=active]:shadow-none focus-visible:ring-inset focus-visible:ring-offset-0"
              data-testid="inspector-tab-upstreams"
            >
              <span>{$isLoading ? '' : $_('routes.inspector.upstreamsTab')}</span>
              <span
                class="font-mono text-label tabular-nums {hasIssueNodes ? 'text-red-300' : 'text-zinc-400'}"
              >
                ({inspectorNodes.length})
              </span>
            </Tabs.Trigger>
          {/if}
        </Tabs.List>

        {#if hasUpstreamsTab}
          <Button
            variant="ghost"
            size="sm"
            class="shrink-0"
            onclick={() => onOpenFullTable(row.route)}
            data-testid="inspector-open-full-table"
          >
            <Table2 class="h-3.5 w-3.5" aria-hidden="true" />
            {$isLoading ? '' : $_('routes.inspector.openFullTable')}
          </Button>
        {/if}
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
        <!-- Tab 1: Signal Overview -->
        <Tabs.Content value="overview" class="m-0 space-y-4">
          <!-- Section 1: Ingress & Path Rewrite -->
          <section class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.inspector.entrySection')}</span>
              <button
                type="button"
                class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                onclick={() => onEdit(row.route.path, 'match')}
              >
                <span>{$isLoading ? '' : $_('routes.inspector.editMatch')}</span>
                <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
              </button>
            </div>

            <div class="border border-carbon-600/80 bg-carbon-950 px-3 py-2 font-mono text-sm">
              <div class="flex items-center gap-2 text-zinc-100">
                <span class="nx-caret-left shrink-0" aria-hidden="true"></span>
                <code class="min-w-0 break-all">{row.route.path}</code>
              </div>
              {#if row.pathRewrites.length > 0}
                <div class="mt-2 space-y-1 border-t border-carbon-600/60 pt-2">
                  {#each row.pathRewrites as [pattern, replacement]}
                    <div class="flex flex-wrap items-center gap-1.5 text-label">
                      <span class="uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.card.rewriteTag')}</span>
                      <code class="break-all text-zinc-300">{pattern}</code>
                      <ArrowRight class="h-3 w-3 shrink-0 text-zinc-500" aria-hidden="true" />
                      <code class="break-all {replacement ? 'text-zinc-100' : 'text-zinc-300'}">
                        {replacement || ($isLoading ? '' : $_('routes.rewriteEmpty'))}
                      </code>
                    </div>
                  {/each}
                </div>
              {:else}
                <p class="mt-1.5 font-mono text-label text-zinc-400">
                  {$isLoading ? '' : $_('routes.inspector.noRewrite')}
                </p>
              {/if}
            </div>
          </section>

          <!-- Section 2: Forwarding Targets & Priority Nodes -->
          <section class="space-y-2 border-t border-carbon-600/80 pt-3.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.inspector.priorityTargetsTitle')}</span>
              <button
                type="button"
                class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                onclick={() => onEdit(row.route.path, row.target.kind === 'direct_response' ? 'response' : 'target')}
              >
                <span>
                  {$isLoading ? '' : $_(row.target.kind === 'direct_response' ? 'routes.card.editResponse' : 'routes.inspector.editTargets')}
                </span>
                <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
              </button>
            </div>

            {#if row.target.kind === 'direct_response'}
              <div class="flex flex-wrap items-center gap-2 bg-carbon-950 px-3 py-2.5 font-mono text-sm text-zinc-200">
                <StatusDot status="idle" />
                {#if row.response.status !== undefined}
                  <span class="font-semibold text-sky-300">HTTP {row.response.status}</span>
                {/if}
                {#if row.response.redirect}
                  <span class="break-all">
                    {$isLoading ? '' : $_('routeEditor.redirectMode')} · HTTP {row.response.redirect.status}{row.response.redirect.target ? ` → ${row.response.redirect.target}` : ''}
                  </span>
                {/if}
                {#if row.response.ruleCount > 0 && !$isLoading}
                  <span class="text-zinc-400">
                    · {$_('routes.card.responseRulesCount', { values: { count: row.response.ruleCount } })}
                  </span>
                {/if}
              </div>
            {:else if row.target.kind === 'empty'}
              <div class="flex flex-wrap items-center justify-between gap-2 border border-dashed border-carbon-500 bg-carbon-950/60 px-3 py-3">
                <span class="font-mono text-sm text-zinc-400">
                  {$isLoading ? '' : $_('routes.card.noTargetConfigured')}
                </span>
                <Button variant="ghost" size="sm" onclick={() => onEdit(row.route.path, 'target')}>
                  {$isLoading ? '' : $_('routes.card.configureTarget')}
                </Button>
              </div>
            {:else}
              <!-- Missing service callout -->
              {#if missingServiceRefs.length > 0}
                <div class="space-y-2 border border-red-500/40 bg-red-500/10 px-3 py-2.5" role="alert">
                  {#each missingServiceRefs as missingRef (missingRef.key)}
                    <p class="font-mono text-xs text-red-200">
                      {$isLoading ? '' : $_('routes.inspector.missingServiceAlert', { values: { id: missingRef.serviceId } })}
                    </p>
                  {/each}
                  <Button variant="destructive" size="sm" onclick={() => onEdit(row.route.path, 'target')}>
                    {$isLoading ? '' : $_('routes.inspector.fixTargetAction')}
                  </Button>
                </div>
              {/if}

              <!-- Referenced services bar -->
              {#if row.serviceTargets.some((item) => item.name !== undefined)}
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono text-sm">
                  <span class="text-label font-semibold uppercase tracking-command text-zinc-300">
                    {$isLoading ? '' : $_('routes.console.servicePrefix')}
                  </span>
                  {#each row.serviceTargets.filter((item) => item.name !== undefined) as item (item.key)}
                    <span class="inline-flex items-center gap-1.5" class:opacity-55={item.state === 'disabled'}>
                      <StatusDot status={item.state === 'healthy' ? 'ok' : item.state === 'unhealthy' ? 'danger' : item.state === 'degraded' || item.state === 'mixed' ? 'warn' : 'idle'} />
                      <RelationshipLink type="service" name={item.name ?? item.serviceId} />
                    </span>
                  {/each}
                </div>
              {/if}

              <!-- Shared peers quick switcher -->
              {#if row.sharedPeers.length > 0}
                <div class="flex flex-wrap items-center gap-1.5 bg-carbon-950/70 px-3 py-2" data-testid="inspector-shared-peers">
                  <span class="font-mono text-label text-zinc-400">
                    {$isLoading ? '' : $_('routes.inspector.sharedPeersCompact')}
                  </span>
                  {#each row.sharedPeers as peer (peer._uid ?? peer.path)}
                    <button
                      type="button"
                      class="font-mono text-sm text-nexus-300 underline-offset-2 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                      onclick={() => onSelectPeer(peer)}
                    >
                      {peer.path}
                    </button>
                  {/each}
                </div>
              {/if}

              <!-- Priority-sorted top 5 physical upstream nodes -->
              {#if inspectorNodes.length > 0}
                <div class="divide-y divide-carbon-600/60 border-y border-carbon-600/60">
                  {#each inspectorNodes.slice(0, OVERVIEW_NODE_LIMIT) as node (node.key)}
                    {@render upstreamNodeRow(node, false)}
                  {/each}
                </div>

                {#if inspectorNodes.length > OVERVIEW_NODE_LIMIT}
                  <div class="flex flex-wrap items-center justify-between gap-2 pt-1 font-mono text-label text-zinc-400">
                    <span>
                      {$isLoading ? '' : $_('routes.inspector.moreNodes', { values: { count: inspectorNodes.length - OVERVIEW_NODE_LIMIT } })}
                    </span>
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        class="uppercase tracking-command text-nexus-300 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                        onclick={() => { activeTab = 'upstreams'; }}
                      >
                        {$isLoading ? '' : $_('routes.inspector.viewAllUpstreams', { values: { count: inspectorNodes.length } })}
                      </button>
                      <span class="text-zinc-500" aria-hidden="true">·</span>
                      <button
                        type="button"
                        class="uppercase tracking-command text-zinc-300 hover:text-nexus-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                        onclick={() => onOpenFullTable(row.route)}
                      >
                        {$isLoading ? '' : $_('routes.inspector.openFullTable')} ↗
                      </button>
                    </div>
                  </div>
                {/if}
              {/if}
            {/if}
          </section>

          <!-- Section 3: Policies & Plugins -->
          <section class="space-y-2 border-t border-carbon-600/80 pt-3.5">
            <div class="flex items-center justify-between gap-2">
              <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">{$isLoading ? '' : $_('routes.inspector.policiesSection')}</span>
              <button
                type="button"
                class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                onclick={() => onEdit(row.route.path, 'plugins')}
              >
                <span>{$isLoading ? '' : $_('routes.inspector.editPlugins')}</span>
                <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
              </button>
            </div>

            {#if row.policyBadges.length > 0 || row.pluginBindings.length > 0}
              <div class="space-y-2.5">
                {#if row.policyBadges.length > 0}
                  <div class="flex flex-wrap gap-1.5">
                    {#each row.policyBadges as badge (badge.id)}
                      <FeatureBadge
                        {badge}
                        className="text-label text-zinc-300 hover:text-nexus-300"
                        onclick={() => onGotoFeature(row.route.path, badge.section)}
                      />
                    {/each}
                  </div>
                {/if}
                {#if row.pluginBindings.length > 0}
                  <div class="flex flex-wrap items-center gap-1.5">
                    <Plug class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                    {#each row.pluginBindings as binding}
                      <button
                        type="button"
                        class="nx-feature-tag-interactive text-label normal-case text-zinc-300 hover:text-nexus-300"
                        class:line-through={binding.disabled}
                        class:opacity-55={binding.disabled}
                        title={`${binding.label}${binding.label !== binding.name ? ` (${binding.name})` : ''}${binding.disabled ? ' · OFF' : ''}`}
                        onclick={() => onEdit(row.route.path, 'plugins')}
                      >
                        {binding.label}{binding.disabled ? ' · OFF' : ''}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
            {:else}
              <p class="font-mono text-sm text-zinc-400">
                {$isLoading ? '' : $_('routes.inspector.noPolicies')}
              </p>
            {/if}
          </section>
        </Tabs.Content>

        <!-- Tab 2: Full Upstreams List -->
        {#if hasUpstreamsTab}
          <Tabs.Content value="upstreams" class="m-0 space-y-3">
            {#if showNodeFilterBar}
              <div class="flex flex-wrap items-center gap-1.5">
                {#each ([
                  { key: 'all', label: $isLoading ? '' : $_('routes.inspector.filterAll'), show: true },
                  { key: 'issues', label: $isLoading ? '' : $_('routes.inspector.filterFault'), show: hasIssueNodes },
                  { key: 'active', label: $isLoading ? '' : $_('routes.inspector.filterActive'), show: hasActiveNodes },
                  { key: 'disabled', label: $isLoading ? '' : $_('routes.inspector.filterDisabled'), show: hasDisabledNodes },
                ] as const).filter((item) => item.show) as chip (chip.key)}
                  <button
                    type="button"
                    aria-pressed={nodeFilter === chip.key}
                    class="border px-2 py-0.5 font-mono text-label uppercase tracking-command transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {nodeFilter === chip.key
                      ? 'border-nexus-500 bg-nexus-500/10 text-zinc-100'
                      : 'border-carbon-600 bg-carbon-900 text-zinc-400 hover:border-carbon-500 hover:text-zinc-200'}"
                    onclick={() => { nodeFilter = chip.key; }}
                  >
                    {chip.label}
                  </button>
                {/each}
              </div>
            {/if}

            {#if filteredInspectorNodes.length === 0}
              <p class="py-6 text-center font-mono text-sm text-zinc-400">
                {$isLoading ? '' : $_('routes.inspector.noFilteredUpstreams')}
              </p>
            {:else}
              <div class="divide-y divide-carbon-600/60 border-y border-carbon-600/60">
                {#each filteredInspectorNodes as node (node.key)}
                  {@render upstreamNodeRow(node, true)}
                {/each}
              </div>
            {/if}
          </Tabs.Content>
        {/if}
      </div>
    </Tabs.Root>
</div>
