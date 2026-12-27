<script lang="ts">
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import { _, isLoading } from '$i18n';
  import { CornerBrackets, MetricBar, StatusDot } from '$components/industrial';
  import type { UpstreamFleetHealthSummary } from '$utils/route-service-view-model';

  export interface ServicePoolActivity {
    readonly status: 'complete' | 'none' | 'unavailable';
    readonly activeRequests?: number;
    readonly activeEndpoints?: number;
    readonly reason?: string;
  }

  interface Props {
    totalServices: number;
    visibleServices: number;
    referencedServices: number;
    unreferencedServices: number;
    filtered: boolean;
    fleet: UpstreamFleetHealthSummary;
    activity: ServicePoolActivity;
    unreferencedActive: boolean;
    onToggleUnreferenced: () => void;
  }

  let {
    totalServices,
    visibleServices,
    referencedServices,
    unreferencedServices,
    filtered,
    fleet,
    activity,
    unreferencedActive,
    onToggleUnreferenced,
  }: Props = $props();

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

  const fleetStripeClass = $derived(
    fleet.total === 0 || fleet.enabled === 0
      ? 'nx-stripe-zinc'
      : fleet.healthy === 0 && fleet.unhealthy > 0
        ? 'nx-stripe-red'
        : fleet.healthy === fleet.enabled
          ? 'nx-stripe-emerald'
          : 'nx-stripe-amber'
  );

  // Never paint healthy count red when partially available: bright white when partial, emerald when all healthy, red only when 0 available.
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

  const activeRequests = $derived(activity.status === 'complete' ? (activity.activeRequests ?? 0) : 0);
  const activeEndpoints = $derived(activity.status === 'complete' ? (activity.activeEndpoints ?? 0) : 0);
  const unreferencedStripe = $derived(unreferencedActive ? '' : unreferencedServices ? 'nx-stripe-amber' : 'nx-stripe-emerald');
</script>

