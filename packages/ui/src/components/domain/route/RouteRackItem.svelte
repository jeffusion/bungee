<!--
  RouteRackItem — Full-width industrial channel rack strip for the route console.
  Utilizes the full desktop chassis width across 6 strictly column-aligned zones:
  (1) Channel Identity & Path Rewrite, (2) Forwarding Target / Response with fixed
  port shortcodes, (3) Unified Policies & Plugins tags (max 3 + overflow),
  (4) Honest Upstream Health with compact w-24 MetricBar, (5) Centered Live
  In-Flight Readout, (6) Right-aligned Direct Hardware Action Keys.
  Gracefully reflows below lg / 390px without horizontal overflow.
  Strictly forbids border-l-* and .nx-row-active.
-->
<script module lang="ts">
  import type { Route } from '$api/routes';
  import type {
    RouteFeatureBadgeDescriptor,
    RouteHealthBand,
    RouteHealthBreakdown,
    RouteTargetSummary,
    ServiceEndpointPreviewGroup,
    ServiceHealthAggregate,
    ServiceReferencePreviewItem,
  } from '$utils/route-service-view-model';

  export interface RoutePluginBindingItem {
    readonly name: string;
    readonly label: string;
    readonly disabled: boolean;
  }

  export interface RouteRowActivity {
    readonly status: 'complete' | 'none' | 'unavailable';
    readonly activeRequests?: number;
    readonly activeEndpoints?: number;
    readonly reason?: string;
  }

  export interface RouteRowResponseSummary {
    readonly status?: number;
    readonly redirect?: { readonly status: number; readonly target: string };
    readonly ruleCount: number;
  }

  export interface RouteConsoleRow {
    readonly route: Route;
    readonly matchOrder: number;
    readonly target: RouteTargetSummary;
    readonly badges: RouteFeatureBadgeDescriptor[];
    readonly policyBadges: RouteFeatureBadgeDescriptor[];
    readonly pluginBindings: RoutePluginBindingItem[];
    readonly healthAgg: ServiceHealthAggregate;
    readonly healthBreakdown: RouteHealthBreakdown;
    readonly healthBand: RouteHealthBand;
    readonly serviceTargets: ServiceReferencePreviewItem[];
    readonly endpointTargets: ServiceEndpointPreviewGroup[];
    readonly sharedPeers: Route[];
    readonly activity: RouteRowActivity;
    readonly response: RouteRowResponseSummary;
    readonly pathRewrites: [string, string][];
  }
</script>

