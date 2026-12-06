<script lang="ts">
  import { _, isLoading, locale } from 'svelte-i18n';
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { LoadingIndicator, PanelCard, SystemAlertBar } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { getPluginText } from '$utils/plugin-i18n';

  let { pluginName = 'request-body-redaction', refreshSignal = 0, onbusy }: {
    pluginName?: string;
    refreshSignal?: number;
    onbusy?: (busy: boolean) => void;
  } = $props();
  const uid = $props.id();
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
    onbusy?.(loading);
  });

  $effect(() => {
    const name = pluginName;
    void revision;
    void refreshSignal;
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

<section aria-labelledby={`${uid}-title`} class="min-w-0 space-y-2" data-testid="request-body-redaction-stats" aria-busy={loading}>
  <PanelCard headless corners={false} variant="flat" flush>
    <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 bg-carbon-900/70 px-4 py-2.5">
      <div class="min-w-0">
        <h2 id={`${uid}-title`} class="text-sm font-semibold text-zinc-200">{t('stats.title')}</h2>
        <p class="text-xs text-zinc-400">{t('stats.scope')}</p>
      </div>
      {#if failed}
        <div class="flex flex-wrap items-center gap-2">
          <p role="alert" class="text-sm text-red-300">{t('stats.error')}</p>
          <Button variant="ghost" size="sm" onclick={triggerRefresh}>{t('ui.retry')}</Button>
        </div>
      {:else if !stats}
        <LoadingIndicator label={t('stats.loading')} size="sm" height="none" centered={false} />
      {:else}
        <dl class="grid min-w-0 grow grid-cols-3 gap-2 sm:grow-0 sm:gap-4">
          {#each metrics as key (key)}
            <div class="min-w-0 border-l border-carbon-600 pl-2 sm:pl-3">
              <dt class="text-xs text-zinc-400">{t(`stats.${key}`)}</dt>
              <dd class="nx-display my-1 break-words text-lg tabular-nums text-zinc-50">{stats[key].toLocaleString($locale ?? undefined)}</dd>
              {#if key === 'redactedRequests' && hitRate}
                <dd class="text-xs text-zinc-400">{t('stats.rate', { rate: hitRate })}</dd>
              {:else if key === 'replacements' && average}
                <dd class="text-xs text-zinc-400">{t('stats.avg', { avg: average })}</dd>
              {/if}
            </div>
          {/each}
        </dl>
      {/if}
    </div>
  </PanelCard>
  {#if !failed && stats?.reportingIncomplete}
    <SystemAlertBar tone="warn" title={t('stats.incompleteTitle')} subtitle={t('stats.incomplete')} />
  {/if}
</section>
