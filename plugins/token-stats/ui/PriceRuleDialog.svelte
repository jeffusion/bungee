<script lang="ts">
  import { IndustrialDialog, BSelect, BSegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Label } from '$components/ui/label';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import { locale } from 'svelte-i18n';
  import { MAX_PRICE_MODEL_MAPPINGS, parseStoredPricingProvider, toCatalogPricingProviderId, toCustomPricingProviderId, type PriceModelMapping, type PriceModelMappingView, type PriceModelOption, type PriceRates, type PricingProvider } from '../server/model-mappings';
  import type { ModelsDevProviderSummary } from '../../models-dev/contract';
  import ClientModelPicker from './ClientModelPicker.svelte';
  import PriceModelPicker from './PriceModelPicker.svelte';
  import { formatUsdPerMillion, parseRateInput } from './pricing-view';

  let { open = $bindable(false), row = null, model = null, customProviders, defaultProviderId = '', initialSource = '', rows, providers, catalogVersion, t, onSave }: {
    open?: boolean; row: PriceModelMappingView | null; model: PriceModelOption | null; customProviders: PricingProvider[]; defaultProviderId?: string; initialSource?: string; rows: PriceModelMappingView[];
    providers: ModelsDevProviderSummary[]; catalogVersion: number | null; t: (key: string) => string;
    onSave: (mapping: PriceModelMapping) => Promise<void>;
  } = $props();
  let source = $state('');
  let kind = $state<'catalog' | 'custom'>('custom');
  let provider = $state('');
  let pricingProvider = $state('');
  let target = $state('');
  let input = $state('');
  let output = $state('');
  let cacheRead = $state('');
  let cacheWrite = $state('');
  let pickedPrice = $state<PriceRates | null>(null);
  const rateKeys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  const uid = $props.id();
  let error = $state('');
  let busy = $state(false);
  const pricingProviderOptions = $derived.by(() => {
    const options = [
      { value: '', label: t('globalDefault') },
      ...customProviders.map(item => ({ value: toCustomPricingProviderId(item.id), label: `${item.name} · ${item.id}` })),
      ...providers.map(item => ({ value: toCatalogPricingProviderId(item.provider), label: `${item.name} · ${item.provider}` })),
    ];
    if (pricingProvider && !options.some(item => item.value === pricingProvider)) {
      options.push({ value: pricingProvider, label: model ? `${model.providerName} · ${model.provider}` : parseStoredPricingProvider(pricingProvider).id ?? pricingProvider });
    }
    return options;
  });
  const providerOptions = $derived(providers.map(item => ({ value: item.provider, label: `${item.name} · ${item.provider}` })));
  $effect(() => {
    if (!open) return;
    pricingProvider = row ? row.pricingProvider ?? '' : model ? toCatalogPricingProviderId(model.provider) : defaultProviderId;
    source = row?.source ?? model?.model ?? initialSource;
    kind = row?.kind ?? 'custom';
    provider = row?.kind === 'catalog' ? row.provider : model?.provider ?? '';
    target = row?.kind === 'catalog' ? row.model : model?.model ?? '';
    input = row?.kind === 'custom' ? String(row.input) : model?.price ? String(model.price.input) : '';
    output = row?.kind === 'custom' ? String(row.output) : model?.price ? String(model.price.output) : '';
    cacheRead = row?.kind === 'custom' ? row.cacheRead?.toString() ?? '' : model?.price?.cacheRead?.toString() ?? '';
    cacheWrite = row?.kind === 'custom' ? row.cacheWrite?.toString() ?? '' : model?.price?.cacheWrite?.toString() ?? '';
    pickedPrice = row?.kind === 'catalog' ? row.resolved : model?.price ?? null;
    error = '';
  });
  function close() { if (!busy) open = false; }
  async function submit() {
    error = '';
    if (busy) return;
    const scopeProviderId = pricingProvider || undefined;
    if (/[\u0000-\u001f\u007f]/.test(source) || !source.trim() || source.trim() !== source || source.length > 256) { error = 'mappingsInvalid'; return; }
    if (rows.some(item => (item.pricingProvider ?? undefined) === scopeProviderId && item.source === source && !(row && (row.pricingProvider ?? undefined) === (item.pricingProvider ?? undefined) && item.source === row.source))) { error = 'duplicateAlias'; return; }
    const providerField = scopeProviderId === undefined ? {} : { pricingProvider: scopeProviderId };
    let mapping: PriceModelMapping;
    if (kind === 'catalog') {
      if (!provider || !target) { error = 'mappingsInvalid'; return; }
      mapping = { source, ...providerField, kind, provider, model: target };
    } else {
      const parsedInput = parseRateInput(input, true);
      const parsedOutput = parseRateInput(output, true);
      const parsedCacheRead = parseRateInput(cacheRead, false);
      const parsedCacheWrite = parseRateInput(cacheWrite, false);
      if (!parsedInput.ok || parsedInput.value === null || !parsedOutput.ok || parsedOutput.value === null || !parsedCacheRead.ok || !parsedCacheWrite.ok) { error = 'rateInvalid'; return; }
      mapping = { source, ...providerField, kind, input: parsedInput.value, output: parsedOutput.value, cacheRead: parsedCacheRead.value, cacheWrite: parsedCacheWrite.value };
    }
    busy = true;
    try { await onSave(mapping); open = false; }
    catch (reason) { const code = reason instanceof Error ? reason.message : ''; error = code === 'invalid_input' ? 'mappingsInvalid' : code === 'catalog_unavailable' ? 'mappingsNoCatalog' : 'error'; }
    finally { busy = false; }
  }
