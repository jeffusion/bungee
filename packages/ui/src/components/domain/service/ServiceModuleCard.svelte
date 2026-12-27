<!--
  ServiceModuleCard — Wide-format 2-column industrial service module card.
  Single outer border frame (.nx-panel-raised, zero CornerBrackets, zero nested boxes).
  Structured as 4 hairline-divided bands:
  (1) Header with status stripe, 14px bold mono name, description, live active readout & actions;
  (2) Hard-edged LED node matrix strip + honest enabled/fault/pending/disabled health readout;
  (3) Borderless 2-column body (Primary Targets | w-px divider | Resilience & Plugins);
  (4) Blast-radius consumer footer rail.
-->
<script module lang="ts">
  import type { Service } from '$api/services';
  import type {
    RouteFeatureBadgeDescriptor,
    ServiceHealthAggregate,
    ServiceNodeCell,
    ServiceNodeCellState,
  } from '$utils/route-service-view-model';

  export interface ServicePluginBindingItem {
    readonly name: string;
    readonly label: string;
    readonly disabled: boolean;
  }

  export interface ServiceConsumerLink {
    readonly type: 'service' | 'route';
    readonly name: string;
  }

  export interface ServiceRowActivity {
    readonly status: 'complete' | 'none' | 'unavailable';
    readonly activeRequests?: number;
    readonly activeEndpoints?: number;
    readonly reason?: string;
  }

  export interface ServiceModuleRow {
    readonly service: Service;
    readonly health: ServiceHealthAggregate;
    readonly hasMissingChild: boolean;
    readonly cells: ServiceNodeCell[];
    readonly activity: ServiceRowActivity;
    readonly badges: RouteFeatureBadgeDescriptor[];
    readonly policyBadges: RouteFeatureBadgeDescriptor[];
    readonly pluginBindings: ServicePluginBindingItem[];
    readonly consumerLinks: ServiceConsumerLink[];
    readonly isUnreferenced: boolean;
  }
</script>

