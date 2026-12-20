<script module lang="ts">
  import type { ServiceTargetPreviewState, ServiceTargetPreviewSummary } from '$utils/route-service-view-model';

  export const dotStatus = {
    healthy: 'ok', degraded: 'warn', unhealthy: 'danger', mixed: 'warn', unknown: 'idle',
    neutral: 'idle', empty: 'idle', disabled: 'idle', missing: 'danger',
  } as const satisfies Record<ServiceTargetPreviewState, 'ok' | 'warn' | 'danger' | 'idle'>;
  export const statusLabelKey: Record<ServiceTargetPreviewState, string> = {
    healthy: 'upstreamsModal.statusHealthy', degraded: 'serviceReferences.degraded', unhealthy: 'upstreamsModal.statusUnhealthy',
    mixed: 'runtime.mixed', unknown: 'upstreamsModal.statusUnknown', neutral: 'runtime.notApplicable', empty: 'healthSummary.empty',
    disabled: 'upstream.disabled', missing: 'services.missingReference',
  };
</script>

<script lang="ts">
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import StatusDot from '$components/industrial/StatusDot.svelte';
  import RelationshipLink from './RelationshipLink.svelte';
  import { getPluginText } from '$utils/plugin-i18n';

  interface Props {
    preview: ServiceTargetPreviewSummary;
    onopen: (event: MouseEvent & { currentTarget: HTMLButtonElement }) => void;
    emptyText?: string;
    testId?: string;
  }

  let { preview, onopen, emptyText, testId = 'service-target-preview' }: Props = $props();
</script>

<div>
  <div class="mb-1.5 flex items-center justify-between gap-2">
    <span class="nx-label">// {$_('services.targetsPreview')}</span>
    {#if preview.totalTargets > 0}
      <button type="button" onclick={onopen} data-testid="view-all-endpoints"
        class="shrink-0 font-mono text-2xs uppercase tracking-command text-nexus-300 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
        {$_('services.viewTargets')} →
      </button>
    {/if}
  </div>
  <div class="min-w-0 divide-y divide-carbon-600/60" data-testid={testId}>
    {#each preview.items as item (item.key)}
      {#if item.kind === 'endpoint'}
        {@const title = $_('services.endpointGroupTooltip', { values: { target: item.target, count: item.count, healthy: item.healthy, unhealthy: item.unhealthy, disabled: item.disabledCount } })}
        <button type="button" onclick={onopen} {title} aria-label={`${$_('services.viewTargets')}: ${title} · ${$_(statusLabelKey[item.state])}`}
          class="flex w-full min-w-0 items-center gap-2 px-1 py-1.5 text-left transition-colors hover:bg-carbon-700/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-nexus-500"
          class:opacity-55={item.state === 'disabled'}>
          <span class="inline-flex shrink-0"><StatusDot status={dotStatus[item.state]} /></span>
          <span class="shrink-0 border border-carbon-600 px-1 py-0.5 font-mono text-2xs leading-none text-zinc-400">EP</span>
          {#if item.provider}
            <span class="shrink-0 border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-nexus-300" title={item.provider.plugin}>{$isLoading ? '' : getPluginText(item.provider.source, item.provider.plugin, $_)}</span>
            {#if item.provider.badge}<span class="shrink-0 border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{item.provider.badge}</span>{/if}
          {/if}
          <code class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200" class:text-amber-300={item.provider?.unresolved}>{item.target}</code>
          <span class="ml-auto flex shrink-0 items-center gap-1.5">
              {#if item.provider?.unresolved}<span class="shrink-0 whitespace-nowrap font-mono text-2xs text-amber-300" title={$_('upstream.providerUnresolvedHelp')}>{$_('upstream.providerUnresolved')}</span>{/if}
            {#if item.state === 'disabled'}
              <span class="whitespace-nowrap font-mono text-2xs text-zinc-400">{$_('upstream.disabled')}</span>
            {:else if item.unhealthy > 0}
              <span class="font-mono text-2xs tabular-nums text-red-300" title={$_('upstreamsModal.statusUnhealthy')}>{item.unhealthy}/{item.enabledCount}</span>
            {:else if item.disabledCount > 0}
              <span class="whitespace-nowrap font-mono text-2xs tabular-nums text-zinc-400">{$_('services.disabledCount', { values: { count: item.disabledCount } })}</span>
            {/if}
            {#if item.count > 1}
              <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 font-mono text-2xs leading-none tabular-nums text-zinc-200">×{item.count}</span>
            {/if}
          </span>
        </button>
      {:else}
        <div class="flex min-w-0 items-center gap-2 px-1 py-1.5" class:opacity-55={item.state === 'disabled'}>
          <span class="inline-flex shrink-0" title={$_(statusLabelKey[item.state])}><StatusDot status={dotStatus[item.state]} /></span>
          <span class="shrink-0 border border-carbon-600 px-1 py-0.5 font-mono text-2xs leading-none text-zinc-400">SVC</span>
          {#if item.name !== undefined}
            <RelationshipLink type="service" name={item.name} className="min-w-0 max-w-full [&>span]:max-w-none" />
          {:else}
            {@const warning = $_('services.brokenServiceWarning', { values: { name: item.serviceId } })}
            <span class="min-w-0 truncate text-xs text-red-300" title={warning}>{warning}</span>
          {/if}
          {#if item.state !== 'healthy' && item.state !== 'missing'}
            <span class="ml-auto shrink-0 whitespace-nowrap font-mono text-2xs text-zinc-400">{$_(statusLabelKey[item.state])}</span>
          {:else if item.state === 'healthy'}
            <span class="sr-only">{$_(statusLabelKey[item.state])}</span>
          {/if}
        </div>
      {/if}
    {:else}
      <p class="py-2 text-xs text-zinc-500">{emptyText ?? $_('serviceReferences.noTargets')}</p>
    {/each}
  </div>
  {#if preview.overflowGroups > 0}
    <button type="button" onclick={onopen}
      class="mt-1.5 inline-flex items-center gap-1 text-left font-mono text-2xs text-nexus-300 hover:text-nexus-200 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
      {preview.overflowTargets > preview.overflowGroups
        ? $_('services.targetsOverflowSummary', { values: { groups: preview.overflowGroups, total: preview.overflowTargets } })
        : $_('services.targetsOverflow', { values: { count: preview.overflowTargets } })}
      <span aria-hidden="true">→</span>
    </button>
  {/if}
</div>
