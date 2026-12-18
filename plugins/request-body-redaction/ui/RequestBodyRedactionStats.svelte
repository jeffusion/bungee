<script lang="ts">
  import { _, isLoading, locale } from 'svelte-i18n';
  import Info from 'lucide-svelte/icons/info';
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { MetricBar, PanelCard, SystemAlertBar } from '$components/industrial';
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Popover from '$components/ui/popover';
  import { getPluginText } from '$utils/plugin-i18n';

  let { refreshKey = 0, hideRefresh = false }: { refreshKey?: number; hideRefresh?: boolean } = $props();
  const pluginName = 'request-body-redaction';
  const uid = $props.id();
  const aboutId = `${uid}-about`;
  let aboutOpen = $state(false);
  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));

  const metrics = ['processedRequests', 'redactedRequests', 'replacements'] as const;
  type Stats = Record<typeof metrics[number], number> & { reportingIncomplete: boolean };

  let stats = $state<Stats | null>(null);
  let failed = $state(false);
  let loading = $state(true);
  let revision = $state(0);

  const hitRate = $derived(stats && stats.processedRequests > 0
    ? new Intl.NumberFormat($locale ?? undefined, { style: 'percent', maximumFractionDigits: 1 }).format(stats.redactedRequests / stats.processedRequests)
    : null);
  const average = $derived(stats && stats.redactedRequests > 0
    ? (stats.replacements / stats.redactedRequests).toLocaleString($locale ?? undefined, { maximumFractionDigits: 1 })
    : null);

  $effect(() => {
    const name = pluginName;
    void revision;
    void refreshKey;
    const controller = new AbortController();
    loading = true;
    failed = false;
    void requestPluginControl<Stats>(name, '/stats', 'GET', undefined, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        if (!result || !metrics.every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)
          || typeof result.reportingIncomplete !== 'boolean') {
          failed = true;
          return;
        }
        stats = result;
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          failed = true;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => controller.abort();
  });

  function triggerRefresh() {
    if (!loading) revision++;
  }
</script>

<section aria-labelledby={`${uid}-title`} class="min-w-0 space-y-2" data-testid="request-body-redaction-stats">
  <PanelCard headless corners={false} variant="raised" flush>
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 px-3.5 py-2.5 sm:px-4 {hideRefresh ? 'lg:grid-cols-[auto_minmax(0,1fr)]' : 'lg:grid-cols-[auto_minmax(0,1fr)_auto]'} lg:gap-x-5">
      <div class="order-1 flex min-w-0 items-center gap-2 lg:border-r lg:border-carbon-600 lg:pr-4">
        <span class="nx-stripe shrink-0" aria-hidden="true"></span>
        <h2 id={`${uid}-title`} class="text-sm font-bold uppercase tracking-command text-zinc-100">{t('stats.title')}</h2>
        <Popover.Root bind:open={aboutOpen} openFocus={`#${aboutId}`}>
          <Popover.Trigger class={buttonVariants({ variant: 'ghost', size: 'icon-sm', class: 'border-transparent' })}
            aria-label={t('stats.about')} aria-expanded={aboutOpen} aria-controls={aboutOpen ? aboutId : undefined}>
            <Info class="h-3.5 w-3.5" aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Content id={aboutId} role="dialog" align="start" sideOffset={6}
            class="max-w-[calc(100vw-2rem)] border-carbon-600 p-3 text-sm" aria-label={t('stats.about')}>
            <p class="font-mono text-2xs uppercase tracking-command text-zinc-400">{t('stats.scope')}</p>
            <p class="mt-1 text-zinc-200">{t('stats.scopeDetail')}</p>
          </Popover.Content>
        </Popover.Root>
      </div>

      {#if !hideRefresh}
        <div class="order-2 shrink-0 lg:order-3 lg:border-l lg:border-carbon-600 lg:pl-4">
          <Button variant="ghost" size="sm" pending={loading} onclick={triggerRefresh}>{$_('common.refresh')}</Button>
        </div>
      {/if}

      <div class="order-3 col-span-2 flex min-w-0 flex-col gap-2.5 border-t border-carbon-600/80 pt-2.5 lg:order-2 lg:col-span-1 lg:flex-row lg:items-center lg:justify-between lg:gap-5 lg:border-t-0 lg:pt-0">
        <dl aria-busy={loading} class="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-6 sm:gap-y-1.5">
          {#each metrics as key (key)}
            <div class="flex min-w-0 items-baseline justify-between gap-2 sm:justify-start">
              <dt class="whitespace-nowrap text-xs text-zinc-400">{t(`stats.${key}`)}</dt>
              <dd class="nx-display whitespace-nowrap text-lg tabular-nums {key === 'redactedRequests' && (stats?.redactedRequests ?? 0) > 0 ? 'text-nexus-300' : 'text-zinc-50'}">{stats?.[key].toLocaleString($locale ?? undefined) ?? '—'}</dd>
            </div>
          {/each}
          <div class="flex min-w-0 items-baseline justify-between gap-2 sm:justify-start">
            <dt class="whitespace-nowrap text-xs text-zinc-400">{t('stats.avgLabel')}</dt>
            <dd class="nx-display whitespace-nowrap text-base tabular-nums {average ? 'text-zinc-200' : 'text-zinc-500'}">{average ? t('stats.avgValue', { avg: average }) : '—'}</dd>
          </div>
        </dl>
        <MetricBar class="w-full shrink-0 lg:w-44 xl:w-48" label={t('stats.hitRate')} value={stats?.redactedRequests ?? 0} max={stats?.processedRequests ?? 0} valueLabel={hitRate ?? '—'} tone={hitRate ? 'accent' : 'neutral'} />
      </div>
    </div>

    {#if failed}
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-carbon-600 bg-red-950/20 px-3.5 py-2 sm:px-4">
        <p role="alert" class="text-sm text-red-300">{t(stats ? 'stats.stale' : 'stats.error')}</p>
        <Button variant="ghost" size="sm" onclick={triggerRefresh}>{t('ui.retry')}</Button>
      </div>
    {:else if loading && !stats}
      <p role="status" class="sr-only">{t('stats.loading')}</p>
    {/if}
  </PanelCard>
  {#if stats?.reportingIncomplete}
    <SystemAlertBar tone="warn" title={t('stats.incompleteTitle')} subtitle={t('stats.incomplete')} />
  {/if}
</section>