<script lang="ts">
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import EllipsisVertical from 'lucide-svelte/icons/ellipsis-vertical';
  import Plug from 'lucide-svelte/icons/plug';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import { BDropdownAction, MetricBar, StatusDot } from '$components/industrial';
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
    row: RouteConsoleRow;
    selected: boolean;
    serviceShareCount: number;
    duplicating?: boolean;
    deleting?: boolean;
    canDuplicate?: boolean;
    onSelect: (route: Route, trigger: HTMLElement | null) => void;
    onEdit: (path: string, section?: string) => void;
    onGotoFeature: (path: string, section: string) => void;
    onOpenFullTable: (route: Route, trigger: HTMLElement | null) => void;
    onDuplicate: (route: Route) => void;
    onDelete: (route: Route) => void;
  }

  let {
    row,
    selected,
    serviceShareCount,
    duplicating = false,
    deleting = false,
    canDuplicate = true,
    onSelect,
    onEdit,
    onGotoFeature,
    onOpenFullTable,
    onDuplicate,
    onDelete,
  }: Props = $props();

  let pathButtonEl = $state<HTMLButtonElement | null>(null);

  function stripProtocol(value: string): string {
    return value.replace(/^https?:\/\//i, '');
  }

  const formattedOrder = $derived(String(row.matchOrder).padStart(2, '0'));

  const ledStatus = $derived<'ok' | 'warn' | 'danger' | 'idle'>(
    row.target.kind === 'direct_response'
      ? 'idle'
      : row.target.kind === 'missing_service' || row.healthAgg.state === 'unhealthy'
        ? 'danger'
        : row.healthAgg.state === 'degraded' || row.healthAgg.state === 'mixed'
          ? 'warn'
          : row.healthAgg.state === 'healthy'
            ? 'ok'
            : 'idle'
  );

  const visiblePolicyBadges = $derived(
    row.policyBadges.filter(
      (badge) => badge.section !== 'directResponse' || row.target.kind !== 'direct_response'
    )
  );

  // Unified capability order: policies -> enabled plugins -> disabled plugins.
  // Deterministic single-line cap: up to 2 chips + overflow +N so 1024px never collides with Health.
  const MAX_VISIBLE_CAPABILITIES = 2;
  const capabilityItems = $derived.by<CapabilityChip[]>(() => {
    const items: CapabilityChip[] = [];
    for (const badge of visiblePolicyBadges) {
      items.push({ kind: 'policy', key: `policy:${badge.id}`, badge });
    }
    row.pluginBindings.forEach((binding, idx) => {
      if (!binding.disabled) {
        items.push({
          kind: 'plugin',
          key: `plugin:${binding.name}:${idx}`,
          name: binding.name,
          label: binding.label,
          disabled: false,
        });
      }
    });
    row.pluginBindings.forEach((binding, idx) => {
      if (binding.disabled) {
        items.push({
          kind: 'plugin',
          key: `plugin:${binding.name}:${idx}`,
          name: binding.name,
          label: binding.label,
          disabled: true,
        });
      }
    });
    return items;
  });

  const shownCapabilities = $derived(capabilityItems.slice(0, MAX_VISIBLE_CAPABILITIES));
  const extraCapabilityCount = $derived(Math.max(0, capabilityItems.length - shownCapabilities.length));
  const hasCapabilities = $derived(capabilityItems.length > 0);

  function formatPluginChipTitle(name: string, label: string, disabled: boolean): string {
    return `${label}${label !== name ? ` (${name})` : ''}${disabled ? ' · OFF' : ''}`;
  }

  const allCapabilitiesTooltip = $derived.by(() => {
    if ($isLoading) return '';
    return capabilityItems
      .map((item) =>
        item.kind === 'policy'
          ? (item.badge.labelKey ? $_(item.badge.labelKey) : item.badge.label)
          : formatPluginChipTitle(item.name, item.label, item.disabled)
      )
      .join(' · ');
  });

  const firstRewrite = $derived(row.pathRewrites[0] ?? null);
  const rewriteTooltip = $derived(
    $isLoading
      ? ''
      : row.pathRewrites.map(([from, to]) => `${from} → ${to || $_('routes.rewriteEmpty')}`).join('\n')
  );

  const sharedTooltip = $derived(
    $isLoading || row.sharedPeers.length === 0
      ? ''
      : $_('routes.sharedServiceTooltip', {
          values: { routes: row.sharedPeers.map((peer) => peer.path).join(', ') },
        })
  );

  const activityTooltip = $derived.by(() => {
    if ($isLoading) return '';
    const base =
      row.activity.status === 'unavailable' && row.activity.reason
        ? $_(row.activity.reason)
        : $_('routes.cardActiveTooltip');
    return sharedTooltip ? `${base}\n${sharedTooltip}` : base;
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

  const canShowFullTable = $derived(
    row.target.kind !== 'direct_response' && row.target.kind !== 'empty'
  );

  const actionItems = $derived.by(() => {
    if ($isLoading) return [];
    return [
      { value: 'inspect', label: $_('routes.inspector.inspectAction') },
      ...(canShowFullTable ? [{ value: 'full-table', label: $_('routes.console.fullTableAction') }] : []),
      { value: 'copy', label: $_('common.copy'), disabled: duplicating || !canDuplicate },
      { value: 'delete', label: $_('common.delete'), disabled: deleting },
    ];
  });

  function handleAction(value: string) {
    const trigger = pathButtonEl;
    if (value === 'inspect') onSelect(row.route, trigger);
    else if (value === 'full-table') onOpenFullTable(row.route, trigger);
    else if (value === 'copy') onDuplicate(row.route);
    else if (value === 'delete') onDelete(row.route);
  }

  function handleContainerClick(event: MouseEvent) {
    if (
      event.target instanceof Element &&
      event.target.closest('button, a, [role="menuitem"], [data-testid="action-controls"]')
    ) {
      return;
    }
    onSelect(row.route, pathButtonEl);
  }

  const firstService = $derived(row.serviceTargets[0] ?? null);
  const firstEndpoint = $derived(row.endpointTargets[0] ?? null);
  const restEndpointGroups = $derived(row.endpointTargets.slice(1));
  const restEndpointCount = $derived(
    restEndpointGroups.reduce((sum, group) => sum + group.count, 0)
  );
  const totalEndpointCount = $derived(
    row.endpointTargets.reduce((sum, group) => sum + group.count, 0)
  );
  const warningCount = $derived(
    row.healthAgg.halfOpen + row.healthAgg.mixed + row.healthAgg.unknown
  );
  const hasActiveRequests = $derived(
    row.activity.status === 'complete' && (row.activity.activeRequests ?? 0) > 0
  );

  const targetPortMeta = $derived.by(() => {
    if (row.target.kind === 'direct_response') {
      return { key: 'routes.console.directPrefix', toneClass: 'text-sky-400' };
    }
    if (row.target.kind === 'missing_service') {
      return { key: 'routes.console.missingPrefix', toneClass: 'text-red-400' };
    }
    if (row.target.kind === 'empty') {
      return { key: 'routes.console.emptyPrefix', toneClass: 'text-zinc-500' };
    }
    if (firstService) {
      return { key: 'routes.console.servicePrefix', toneClass: 'text-zinc-300' };
    }
    if (firstEndpoint?.provider) {
      return { key: 'routes.console.providerPrefix', toneClass: 'text-sky-300' };
    }
    if (firstEndpoint) {
      return { key: 'routes.console.endpointPrefix', toneClass: 'text-zinc-300' };
    }
    return { key: 'routes.console.emptyPrefix', toneClass: 'text-zinc-500' };
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  class="group relative grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3.5 py-3 transition-colors lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1.45fr)_minmax(0,1.15fr)_minmax(8.25rem,0.78fr)_4.75rem_4.75rem] lg:gap-x-4 lg:px-4 lg:py-3 {selected
    ? 'bg-carbon-700/80 shadow-[inset_0_1px_0_0_rgba(249,115,22,0.55),inset_0_-1px_0_0_rgba(249,115,22,0.55)]'
    : 'bg-carbon-800 hover:bg-carbon-700/45'}"
  data-testid="route-row"
  data-route-path={row.route.path}
  data-selected={selected ? 'true' : undefined}
  onclick={handleContainerClick}
>
  {#if selected}
    <span
      class="nx-caret-left pointer-events-none absolute left-1 top-1/2 -translate-y-1/2 lg:left-1.5"
      aria-hidden="true"
    ></span>
  {/if}

  <!-- Zone 1: Channel Identity (01 + StatusDot + Path + Quiet Path Rewrite) -->
  <div class="col-start-1 row-start-1 min-w-0 space-y-1">
    <div class="flex min-w-0 items-center gap-2">
      <span
        class="w-6 shrink-0 font-mono text-label tabular-nums {selected ? 'text-nexus-300' : 'text-zinc-400'}"
        title={$isLoading ? '' : $_('routes.console.matchOrderLabel', { values: { order: row.matchOrder } })}
      >
        {formattedOrder}
      </span>
      <span class="inline-flex shrink-0">
        <StatusDot status={ledStatus} />
      </span>
      <button
        bind:this={pathButtonEl}
        type="button"
        class="min-w-0 flex-1 truncate text-left font-mono text-base font-semibold tracking-tight transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {selected
          ? 'text-nexus-200'
          : 'text-zinc-50 group-hover:text-nexus-300'}"
        aria-current={selected ? 'true' : undefined}
        title={row.route.path}
        data-testid="route-path-link"
        onclick={(event) => onSelect(row.route, event.currentTarget)}
      >
        {row.route.path}
      </button>
    </div>

    {#if firstRewrite && !$isLoading}
      <div class="pl-12">
        <button
          type="button"
          class="inline-flex max-w-full items-center gap-1 font-mono text-label text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
          title={rewriteTooltip}
          data-testid="route-rewrite-link"
          onclick={(event) => {
            event.stopPropagation();
            onEdit(row.route.path, 'match');
          }}
        >
          <span class="min-w-0 truncate text-zinc-400">{firstRewrite[0]}</span>
          <ArrowRight class="h-3 w-3 shrink-0 text-zinc-500" aria-hidden="true" />
          <span class="shrink-0 text-zinc-300">
            {firstRewrite[1] || $_('routes.rewriteEmpty')}
          </span>
          {#if row.pathRewrites.length > 1}
            <span class="shrink-0 tabular-nums text-zinc-400">+{row.pathRewrites.length - 1}</span>
          {/if}
        </button>
      </div>
    {/if}
  </div>

  <!-- Zone 2: Forwarding Target / Response (aligned w-9 port shortcode + clean host/target) -->
  <div
    class="col-span-2 flex min-w-0 items-center gap-2 pl-8 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:pl-0"
    data-testid="target-cell"
  >
    <span class="w-9 shrink-0 font-mono text-label font-semibold uppercase tracking-command {targetPortMeta.toneClass}">
      {$isLoading ? '' : $_(targetPortMeta.key)}
    </span>

    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-sm lg:flex-nowrap">
      {#if row.target.kind === 'direct_response'}
        <span
          class="min-w-0 break-all text-zinc-200 sm:truncate"
          title={row.response.redirect?.target || undefined}
        >
          {#if row.response.status !== undefined}
            HTTP {row.response.status}
          {/if}
          {#if row.response.redirect}
            {row.response.status !== undefined ? ' · ' : ''}HTTP {row.response.redirect.status}{row.response.redirect.target ? ` → ${stripProtocol(row.response.redirect.target)}` : ''}
          {/if}
          {#if row.response.ruleCount > 0 && !$isLoading}
            {' · '}{$_('routes.card.responseRulesCount', { values: { count: row.response.ruleCount } })}
          {/if}
        </span>
      {:else if row.target.kind === 'missing_service'}
        <RelationshipLink
          type="service"
          name={row.target.serviceName ?? ''}
          isBroken={true}
          className="min-w-0"
        />
      {:else if row.target.kind === 'empty'}
        <span class="min-w-0 truncate text-zinc-400">
          {$isLoading ? '' : $_('routes.card.noTargetConfigured')}
        </span>
      {:else if firstService}
        <RelationshipLink
          type="service"
          name={firstService.name ?? firstService.serviceId}
          isBroken={firstService.name === undefined}
          className="min-w-0"
        />
        {#if row.serviceTargets.length > 1}
          <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400">+{row.serviceTargets.length - 1}</span>
        {/if}
        {#if serviceShareCount > 1 && !$isLoading}
          <span
            class="shrink-0 font-mono text-label tabular-nums text-zinc-400"
            title={sharedTooltip}
          >
            {$_('routes.sharedServiceBadge', { values: { count: serviceShareCount } })}
          </span>
        {/if}
        {#if totalEndpointCount > 0 && !$isLoading}
          <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400">
            {$_('routes.console.extraEndpoints', { values: { count: totalEndpointCount } })}
          </span>
        {/if}
      {:else if firstEndpoint}
        {#if firstEndpoint.provider}
          {@const sourceLabel = $isLoading ? '' : getPluginText(firstEndpoint.provider.source, firstEndpoint.provider.plugin, $_)}
          <span
            class="min-w-0 break-all sm:truncate"
            title={`${sourceLabel} / ${firstEndpoint.target}`}
          >
            <span class="text-zinc-400">{sourceLabel}</span>
            <span class="text-zinc-500"> / </span>
            <span class={firstEndpoint.provider.unresolved ? 'text-amber-300' : 'text-zinc-100'}>
              {firstEndpoint.target}
            </span>
          </span>
          {#if firstEndpoint.provider.badge}
            <span class="shrink-0 font-mono text-label text-zinc-400">{firstEndpoint.provider.badge}</span>
          {/if}
        {:else}
          <span class="min-w-0 break-all text-zinc-100 sm:truncate" title={firstEndpoint.target}>
            {stripProtocol(firstEndpoint.target)}
          </span>
        {/if}
        {#if firstEndpoint.count > 1}
          <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400">×{firstEndpoint.count}</span>
        {/if}
        {#if restEndpointGroups.length > 0 && !$isLoading}
          <span
            class="shrink-0 font-mono text-label tabular-nums text-zinc-400"
            title={$_('services.targetsOverflowSummary', { values: { groups: restEndpointGroups.length, total: restEndpointCount } })}
          >
            {restEndpointCount === restEndpointGroups.length
              ? `+${restEndpointCount}`
              : $_('routes.console.moreGroups', { values: { count: restEndpointGroups.length } })}
          </span>
        {/if}
      {/if}
    </div>
  </div>

  <!-- Zone 3: Unified Policies & Plugins (strict single-line desktop cap: max 2 + overflow +N) -->
  <div
    class="{hasCapabilities ? 'flex' : 'hidden lg:flex'} col-span-2 min-w-0 flex-wrap items-center gap-1.5 pl-8 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:flex-nowrap lg:overflow-hidden lg:pl-0"
    data-testid="capabilities-cell"
  >
    {#if hasCapabilities}
      {#each shownCapabilities as item (item.key)}
        {#if item.kind === 'policy'}
          <FeatureBadge
            badge={item.badge}
            className="shrink-0 whitespace-nowrap text-label text-zinc-300 hover:text-nexus-300"
            onclick={() => onGotoFeature(row.route.path, item.badge.section)}
          />
        {:else}
          <button
            type="button"
            class="nx-feature-tag-interactive min-w-0 max-w-36 gap-1 text-label normal-case text-zinc-300 hover:text-nexus-300 {item.disabled ? 'line-through opacity-50' : ''}"
            title={formatPluginChipTitle(item.name, item.label, item.disabled)}
            data-testid="route-plugin-chip"
            onclick={(event) => {
              event.stopPropagation();
              onEdit(row.route.path, 'plugins');
            }}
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
          data-testid="capabilities-overflow"
        >
          +{extraCapabilityCount}
        </span>
      {/if}
    {:else}
      <span class="font-mono text-sm text-zinc-500">—</span>
    {/if}
  </div>

  <!-- Zone 4: Upstream Health (concise status line + compact w-24 MetricBar) -->
  <div
    class="col-start-1 min-w-0 space-y-1 pl-8 font-mono text-label tabular-nums lg:col-start-4 lg:row-start-1 lg:pl-0"
    data-testid="health-cell"
  >
    <div class="truncate">
      {#if row.target.kind === 'direct_response'}
        <span class="uppercase tracking-command text-sky-300">
          {$isLoading ? '' : $_('routes.console.directShort')}
        </span>
      {:else if row.target.kind === 'missing_service'}
        <span class="uppercase tracking-command text-red-400">
          {$isLoading ? '' : $_('routes.console.missingShort')}
        </span>
      {:else if row.target.kind === 'empty'}
        <span class="uppercase tracking-command text-zinc-400">
          {$isLoading ? '' : $_('routes.console.emptyShort')}
        </span>
      {:else if row.healthBreakdown.allEnabledHealthy && row.healthBreakdown.disabledCount === 0}
        <span class="text-emerald-300">{row.healthAgg.healthy}/{row.healthAgg.total}</span>
      {:else if row.healthBreakdown.allEnabledHealthy && row.healthBreakdown.disabledCount > 0}
        <span class="whitespace-nowrap">
          <span class="text-emerald-300">{$isLoading ? '' : $_('routes.health.enabledCount', { values: { count: row.healthAgg.healthy } })}</span>
          <span class="text-zinc-400"> · {$isLoading ? '' : $_('services.disabledCount', { values: { count: row.healthBreakdown.disabledCount } })}</span>
        </span>
      {:else if row.healthAgg.total > 0}
        <span class="whitespace-nowrap">
          {#if row.healthAgg.healthy > 0}
            <span class="text-zinc-300">{$isLoading ? '' : $_('routes.health.healthyCount', { values: { count: row.healthAgg.healthy } })}</span>
          {/if}
          {#if row.healthAgg.unhealthy > 0}
            <span class="font-semibold text-red-400">
              {row.healthAgg.healthy > 0 ? ' · ' : ''}{$isLoading ? '' : $_('routes.health.unhealthyCount', { values: { count: row.healthAgg.unhealthy } })}
            </span>
          {/if}
          {#if warningCount > 0}
            <span class="text-amber-300">
              {row.healthAgg.healthy > 0 || row.healthAgg.unhealthy > 0 ? ' · ' : ''}{$isLoading ? '' : $_('routes.telemetry.fleetWarnShort', { values: { count: warningCount } })}
            </span>
          {/if}
          {#if row.healthAgg.disabled > 0 && row.healthAgg.healthy === 0 && row.healthAgg.unhealthy === 0 && warningCount === 0}
            <span class="text-zinc-400">{$isLoading ? '' : $_('services.disabledCount', { values: { count: row.healthAgg.disabled } })}</span>
          {/if}
        </span>
      {/if}
    </div>

    {#if metricSegments.length > 0}
      <div class="w-24">
        <MetricBar
          headless
          label={row.route.path}
          value={row.healthAgg.healthy}
          max={row.healthAgg.total}
          segments={metricSegments}
        />
      </div>
    {/if}
  </div>

  <!-- Zone 5: Live Orbitron In-Flight Readout (strictly centered) -->
  <div
    class="col-start-2 flex flex-col items-center justify-center text-center lg:col-start-5 lg:row-start-1"
    data-testid="activity-cell"
    title={activityTooltip}
  >
    {#if hasActiveRequests}
      <span class="nx-display text-lg tabular-nums text-nexus-400">
        {row.activity.activeRequests}
      </span>
    {:else}
      <span class="font-mono text-sm text-zinc-500">—</span>
    {/if}
  </div>

  <!-- Zone 6: Direct Hardware Action Keys ([Edit] + [More]) -->
  <div
    class="col-start-2 row-start-1 inline-flex shrink-0 items-center justify-end gap-1 transition-opacity lg:col-start-6 lg:row-start-1 {selected
      ? 'opacity-100'
      : 'opacity-100 lg:opacity-75 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100'}"
    data-testid="action-controls"
  >
    <Button
      variant="ghost"
      size="icon-sm"
      title={$isLoading ? '' : $_('common.edit')}
      aria-label={$isLoading ? '' : `${$_('common.edit')} ${row.route.path}`}
      onclick={(event) => {
        event.stopPropagation();
        onEdit(row.route.path);
      }}
    >
      <SquarePen class="h-3.5 w-3.5" aria-hidden="true" />
    </Button>
    <BDropdownAction
      items={actionItems}
      triggerVariant="ghost"
      triggerSize="icon-sm"
      width="w-40"
      onselect={handleAction}
    >
      {#snippet trigger()}
        <EllipsisVertical class="h-3.5 w-3.5" aria-hidden="true" />
        <span class="sr-only">{$isLoading ? '' : $_('routes.inspector.moreActions')}</span>
      {/snippet}
    </BDropdownAction>
  </div>
</div>