{#snippet cardTitle(key: string, stripe = '')}
  <span class="nx-panel-head-title min-w-0 flex-1 gap-1.5 tracking-normal sm:gap-2.5 sm:tracking-command">
    <span class="nx-stripe shrink-0 {stripe}" aria-hidden="true"></span>
    <span class="min-w-0">{$isLoading ? '' : $_(key)}</span>
  </span>
{/snippet}

<section class="grid auto-rows-fr grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4 lg:gap-4"
  aria-label={$isLoading ? '' : $_('services.telemetry.label')} data-testid="service-telemetry-bar">
  <article class="nx-panel-raised nx-bracketed flex min-w-0 flex-col" data-testid="telemetry-pool-count">
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-1.5 px-3.5 py-2">
      {@render cardTitle('services.telemetry.poolCount', '')}
    </header>
    <div class="flex min-w-0 flex-1 flex-col justify-between gap-2 px-3.5 py-3">
      <div class="flex flex-wrap items-baseline gap-1">
        <span class="nx-metric text-2xl tabular-nums text-zinc-50 sm:text-3xl">
          {filtered ? visibleServices : totalServices}
        </span>
        {#if filtered}
          <span class="font-mono text-label tabular-nums text-zinc-400">/ {totalServices}</span>
        {/if}
      </div>

      <span class="truncate font-mono text-label tabular-nums text-zinc-400">
        {$isLoading ? '' : $_('services.telemetry.referencedCount', { values: { count: referencedServices } })}
      </span>
    </div>
  </article>

  <article class="nx-panel-raised nx-bracketed flex min-w-0 flex-col" data-testid="telemetry-fleet-zone">
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-1.5 px-3.5 py-2">
      {@render cardTitle('services.telemetry.fleetTitle', fleetStripeClass)}
      {#if !$isLoading && fleet.disabled > 0}
        <span class="shrink-0 font-mono text-label tabular-nums text-zinc-400" data-testid="telemetry-disabled-count">{$_('services.telemetry.disabledShort', { values: { count: fleet.disabled } })}</span>
      {/if}
    </header>
    <div class="flex min-w-0 flex-1 flex-col justify-between gap-2 px-3.5 py-3">
    {#if fleet.total > 0}
      <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <div class="flex items-baseline gap-1">
          <span
            class="nx-metric text-2xl tabular-nums sm:text-3xl {fleetValueClass}"
            data-testid="telemetry-fleet-healthy"
          >
            {fleet.healthy}
          </span>
          <span class="font-mono text-sm tabular-nums text-zinc-400">/ {fleet.enabled}</span>
        </div>
        <div class="flex flex-wrap gap-x-2 font-mono text-label tabular-nums">
          {#if !$isLoading && fleet.unhealthy > 0}
            <span class="text-red-400" data-testid="telemetry-fault-count">{$_('services.telemetry.faultShort', { values: { count: fleet.unhealthy } })}</span>
          {/if}
          {#if !$isLoading && fleet.warning > 0}
            <span class="text-amber-400" data-testid="telemetry-pending-count">{$_('services.telemetry.pendingShort', { values: { count: fleet.warning } })}</span>
          {/if}
        </div>
      </div>

      <MetricBar
        headless
        label={$isLoading ? '' : $_('services.telemetry.fleetTitle')}
        value={fleet.healthy}
        max={fleet.total}
        valueLabel={$isLoading ? '' : $_('services.telemetry.fleetHealthyRatio', { values: { healthy: fleet.healthy, enabled: fleet.enabled } })}
        segments={fleetSegments}
      />
    {:else}
      <div class="flex items-baseline gap-2">
        <span class="nx-metric text-2xl tabular-nums sm:text-3xl text-zinc-500" data-testid="telemetry-fleet-healthy">0</span>
        <span class="font-mono text-label text-zinc-400">
          {$isLoading ? '' : $_('services.telemetry.noEndpoints')}
        </span>
      </div>
    {/if}
    </div>
  </article>

  <article class="nx-panel-raised nx-bracketed flex min-w-0 flex-col" data-testid="telemetry-live-inflight" title={$isLoading ? '' : $_('services.summary.activeTooltip') + (activity.status === 'unavailable' && activity.reason ? ` ${$_(activity.reason)}` : '')}>
    <CornerBrackets />
    <header class="nx-panel-head shrink-0 gap-1.5 px-3.5 py-2">
      {@render cardTitle('services.telemetry.liveInFlight', activeRequests > 0 ? '' : 'nx-stripe-zinc')}
    </header>
    <div class="flex min-w-0 flex-1 flex-col justify-between gap-2 px-3.5 py-3">
      {#if activity.status === 'complete'}
        <span class="nx-metric text-2xl tabular-nums sm:text-3xl {activeRequests > 0 ? 'text-nexus-400' : 'text-zinc-300'}">
          {activeRequests}
        </span>
        <div class="flex min-w-0 items-center gap-1.5 font-mono text-label tabular-nums {activeRequests > 0 ? 'text-zinc-300' : 'text-zinc-400'}">
          <StatusDot status={activeRequests > 0 ? 'accent' : 'idle'} />
          {#if !$isLoading}
            <span class="truncate">
              {activeEndpoints > 0
                ? $_('services.summary.activeEndpoints', { values: { count: activeEndpoints } })
                : $_('services.telemetry.idle')}
            </span>
          {/if}
        </div>
      {:else}
        <span class="nx-metric text-2xl text-zinc-500 sm:text-3xl">—</span>
        <span class="truncate font-mono text-label text-zinc-400">
          {#if !$isLoading}
            {$_(activity.status === 'none' ? 'runtime.notApplicable' : (activity.reason ?? 'runtime.unavailable'))}
          {/if}
        </span>
      {/if}
    </div>
  </article>

  <button type="button"
    class="nx-panel-raised nx-bracketed flex min-w-0 flex-col group items-stretch text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {unreferencedActive
      ? '!border-nexus-500 bg-nexus-500/10 ring-1 ring-inset ring-nexus-500/35'
      : 'hover:bg-carbon-700/60'}"
    aria-pressed={unreferencedActive}
    title={$isLoading ? '' : $_(unreferencedActive ? 'services.telemetry.clearUnreferencedHint' : 'services.telemetry.filterUnreferencedHint')}
    onclick={onToggleUnreferenced} data-testid="telemetry-unreferenced-bay">
    <CornerBrackets />
    <span class="nx-panel-head shrink-0 gap-1.5 px-3.5 py-2">
      {@render cardTitle('services.telemetry.unreferencedTitle', unreferencedStripe)}
      {#if unreferencedActive && !$isLoading}
        <span class="font-mono text-label text-nexus-300">{$_('services.telemetry.filtering')}</span>
      {/if}
      <ArrowUpRight class="h-3.5 w-3.5 shrink-0 text-zinc-400 group-hover:text-nexus-300" aria-hidden="true" />
    </span>
    <span class="flex min-w-0 flex-1 flex-col justify-between gap-2 px-3.5 py-3">
      <span class="nx-metric text-2xl tabular-nums sm:text-3xl {unreferencedServices > 0 ? 'text-amber-400' : 'text-emerald-400'}">
        {unreferencedServices}
      </span>

      <span class="truncate font-mono text-label {unreferencedActive ? 'text-nexus-200' : unreferencedServices > 0 ? 'text-amber-300/90' : 'text-emerald-400/85'}">
        {#if !$isLoading}
          {unreferencedServices > 0
              ? $_('services.telemetry.canSafelyClean')
              : $_('services.telemetry.allReferenced')}
        {/if}
      </span>
    </span>
  </button>
</section>
