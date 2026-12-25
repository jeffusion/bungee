<script lang="ts">
  import { requestPluginControl } from '@bungee/plugin-sdk';
  import { Input } from '$components/ui/input';
  import { Button } from '$components/ui/button';
  import { AlertCircle, RefreshCw } from 'lucide-svelte';
  import { locale } from 'svelte-i18n';
  import { PanelCard, BSelect, BSegmentedControl, LoadingIndicator } from '$components/industrial';
  import type { ModelsDevProviderSummary } from '../../models-dev/contract';
  import type { PriceModelOption } from '../server/model-mappings';
  import { formatContextThreshold, formatUsdPerMillion } from './pricing-view';

  let { providers, catalogVersion, t, onConfigure, canConfigure }: {
    canConfigure: (model: PriceModelOption) => boolean; providers: ModelsDevProviderSummary[]; catalogVersion: number | null;
    t: (key: string) => string; onConfigure: (model: PriceModelOption) => void;
  } = $props();
  let search = $state('');
  let keyword = $state('');
  let provider = $state('');
  let pricedOnly = $state(true);
  let page = $state(1);
  let result = $state<{models: PriceModelOption[]; total: number; page: number; pageSize: number} | null>(null);
  let loading = $state(false);
  let error = $state(false);
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  const providerOptions = $derived([{ value: '', label: t('allProviders') }, ...providers.map(item => ({ value: item.provider, label: `${item.name} · ${item.provider}` }))]);
  const priceFilterOptions = $derived([
    { value: 'priced', label: t('pricedOnly') },
    { value: 'all', label: t('allModels') },
  ]);
  const hasRows = $derived((result?.models.length ?? 0) > 0);

  async function load() {
    active?.abort();
    const controller = active = new AbortController();
    const current = ++generation;
    loading = true;
    error = false;
    const params = new URLSearchParams({ page: String(page), pageSize: '20' });
    if (provider) params.set('provider', provider);
    if (keyword) params.set('search', keyword);
    if (pricedOnly) params.set('pricedOnly', 'true');
    try {
      const next = await requestPluginControl<{models: PriceModelOption[]; total: number; page: number; pageSize: number}>(
        'token-stats', `/pricing/models?${params}`, 'GET', undefined, controller.signal);
      if (current === generation && !controller.signal.aborted) result = next;
    } catch { if (current === generation && !controller.signal.aborted) error = true; }
    finally { if (current === generation && !controller.signal.aborted) loading = false; }
  }
  function applySearch() { clearTimeout(timer); keyword = search.trim(); page = 1; }
  function scheduleSearch(value: string) {
    search = value;
    clearTimeout(timer);
    if (search.trim() === keyword) {
      if (active?.signal.aborted) void load();
      return;
    }
    active?.abort();
    loading = true;
    if (search.trim()) timer = setTimeout(applySearch, 250);
    else applySearch();
  }
  $effect(() => {
    catalogVersion;
    void load();
    return () => active?.abort();
  });
  $effect(() => () => clearTimeout(timer));
</script>