<script lang="ts">
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import EllipsisVertical from 'lucide-svelte/icons/ellipsis-vertical';
  import Plug from 'lucide-svelte/icons/plug';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import { BDropdownAction, StatusDot } from '$components/industrial';
  import { Button } from '$components/ui/button';

  type CapabilityChip =
    | { readonly kind: 'policy'; readonly key: string; readonly badge: RouteFeatureBadgeDescriptor }
    | {
        readonly kind: 'plugin';
        readonly key: string;
        readonly name: string;
        readonly label: string;
        readonly disabled: boolean;
      };

  interface Props {
    row: ServiceModuleRow;
    duplicating?: boolean;
    deleting?: boolean;
    onInspect: (service: Service, trigger: HTMLElement | null) => void;
    onEdit: (name: string, section?: string) => void;
    onDuplicate: (service: Service) => void;
    onDelete: (service: Service) => void;
  }

  let {
    row,
    duplicating = false,
    deleting = false,
    onInspect,
    onEdit,
    onDuplicate,
    onDelete,
  }: Props = $props();

  const MAX_LED_CELLS = 20;
  const MAX_PREVIEW_TARGETS = 3;
  const MAX_CAPABILITIES = 4;

  let nameButtonEl = $state<HTMLButtonElement | null>(null);

  const stripeClass = $derived.by(() => {
    if (row.hasMissingChild || row.health.state === 'unhealthy') return 'nx-stripe-red';
    if (row.health.state === 'degraded' || row.health.state === 'mixed') return 'nx-stripe-amber';
    if (row.health.state === 'healthy') return 'nx-stripe-emerald';
    return 'nx-stripe-zinc';
  });

  const activeRequests = $derived(row.activity.status === 'complete' ? (row.activity.activeRequests ?? 0) : 0);

  const visibleLedCells = $derived(row.cells.slice(0, MAX_LED_CELLS));
  const overflowLedCount = $derived(Math.max(0, row.cells.length - MAX_LED_CELLS));

  const enabledCount = $derived(Math.max(0, row.health.total - row.health.disabled));
  const missingChildCount = $derived(row.cells.filter((cell) => cell.state === 'missing').length);
  const warningCount = $derived(
    row.health.halfOpen + row.health.mixed + Math.max(0, row.health.unknown - missingChildCount)
  );

  const previewTargetRank: Record<ServiceNodeCellState, number> = {
    missing: 0,
    unhealthy: 0,
    halfOpen: 1,
    mixed: 1,
    unknown: 2,
    healthy: 2,
    disabled: 3,
  };

  // Top 3 representative targets: fault/missing pinned first, then P1/P2 order.
  const topTargets = $derived.by(() => {
    return row.cells
      .map((cell, index) => ({ cell, index }))
      .sort((a, b) => {
        const rankDiff = previewTargetRank[a.cell.state] - previewTargetRank[b.cell.state];
        return rankDiff !== 0 ? rankDiff : a.index - b.index;
      })
      .slice(0, MAX_PREVIEW_TARGETS)
      .map((entry) => entry.cell);
  });

  const capabilityItems = $derived.by<CapabilityChip[]>(() => {
    const items: CapabilityChip[] = [];
    for (const badge of row.policyBadges) {
      items.push({ kind: 'policy', key: `policy:${badge.id}`, badge });
    }
    row.pluginBindings.forEach((binding, index) => {
      if (!binding.disabled) {
        items.push({
          kind: 'plugin',
          key: `plugin:${binding.name}:${index}`,
          name: binding.name,
          label: binding.label,
          disabled: false,
        });
      }
    });
    row.pluginBindings.forEach((binding, index) => {
      if (binding.disabled) {
        items.push({
          kind: 'plugin',
          key: `plugin:${binding.name}:${index}`,
          name: binding.name,
          label: binding.label,
          disabled: true,
        });
      }
    });
    return items;
  });

  const shownCapabilities = $derived(capabilityItems.slice(0, MAX_CAPABILITIES));
  const extraCapabilityCount = $derived(Math.max(0, capabilityItems.length - shownCapabilities.length));

  const allCapabilitiesTooltip = $derived.by(() => {
    if ($isLoading) return '';
    return capabilityItems
      .map((item) =>
        item.kind === 'policy'
          ? (item.badge.labelKey ? $_(item.badge.labelKey) : item.badge.label)
          : `${item.label}${item.label !== item.name ? ` (${item.name})` : ''}${item.disabled ? ' · OFF' : ''}`
      )
      .join(' · ');
  });

  const actionItems = $derived.by(() => {
    if ($isLoading) return [];
    return [
      { value: 'inspect', label: $_('services.card.inspectAction') },
      { value: 'copy', label: $_('common.copy'), disabled: duplicating },
      { value: 'delete', label: $_('common.delete'), disabled: deleting },
    ];
  });

  function handleMenuAction(value: string) {
    if (value === 'inspect') onInspect(row.service, nameButtonEl);
    else if (value === 'copy') onDuplicate(row.service);
    else if (value === 'delete') onDelete(row.service);
  }

  function ledCellClass(cell: ServiceNodeCell): string {
    const isActive = (cell.activeRequests ?? 0) > 0;
    const activeNotch = isActive ? 'shadow-[inset_0_2px_0_0_#f97316]' : '';
    if (cell.state === 'disabled') return `border border-carbon-500 bg-carbon-800 ${activeNotch}`;
    if (cell.state === 'missing' || cell.state === 'unhealthy') return `bg-red-500 ${activeNotch}`;
    if (cell.state === 'halfOpen' || cell.state === 'mixed') return `bg-amber-400 ${activeNotch}`;
    if (cell.state === 'unknown') return `bg-amber-400/70 ${activeNotch}`;
    if (cell.kind === 'service') return `bg-sky-400 ${activeNotch}`;
    return `bg-emerald-500 ${activeNotch}`;
  }

  function cellDotStatus(state: ServiceNodeCellState): 'ok' | 'warn' | 'danger' | 'idle' {
    if (state === 'healthy') return 'ok';
    if (state === 'unhealthy' || state === 'missing') return 'danger';
    if (state === 'halfOpen' || state === 'mixed') return 'warn';
    return 'idle';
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

  function ledCellTitle(cell: ServiceNodeCell): string {
    if ($isLoading) return cell.label;
    const parts = [
      `P${cell.priority}`,
      cell.kind === 'service' ? $_('services.card.svcShort') : cell.provider ? $_('services.card.pvdShort') : $_('services.card.epShort'),
      cell.label,
      cellStateLabel(cell.state),
    ];
    if ((cell.activeRequests ?? 0) > 0) {
      parts.push($_('services.card.activeShort', { values: { count: cell.activeRequests } }));
    }
    return parts.join(' · ');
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

<article
  class="nx-panel-raised flex min-w-0 flex-col transition-colors hover:border-carbon-500"
  data-testid="service-card"
  data-service-name={row.service.name}
>
  <!-- 1. Card Header -->
  <header class="flex items-start justify-between gap-3 border-b border-carbon-600 px-4 py-3">
    <div class="flex min-w-0 flex-1 items-start gap-2.5">
      <span class="nx-stripe mt-1 shrink-0 {stripeClass}" aria-hidden="true"></span>
      <div class="min-w-0 flex-1">
        <button
          bind:this={nameButtonEl}
          type="button"
          class="block max-w-full truncate text-left font-mono text-base font-semibold text-zinc-50 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
          title={row.service.name}
          data-testid="service-name-button"
          onclick={(event) => onInspect(row.service, event.currentTarget)}
        >
          {row.service.name}
        </button>
        {#if row.service.description}
          <p class="mt-0.5 truncate text-label text-zinc-400" title={row.service.description}>
            {row.service.description}
          </p>
        {/if}
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-1" data-testid="service-card-actions">
      {#if activeRequests > 0 && !$isLoading}
        <span
          class="nx-display mr-1.5 whitespace-nowrap text-sm tabular-nums text-nexus-400"
          title={$_('services.cardActiveTooltip')}
          data-testid="service-active-badge"
        >
          {$_('services.card.activeShort', { values: { count: activeRequests } })}
        </span>
      {/if}
      <Button
        variant="ghost"
        size="icon-sm"
        title={$isLoading ? '' : $_('common.edit')}
        aria-label={$isLoading ? '' : `${$_('common.edit')} ${row.service.name}`}
        onclick={() => onEdit(row.service.name)}
      >
        <SquarePen class="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
      <BDropdownAction
        items={actionItems}
        triggerVariant="ghost"
        triggerSize="icon-sm"
        width="w-40"
        onselect={handleMenuAction}
      >
        {#snippet trigger()}
          <EllipsisVertical class="h-3.5 w-3.5" aria-hidden="true" />
          <span class="sr-only">{$isLoading ? '' : $_('services.card.moreActions')}</span>
        {/snippet}
      </BDropdownAction>
    </div>
  </header>

  <!-- 2. LED Node Matrix Strip + Honest Health Readout -->
  <div
    class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-carbon-600/70 bg-carbon-900/40 px-4 py-2.5"
    data-testid="service-led-strip"
  >
    <div class="flex max-w-full shrink-0 items-center gap-2 sm:gap-2.5">
      <span class="shrink-0 font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
        {$isLoading ? '' : $_('services.card.nodeMatrix')}
      </span>

      {#if row.cells.length > 0}
        <div class="flex flex-wrap items-center gap-0.5 sm:gap-1" data-testid="service-led-matrix">
          {#each visibleLedCells as cell (cell.key)}
            <button
              type="button"
              class="h-3.5 w-2 shrink-0 transition-transform hover:scale-y-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-nexus-500 {ledCellClass(cell)}"
              title={ledCellTitle(cell)}
              aria-label={ledCellTitle(cell)}
              data-testid="service-led-cell"
              data-node-state={cell.state}
              data-node-kind={cell.kind}
              data-node-active={(cell.activeRequests ?? 0) > 0 ? 'true' : undefined}
              onclick={(event) => onInspect(row.service, event.currentTarget)}
            ></button>
          {/each}
          {#if overflowLedCount > 0}
            <button
              type="button"
              class="ml-0.5 font-mono text-label tabular-nums text-zinc-400 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-nexus-500"
              onclick={(event) => onInspect(row.service, event.currentTarget)}
            >
              +{overflowLedCount}
            </button>
          {/if}
        </div>
      {:else}
        <span class="font-mono text-label text-zinc-500">—</span>
      {/if}
    </div>

    <div class="shrink-0 font-mono text-label tabular-nums" data-testid="service-health-readout">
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
            <span class="text-zinc-400"> · {$_('services.disabledCount', { values: { count: row.health.disabled } })}</span>
          {/if}
        {:else}
          <span class="inline-flex flex-wrap items-center gap-x-1.5">
            {#if row.health.healthy > 0}
              <span class="text-zinc-200">{row.health.healthy}/{enabledCount}</span>
            {/if}
            {#if row.hasMissingChild}
              <span class="font-semibold text-red-400">{$_('services.missingReference')}</span>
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
          </span>
        {/if}
      {/if}
    </div>
  </div>

  <!-- 3. Borderless 2-Column Body (Primary Targets | w-px divider | Resilience & Plugins) -->
  <div class="grid flex-1 grid-cols-1 gap-3.5 px-4 py-3.5 sm:grid-cols-[minmax(0,1.55fr)_1px_minmax(0,0.95fr)]">
    <!-- Left Column: Primary Targets -->
    <div class="min-w-0 space-y-2" data-testid="service-primary-targets">
      <div class="flex items-center justify-between gap-2">
        <span class="font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
          {$isLoading ? '' : $_('services.card.primaryTargets')}
        </span>
        {#if row.cells.length > 0 && !$isLoading}
          <button
            type="button"
            class="shrink-0 font-mono text-label text-nexus-300 transition-colors hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
            data-testid="view-all-endpoints"
            onclick={(event) => onInspect(row.service, event.currentTarget)}
          >
            {$_('services.card.allTargets', { values: { count: row.cells.length } })} →
          </button>
        {/if}
      </div>

      {#if topTargets.length > 0}
        <div class="space-y-1.5">
          {#each topTargets as cell (cell.key)}
            {@const code = cellShortcode(cell)}
            <div
              class="flex min-w-0 items-center gap-2 py-0.5 {cell.state === 'disabled' ? 'opacity-55' : ''}"
              data-testid="service-target-row"
            >
              <span class="inline-flex shrink-0">
                <StatusDot status={cellDotStatus(cell.state)} />
              </span>
              <span class="w-5 shrink-0 font-mono text-label tabular-nums text-zinc-400">
                P{cell.priority}
              </span>
              <span class="w-8 shrink-0 font-mono text-label font-semibold uppercase tracking-command {code.toneClass}">
                {code.text}
              </span>

              <div class="min-w-0 flex-1 truncate font-mono text-sm">
                {#if cell.kind === 'service' && cell.state !== 'missing'}
                  <RelationshipLink type="service" name={cell.label} className="min-w-0 max-w-full text-sm" />
                {:else if cell.state === 'missing'}
                  <span class="truncate text-red-300" title={cell.label}>{cell.label}</span>
                {:else if cell.provider}
                  {@const sourceLabel = $isLoading ? '' : getPluginText(cell.provider.source, cell.provider.plugin, $_)}
                  <span class="flex min-w-0 items-baseline gap-1.5" title={`${cell.label}${sourceLabel ? ` · ${sourceLabel}` : ''}`}>
                    <span class="max-w-full shrink-0 truncate {cell.provider.unresolved ? 'text-amber-300' : 'text-zinc-100'}">{cell.label}</span>
                    {#if sourceLabel}
                      <span class="hidden min-w-0 truncate text-label text-zinc-400 xl:inline">· {sourceLabel}</span>
                    {/if}
                  </span>
                {:else}
                  <span class="truncate text-zinc-100" title={cell.rawTarget ?? cell.label}>
                    {cell.label}
                  </span>
                {/if}
              </div>

              <span class="shrink-0 font-mono text-label tabular-nums">
                {#if !$isLoading}
                  {#if cell.kind === 'service' && cell.childSummary}
                    {@const childEnabled = Math.max(0, cell.childSummary.total - cell.childSummary.disabled)}
                    <span class={cell.state === 'healthy' ? 'text-emerald-300' : cell.state === 'unhealthy' ? 'text-red-400' : 'text-amber-300'}>
                      {cell.childSummary.healthy}/{childEnabled}
                    </span>
                  {:else if (cell.activeRequests ?? 0) > 0}
                    <span class="font-semibold text-nexus-300">
                      {$_('services.card.activeShort', { values: { count: cell.activeRequests } })}
                    </span>
                  {:else if cell.state === 'unhealthy' || cell.state === 'missing'}
                    <span class="text-red-400">{cellStateLabel(cell.state)}</span>
                  {:else if cell.state === 'halfOpen' || cell.state === 'mixed'}
                    <span class="text-amber-300">{cellStateLabel(cell.state)}</span>
                  {:else if cell.state === 'disabled'}
                    <span class="text-zinc-500">{$_('upstream.disabled')}</span>
                  {/if}
                {/if}
              </span>
            </div>
          {/each}
        </div>
      {:else}
        <div class="flex flex-wrap items-center justify-between gap-2 py-1">
          <span class="font-mono text-label text-zinc-400">
            {$isLoading ? '' : $_('services.card.emptyTargets')}
          </span>
          <button
            type="button"
            class="inline-flex items-center gap-0.5 font-mono text-label text-nexus-300 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
            onclick={() => onEdit(row.service.name, 'endpoints')}
          >
            <span>{$isLoading ? '' : $_('services.card.configureTargets')}</span>
            <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      {/if}
    </div>

    <!-- Independent vertical column hairline divider -->
    <div class="hidden bg-carbon-600/60 sm:block" aria-hidden="true"></div>

    <!-- Right Column: Resilience & Plugins -->
    <div class="min-w-0 space-y-2" data-testid="service-resilience-plugins">
      <span class="block font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
        {$isLoading ? '' : $_('services.card.resilienceAndPlugins')}
      </span>

      {#if shownCapabilities.length > 0}
        <div class="flex flex-wrap items-center gap-1.5">
          {#each shownCapabilities as item (item.key)}
            {#if item.kind === 'policy'}
              <FeatureBadge
                badge={item.badge}
                className="shrink-0 whitespace-nowrap text-label text-zinc-300 hover:text-nexus-300"
                onclick={() => onEdit(row.service.name, item.badge.section)}
              />
            {:else}
              <button
                type="button"
                class="nx-feature-tag-interactive min-w-0 max-w-44 gap-1 text-label normal-case text-zinc-300 hover:text-nexus-300 {item.disabled ? 'line-through opacity-50' : ''}"
                title={`${item.label}${item.label !== item.name ? ` (${item.name})` : ''}${item.disabled ? ' · OFF' : ''}`}
                data-testid="service-plugin-chip"
                onclick={() => onEdit(row.service.name, 'plugins')}
              >
                <Plug class="h-3 w-3 shrink-0 text-zinc-400" aria-hidden="true" />
                <span class="truncate">{item.label}</span>
              </button>
            {/if}
          {/each}
          {#if extraCapabilityCount > 0}
            <span
              class="shrink-0 font-mono text-label tabular-nums text-zinc-400"
              title={allCapabilitiesTooltip}
            >
              +{extraCapabilityCount}
            </span>
          {/if}
        </div>
      {:else}
        <div class="space-y-1.5 py-0.5">
          <p class="font-mono text-label text-zinc-400">
            {$isLoading ? '' : $_('services.card.directMode')}
          </p>
          <button
            type="button"
            class="inline-flex items-center gap-0.5 font-mono text-label text-nexus-300 transition-colors hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
            onclick={() => onEdit(row.service.name, 'availability')}
          >
            <span>{$isLoading ? '' : $_('services.card.configureHa')}</span>
            <ArrowUpRight class="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      {/if}
    </div>
  </div>

  <!-- 4. Blast-Radius Consumer Footer Rail -->
  <footer
    class="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-carbon-600/70 bg-carbon-900/35 px-4 py-2.5"
    data-testid="consumer-tags"
  >
    {#if row.isUnreferenced}
      <span class="inline-flex items-center gap-1.5 font-mono text-label text-amber-300">
        <StatusDot status="warn" />
        {$isLoading ? '' : $_('services.card.unreferencedClean')}
      </span>
    {:else}
      <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span class="shrink-0 font-mono text-label font-semibold uppercase tracking-command text-zinc-400">
          {$isLoading ? '' : $_('services.card.referencedByLabel')}
        </span>
        {#each row.consumerLinks.slice(0, 4) as link (`${link.type}:${link.name}`)}
          <RelationshipLink type={link.type} name={link.name} className="min-w-0 max-w-full text-label" />
        {/each}
        {#if row.consumerLinks.length > 4}
          <span
            class="font-mono text-label tabular-nums text-zinc-400"
            title={row.consumerLinks.map((link) => link.name).join(', ')}
          >
            +{row.consumerLinks.length - 4}
          </span>
        {/if}
      </div>
      <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400">
        {$isLoading ? '' : $_('services.card.totalConsumers', { values: { count: row.consumerLinks.length } })}
      </span>
    {/if}
  </footer>
</article>