</script>

{#snippet rateField(key: typeof rateKeys[number], value: string, change: (value: string) => void, optional = false)}
  <div class="min-w-0 space-y-1.5">
    <Label for={`${uid}-${key}`}>{t(`${key}Price`)}{optional ? '' : ' *'}</Label>
    <div class="flex h-control-md min-w-0 items-stretch rounded-sm border border-carbon-600 bg-carbon-900 focus-within:border-nexus-500 focus-within:ring-1 focus-within:ring-nexus-500" class:opacity-50={busy}>
      <input id={`${uid}-${key}`} name={key} type="text" inputmode="decimal" disabled={busy} aria-required={!optional}
        aria-describedby={`${uid}-rate-hint`} {value} placeholder={optional ? t('inheritInputPrice') : undefined}
        oninput={event => change(event.currentTarget.value)}
        class="min-w-0 flex-1 bg-transparent px-3 font-mono text-sm tabular-nums text-zinc-100 outline-none placeholder:font-sans placeholder:text-zinc-400 disabled:cursor-not-allowed" />
      <span aria-hidden="true" class="flex shrink-0 items-center justify-center whitespace-nowrap border-s border-carbon-600 bg-carbon-800 px-2.5 font-mono text-xs text-zinc-300">$/M</span>
    </div>
  </div>
{/snippet}

<IndustrialDialog bind:open title={t(row ? 'editRule' : 'addRule')} description={t('ruleDialogDescription')} {busy} scrollBody={false} width="42rem" closeLabel={t('close')}>
  {#snippet body()}
    <form id={uid} class="space-y-4" onsubmit={event => { event.preventDefault(); void submit(); }}>
      {#if error}<div class="rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200">
        <p role="alert" class="flex min-w-0 items-start gap-2"><AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t(error)}</span></p>
      </div>{/if}
      <div class="space-y-1.5">
        <Label for={`${uid}-pricing-provider`}>{t('currentProvider')}</Label>
        <BSelect id={`${uid}-pricing-provider`} searchable rootTestId="price-rule-provider-select" disabled={busy}
          value={pricingProvider} options={pricingProviderOptions} ariaLabel={t('currentProvider')}
          onchange={value => { pricingProvider = String(value); }} />
      </div>
      <div class="space-y-1.5"><Label for={`${uid}-source`}>{t('mappingSource')}</Label><ClientModelPicker disabled={busy} id={`${uid}-source`} value={source} label={t('mappingSource')} placeholder={t('mappingSourcePlaceholder')} loadingLabel={t('clientModelsLoading')} errorLabel={t('clientModelsError')} emptyLabel={t('clientModelsEmpty')} loadedLabel={t('modelsLoaded')} completeLabel={t('modelsComplete')} loadMoreLabel={t('modelsLoadMore')} searchLabel={t('mappingSearch')} retryLabel={t('modelSearchRetry')} customLabel={t('mappingUseCustom')} onchange={value => source = value} /></div>
      <fieldset class="space-y-3"><legend class="nx-field-label">{t('pricingMode')}</legend><BSegmentedControl options={[{value:'custom',label:t('customPrice')},{value:'catalog',label:t('catalogMapping')}]} value={kind} onchange={value => { if (!busy) kind = value === 'catalog' ? 'catalog' : 'custom'; }} ariaLabel={t('pricingMode')} /></fieldset>
      {#if kind === 'catalog'}
        <div class="grid gap-3 sm:grid-cols-2"><div class="space-y-1.5"><Label>{t('mappingProvider')}</Label><BSelect searchable disabled={busy} value={provider} options={providerOptions} ariaLabel={t('mappingProvider')} placeholder={t('mappingProvider')} onchange={value => { provider = String(value); target = ''; pickedPrice = null; }} /></div><div class="space-y-1.5"><Label>{t('mappingTarget')}</Label><PriceModelPicker value={target} {provider} {catalogVersion} pricedOnly disabled={busy || !provider} label={t('mappingTarget')} placeholder={t('mappingTarget')} searchLabel={t('mappingSearch')} emptyLabel={t('mappingNoModels')} loadingLabel={t('clientModelsLoading')} errorLabel={t('modelsError')} retryLabel={t('modelSearchRetry')} loadedLabel={t('modelsLoaded')} completeLabel={t('modelsComplete')} loadMoreLabel={t('modelsLoadMore')} onchange={(value, option) => { target = value; pickedPrice = option?.price ?? null; }} /></div></div>
        {#if target && !pickedPrice}<p role="status" class="text-sm text-amber-400">{t('mappingUnavailable')}</p>{/if}
        {#if pickedPrice}
          <div class="space-y-3 rounded-sm border border-carbon-600 bg-carbon-900 p-3 text-sm">
            <p class="text-zinc-300">{t('effectivePrice')} <span class="text-xs text-zinc-400">· {t('customPriceUnit')}</span></p>
            <dl class="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {#each rateKeys as key}
                <div class="min-w-0 rounded-sm bg-carbon-800 px-2.5 py-2">
                  <dt class="text-xs text-zinc-400">{t(`${key}Price`)}</dt>
                  <dd class="mt-1 break-words font-mono tabular-nums">{formatUsdPerMillion(pickedPrice[key], $locale ?? undefined)}</dd>
                </div>
              {/each}
            </dl>
            {#if pickedPrice.tiered}<p class="text-xs text-zinc-400">{t('tieredPricing')}</p>{/if}
          </div>
        {/if}
      {:else}
        <div class="grid gap-3 sm:grid-cols-2">
          {@render rateField('input', input, value => input = value)}
          {@render rateField('output', output, value => output = value)}
          {@render rateField('cacheRead', cacheRead, value => cacheRead = value, true)}
          {@render rateField('cacheWrite', cacheWrite, value => cacheWrite = value, true)}
        </div>
        <p id={`${uid}-rate-hint`} class="text-xs leading-relaxed text-zinc-400">{t('customPriceUnit')} · {t('cacheRateHint')} {t('zeroPriceHint')}</p>
      {/if}
    </form>
  {/snippet}
  {#snippet footer()}<Button variant="ghost" disabled={busy} onclick={close}>{t('cancel')}</Button><Button aria-busy={busy} pending={busy} pendingLabel={t('saving')} disabled={busy || rows.length >= MAX_PRICE_MODEL_MAPPINGS && !row} type="submit" form={uid}>{t('saveRule')}</Button>{/snippet}
</IndustrialDialog>
