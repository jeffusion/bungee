<!--
  ServiceInspectorDrawer — On-demand slide-out service inspector Sheet with zero nested cards.
  Features:
  - Header: status stripe, 14px bold mono service name, Edit button, prev/next stepper (1/N),
    wide/narrow toggle, and close key (Esc restores focus).
  - Top 3-column telemetry bar (Composition | Honest Health + MetricBar | Live In-Flight)
    separated by independent hairline dividers.
  - Tabs: Priority Tiers (bidirectional dependency chain + filterable P1/P2/P3 groups +
    resilience & translated plugins) | Full Table (reuses ServiceTargets).
-->
<script lang="ts">
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import EllipsisVertical from 'lucide-svelte/icons/ellipsis-vertical';
  import Maximize2 from 'lucide-svelte/icons/maximize-2';
  import Minimize2 from 'lucide-svelte/icons/minimize-2';
  import Plug from 'lucide-svelte/icons/plug';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import X from 'lucide-svelte/icons/x';
  import { _, isLoading } from '$i18n';
  import type { Service } from '$api/services';
  import type { EndpointProviderIndex } from '$api/endpoint-providers';
  import type { RuntimeUpstreamsResponse } from '$api/runtime';
  import { formatLastUsed } from '$api/runtime-presentation';
  import { getPluginText } from '$utils/plugin-i18n';
  import {
    groupServiceNodesByPriority,
    type ServiceNodeCell,
    type ServiceNodeCellState,
  } from '$utils/route-service-view-model';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import ServiceTargets from '$components/domain/service/ServiceTargets.svelte';
  import type { ServiceModuleRow } from '$components/domain/service/ServiceModuleCard.svelte';
  import { BDropdownAction, MetricBar, StatusDot } from '$components/industrial';
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Sheet from '$components/ui/sheet';
  import * as Tabs from '$components/ui/tabs';

  interface Props {
    open?: boolean;
    row: ServiceModuleRow | null;
    services: Service[];
    runtime: RuntimeUpstreamsResponse | null;
    providerIndex?: EndpointProviderIndex;
    index: number;
    total: number;
    trigger: HTMLElement | null;
    duplicating?: boolean;
    deleting?: boolean;
    onStep: (offset: number) => void;
    onEdit: (name: string, section?: string) => void;
    onDuplicate: (service: Service) => void;
    onDelete: (service: Service) => void;
  }

  let {
    open = $bindable(false),
    row,
    services,
    runtime,
    providerIndex = new Map(),
    index,
    total,
    trigger,
    duplicating = false,
    deleting = false,
    onStep,
    onEdit,
    onDuplicate,
    onDelete,
  }: Props = $props();

  type DrawerTab = 'priority' | 'table';
  type NodeFilter = 'all' | 'issues' | 'active' | 'disabled';

  let activeTab = $state<DrawerTab>('priority');
  let nodeFilter = $state<NodeFilter>('all');
  let wide = $state(false);
  let closeButton = $state<HTMLElement>();

  const headerButton = buttonVariants({ variant: 'ghost', size: 'icon-sm' });
  const hasPrev = $derived(index > 0);
  const hasNext = $derived(index >= 0 && index + 1 < total);

  const sheetWidthClass = $derived(
    wide ? 'md:!w-[min(94vw,104rem)]' : 'md:!w-[min(68vw,68rem)]'
  );

  // Reset node filter when switching inspected service.
  $effect(() => {
    row?.service.name;
    nodeFilter = 'all';
  });

  const stripeClass = $derived.by(() => {
    if (!row) return 'nx-stripe-zinc';
    if (row.hasMissingChild || row.health.state === 'unhealthy') return 'nx-stripe-red';
    if (row.health.state === 'degraded' || row.health.state === 'mixed') return 'nx-stripe-amber';
    if (row.health.state === 'healthy') return 'nx-stripe-emerald';
    return 'nx-stripe-zinc';
  });

  const enabledCount = $derived(row ? Math.max(0, row.health.total - row.health.disabled) : 0);
  const childServiceCells = $derived(row ? row.cells.filter((cell) => cell.kind === 'service') : []);
  const missingChildCells = $derived(childServiceCells.filter((cell) => cell.state === 'missing'));
  const missingChildCount = $derived(missingChildCells.length);
  const warningCount = $derived(
    row ? row.health.halfOpen + row.health.mixed + Math.max(0, row.health.unknown - missingChildCount) : 0
  );

  const metricSegments = $derived.by(() => {
    if ($isLoading || !row || row.health.total === 0) {
      return [] as { value: number; tone: 'ok' | 'danger' | 'warn' | 'neutral'; label: string }[];
    }
    return [
      { value: row.health.healthy, tone: 'ok' as const, label: $_('upstreamsModal.statusHealthy') },
      { value: row.health.unhealthy + missingChildCount, tone: 'danger' as const, label: $_('upstreamsModal.statusUnhealthy') },
      { value: warningCount, tone: 'warn' as const, label: $_('upstreamsModal.statusUnknown') },
      { value: row.health.disabled, tone: 'neutral' as const, label: $_('upstream.disabled') },
    ].filter((segment) => segment.value > 0);
  });

  const hasIssueNodes = $derived(
    row
      ? row.cells.some(
          (cell) =>
            cell.state === 'missing' ||
            cell.state === 'unhealthy' ||
            cell.state === 'halfOpen' ||
            cell.state === 'mixed'
        )
      : false
  );
  const hasActiveNodes = $derived(
    row ? row.cells.some((cell) => (cell.activeRequests ?? 0) > 0) : false
  );
  const hasDisabledNodes = $derived(
    row ? row.cells.some((cell) => cell.state === 'disabled') : false
  );

  const filteredCells = $derived.by(() => {
    if (!row) return [] as ServiceNodeCell[];
    if (nodeFilter === 'all') return row.cells;
    if (nodeFilter === 'issues') {
      return row.cells.filter(
        (cell) =>
          cell.state === 'missing' ||
          cell.state === 'unhealthy' ||
          cell.state === 'halfOpen' ||
          cell.state === 'mixed'
      );
    }
    if (nodeFilter === 'active') {
      return row.cells.filter((cell) => (cell.activeRequests ?? 0) > 0);
    }
    return row.cells.filter((cell) => cell.state === 'disabled');
  });

  const priorityGroups = $derived(groupServiceNodesByPriority(filteredCells));

  const menuItems = $derived.by(() => {
    if ($isLoading) return [];
    return [
      { value: 'copy', label: $_('common.copy'), disabled: duplicating },
      { value: 'delete', label: $_('common.delete'), disabled: deleting },
    ];
  });

  function handleMenuAction(value: string) {
    if (!row) return;
    if (value === 'copy') onDuplicate(row.service);
    else if (value === 'delete') onDelete(row.service);
  }

  function cellDotStatus(state: ServiceNodeCellState): 'ok' | 'warn' | 'danger' | 'idle' {
    if (state === 'healthy') return 'ok';
    if (state === 'unhealthy' || state === 'missing') return 'danger';
    if (state === 'halfOpen' || state === 'mixed') return 'warn';
    return 'idle';
  }

  function cellStateClass(state: ServiceNodeCellState): string {
    if (state === 'healthy') return 'text-emerald-300';
    if (state === 'unhealthy' || state === 'missing') return 'text-red-300';
    if (state === 'halfOpen' || state === 'mixed') return 'text-amber-300';
    if (state === 'disabled') return 'text-zinc-500';
    return 'text-zinc-400';
  }

  function cellStateLabel(state: ServiceNodeCellState): string {
    if ($isLoading) return '';
    if (state === 'healthy') return $_('upstreamsModal.statusHealthy');
    if (state === 'unhealthy') return $_('upstreamsModal.statusUnhealthy');
    if (state === 'halfOpen') return $_('upstreamsModal.statusHalfOpen');
    if (state === 'mixed') return $_('runtime.mixed');
    if (state === 'missing') return $_('services.missingReference');
    if (state === 'disabled') return $_('upstream.disabled');
    return $_('upstreamsModal.statusUnknown');
  }

  function cellShortcode(cell: ServiceNodeCell): { text: string; toneClass: string } {
    if (cell.state === 'missing') {
      return { text: $isLoading ? 'ERR' : $_('services.card.errShort'), toneClass: 'text-red-400' };
    }
    if (cell.kind === 'service') {
      return { text: $isLoading ? 'SVC' : $_('services.card.svcShort'), toneClass: 'text-sky-300' };
    }
    if (cell.provider) {
      return { text: $isLoading ? 'PVD' : $_('services.card.pvdShort'), toneClass: 'text-sky-300' };
    }
    return { text: $isLoading ? 'EP' : $_('services.card.epShort'), toneClass: 'text-zinc-300' };
  }
