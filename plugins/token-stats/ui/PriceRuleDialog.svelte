<script lang="ts">
  import { IndustrialDialog, BSelect, BSegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Label } from '$components/ui/label';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import { locale } from 'svelte-i18n';
  import {
    MAX_PRICE_MODEL_MAPPINGS, priceMappingKey, referenceTargetKey, referenceTargetOf,
    isReferencePriceModelMapping, parseStoredPricingProvider, toCatalogPricingProviderId,
    toCustomPricingProviderId, type PriceModelMapping, type PriceModelMappingView,
    type PriceModelOption, type PriceRates, type PricingProvider,
  } from '../server/model-mappings';
  import type { ModelsDevProviderSummary } from '../../models-dev/contract';
  import ClientModelPicker from './ClientModelPicker.svelte';
  import PriceModelPicker from './PriceModelPicker.svelte';
  import { formatUsdPerMillion, parseRateInput } from './pricing-view';

  let {
    open = $bindable(false), row = null, model = null, customProviders, defaultProviderId = '',
    initialSource = '', rows, providers, catalogVersion, t, onSave,
  }: {
    open?: boolean;
    row: PriceModelMappingView | null;
    model: PriceModelOption | null;
    customProviders: PricingProvider[];
    defaultProviderId?: string;
    initialSource?: string;
    rows: PriceModelMappingView[];
    providers: ModelsDevProviderSummary[];
    catalogVersion: number | null;
    t: (key: string) => string;
    onSave: (mapping: PriceModelMapping) => Promise<void>;
  } = $props();

  const uid = $props.id();
  const GLOBAL_TARGET_PROVIDER = '__global__';
  const rateKeys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  let source = $state('');
  let kind = $state<'custom' | 'reference'>('custom');
  let pricingProvider = $state('');
  let targetProvider = $state('');
  let targetModel = $state('');
  let input = $state('');
  let output = $state('');
  let cacheRead = $state('');
  let cacheWrite = $state('');
  let pickedPrice = $state<PriceRates | null>(null);
  let error = $state('');
  let busy = $state(false);

  const originalKey = $derived(row ? priceMappingKey(row) : null);
  const originalTarget = $derived(row && isReferencePriceModelMapping(row) ? referenceTargetOf(row) : null);
  const referencedByOthers = $derived(originalKey !== null && rows.some(item =>
    isReferencePriceModelMapping(item) && referenceTargetKey(item) === originalKey && priceMappingKey(item) !== originalKey));
  const targetableRules = $derived(rows.filter(item => item.kind === 'custom' && item.resolved !== null
    && priceMappingKey(item) !== originalKey && !(item.source === source && (item.pricingProvider ?? '') === pricingProvider)));
  const catalogNameMap = $derived(new Map(providers.map(item => [item.provider.toLowerCase(), item.name])));
  const catalogIds = $derived.by(() => {
    const ids = new Set(providers.map(item => item.provider));
    for (const rule of targetableRules) {
      const scope = parseStoredPricingProvider(rule.pricingProvider);
      if (scope.kind === 'catalog') ids.add(scope.id);
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  });

  function customProviderLabel(item: PricingProvider) {
    const collision = catalogIds.some(id => id.toLowerCase() === item.id.toLowerCase()
      || catalogNameMap.get(id.toLowerCase())?.toLowerCase() === item.name.toLowerCase());
    return `${item.name} · ${item.id}${collision ? ` (${t('customProviderTag')})` : ''}`;
  }

  const pricingProviderOptions = $derived.by(() => {
    const options = [
      { value: '', label: t('globalDefault') },
      ...customProviders.map(item => ({ value: toCustomPricingProviderId(item.id), label: customProviderLabel(item) })),
      ...providers.map(item => ({ value: toCatalogPricingProviderId(item.provider), label: `${item.name} · ${item.provider}` })),
    ];
    if (pricingProvider && !options.some(item => item.value === pricingProvider)) {
      options.push({ value: pricingProvider,
        label: model ? `${model.providerName} · ${model.provider}` : parseStoredPricingProvider(pricingProvider).id ?? pricingProvider });
    }
    return options;
  });

  const sourceProviderOptions = $derived.by(() => {
    const options: { value: string; label: string }[] = [];
    const scopes = new Set(targetableRules.map(item => item.pricingProvider ?? GLOBAL_TARGET_PROVIDER));
    const originalScope = originalTarget ? originalTarget.targetProvider ?? GLOBAL_TARGET_PROVIDER : null;
    if (scopes.has(GLOBAL_TARGET_PROVIDER) || originalScope === GLOBAL_TARGET_PROVIDER) {
      options.push({ value: GLOBAL_TARGET_PROVIDER, label: t('globalDefault') });
    }
    for (const item of customProviders) {
      const value = toCustomPricingProviderId(item.id);
      if (scopes.has(value) || value === originalScope) options.push({ value, label: customProviderLabel(item) });
    }
    for (const id of catalogIds) {
      options.push({ value: toCatalogPricingProviderId(id), label: `${catalogNameMap.get(id.toLowerCase()) ?? id} · ${id}` });
    }
    if (originalScope && !options.some(item => item.value === originalScope)) {
      options.push({ value: originalScope, label: parseStoredPricingProvider(originalScope).id ?? originalScope });
    }
    return options;
  });
  const selectedScope = $derived(parseStoredPricingProvider(targetProvider));
  const availableTargets = $derived(targetableRules.filter(item => (item.pricingProvider ?? GLOBAL_TARGET_PROVIDER) === targetProvider));
  const availableTargetOptions = $derived(availableTargets.map(item => ({ value: item.source, label: item.source }))
    .sort((a, b) => a.label.localeCompare(b.label)));
  const localCatalogModels = $derived(availableTargets.map(item => ({
    provider: selectedScope.id ?? '',
    providerName: catalogNameMap.get(selectedScope.id?.toLowerCase() ?? '') ?? selectedScope.id ?? '',
    model: item.source,
    name: item.source,
    price: item.resolved,
  })));
  const selectedRule = $derived(availableTargets.find(item => item.source === targetModel));
  const preview = $derived(kind === 'reference' ? selectedRule?.resolved ?? pickedPrice : null);
  const pricingModes = $derived([
    { value: 'custom', label: t('customPrice') },
    { value: 'reference', label: t('referenceMapping') },
  ]);

  $effect(() => {
    if (!open) return;
    pricingProvider = row ? row.pricingProvider ?? '' : model ? toCatalogPricingProviderId(model.provider) : defaultProviderId;
    source = row?.source ?? model?.model ?? initialSource;
    kind = originalTarget ? 'reference' : 'custom';
    targetProvider = originalTarget ? originalTarget.targetProvider ?? GLOBAL_TARGET_PROVIDER : '';
    targetModel = originalTarget?.targetModel ?? '';
    pickedPrice = originalTarget ? row?.resolved ?? null : null;
    const rates = row?.kind === 'custom' ? row : model?.price;
    input = rates?.input.toString() ?? '';
    output = rates?.output.toString() ?? '';
    cacheRead = rates?.cacheRead?.toString() ?? '';
    cacheWrite = rates?.cacheWrite?.toString() ?? '';
    error = '';
  });

  function changeKind(value: string | number) {
    if (busy) return;
    kind = value === 'reference' ? 'reference' : 'custom';
    error = '';
    if (kind !== 'reference' || targetProvider) return;
    const preferred = pricingProvider || GLOBAL_TARGET_PROVIDER;
    if (sourceProviderOptions.some(item => item.value === preferred)) targetProvider = preferred;
  }

  function clearSelfTarget() {
    if (targetModel === source && targetProvider === (pricingProvider || GLOBAL_TARGET_PROVIDER)) {
      targetModel = '';
      pickedPrice = null;
    }
  }

  function close() {
    if (!busy) open = false;
  }

  async function submit() {
    if (busy) return;
    error = '';
    if (/[\u0000-\u001f\u007f]/.test(source) || !source.trim() || source.trim() !== source || source.length > 256) {
      error = 'mappingsInvalid';
      return;
    }
    const providerField = pricingProvider ? { pricingProvider } : {};
    const key = priceMappingKey({ source, ...providerField });
    if (rows.some(item => priceMappingKey(item) === key && key !== originalKey)) {
      error = 'duplicateAlias';
      return;
    }

    let mapping: PriceModelMapping;
    if (kind === 'reference') {
      const targetScope = targetProvider === GLOBAL_TARGET_PROVIDER ? undefined : targetProvider;
      const unchanged = originalTarget && key === originalKey
        && originalTarget.targetProvider === targetScope && originalTarget.targetModel === targetModel;
      const selfTarget = priceMappingKey({ source: targetModel, pricingProvider: targetScope }) === key;
      if (referencedByOthers || !targetProvider || !targetModel || selfTarget || (!preview && !unchanged)) {
        error = referencedByOthers ? 'ruleReferencedCannotChain' : 'mappingsInvalid';
        return;
      }
      mapping = selectedScope.kind === 'catalog'
        ? { source, ...providerField, kind: 'catalog', provider: selectedScope.id, model: targetModel }
        : { source, ...providerField, kind: 'rule', ...(targetScope === undefined ? {} : { targetProvider: targetScope }), targetModel };
    } else {
      const parsedInput = parseRateInput(input, true);
      const parsedOutput = parseRateInput(output, true);
      const parsedCacheRead = parseRateInput(cacheRead, false);
      const parsedCacheWrite = parseRateInput(cacheWrite, false);
      if (!parsedInput.ok || parsedInput.value === null || !parsedOutput.ok || parsedOutput.value === null
        || !parsedCacheRead.ok || !parsedCacheWrite.ok) {
        error = 'rateInvalid';
        return;
      }
      mapping = { source, ...providerField, kind: 'custom', input: parsedInput.value, output: parsedOutput.value,
        cacheRead: parsedCacheRead.value, cacheWrite: parsedCacheWrite.value };
    }
    busy = true;
    try {
      await onSave(mapping);
      open = false;
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : '';
      error = code === 'invalid_input' ? 'mappingsInvalid' : code === 'catalog_unavailable' ? 'mappingsNoCatalog' : 'error';
    } finally {
      busy = false;
    }
  }
</script>

{#snippet rateField(key: typeof rateKeys[number], value: string, change: (value: string) => void, optional = false)}
  <div class="min-w-0 space-y-1.5">
    <Label for={`${uid}-${key}`}>{t(`${key}Price`)}{optional ? '' : ' *'}</Label>
    <div class="flex h-control-md min-w-0 items-stretch rounded-sm border border-carbon-600 bg-carbon-900 focus-within:border-nexus-500 focus-within:ring-1 focus-within:ring-nexus-500" class:opacity-50={busy}>
      <input id={`${uid}-${key}`} name={key} type="text" inputmode="decimal" disabled={busy}
        aria-required={!optional} aria-describedby={`${uid}-rate-hint`} {value}
        placeholder={optional ? t('inheritInputPrice') : undefined} oninput={event => change(event.currentTarget.value)}
        class="min-w-0 flex-1 bg-transparent px-3 font-mono text-sm tabular-nums text-zinc-100 outline-none placeholder:font-sans placeholder:text-zinc-400 disabled:cursor-not-allowed" />
      <span aria-hidden="true" class="flex shrink-0 items-center justify-center whitespace-nowrap border-s border-carbon-600 bg-carbon-800 px-2.5 font-mono text-xs text-zinc-300">$/M</span>
    </div>
  </div>
{/snippet}

<IndustrialDialog bind:open title={t(row ? 'editRule' : 'addRule')} description={t('ruleDialogDescription')}
  {busy} scrollBody={false} width="42rem" closeLabel={t('close')}>
  {#snippet body()}
    <form id={uid} class="space-y-4" onsubmit={event => { event.preventDefault(); void submit(); }}>
      {#if error}
        <div class="rounded-sm border border-red-500/30 border-l-2 border-l-red-500 bg-red-950/20 px-3 py-2 text-sm text-red-200">
          <p role="alert" class="flex min-w-0 items-start gap-2">
            <AlertCircle size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span>{t(error)}</span>
          </p>
        </div>
      {/if}
      <div class="space-y-1.5">
        <Label for={`${uid}-pricing-provider`}>{t('currentProvider')}</Label>
        <BSelect id={`${uid}-pricing-provider`} searchable rootTestId="price-rule-provider-select" disabled={busy}
          value={pricingProvider} options={pricingProviderOptions} ariaLabel={t('currentProvider')}
          onchange={value => { pricingProvider = String(value); clearSelfTarget(); }} />
      </div>
      <div class="space-y-1.5">
        <Label for={`${uid}-source`}>{t('mappingSource')}</Label>
        <ClientModelPicker disabled={busy} id={`${uid}-source`} value={source} label={t('mappingSource')}
          placeholder={t('mappingSourcePlaceholder')} loadingLabel={t('clientModelsLoading')} errorLabel={t('clientModelsError')}
          emptyLabel={t('clientModelsEmpty')} loadedLabel={t('modelsLoaded')} completeLabel={t('modelsComplete')}
          loadMoreLabel={t('modelsLoadMore')} searchLabel={t('mappingSearch')} retryLabel={t('modelSearchRetry')}
          customLabel={t('mappingUseCustom')} onchange={value => { source = value; clearSelfTarget(); }} />
      </div>
      <fieldset class="space-y-3">
        <legend class="nx-field-label">{t('pricingMode')}</legend>
        <BSegmentedControl options={pricingModes} value={kind} onchange={changeKind} ariaLabel={t('pricingMode')} />
      </fieldset>
      {#if kind === 'reference'}
        {#if referencedByOthers}
          <p role="status" class="text-sm text-amber-400">{t('ruleReferencedCannotChain')}</p>
        {/if}
        <div class="grid gap-3 sm:grid-cols-2">
          <div class="space-y-1.5">
            <Label for={`${uid}-source-provider`}>{t('mappingProvider')}</Label>
            <BSelect id={`${uid}-source-provider`} searchable disabled={busy || referencedByOthers}
              value={targetProvider} options={sourceProviderOptions} ariaLabel={t('mappingProvider')}
              placeholder={t('mappingProvider')} rootTestId="price-rule-source-provider-select"
              onchange={value => { targetProvider = String(value); targetModel = ''; pickedPrice = null; error = ''; }} />
          </div>
          <div class="space-y-1.5">
            <Label for={`${uid}-target-model`}>{t('mappingTarget')}</Label>
            {#if selectedScope.kind === 'catalog'}
              <PriceModelPicker id={`${uid}-target-model`} value={targetModel} provider={selectedScope.id} {catalogVersion}
                localModels={localCatalogModels} excludeModel={pricingProvider === targetProvider ? source : ''}
                pricedOnly disabled={busy || referencedByOthers} label={t('mappingTarget')} placeholder={t('mappingTarget')}
                searchLabel={t('mappingSearch')} emptyLabel={t('mappingNoModels')} loadingLabel={t('clientModelsLoading')}
                errorLabel={t('modelsError')} retryLabel={t('modelSearchRetry')} loadedLabel={t('modelsLoaded')}
                completeLabel={t('modelsComplete')} loadMoreLabel={t('modelsLoadMore')}
                status={targetModel && !preview ? 'warning' : undefined}
                onchange={(value, option) => { targetModel = value; pickedPrice = option?.price ?? null; error = ''; }} />
            {:else}
              <BSelect id={`${uid}-target-model`} searchable disabled={busy || referencedByOthers || !targetProvider}
                value={targetModel} options={availableTargetOptions} ariaLabel={t('mappingTarget')}
                placeholder={t('mappingTarget')} status={targetModel && !preview ? 'warning' : undefined}
                onchange={value => { targetModel = String(value); pickedPrice = null; error = ''; }} />
            {/if}
          </div>
        </div>
        {#if targetModel && !preview}
          <p role="status" class="text-sm text-amber-400">{t('mappingUnavailable')}</p>
        {/if}
        {#if preview}
          <div class="space-y-3 rounded-sm border border-carbon-600 bg-carbon-900 p-3 text-sm">
            <p class="text-zinc-300">{t('effectivePrice')} <span class="text-xs text-zinc-400">· {t('customPriceUnit')}</span></p>
            <dl class="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {#each rateKeys as key}
                {@const inherited = selectedRule?.kind === 'custom' && preview[key] === null}
                <div class="min-w-0 rounded-sm bg-carbon-800 px-2.5 py-2">
                  <dt class="text-xs text-zinc-400">{t(`${key}Price`)}</dt>
                  <dd class="mt-1 break-words font-mono tabular-nums">
                    {formatUsdPerMillion(inherited ? preview.input : preview[key], $locale ?? undefined)}
                    {#if inherited}<span class="block text-xs text-zinc-400">{t('inheritInputPrice')}</span>{/if}
                  </dd>
                </div>
              {/each}
            </dl>
            {#if preview.tiered}<p class="text-xs text-zinc-400">{t('tieredPricing')}</p>{/if}
          </div>
        {/if}
      {:else}
        <div class="grid gap-3 sm:grid-cols-2">
          {@render rateField('input', input, value => input = value)}
          {@render rateField('output', output, value => output = value)}
          {@render rateField('cacheRead', cacheRead, value => cacheRead = value, true)}
          {@render rateField('cacheWrite', cacheWrite, value => cacheWrite = value, true)}
        </div>
        <p id={`${uid}-rate-hint`} class="text-xs leading-relaxed text-zinc-400">
          {t('customPriceUnit')} · {t('cacheRateHint')} {t('zeroPriceHint')}
        </p>
      {/if}
    </form>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={busy} onclick={close}>{t('cancel')}</Button>
    <Button aria-busy={busy} pending={busy} pendingLabel={t('saving')}
      disabled={busy || (rows.length >= MAX_PRICE_MODEL_MAPPINGS && !row)} type="submit" form={uid}>{t('saveRule')}</Button>
  {/snippet}
</IndustrialDialog>
