<script module lang="ts">
  import type { Route } from '$api/routes';
  import type {
    RouteFeatureBadgeDescriptor,
    RouteHealthBand,
    RouteHealthBreakdown,
    RouteTargetSummary,
    ServiceTargetPreviewEntry,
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
    readonly directTargets: ServiceTargetPreviewEntry[];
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
    row: RouteConsoleRow;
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

  const activityTooltip = $derived.by(() => {
    if ($isLoading) return '';
    return row.activity.status === 'unavailable' && row.activity.reason
        ? $_(row.activity.reason)
        : $_('routes.cardActiveTooltip');
  });

  const canShowFullTable = $derived(
    row.target.kind !== 'direct_response' && row.target.kind !== 'empty'
  );

  const actionItems = $derived.by(() => {
    if ($isLoading) return [];
    return [
      ...(canShowFullTable ? [{ value: 'full-table', label: $_('routes.console.fullTableAction') }] : []),
      { value: 'copy', label: $_('common.copy'), disabled: duplicating || !canDuplicate },
      { value: 'delete', label: $_('common.delete'), disabled: deleting },
    ];
  });

  function handleAction(value: string) {
    if (value === 'full-table') onOpenFullTable(row.route, pathButtonEl);
    else if (value === 'copy') onDuplicate(row.route);
    else if (value === 'delete') onDelete(row.route);
  }

  const hasActiveRequests = $derived(
    row.activity.status === 'complete' && (row.activity.activeRequests ?? 0) > 0
  );

  const statusColors = {
    available: 'text-emerald-300', unavailable: 'text-red-400', degraded: 'text-amber-300',
    unknown: 'text-amber-300', disabled: 'text-zinc-400', missing: 'text-red-400',
  } as const;

  const targetStatuses = $derived.by(() => {
    const services = { available: 0, unavailable: 0, degraded: 0, unknown: 0, disabled: 0, missing: 0 };
    const endpoints = { available: 0, unavailable: 0, unknown: 0, disabled: 0 };
    for (const target of row.directTargets) {
      if (target.kind === 'endpoint') {
        endpoints.available += target.healthy;
        endpoints.unavailable += target.unhealthy;
        endpoints.unknown += target.unknown + target.mixed + target.halfOpen;
        endpoints.disabled += target.disabledCount;
        continue;
      }
      // Count the reference once. Half-open alone is not evidence of availability.
      switch (target.state) {
        case 'healthy': services.available++; break;
        case 'disabled': services.disabled++; break;
        case 'missing': services.missing++; break;
        case 'empty': case 'neutral': case 'unhealthy': services.unavailable++; break;
        case 'degraded':
          if (target.aggregate?.healthy) services.degraded++;
          else services.unknown++;
          break;
        default: services.unknown++;
      }
    }
    // Keep mixed summaries in the same order as the first occurrence of each target type.
    const groups = row.directTargets[0]?.kind === 'endpoint' ? { endpoints, services } : { services, endpoints };
    return Object.entries(groups).flatMap(([kind, counts]) =>
      Object.entries(counts).filter(([, count]) => count > 0).map(([state, count]) => ({
        key: `routes.console.${kind}.${state}`, count, color: statusColors[state as keyof typeof statusColors],
      }))
    );
  });
</script>

<div
  class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 bg-carbon-800 px-3.5 py-3 lg:grid-cols-[var(--route-columns)] lg:gap-x-4 lg:px-4"
  data-testid="route-row"
  data-route-path={row.route.path}
>
  <!-- Zone 1: Channel Identity (01 + StatusDot + Path + Quiet Path Rewrite) -->
  <div class="col-start-1 row-start-1 min-w-0 space-y-1">
    <div class="flex min-w-0 items-center gap-2">
      <span
        class="w-6 shrink-0 font-mono text-label tabular-nums text-zinc-400"
        title={$isLoading ? '' : $_('routes.console.matchOrderLabel', { values: { order: row.matchOrder } })}
      >
        {formattedOrder}
      </span>
      <span class="inline-flex shrink-0" title={$isLoading ? '' : $_(`routes.bands.${row.healthBand}`)}>
        <StatusDot status={ledStatus} />
      </span>
      <button
        bind:this={pathButtonEl}
        type="button"
        class="min-h-10 min-w-0 flex-1 truncate text-left font-mono text-base font-semibold tracking-tight text-zinc-50 underline-offset-4 transition-colors hover:text-nexus-300 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 lg:min-h-0 lg:flex-initial"
        aria-haspopup="dialog"
        title={$isLoading ? row.route.path : `${$_('routes.inspector.inspectAction')} · ${row.route.path}`}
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
          class="flex max-w-full items-center gap-1 font-mono text-label text-zinc-400 transition-colors hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500"
          title={rewriteTooltip}
          data-testid="route-rewrite-link"
          onclick={() => onEdit(row.route.path, 'match')}
        >
          <span class="min-w-0 truncate text-zinc-400">{firstRewrite[0]}</span>
          <ArrowRight class="h-3 w-3 shrink-0 text-zinc-500" aria-hidden="true" />
          <span class="min-w-0 truncate text-zinc-300">
            {firstRewrite[1] || $_('routes.rewriteEmpty')}
          </span>
          {#if row.pathRewrites.length > 1}
            <span class="shrink-0 tabular-nums text-zinc-400">+{row.pathRewrites.length - 1}</span>
          {/if}
        </button>
      </div>
    {/if}
  </div>

  <div class="col-span-2 grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1 pl-8 font-mono text-sm lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:pl-0"
    data-testid="target-cell">
    {#if row.target.kind === 'direct_response'}
      <span class="nx-badge h-5 justify-center border-carbon-500 bg-carbon-900 text-sky-400">{$isLoading ? '' : $_('routes.console.directPrefix')}</span>
      <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span class="basis-full text-zinc-100">{$isLoading ? '' : $_('routes.filters.targetType.direct')}</span>
        <span
          class="min-w-0 break-all text-label text-zinc-400 sm:truncate"
          title={row.response.redirect?.target || undefined}
        >
          {#if row.response.status !== undefined}
            HTTP {row.response.status}
          {/if}
          {#if row.response.redirect}
            {row.response.status !== undefined ? ' · ' : ''}HTTP {row.response.redirect.status}{row.response.redirect.target ? ` → ${stripProtocol(row.response.redirect.target)}` : ''}
          {/if}
          {#if row.response.ruleCount > 0 && !$isLoading}
            {row.response.status !== undefined || row.response.redirect ? ' · ' : ''}{$_('routes.card.responseRulesCount', { values: { count: row.response.ruleCount } })}
          {/if}
        </span>
      </div>
    {:else}
      {#each row.directTargets as item (item.key)}
        {@const missing = item.kind === 'service' && !item.name}
        {@const prefix = item.kind === 'service' ? (missing ? 'missingPrefix' : 'servicePrefix') : (item.provider ? 'providerPrefix' : 'endpointPrefix')}
        <span class="nx-badge h-5 justify-center border-carbon-500 bg-carbon-900 {missing ? 'text-red-400' : item.state === 'disabled' ? 'text-zinc-500' : 'text-zinc-300'}">
          {$isLoading ? '' : $_(`routes.console.${prefix}`)}
        </span>
        {#if item.kind === 'service'}
          <RelationshipLink type="service" name={item.name ?? item.serviceId} isBroken={missing} showIcon={false}
            className="min-w-0 max-w-full justify-self-start break-all {item.state === 'disabled' ? 'line-through opacity-60' : ''}" />
        {:else}
          <div class="flex min-w-0 flex-wrap items-baseline gap-x-2" class:line-through={item.state === 'disabled'}>
            {#if item.provider}
              {@const sourceLabel = $isLoading ? '' : getPluginText(item.provider.source, item.provider.plugin, $_)}
              <span
                class="min-w-0 break-all sm:truncate"
                title={`${sourceLabel} / ${item.target}`}
              >
                <span class="text-zinc-400">{sourceLabel}</span>
                <span class="text-zinc-500"> / </span>
                <span class={item.provider.unresolved ? 'text-amber-300' : 'text-zinc-100'}>
                  {item.target}
                </span>
              </span>
              {#if item.provider.badge}
                <span class="shrink-0 font-mono text-label text-zinc-400">{item.provider.badge}</span>
              {/if}
            {:else}
              <span class="min-w-0 break-all text-zinc-100 sm:truncate" title={item.target}>
                {stripProtocol(item.target)}
              </span>
            {/if}
            {#if item.count > 1}
              <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400">×{item.count}</span>
            {/if}
          </div>
        {/if}
      {:else}
        <span class="text-zinc-400">—</span>
      {/each}
    {/if}
  </div>

  <!-- Zone 3: Unified Policies & Plugins (max 2 + overflow +N) -->
  <div
    class="{hasCapabilities ? 'flex' : 'hidden lg:flex'} col-span-2 min-w-0 flex-wrap items-center gap-1.5 pl-8 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:pl-0"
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
            onclick={() => onEdit(row.route.path, 'plugins')}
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

  <!-- Status uses the same direct dependencies as the target column. -->
  <div class="col-span-2 min-w-0 space-y-1 pl-8 font-mono text-label tabular-nums lg:col-span-1 lg:col-start-4 lg:row-start-1 lg:pl-0"
    data-testid="health-cell">
    {#each targetStatuses as status (status.key)}
      <div class={status.color}>{$isLoading ? '' : $_(status.key, { values: { count: status.count } })}</div>
    {:else}
      <span class="text-zinc-400">—</span>
    {/each}
    {#if !$isLoading && (hasActiveRequests || row.activity.status === 'unavailable')}
      <div class="text-zinc-400" data-testid="activity-cell" title={activityTooltip}>
        {$_('routes.telemetry.liveInFlight')} · {hasActiveRequests ? row.activity.activeRequests : $_(row.activity.reason ?? 'runtime.unavailable')}
      </div>
    {/if}
  </div>

  <!-- Zone 5: Direct Hardware Action Keys ([Edit] + [More]) -->
  <div
    class="col-start-2 row-start-1 inline-flex shrink-0 items-center justify-end gap-1 lg:col-start-5"
    data-testid="action-controls"
  >
    <Button
      variant="ghost"
      size="icon-sm"
      title={$isLoading ? '' : $_('common.edit')}
      aria-label={$isLoading ? '' : `${$_('common.edit')} ${row.route.path}`}
      onclick={() => onEdit(row.route.path)}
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