</script>

<Sheet.Root
  bind:open
  preventScroll
  closeOnEscape
  closeOnOutsideClick
  openFocus={() => closeButton}
  closeFocus={() => (trigger?.isConnected ? trigger : null)}
>
  <Sheet.Content
    side="right"
    showClose={false}
    class="flex !h-dvh !w-full !max-w-none flex-col !gap-0 overflow-hidden border-carbon-600 bg-carbon-950 !p-0 shadow-industrial-lg motion-safe:transition-[width] motion-safe:duration-150 {sheetWidthClass}"
    aria-label={$isLoading ? '' : $_('services.inspector.title')}
    data-testid="service-inspector-drawer"
  >
    {#if row}
      <Sheet.Title class="sr-only">{row.service.name}</Sheet.Title>
      <Sheet.Description class="sr-only">
        {$isLoading ? '' : $_('services.inspector.description')}
      </Sheet.Description>

      <!-- Header -->
      <header class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900 px-4 py-3">
        <div class="flex min-w-0 flex-1 items-center gap-2.5">
          <span class="nx-stripe shrink-0 {stripeClass}" aria-hidden="true"></span>
          <div class="min-w-0">
            <h2
              class="truncate font-mono text-base font-semibold text-zinc-50"
              title={row.service.name}
              data-testid="inspector-service-name"
            >
              {row.service.name}
            </h2>
            {#if row.service.description}
              <p class="truncate text-label text-zinc-400" title={row.service.description}>
                {row.service.description}
              </p>
            {/if}
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            onclick={() => onEdit(row.service.name)}
            data-testid="inspector-edit-service"
          >
            <SquarePen class="h-3.5 w-3.5" aria-hidden="true" />
            {$isLoading ? '' : $_('services.inspector.editService')}
          </Button>

          <BDropdownAction
            items={menuItems}
            triggerVariant="ghost"
            triggerSize="icon-sm"
            width="w-36"
            onselect={handleMenuAction}
          >
            {#snippet trigger()}
              <EllipsisVertical class="h-3.5 w-3.5" aria-hidden="true" />
              <span class="sr-only">{$isLoading ? '' : $_('services.card.moreActions')}</span>
            {/snippet}
          </BDropdownAction>

          <span class="mx-0.5 h-4 w-px bg-carbon-600" aria-hidden="true"></span>

          <Button
            size="icon-sm"
            variant="ghost"
            title={$isLoading ? '' : $_('logs.chain.prevRecord')}
            aria-label={$isLoading ? '' : $_('logs.chain.prevRecord')}
            disabled={!hasPrev}
            data-testid="inspector-prev-btn"
            onclick={() => onStep(-1)}
          >
            <ChevronLeft class="h-4 w-4" aria-hidden="true" />
          </Button>
          {#if index >= 0 && total > 0}
            <span
              class="hidden whitespace-nowrap px-0.5 font-mono text-label tabular-nums text-zinc-400 sm:inline"
              aria-live="polite"
              data-testid="inspector-step-counter"
            >
              {index + 1}/{total}
            </span>
          {/if}
          <Button
            size="icon-sm"
            variant="ghost"
            title={$isLoading ? '' : $_('logs.chain.nextRecord')}
            aria-label={$isLoading ? '' : $_('logs.chain.nextRecord')}
            disabled={!hasNext}
            data-testid="inspector-next-btn"
            onclick={() => onStep(1)}
          >
            <ChevronRight class="h-4 w-4" aria-hidden="true" />
          </Button>

          <Button
            size="icon-sm"
            variant="ghost"
            class="hidden md:inline-flex"
            title={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
            aria-label={$isLoading ? '' : $_(wide ? 'logs.chain.narrowView' : 'logs.chain.wideView')}
            data-testid="inspector-wide-toggle"
            onclick={() => (wide = !wide)}
          >
            {#if wide}
              <Minimize2 class="h-3.5 w-3.5" aria-hidden="true" />
            {:else}
              <Maximize2 class="h-3.5 w-3.5" aria-hidden="true" />
            {/if}
          </Button>

          <Sheet.Close
            bind:el={closeButton}
            class={headerButton}
            title={$isLoading ? '' : $_('common.close')}
            aria-label={$isLoading ? '' : $_('common.close')}
            data-testid="inspector-close-btn"
          >
            <X class="h-4 w-4" aria-hidden="true" />
          </Sheet.Close>
        </div>
      </header>

      <!-- Top 3-column telemetry bar (independent w-px dividers) -->
      <div
        class="grid shrink-0 grid-cols-1 border-b border-carbon-600 bg-carbon-900/60 sm:grid-cols-[minmax(0,1fr)_1px_minmax(0,1.2fr)_1px_minmax(0,0.9fr)]"
        data-testid="inspector-telemetry-strip"
      >
        <div class="px-4 py-2.5">
          <div class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">
            {$isLoading ? '' : $_('services.inspector.composition')}
          </div>
          <div class="font-mono text-sm tabular-nums text-zinc-100">
            {#if !$isLoading}
              {$_('services.targetsCount', {
                values: {
                  endpoints: row.service.endpoints.length,
                  services: row.service.service_references?.length ?? 0,
                },
              })}
            {/if}
          </div>
        </div>

        <div class="h-px bg-carbon-600 sm:h-auto sm:w-px" aria-hidden="true"></div>

        <div class="px-4 py-2.5">
          <div class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">
            {$isLoading ? '' : $_('services.inspector.healthStatus')}
          </div>
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-label tabular-nums">
              {#if !$isLoading}
                {#if row.health.total === 0}
                  <span class="text-zinc-500">{$_('services.card.allEmpty')}</span>
                {:else if enabledCount === 0}
                  <span class="text-zinc-400">{$_('services.card.allDisabled', { values: { count: row.health.disabled } })}</span>
                {:else if !row.hasMissingChild && row.health.healthy === enabledCount && row.health.state === 'healthy'}
                  <span class="text-emerald-300">
                    {$_('services.card.healthyRatio', { values: { healthy: row.health.healthy, enabled: enabledCount } })}
                  </span>
                  {#if row.health.disabled > 0}
                    <span class="text-zinc-400">
                      {$_('services.disabledCount', { values: { count: row.health.disabled } })}
                    </span>
                  {/if}
                {:else}
                  {#if row.health.healthy > 0}
                    <span class="text-zinc-100">{row.health.healthy}/{enabledCount}</span>
                  {/if}
                  {#if row.hasMissingChild}
                    <span class="font-semibold text-red-400">
                      {$_('services.missingReference')}
                    </span>
                  {/if}
                  {#if row.health.unhealthy > 0}
                    <span class="font-semibold text-red-400">
                      {$_('services.telemetry.faultShort', { values: { count: row.health.unhealthy } })}
                    </span>
                  {/if}
                  {#if warningCount > 0}
                    <span class="text-amber-300">
                      {$_('services.telemetry.pendingShort', { values: { count: warningCount } })}
                    </span>
                  {/if}
                  {#if row.health.disabled > 0}
                    <span class="text-zinc-400">
                      {$_('services.disabledCount', { values: { count: row.health.disabled } })}
                    </span>
                  {/if}
                {/if}
              {/if}
            </div>
            {#if metricSegments.length > 0}
              <MetricBar
                headless
                label={row.service.name}
                value={row.health.healthy}
                max={row.health.total}
                segments={metricSegments}
              />
            {/if}
          </div>
        </div>

        <div class="h-px bg-carbon-600 sm:h-auto sm:w-px" aria-hidden="true"></div>

        <div class="px-4 py-2.5" title={$isLoading ? '' : $_('services.cardActiveTooltip')}>
          <div class="mb-1 font-mono text-label uppercase tracking-command text-zinc-400">
            {$isLoading ? '' : $_('services.inspector.liveInFlight')}
          </div>
          <div class="flex flex-wrap items-baseline gap-1.5">
            {#if row.activity.status === 'complete'}
              {@const reqs = row.activity.activeRequests ?? 0}
              <span class="nx-display text-lg tabular-nums {reqs > 0 ? 'text-nexus-400' : 'text-zinc-300'}">
                {reqs}
              </span>
              {#if (row.activity.activeEndpoints ?? 0) > 0 && !$isLoading}
                <span class="font-mono text-label text-zinc-400">
                  · {$_('services.summary.activeEndpoints', { values: { count: row.activity.activeEndpoints } })}
                </span>
              {:else if !$isLoading}
                <span class="font-mono text-label text-zinc-400">· {$_('services.telemetry.idle')}</span>
              {/if}
            {:else}
              <span class="font-mono text-sm text-zinc-500">—</span>
            {/if}
          </div>
        </div>
      </div>

      <!-- Tabs: Priority Tiers | Full Table -->
      <Tabs.Root bind:value={activeTab} class="flex min-h-0 flex-1 flex-col">
        <div class="flex shrink-0 items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-900/40 px-4">
          <Tabs.List
            aria-label={$isLoading ? '' : $_('services.inspector.tabsLabel')}
            class="flex h-auto justify-start gap-5 overflow-x-auto bg-transparent p-0"
          >
            <Tabs.Trigger
              value="priority"
              class="shrink-0 gap-1.5 border-b-2 border-transparent bg-transparent px-0.5 py-2.5 font-mono text-xs font-semibold uppercase tracking-command text-zinc-400 shadow-none data-[state=active]:border-nexus-500 data-[state=active]:bg-transparent data-[state=active]:text-zinc-100 data-[state=active]:shadow-none focus-visible:ring-inset focus-visible:ring-offset-0"
              data-testid="inspector-tab-priority"
            >
              <span>{$isLoading ? '' : $_('services.inspector.priorityTab')}</span>
              <span class="tabular-nums text-zinc-400">({row.cells.length})</span>
            </Tabs.Trigger>
            <Tabs.Trigger
              value="table"
              class="shrink-0 gap-1.5 border-b-2 border-transparent bg-transparent px-0.5 py-2.5 font-mono text-xs font-semibold uppercase tracking-command text-zinc-400 shadow-none data-[state=active]:border-nexus-500 data-[state=active]:bg-transparent data-[state=active]:text-zinc-100 data-[state=active]:shadow-none focus-visible:ring-inset focus-visible:ring-offset-0"
              data-testid="inspector-tab-table"
            >
              {$isLoading ? '' : $_('services.inspector.fullTableTab')}
            </Tabs.Trigger>
          </Tabs.List>
        </div>

        <!-- Tab 1: Priority Tiers -->
        <Tabs.Content value="priority" class="m-0 min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <div class="space-y-5">
            <!-- 1. Bidirectional Dependency Chain -->
            <section class="space-y-2" data-testid="inspector-dependency-chain">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
                  {$isLoading ? '' : $_('services.inspector.dependencyChain')}
                </span>
                <button
                  type="button"
                  class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                  onclick={() => onEdit(row.service.name, 'consumers')}
                >
                  <span>{$isLoading ? '' : $_('services.inspector.editConsumers')}</span>
                  <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
                </button>
              </div>

              <div class="grid grid-cols-1 items-center gap-3 border border-carbon-600/80 bg-carbon-900/50 px-3.5 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto_minmax(0,1fr)]">
                <!-- Consumers -->
                <div class="min-w-0 space-y-1.5">
                  <span class="block font-mono text-label uppercase tracking-command text-zinc-400">
                    {$isLoading ? '' : $_('services.inspector.consumersSide')} ({row.consumerLinks.length})
                  </span>
                  {#if row.consumerLinks.length > 0}
                    <div class="flex flex-wrap gap-x-2.5 gap-y-1">
                      {#each row.consumerLinks as link (`${link.type}:${link.name}`)}
                        <RelationshipLink type={link.type} name={link.name} className="min-w-0 max-w-full text-label" />
                      {/each}
                    </div>
                  {:else}
                    <span class="inline-flex items-center gap-1.5 font-mono text-label text-amber-300">
                      <StatusDot status="warn" />
                      {$isLoading ? '' : $_('services.inspector.noConsumers')}
                    </span>
                  {/if}
                </div>

                <ArrowRight class="hidden h-4 w-4 shrink-0 text-zinc-500 sm:block" aria-hidden="true" />

                <!-- Current Service -->
                <div class="inline-flex items-center gap-2 border border-nexus-500/60 bg-carbon-950 px-3 py-1.5">
                  <span class="nx-stripe shrink-0 {stripeClass}" aria-hidden="true"></span>
                  <span class="font-mono text-sm font-semibold text-zinc-50">{row.service.name}</span>
                </div>

                <ArrowRight class="hidden h-4 w-4 shrink-0 text-zinc-500 sm:block" aria-hidden="true" />

                <!-- Child Services -->
                <div class="min-w-0 space-y-1.5">
                  <span class="block font-mono text-label uppercase tracking-command text-zinc-400">
                    {$isLoading ? '' : $_('services.inspector.childrenSide')} ({childServiceCells.length})
                  </span>
                  {#if childServiceCells.length > 0}
                    <div class="flex flex-wrap gap-x-2.5 gap-y-1">
                      {#each childServiceCells as child (child.key)}
                        {#if child.state === 'missing'}
                          <RelationshipLink type="service" name={child.label} isBroken={true} className="min-w-0 max-w-full text-label" />
                        {:else}
                          <span class="inline-flex items-center gap-1.5" class:opacity-55={child.state === 'disabled'}>
                            <StatusDot status={cellDotStatus(child.state)} />
                            <RelationshipLink type="service" name={child.label} className="min-w-0 max-w-full text-label" />
                          </span>
                        {/if}
                      {/each}
                    </div>
                  {:else}
                    <span class="font-mono text-label text-zinc-500">
                      {$isLoading ? '' : $_('services.inspector.noChildren')}
                    </span>
                  {/if}
                </div>
              </div>
            </section>

            <!-- Missing Child Service Alert -->
            {#if missingChildCells.length > 0}
              <div class="space-y-2 border border-red-500/40 bg-red-500/10 px-3.5 py-2.5" role="alert">
                {#each missingChildCells as missing (missing.key)}
                  <p class="font-mono text-xs text-red-200">
                    {$isLoading ? '' : $_('services.inspector.missingChildAlert', { values: { id: missing.serviceId ?? missing.label } })}
                  </p>
                {/each}
                <Button variant="destructive" size="sm" onclick={() => onEdit(row.service.name, 'endpoints')}>
                  {$isLoading ? '' : $_('services.inspector.fixChildAction')}
                </Button>
              </div>
            {/if}

            <!-- 2. Priority Tiers + Filter Chips -->
            <section class="space-y-3 border-t border-carbon-600/80 pt-4" data-testid="inspector-priority-tiers">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  {#each ([
                    { key: 'all', label: $isLoading ? '' : $_('services.inspector.filterAll'), show: true },
                    { key: 'issues', label: $isLoading ? '' : $_('services.inspector.filterIssues'), show: hasIssueNodes },
                    { key: 'active', label: $isLoading ? '' : $_('services.inspector.filterActive'), show: hasActiveNodes },
                    { key: 'disabled', label: $isLoading ? '' : $_('services.inspector.filterDisabled'), show: hasDisabledNodes },
                  ] as const).filter((chip) => chip.show) as chip (chip.key)}
                    <button
                      type="button"
                      aria-pressed={nodeFilter === chip.key}
                      class="border px-2 py-0.5 font-mono text-label uppercase tracking-command transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {nodeFilter === chip.key
                        ? 'border-nexus-500 bg-nexus-500/10 text-zinc-100'
                        : 'border-carbon-600 bg-carbon-900 text-zinc-400 hover:border-carbon-500 hover:text-zinc-200'}"
                      data-testid={`inspector-node-filter-${chip.key}`}
                      onclick={() => { nodeFilter = chip.key; }}
                    >
                      {chip.label}
                    </button>
                  {/each}
                </div>

                <button
                  type="button"
                  class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                  onclick={() => onEdit(row.service.name, 'endpoints')}
                >
                  <span>{$isLoading ? '' : $_('services.inspector.editEndpoints')}</span>
                  <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
                </button>
              </div>

              {#if priorityGroups.length === 0}
                <p class="py-5 text-center font-mono text-sm text-zinc-400">
                  {$isLoading ? '' : $_(row.cells.length === 0 ? 'services.card.emptyTargets' : 'services.inspector.noFilteredNodes')}
                </p>
              {:else}
                <div class="space-y-4">
                  {#each priorityGroups as group (group.priority)}
                    <div class="space-y-1.5" data-testid="inspector-priority-group" data-priority={group.priority}>
                      <div class="flex items-center justify-between gap-2 bg-carbon-900/70 px-2.5 py-1.5">
                        <div class="flex items-center gap-2">
                          <span class="border border-carbon-500 bg-carbon-950 px-1.5 py-0.5 font-mono text-label font-semibold tabular-nums text-nexus-300">
                            P{group.priority}
                          </span>
                          <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-300">
                            {$isLoading ? '' : $_('services.inspector.priorityTier', { values: { priority: group.priority } })}
                          </span>
                        </div>
                        <span class="font-mono text-label tabular-nums text-zinc-400">
                          {$isLoading ? '' : $_('services.inspector.tierNodeCount', { values: { count: group.cells.length } })}
                        </span>
                      </div>

                      <div class="divide-y divide-carbon-600/60 border-b border-carbon-600/60">
                        {#each group.cells as cell (cell.key)}
                          {@const code = cellShortcode(cell)}
                          <div
                            class="flex flex-col gap-1 px-2 py-2 {cell.state === 'disabled' ? 'opacity-55' : ''}"
                            data-testid="inspector-tier-node"
                            data-node-state={cell.state}
                          >
                            <div class="flex min-w-0 items-center justify-between gap-2 font-mono">
                              <div class="flex min-w-0 flex-1 items-center gap-2">
                                <span class="inline-flex shrink-0">
                                  <StatusDot status={cellDotStatus(cell.state)} />
                                </span>
                                <span class="w-8 shrink-0 text-label font-semibold uppercase tracking-command {code.toneClass}">
                                  {code.text}
                                </span>
                                {#if cell.kind === 'service' && cell.state !== 'missing'}
                                  <RelationshipLink type="service" name={cell.label} className="min-w-0 max-w-full text-sm" />
                                {:else if cell.state === 'missing'}
                                  <span class="min-w-0 truncate text-sm text-red-300" title={cell.label}>{cell.label}</span>
                                {:else if cell.provider}
                                  {@const sourceLabel = $isLoading ? '' : getPluginText(cell.provider.source, cell.provider.plugin, $_)}
                                  <span class="min-w-0 truncate text-sm" title={`${sourceLabel} / ${cell.label}`}>
                                    <span class="text-sky-300">{sourceLabel}</span>
                                    <span class="text-zinc-500"> / </span>
                                    <span class={cell.provider.unresolved ? 'text-amber-300' : 'text-zinc-100'}>{cell.label}</span>
                                  </span>
                                  {#if cell.provider.badge}
                                    <span class="shrink-0 text-label text-zinc-400">{cell.provider.badge}</span>
                                  {/if}
                                {:else}
                                  <code class="min-w-0 truncate text-sm text-zinc-100" title={cell.rawTarget ?? cell.label}>
                                    {cell.label}
                                  </code>
                                {/if}
                              </div>

                              <div class="flex shrink-0 items-center gap-2.5 text-label tabular-nums">
                                <span class="uppercase tracking-command {cellStateClass(cell.state)}">
                                  {cellStateLabel(cell.state)}
                                </span>
                                <span class="hidden text-zinc-400 sm:inline">
                                  {$isLoading ? '' : $_('services.inspector.weightShort', { values: { weight: cell.weight } })}
                                </span>
                                {#if (cell.activeRequests ?? 0) > 0 && !$isLoading}
                                  <span class="font-semibold text-nexus-300">
                                    {$_('services.inspector.activeReqShort', { values: { count: cell.activeRequests } })}
                                  </span>
                                {:else if cell.kind === 'service' && cell.childSummary}
                                  <span class="text-zinc-300">
                                    {cell.childSummary.healthy}/{Math.max(0, cell.childSummary.total - cell.childSummary.disabled)}
                                  </span>
                                {/if}
                              </div>
                            </div>

                            {#if cell.kind === 'endpoint' && (cell.description || (cell.endpointUid && cell.state !== 'disabled'))}
                              <div class="flex flex-wrap items-center justify-between gap-2 pl-12 font-mono text-label text-zinc-400">
                                <span class="min-w-0 truncate">{cell.description ?? ''}</span>
                                {#if !$isLoading && cell.endpointUid && cell.state !== 'disabled'}
                                  <span class="shrink-0 tabular-nums">
                                    {formatLastUsed(runtime, cell.ownerUid, cell.endpointUid, $_)}
                                  </span>
                                {/if}
                              </div>
                            {/if}
                          </div>
                        {/each}
                      </div>
                    </div>
                  {/each}
                </div>
              {/if}
            </section>

            <!-- 3. Resilience & Full Translated Plugins List -->
            <section class="space-y-2.5 border-t border-carbon-600/80 pt-4" data-testid="inspector-resilience-section">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
                  {$isLoading ? '' : $_('services.inspector.resilienceSection')}
                </span>
                <div class="flex items-center gap-3">
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                    onclick={() => onEdit(row.service.name, 'availability')}
                  >
                    <span>{$isLoading ? '' : $_('services.inspector.editAvailability')}</span>
                    <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 font-mono text-label uppercase tracking-command text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
                    onclick={() => onEdit(row.service.name, 'plugins')}
                  >
                    <span>{$isLoading ? '' : $_('services.inspector.editPlugins')}</span>
                    <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {#if row.policyBadges.length > 0 || row.pluginBindings.length > 0}
                <div class="space-y-2.5">
                  {#if row.policyBadges.length > 0}
                    <div class="flex flex-wrap gap-1.5">
                      {#each row.policyBadges as badge (badge.id)}
                        <FeatureBadge
                          {badge}
                          className="text-label text-zinc-300 hover:text-nexus-300"
                          onclick={() => onEdit(row.service.name, badge.section)}
                        />
                      {/each}
                    </div>
                  {/if}
                  {#if row.pluginBindings.length > 0}
                    <div class="flex flex-wrap items-center gap-1.5">
                      <Plug class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                      {#each row.pluginBindings as binding, idx (`${binding.name}:${idx}`)}
                        <button
                          type="button"
                          class="nx-feature-tag-interactive text-label normal-case text-zinc-300 hover:text-nexus-300 {binding.disabled ? 'line-through opacity-55' : ''}"
                          title={`${binding.label}${binding.label !== binding.name ? ` (${binding.name})` : ''}${binding.disabled ? ' · OFF' : ''}`}
                          onclick={() => onEdit(row.service.name, 'plugins')}
                        >
                          {binding.label}{binding.disabled ? ' · OFF' : ''}
                        </button>
                      {/each}
                    </div>
                  {/if}
                </div>
              {:else}
                <p class="font-mono text-label text-zinc-400">
                  {$isLoading ? '' : $_('services.inspector.noResilience')}
                </p>
              {/if}
            </section>
          </div>
        </Tabs.Content>

        <!-- Tab 2: Full Width Table (reuses ServiceTargets) -->
        <Tabs.Content value="table" class="m-0 min-h-0 flex-1 overflow-auto overscroll-contain bg-carbon-950">
          <ServiceTargets service={row.service} {services} {providerIndex} />
        </Tabs.Content>
      </Tabs.Root>
    {/if}
  </Sheet.Content>
</Sheet.Root>
