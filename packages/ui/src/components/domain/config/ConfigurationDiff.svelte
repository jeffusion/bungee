<script lang="ts">
  import type { ConfigDiff } from './workspace';
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import { StatusBadge } from '$components/industrial';

  let { changes, testId = 'config-diff' }: { changes: ConfigDiff[]; testId?: string } = $props();
  const t = (key: string) => $isLoading ? '' : $_(`settings.diff.${key}`);
  const value = (v: string) => /^(defaultSeconds|seconds):\d+$/.test(v)
    ? $_(`settings.publication.${v.startsWith('defaultSeconds:') ? 'defaultSeconds' : 'seconds'}`, { values: { value: Number(v.split(':')[1]) } })
    : ['hidden', 'unset', 'on', 'off', 'websocketDefault', 'websocketUnlimited'].includes(v) ? t(v) : v;
  const label = (key: ConfigDiff['label']) => key.endsWith('_timeout_ms') ? $_(`settings.publication.${key}.label`)
    : key === 'publicationHidden' ? $_('settings.publication.otherSettings') : t(key);

  const actionVariant = (action: ConfigDiff['action']): 'active' | 'fault' | 'standby' | 'info' => {
    if (action === 'added') return 'active';
    if (action === 'removed') return 'fault';
    if (action === 'reordered') return 'info';
    return 'standby';
  };
</script>

<ul class="divide-y divide-carbon-600/80 border border-carbon-600 bg-carbon-950/60" data-testid={testId}>
  {#each changes as change}
    <li class="space-y-2.5 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="break-words text-sm font-medium text-zinc-100">{label(change.label)}</p>
        <StatusBadge variant={actionVariant(change.action)}>{t(change.action)}</StatusBadge>
      </div>
      {#if change.count !== undefined}
        <div class="space-y-1.5 border border-carbon-700/80 bg-carbon-900/90 px-2.5 py-2 font-mono text-xs">
          <p class="break-all text-zinc-200">
            {change.action === 'reordered' ? `${change.count} ${t('items')}` : change.identity ?? t('unidentified')}
          </p>
          <p class="text-zinc-400">{t('hiddenDetails')}</p>
          {#if change.bindings}
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-zinc-500">{t('bindingCount')}:</span>
              <span class="text-zinc-300">{change.bindings[0] ?? '—'}</span>
              <ArrowRight class="h-3 w-3 shrink-0 text-nexus-400" aria-hidden="true" />
              <span class="text-zinc-100">{change.bindings[1] ?? '—'}</span>
            </div>
          {/if}
          {#if change.endpoints}
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-zinc-500">{t('endpointCount')}:</span>
              <span class="text-zinc-300">{change.endpoints[0] ?? '—'}</span>
              <ArrowRight class="h-3 w-3 shrink-0 text-nexus-400" aria-hidden="true" />
              <span class="text-zinc-100">{change.endpoints[1] ?? '—'}</span>
            </div>
          {/if}
        </div>
      {:else}
        <div class="flex flex-wrap items-center gap-2 border border-carbon-700/80 bg-carbon-900/90 px-2.5 py-1.5 font-mono text-xs">
          <span class="break-words text-zinc-400">{value(change.before)}</span>
          <ArrowRight class="h-3.5 w-3.5 shrink-0 text-nexus-400" aria-hidden="true" />
          <span class="break-words font-semibold text-nexus-200">{value(change.after)}</span>
        </div>
      {/if}
    </li>
  {/each}
</ul>