<PanelCard title={t('catalogTableTitle')}>
  <div class="space-y-4">
    <div class="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(12rem,0.6fr)_auto] md:items-end">
      <label class="space-y-1"><span class="nx-field-label block">{t('catalogSearch')}</span><Input type="search" value={search} oninput={event => scheduleSearch(event.currentTarget.value)} /></label>
      <label class="space-y-1"><span class="nx-field-label block">{t('catalogProvider')}</span><BSelect searchable value={provider} options={providerOptions} ariaLabel={t('catalogProvider')} onchange={value => { provider = String(value); applySearch(); }} /></label>
      <div class="space-y-1"><span class="nx-field-label block">{t('catalogPriceFilter')}</span><BSegmentedControl options={priceFilterOptions} value={pricedOnly ? 'priced' : 'all'} ariaLabel={t('catalogPriceFilter')} onchange={value => { pricedOnly = value === 'priced'; applySearch(); }} /></div>
    </div>
    <p class="text-sm text-zinc-400">{t('customPriceUnit')}</p>
    {#if error}
      <div class="rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200 flex flex-wrap items-center justify-between gap-2">
        <p role="alert" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t('catalogTableError')}</span></p>
        <Button size="sm" variant="outline" onclick={() => void load()}><RefreshCw size={14} aria-hidden="true" />{t('retry')}</Button>
      </div>
    {/if}
    {#if !(error && !hasRows && !loading)}
      <div class="catalog-table-shell" aria-busy={loading}>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="catalog-table-region" role="region" aria-label={t('catalogTableTitle')} tabindex="0">
          <table role="table">
            <caption class="sr-only">{t('catalogTableTitle')}</caption>
            <thead><tr><th scope="col" role="columnheader">{t('model')}</th><th scope="col" role="columnheader">{t('catalogProvider')}</th><th scope="col" role="columnheader" class="rate">{t('inputPrice')}</th><th scope="col" role="columnheader" class="rate">{t('outputPrice')}</th><th scope="col" role="columnheader" class="rate">{t('cacheReadPrice')}</th><th scope="col" role="columnheader" class="rate">{t('cacheWritePrice')}</th><th scope="col" role="columnheader">{t('contextPricing')}</th><th scope="col" role="columnheader">{t('actions')}</th></tr></thead>
            <!-- svelte-ignore a11y_no_redundant_roles (Keep table semantics when CSS changes the display on narrow containers.) -->
            <tbody role="rowgroup" class:is-refreshing={loading && hasRows}>
              {#if hasRows}
                {#each result?.models ?? [] as model (`${model.provider}:${model.model}`)}
                  <!-- svelte-ignore a11y_no_redundant_roles (Keep table semantics when CSS changes the display on narrow containers.) -->
                  <tr role="row"><th scope="row" role="rowheader"><span class="block font-mono text-xs">{model.model}</span><span class="block text-xs text-zinc-400">{model.name}</span></th>
            <td role="cell" data-label={t('catalogProvider')}>{model.providerName} <span class="text-zinc-500">· {model.provider}</span></td><td role="cell" class="rate font-mono tabular-nums" class:text-zinc-400={model.price?.input == null} data-label={t('inputPrice')}>{formatUsdPerMillion(model.price?.input ?? null, $locale ?? undefined)}</td><td role="cell" class="rate font-mono tabular-nums" class:text-zinc-400={model.price?.output == null} data-label={t('outputPrice')}>{formatUsdPerMillion(model.price?.output ?? null, $locale ?? undefined)}</td>
            <td role="cell" class="rate font-mono tabular-nums" class:text-zinc-400={model.price?.cacheRead == null} data-label={t('cacheReadPrice')}>{formatUsdPerMillion(model.price?.cacheRead ?? null, $locale ?? undefined)}</td><td role="cell" class="rate font-mono tabular-nums" class:text-zinc-400={model.price?.cacheWrite == null} data-label={t('cacheWritePrice')}>{formatUsdPerMillion(model.price?.cacheWrite ?? null, $locale ?? undefined)}</td>
            <td role="cell" data-label={t('contextPricing')}>{#if model.price?.tiered}{#each model.price.contextTiers ?? [] as tier}<span class="block text-xs">≥ {formatContextThreshold(tier.minimumInputTokens)}: {t('inputPrice')} {formatUsdPerMillion(tier.input, $locale ?? undefined)} · {t('outputPrice')} {formatUsdPerMillion(tier.output, $locale ?? undefined)} · {t('cacheReadPrice')} {formatUsdPerMillion(tier.cacheRead, $locale ?? undefined)} · {t('cacheWritePrice')} {formatUsdPerMillion(tier.cacheWrite, $locale ?? undefined)}</span>{/each}{:else}—{/if}</td>
            <td role="cell"><Button size="sm" variant="outline" disabled={!canConfigure(model) || loading} onclick={() => onConfigure(model)}>{t('configureRule')}</Button></td></tr>
                {/each}
              {:else if loading}
                <tr role="row" class="state-row" data-testid="catalog-table-loading"><td role="cell" colspan="8"><LoadingIndicator label={t('loading')} size="md" height="sm" /></td></tr>
              {:else if result}
                <tr role="row" class="state-row" data-testid="catalog-table-empty"><td role="cell" colspan="8"><p class="py-8 text-center text-sm text-zinc-400">{t('catalogTableEmpty')}</p></td></tr>
              {/if}
            </tbody>
          </table>
        </div>
        {#if loading && hasRows}
          <div class="catalog-loading-overlay" data-testid="catalog-table-loading">
            <div class="catalog-loading-badge"><LoadingIndicator label={t('loading')} size="sm" centered={false} /></div>
          </div>
        {/if}
      </div>
    {/if}
    {#if result}<div class="flex flex-wrap items-center justify-between gap-3 text-sm"><span>{t('catalogRange').replace('{from}', String(result.total ? (result.page - 1) * result.pageSize + 1 : 0)).replace('{to}', String(Math.min(result.page * result.pageSize, result.total))).replace('{total}', String(result.total))}</span><div class="flex gap-2"><Button variant="outline" size="sm" disabled={loading || result.page <= 1} onclick={() => page = result!.page - 1}>{t('previousPage')}</Button><Button variant="outline" size="sm" disabled={loading || result.page * result.pageSize >= result.total} onclick={() => page = result!.page + 1}>{t('nextPage')}</Button></div></div>{/if}
  </div>
</PanelCard>

<style>
  .catalog-table-shell { position: relative; }
  .catalog-table-region { max-inline-size: 100%; overflow: auto; container: catalog-price / inline-size; }
  tbody.is-refreshing { opacity: 0.45; pointer-events: none; transition: opacity 150ms ease; }
  tbody tr.state-row:hover, tbody tr.state-row:focus-within { background: transparent; }
  tbody tr.state-row td { padding: 0; }
  .catalog-loading-overlay { position: absolute; inset: 0; z-index: 2; display: flex; align-items: flex-start; justify-content: center; padding: 3.25rem 1rem 1rem; border-radius: 2px; background: theme('colors.carbon.950' / 40%); backdrop-filter: blur(1px); }
  .catalog-loading-badge { position: sticky; top: 50%; display: inline-flex; align-items: center; border: 1px solid theme('colors.carbon.500'); border-radius: 2px; background: theme('colors.carbon.900' / 95%); padding: .5rem .875rem; box-shadow: 0 8px 24px rgb(0 0 0 / 45%); }
  @media (prefers-reduced-motion: reduce) { tbody.is-refreshing { transition: none; } }
  table { min-inline-size: 68rem; inline-size: 100%; border: 1px solid theme('colors.carbon.600'); border-radius: 2px; border-collapse: separate; border-spacing: 0; background: theme('colors.carbon.900'); text-align: start; }
  th, td { padding: .75rem; vertical-align: middle; text-align: start; }
  thead { position: sticky; inset-block-start: 0; z-index: 1; background: theme('colors.carbon.800'); }
  thead th { white-space: nowrap; font-size: .75rem; color: theme('colors.zinc.400'); }
  tbody th, tbody td { border-block-start: 1px solid theme('colors.carbon.600'); }
  tbody th { overflow-wrap: anywhere; }
  tbody tr:hover, tbody tr:focus-within { background: theme('colors.carbon.800' / 55%); }
  .rate { text-align: end; white-space: nowrap; }
  @container catalog-price (width < 760px) {
    .state-row { padding: 0; }
    .catalog-loading-overlay { padding-block-start: 1.5rem; }
    table { min-inline-size: 0; border: 0; background: transparent; }
    thead { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
    table, tbody, tr, th, td { display: block; }
    tbody { display: grid; gap: .75rem; }
    tbody tr { padding: .75rem; border: 1px solid theme('colors.carbon.600'); border-radius: 2px; background: theme('colors.carbon.900'); }
    tbody th, tbody td { padding: .25rem 0; border: 0; }
    .rate { text-align: start; }
    td[data-label]::before { content: attr(data-label) ': '; display: inline-block; min-inline-size: min(8.5rem, 100%); color: theme('colors.zinc.400'); }
  }
</style>
