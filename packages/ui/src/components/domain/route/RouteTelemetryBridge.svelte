<!--
  RouteTelemetryBridge — Top 4 independent industrial telemetry cards for the
  route control console (INDUSTRIAL_DESIGN_SYSTEM.md §3.2.1 & §5.3).
  Each card is a standalone nx-panel-raised nx-bracketed chassis separated by
  gap-3 so the carbon-950 dot-grid floor shows through. Clicking the ATTENTION
  card toggles the attention health band filter.
-->
<script lang="ts">
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import { _, isLoading } from '$i18n';
  import { CornerBrackets, MetricBar, StatusDot } from '$components/industrial';
  import type {
    RouteHealthBandCounts,
    RouteTargetSummaryKind,
    UpstreamFleetHealthSummary,
  } from '$utils/route-service-view-model';

  export interface RouteBridgeActivity {
    readonly status: 'complete' | 'none' | 'unavailable';
    readonly activeRequests?: number;
    readonly activeEndpoints?: number;
    readonly reason?: string;
  }

  interface Props {
    totalRoutes: number;
    visibleRoutes: number;
    filtered: boolean;
    kindCounts: Readonly<Record<RouteTargetSummaryKind, number>>;
    fleet: UpstreamFleetHealthSummary;
    activity: RouteBridgeActivity;
    bands: RouteHealthBandCounts;
    attentionActive: boolean;
    onToggleAttention: () => void;
  }

  let {
    totalRoutes,
    visibleRoutes,
    filtered,
    kindCounts,
    fleet,
    activity,
    bands,
    attentionActive,
    onToggleAttention,
  }: Props = $props();

  const kindEntries = $derived.by(() => {
    if ($isLoading) return [] as { label: string; count: number }[];
    const items: { key: string; count: number }[] = [
      { key: 'routes.telemetry.kindServiceShort', count: kindCounts.service },
      { key: 'routes.telemetry.kindMixedShort', count: kindCounts.mixed },
      { key: 'routes.telemetry.kindEndpointShort', count: kindCounts.custom_endpoints },
      { key: 'routes.telemetry.kindDirectShort', count: kindCounts.direct_response },
      { key: 'routes.telemetry.kindMissingShort', count: kindCounts.missing_service },
      { key: 'routes.telemetry.kindEmptyShort', count: kindCounts.empty },
    ];
    return items
      .filter((item) => item.count > 0)
      .map((item) => ({ label: $_(item.key), count: item.count }));
  });

  const allKindParts = $derived(kindEntries.map((item) => `${item.label} ${item.count}`));

  const displayKindParts = $derived.by(() => {
    if ($isLoading || kindEntries.length === 0) return [] as string[];
    if (kindEntries.length <= 3) return allKindParts;
    const topThree = kindEntries.slice(0, 3).map((item) => `${item.label} ${item.count}`);
    const otherCount = kindEntries.slice(3).reduce((sum, item) => sum + item.count, 0);
    return [...topThree, `${$_('routes.telemetry.kindOtherShort')} ${otherCount}`];
  });

  const fleetSegments = $derived.by(() => {
    if ($isLoading) return [] as { value: number; tone: 'ok' | 'danger' | 'warn' | 'neutral'; label: string }[];
    return fleet.segments.map((segment) => ({
      value: segment.value,
      tone: segment.tone,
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

  const fleetValueClass = $derived(
    fleet.total === 0
      ? 'text-zinc-500'
      : fleet.enabled === 0
        ? 'text-zinc-400'
        : fleet.healthy === fleet.enabled
          ? 'text-emerald-400'
          : fleet.healthy === 0 && fleet.unhealthy > 0
            ? 'text-red-400'
            : 'text-zinc-50'
  );

  const fleetStripeClass = $derived(
    fleet.total === 0 || fleet.enabled === 0
      ? 'nx-stripe-zinc'
      : fleet.healthy === 0 && fleet.unhealthy > 0
        ? 'nx-stripe-red'
        : fleet.unhealthy > 0 || fleet.warning > 0 || fleet.healthy < fleet.enabled
          ? 'nx-stripe-amber'
          : 'nx-stripe-emerald'
  );

  const activityStripeClass = $derived(
    activity.status === 'complete' && (activity.activeRequests ?? 0) > 0
      ? ''
      : 'nx-stripe-zinc'
  );

  const attentionBreakdown = $derived.by(() => {
    if ($isLoading || bands.attention === 0) return '';
    const parts: string[] = [];
    if (bands.unhealthy > 0) parts.push($_('routes.telemetry.attentionUnhealthy', { values: { count: bands.unhealthy } }));
    if (bands.degraded > 0) parts.push($_('routes.telemetry.attentionDegraded', { values: { count: bands.degraded } }));
    if (bands.missing > 0) parts.push($_('routes.telemetry.attentionMissing', { values: { count: bands.missing } }));
    return parts.join(' · ');
  });

  const attentionStripeClass = $derived(
    attentionActive
      ? ''
      : bands.attention === 0
        ? 'nx-stripe-emerald'
        : bands.missing > 0 || bands.unhealthy > 0
          ? 'nx-stripe-red'
          : 'nx-stripe-amber'
  );
</script>

<section
  class="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-4"
  aria-label={$isLoading ? '' : $_('routes.telemetry.label')}
  data-testid="route-telemetry-bridge"
>
  <!-- Card 1: TOTAL CHANNELS -->
  <article
    class="nx-panel-raised nx-bracketed flex min-w-0 flex-col"
    data-testid="telemetry-total-channels"
  >
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-2 px-3.5 py-2">
      <div class="nx-panel-head-title min-w-0 flex-1">
        <span class="nx-stripe shrink-0" aria-hidden="true"></span>
        <span class="break-words">{$isLoading ? '' : $_('routes.telemetry.totalChannels')}</span>
      </div>
    </header>

    <div class="flex flex-1 flex-col justify-between gap-1.5 px-3.5 py-2.5">
      <div class="flex items-baseline gap-1.5">
        <span class="nx-metric text-2xl tabular-nums text-zinc-50 sm:text-3xl">
          {filtered ? visibleRoutes : totalRoutes}
        </span>
        {#if filtered}
          <span class="font-mono text-sm tabular-nums text-zinc-400">/ {totalRoutes}</span>
        {/if}
      </div>

      <p class="font-mono text-label tabular-nums text-zinc-400" title={allKindParts.join(' · ')}>
        {displayKindParts.length > 0 ? displayKindParts.join(' · ') : '—'}
      </p>
    </div>
  </article>

  <!-- Card 2: UPSTREAM FLEET -->
  <article
    class="nx-panel-raised nx-bracketed flex min-w-0 flex-col"
    data-testid="telemetry-upstream-fleet"
  >
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-2 px-3.5 py-2">
      <div class="nx-panel-head-title min-w-0 flex-1">
        <span class="nx-stripe shrink-0 {fleetStripeClass}" aria-hidden="true"></span>
        <span class="break-words">{$isLoading ? '' : $_('routes.telemetry.upstreamFleet')}</span>
      </div>
    </header>

    <div class="flex flex-1 flex-col justify-between gap-1.5 px-3.5 py-2.5">
      {#if fleet.total > 0}
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <div class="flex items-baseline gap-1">
            <span class="nx-metric text-2xl tabular-nums sm:text-3xl {fleetValueClass}">{fleet.healthy}</span>
            <span class="font-mono text-sm tabular-nums text-zinc-400">/ {fleet.total}</span>
          </div>
          {#if !$isLoading && (fleet.unhealthy > 0 || fleet.warning > 0 || fleet.disabled > 0)}
            <div class="flex flex-wrap items-center gap-1.5 font-mono text-label tabular-nums">
              {#if fleet.disabled > 0}
                <span class="text-zinc-400">{$_('routes.telemetry.fleetDisabledShort', { values: { count: fleet.disabled } })}</span>
              {/if}
              {#if fleet.unhealthy > 0}
                <span class="text-red-400">
                  {$_('routes.telemetry.fleetUnhealthyShort', { values: { count: fleet.unhealthy } })}
                </span>
              {/if}
              {#if fleet.warning > 0}
                <span class="text-amber-400">
                  {$_('routes.telemetry.fleetWarnShort', { values: { count: fleet.warning } })}
                </span>
              {/if}
            </div>
          {/if}
        </div>
        <MetricBar
          headless
          label={$isLoading ? '' : $_('routes.telemetry.upstreamFleet')}
          value={fleet.healthy}
          max={fleet.total}
          valueLabel={$isLoading ? '' : $_('routes.telemetry.fleetHealthyRatio', { values: { healthy: fleet.healthy, total: fleet.total } })}
          segments={fleetSegments}
        />
      {:else}
        <div class="nx-metric text-2xl tabular-nums text-zinc-500 sm:text-3xl">0</div>
        <p class="font-mono text-label text-zinc-400">
          {$isLoading ? '' : $_('routes.telemetry.noUpstreams')}
        </p>
      {/if}
    </div>
  </article>

  <!-- Card 3: LIVE IN-FLIGHT -->
  <article
    class="nx-panel-raised nx-bracketed flex min-w-0 flex-col"
    title={$isLoading ? '' : $_('routes.summary.activeTooltip') + (activity.status === 'unavailable' && activity.reason ? ` ${$_(activity.reason)}` : '')}
    data-testid="telemetry-live-inflight"
  >
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-2 px-3.5 py-2">
      <div class="nx-panel-head-title min-w-0 flex-1">
        <span class="nx-stripe shrink-0 {activityStripeClass}" aria-hidden="true"></span>
        <span class="break-words">{$isLoading ? '' : $_('routes.telemetry.liveInFlight')}</span>
      </div>
    </header>

    <div class="flex flex-1 flex-col justify-between gap-1.5 px-3.5 py-2.5">
      {#if activity.status === 'complete'}
        {@const activeReq = activity.activeRequests ?? 0}
        {@const activeEp = activity.activeEndpoints ?? 0}
        <div class="nx-metric text-2xl tabular-nums sm:text-3xl {activeReq > 0 ? 'text-nexus-400' : 'text-zinc-200'}">
          {activeReq}
        </div>
        <div class="flex items-center gap-1.5 font-mono text-label tabular-nums {activeReq > 0 ? 'text-zinc-300' : 'text-zinc-400'}">
          <StatusDot status={activeReq > 0 ? 'accent' : 'idle'} />
          {#if activeEp > 0 && !$isLoading}
            <span class="truncate">{$_('routes.summary.activeEndpoints', { values: { count: activeEp } })}</span>
          {:else if !$isLoading}
            <span class="truncate">{$_('routes.telemetry.idle')}</span>
          {/if}
        </div>
      {:else}
        <div class="nx-metric text-2xl text-zinc-500 sm:text-3xl">—</div>
        <p class="truncate font-mono text-label text-zinc-400">
          {#if !$isLoading}
            {$_(activity.status === 'none' ? 'runtime.notApplicable' : (activity.reason ?? 'runtime.unavailable'))}
          {/if}
        </p>
      {/if}
    </div>
  </article>

  <!-- Card 4: ATTENTION (interactive band shortcut) -->
  <button
    type="button"
    class="nx-panel-raised nx-bracketed group flex min-w-0 flex-col items-stretch text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {attentionActive
      ? '!border-nexus-500 bg-nexus-500/10 ring-1 ring-inset ring-nexus-500/35'
      : 'hover:bg-carbon-700/60'}"
    aria-pressed={attentionActive}
    title={$isLoading ? '' : $_(attentionActive ? 'routes.telemetry.clearAttentionHint' : 'routes.telemetry.filterAttentionHint')}
    onclick={onToggleAttention}
    data-testid="telemetry-attention-bay"
  >
    <CornerBrackets />
    <div class="nx-panel-head w-full shrink-0 gap-2 px-3.5 py-2">
      <div class="nx-panel-head-title min-w-0 flex-1">
        <span class="nx-stripe shrink-0 {attentionStripeClass}" aria-hidden="true"></span>
        <span class="min-w-0 truncate {attentionActive ? 'text-nexus-300' : ''}">
          {$isLoading ? '' : $_('routes.telemetry.attention')}
        </span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        {#if attentionActive && !$isLoading}
          <span class="font-mono text-label uppercase tracking-chiseled text-nexus-300">
            {$_('routes.telemetry.filtering')}
          </span>
        {/if}
        <ArrowUpRight
          class="h-3.5 w-3.5 shrink-0 transition-colors {attentionActive ? 'text-nexus-400' : 'text-zinc-400 group-hover:text-nexus-300'}"
          aria-hidden="true"
        />
      </div>
    </div>

    <div class="flex w-full flex-1 flex-col justify-between gap-1.5 px-3.5 py-2.5">
      <div
        class="nx-metric text-2xl tabular-nums sm:text-3xl {bands.attention === 0
          ? 'text-emerald-400'
          : bands.missing > 0 || bands.unhealthy > 0
            ? 'text-red-400'
            : 'text-amber-400'}"
      >
        {bands.attention}
      </div>

      <p class="truncate font-mono text-label tabular-nums {attentionActive ? 'text-nexus-200' : bands.attention > 0 ? 'text-zinc-300' : 'text-emerald-400/85'}">
        {#if !$isLoading}
          {bands.attention > 0 ? attentionBreakdown : $_('routes.telemetry.nominal')}
        {/if}
      </p>
    </div>
  </button>
</section>
