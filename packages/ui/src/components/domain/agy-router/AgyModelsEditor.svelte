<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { requestPluginControl } from '$api/client';
  import CodexTargetPicker from '$components/domain/codex-router/CodexTargetPicker.svelte';
  import { loadCodexGatewayTargets } from '$components/domain/codex-router/gateway-targets';
  import { BCheckbox, BSelect, LoadingIndicator, PanelCard, SegmentedControl } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import { NumberInput } from '$components/ui/number-input';
  import { Label } from '$components/ui/label';
  import { Button } from '$components/ui/button';
  import PriceModelPicker from '@plugins/token-stats/ui/PriceModelPicker.svelte';
  import type { ModelsDevCatalogStatus, ModelsDevModelOption, ModelsDevModelPage, ModelsDevProviderSummary } from '@plugins/models-dev/contract';
  import { AGY_MODEL_PREFIX } from '@plugins/agy-router/server/config';
  import {
    AGY_MODEL_NAME_LIMIT as maxName, AGY_TARGET_PROTOCOLS, buildBindingPreview, changeCatalogModel,
    changeCatalogProvider, changeManualModel, changeRowAlias, changeRowContextWindow, changeRowLabel,
    changeRowMode, changeRowSource, contextInAdvanced, createEmptyRow, createRowsFromBindings, hydrateCatalogRow,
    patchRowDestination, serializeBindings, toggleRowManual, validateBindings,
    type AgyBindingMode, type AgyBindingRow, type AgyFieldName, type AgyGatewayTarget, type AgyModelBinding, type AgyTargetProtocol,
  } from './model-bindings';

  let { value = [], onchange, onvalidate }: {
    value?: AgyModelBinding[];
    onchange: (value: AgyModelBinding[]) => void;
    onvalidate: (error: string | null) => void;
  } = $props();

  const componentId = $props.id();
  const protocolOptions = Object.entries(AGY_TARGET_PROTOCOLS).map(([value, label]) => ({ value, label }));
  const t = (key: string) => $isLoading ? '' : getPluginText(`editor.${key}`, 'agy-router', $_);
  const modeOptions = $derived([{ value: 'add', label: t('addModel') }, { value: 'replace', label: t('replaceModel') }]);
  const sourceOptions = $derived([{ value: 'catalog', label: t('sourceCatalog') }, { value: 'manual', label: t('sourceManual') }]);
  let nextRowId = 0;
  let rows = $state<AgyBindingRow[]>([]);
  let observedValue: AgyModelBinding[] | undefined;
  let publishedSnapshot: string | undefined;
  let touchedByRow = $state<Record<number, Set<AgyFieldName>>>({});
  let advancedOpen = $state<Record<number, boolean>>({});
  let providers = $state<ModelsDevProviderSummary[]>([]);
  let catalogVersion = $state<number | null>(null);
  let catalogLoading = $state(true);
  let catalogError = $state(false);
  let targets = $state<AgyGatewayTarget[]>([]);
  let targetsLoading = $state(true);
  let targetsError = $state(false);
  const providerOptions = $derived(providers.filter(provider => provider.modelCount > 0)
    .map(provider => ({ value: provider.provider, label: `${provider.name} · ${provider.provider}` })));
  const catalogReady = $derived(!catalogLoading && !catalogError && providerOptions.length > 0);
  const validation = $derived(validateBindings(rows, { targets, targetsLoading, targetsError, catalogReady }));
  const controller = new AbortController();
  let hydration: AbortController | undefined;

  $effect.pre(() => {
    const next = value;
    untrack(() => {
      if (next === observedValue) return;
      observedValue = next;
      const echoed = publishedSnapshot !== undefined && JSON.stringify(next) === publishedSnapshot;
      publishedSnapshot = undefined;
      if (echoed) return;
      rows = createRowsFromBindings(next, () => nextRowId++);
      touchedByRow = {};
      advancedOpen = {};
      if (catalogReady) void hydrateSavedRows();
    });
  });

  $effect(() => {
    if ($isLoading) return;
    const error = validation.firstError;
    const message = error ? `${t('binding')} ${error.rowIndex + 1}: ${t(error.key)}` : null;
    untrack(() => onvalidate(message));
  });

  function visibleError(row: AgyBindingRow, field: AgyFieldName) {
    const error = validation.byRowId[row.id]?.[field];
    return error && (row.fromSaved || touchedByRow[row.id]?.has(field) || error === 'clientIdConflict') ? t(error) : undefined;
  }

  function touch(id: number, field: AgyFieldName) {
    touchedByRow[id] = new Set([...(touchedByRow[id] ?? []), field]);
  }

  function publish(next: AgyBindingRow[], id?: number, field?: AgyFieldName) {
    if (id !== undefined && field) touch(id, field);
    rows = next;
    const bindings = serializeBindings(next);
    publishedSnapshot = JSON.stringify(bindings);
    onchange(bindings);
  }

  function add(mode: AgyBindingMode) {
    const id = nextRowId++;
    let row = createEmptyRow(id, mode);
    const manual = !catalogLoading && !catalogReady;
    if (manual) [row] = toggleRowManual([row], id, true);
    publish([...rows, row]);
    const field = mode === 'replace' ? 'source' : manual ? 'model' : 'provider';
    void tick().then(() => document.getElementById(`${componentId}-${id}-${field}`)?.focus());
  }

  function remove(id: number) {
    publish(rows.filter(row => row.id !== id));
    delete touchedByRow[id];
    delete advancedOpen[id];
  }

  type CatalogModel = ModelsDevModelOption & { contextWindow?: number };
  type CatalogPage = Omit<ModelsDevModelPage, 'models'> & { models: readonly CatalogModel[] };

  async function findCatalogModel(provider: string, model: string, signal: AbortSignal) {
    for (let page = 1; page <= 400; page++) {
      const query = new URLSearchParams({ provider, search: model, page: String(page) });
      const result = await requestPluginControl<CatalogPage>('models-dev', `/catalog/models?${query}`, 'GET', undefined, signal);
      const entry = result.models.find(item => item.model === model);
      if (entry || result.page !== page || page * result.pageSize >= result.total) return entry;
    }
  }

  async function hydrateSavedRows() {
    hydration?.abort();
    const run = hydration = new AbortController();
    const requests = new Map<string, { provider: string; model: string; ids: Set<number> }>();
    for (const { id, manual, fromSaved, catalogContext, destination: { provider, model } } of rows) {
      if (manual || !fromSaved || !provider || !model || catalogContext !== undefined) continue;
      const key = JSON.stringify([provider, model]);
      const existing = requests.get(key);
      if (existing) existing.ids.add(id);
      else requests.set(key, { provider, model, ids: new Set([id]) });
    }
    await Promise.all([...requests.values()].map(async ({ provider, model, ids }) => {
      try {
        const entry = await findCatalogModel(provider, model, run.signal);
        if (!entry || run.signal.aborted) return;
        rows = rows.map(row => ids.has(row.id) && row.destination.provider === provider && row.destination.model === model
          ? hydrateCatalogRow(row, entry) : row);
      } catch {
        // A failed metadata lookup must not rewrite a saved binding.
      }
    }));
  }

  async function loadCatalog() {
    catalogLoading = true;
    catalogError = false;
    try {
      const status = await requestPluginControl<Pick<ModelsDevCatalogStatus, 'version'>>(
        'models-dev', '/catalog/status', 'GET', undefined, controller.signal,
      );
      const result = await requestPluginControl<{ providers: ModelsDevProviderSummary[] }>(
        'models-dev', '/catalog/providers', 'GET', undefined, controller.signal,
      );
      if (controller.signal.aborted) return;
      providers = result.providers;
      catalogVersion = status.version;
    } catch {
      if (!controller.signal.aborted) catalogError = true;
    } finally {
      if (!controller.signal.aborted) {
        catalogLoading = false;
        if (catalogReady) void hydrateSavedRows();
      }
    }
  }

  async function loadTargets() {
    targetsLoading = true;
    targetsError = false;
    try {
      const next = await loadCodexGatewayTargets();
      if (!controller.signal.aborted) targets = next;
    } catch {
      if (!controller.signal.aborted) targetsError = true;
    } finally {
      if (!controller.signal.aborted) targetsLoading = false;
    }
  }

  onMount(() => {
    void loadCatalog();
    void loadTargets();
    return () => { controller.abort(); hydration?.abort(); };
  });
</script>

<div class="space-y-5" data-testid="agy-model-bindings">
  {#if catalogLoading}<LoadingIndicator label={t('loading')} />{/if}
  {#if !catalogLoading && !catalogReady}
    <div class="flex flex-wrap items-center gap-2">
      <p role="status" class="text-sm text-zinc-400">{t(catalogError ? 'catalogError' : 'noCatalog')}</p>
      <Button variant="outline" onclick={loadCatalog}>{t('retry')}</Button>
    </div>
  {/if}
  {#if targetsError}
    <div class="flex flex-wrap items-center gap-2">
      <p role="alert" class="text-sm text-red-400">{t('targetsError')}</p>
      <Button variant="outline" onclick={loadTargets}>{t('retry')}</Button>
    </div>
  {/if}
  {#if !rows.length}<p class="text-sm text-zinc-400">{t('noBindings')}</p>{/if}

  {#each rows as row, index (row.id)}
    {@const id = `${componentId}-${row.id}`}
    {@const title = `${t('binding')} ${index + 1}`}
    {@const binding = row.destination}
    {@const catalogUnavailable = !catalogLoading && !catalogReady}
    {@const locked = catalogUnavailable && !row.manual && !!binding.provider}
    {@const manual = row.manual || (catalogUnavailable && !locked)}
    {@const advancedContext = contextInAdvanced(row)}
    {@const contextDefault = advancedContext ? row.catalogContext ?? row.savedContext : undefined}
    {@const preview = buildBindingPreview(row, targets, { route: t('route'), service: t('service'),
      unavailable: targetsLoading ? $_('common.loading') : t(targetsError ? 'targetsError' : 'targetUnavailable') })}
    {@const modeTag = t(row.mode === 'add' ? 'modeAddTag' : 'modeReplaceTag')}
    {@const advancedError = validation.advancedErrorRowIds.has(row.id) && !!(visibleError(row, 'alias') || visibleError(row, 'label') || (advancedContext && visibleError(row, 'contextWindow')))}
    {@const expanded = advancedOpen[row.id] || advancedError}
    {@const customized = (row.mode === 'add' && row.aliasCustomized) || row.labelCustomized || (advancedContext && row.contextCustomized)}
    <div class="min-w-0" data-testid="agy-model-binding">
      <PanelCard {title} variant="flat" corners={false} stripe="zinc">
        {#snippet actions()}
          <span class="nx-panel-head-tag max-w-[19vw] truncate sm:max-w-48" title={preview.clientId}>{preview.clientId ? `${preview.clientId} · ${modeTag}` : modeTag}</span>
          <Button variant="ghost" size="sm" aria-label={`${t('remove')} · ${title}`} onclick={() => remove(row.id)}>{t('remove')}</Button>
        {/snippet}

        {#snippet fieldError(field: AgyFieldName)}
          {@const message = visibleError(row, field)}
          {#if message}<p id={`${id}-${field}-error`} class="text-xs text-red-400">{message}</p>{/if}
        {/snippet}

        {#snippet contextField()}
          {@const error = visibleError(row, 'contextWindow')}
          <div class="min-w-0 space-y-1.5">
            <Label class="block" for={`${id}-context`}>{t('context')}</Label>
            <NumberInput id={`${id}-context`} min={1} max={Number.MAX_SAFE_INTEGER}
              required={contextDefault === undefined} emptyValue={contextDefault} placeholder={contextDefault?.toString()}
              aria-describedby={`${id}-context-hint${error ? ` ${id}-contextWindow-error` : ''}`}
              invalid={!!error} bind:value={() => binding.contextWindow, next => publish(changeRowContextWindow(rows, row.id, next), row.id, 'contextWindow')}
              increaseLabel={t('increase')} decreaseLabel={t('decrease')} invalidMessage={t('contextInvalid')} />
            <p id={`${id}-context-hint`} class="text-sm text-zinc-400">{t(contextDefault === undefined ? 'manualContext' : 'contextHint')}</p>
            {@render fieldError('contextWindow')}
          </div>
        {/snippet}

        <div class="min-w-0 space-y-4">
          <SegmentedControl size="sm" options={modeOptions} value={row.mode} ariaLabel={t('mode')}
            onchange={mode => publish(changeRowMode(rows, row.id, mode as AgyBindingMode))} />

          {#if row.mode === 'replace'}
            {@const error = visibleError(row, 'source')}
            <div class="min-w-0 space-y-1.5">
              <span class="nx-label block">// {t('match')}</span>
              <Label class="block" for={`${id}-source`}>{t('source')}</Label>
              <Input id={`${id}-source`} value={row.source} maxlength={maxName} required placeholder={t('sourcePlaceholder')}
                aria-invalid={error ? true : undefined} class={error ? 'border-red-500' : undefined}
                aria-describedby={`${id}-source-hint${error ? ` ${id}-source-error` : ''}`}
                oninput={event => publish(changeRowSource(rows, row.id, event.currentTarget.value), row.id, 'source')} />
              <p id={`${id}-source-hint`} class="text-sm text-zinc-400">{t('sourceHint')}</p>
              {@render fieldError('source')}
            </div>
          {/if}

          <div class="space-y-3" class:border-t={row.mode === 'replace'} class:border-carbon-600={row.mode === 'replace'} class:pt-4={row.mode === 'replace'}>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="nx-label">// {t('forward')}</span>
              {#if catalogReady}
                <SegmentedControl size="sm" options={sourceOptions} value={row.manual ? 'manual' : 'catalog'} ariaLabel={t('sourceMode')}
                  onchange={source => publish(toggleRowManual(rows, row.id, source === 'manual'))} />
              {:else if locked}
                <Button variant="ghost" size="sm" onclick={() => publish(toggleRowManual(rows, row.id, true))}>{t('switchToManual')}</Button>
              {/if}
            </div>
            {#if locked}
              <div class="space-y-1.5 border-l border-carbon-500 pl-3">
                <p class="break-words font-mono text-sm text-zinc-200">{binding.provider} · {binding.model}</p>
                <p class="text-sm text-zinc-400">{t('catalogFallbackLocked')}</p>
                {@render fieldError('model')}
              </div>
            {:else if manual}
              {@const error = visibleError(row, 'model')}
              <div class="grid min-w-0 gap-3 sm:grid-cols-2">
                <div class="min-w-0 space-y-1.5">
                  <Label class="block" for={`${id}-model`}>{t('model')}</Label>
                  <Input id={`${id}-model`} value={binding.model} maxlength={maxName} required
                    aria-invalid={error ? true : undefined} class={error ? 'border-red-500' : undefined}
                    aria-describedby={error ? `${id}-model-error` : undefined}
                    oninput={event => publish(changeManualModel(row.manual ? rows : toggleRowManual(rows, row.id, true), row.id, event.currentTarget.value), row.id, 'model')} />
                  {@render fieldError('model')}
                </div>
                {@render contextField()}
              </div>
            {:else}
              <div class="grid min-w-0 gap-3 sm:grid-cols-2">
                <div class="min-w-0 space-y-1.5">
                  <Label class="block" for={`${id}-provider`}>{t('provider')}</Label>
                  <BSelect id={`${id}-provider`} searchable searchLabels={{ empty: t('noOptions') }}
                    value={binding.provider ?? ''} options={providerOptions} ariaLabel={t('provider')}
                    status={visibleError(row, 'provider') ? 'error' : undefined} placeholder={$_('common.select')} disabled={!catalogReady}
                    onchange={provider => publish(changeCatalogProvider(rows, row.id, String(provider) || undefined), row.id, 'provider')} />
                  {@render fieldError('provider')}
                </div>
                <div class="min-w-0 space-y-1.5">
                  <Label class="block" for={`${id}-model`}>{t('model')}</Label>
                  <PriceModelPicker id={`${id}-model`} value={binding.model} provider={binding.provider ?? ''} {catalogVersion}
                    catalogPlugin="models-dev" catalogPath="/catalog/models" disabled={!catalogReady}
                    status={visibleError(row, 'model') ? 'error' : undefined}
                    label={t('model')} placeholder={$_('common.select')} searchLabel={t('search')} emptyLabel={t('empty')}
                    loadingLabel={$_('common.loading')} errorLabel={t('catalogError')} retryLabel={t('retry')}
                    loadedLabel={t('loaded')} completeLabel={t('complete')} loadMoreLabel={t('loadMore')}
                    onchange={(model, entry) => publish(changeCatalogModel(rows, row.id, model, binding.provider, entry), row.id, 'model')} />
                  {@render fieldError('model')}
                </div>
              </div>
            {/if}

            {#if !manual && !advancedContext && binding.model.trim()}{@render contextField()}{/if}

            <div class="grid min-w-0 gap-3 sm:grid-cols-2">
              <CodexTargetPicker id={`${id}-target`} label={t('target')} pluginName="agy-router" compact
                value={binding.target} {targets} loading={targetsLoading} error={targetsError}
                status={visibleError(row, 'target') ? 'error' : undefined}
                errorMessage={visibleError(row, 'target')} errorId={`${id}-target-error`}
                onchange={target => publish(patchRowDestination(rows, row.id, { target: { ...binding.target, ...target } }), row.id, 'target')} />
              <div class="min-w-0 space-y-1.5">
                <div class="flex items-center sm:min-h-8">
                  <Label class="block" for={`${id}-protocol`}>{t('targetProtocol')}</Label>
                </div>
                <BSelect id={`${id}-protocol`} searchable searchLabels={{ empty: t('noOptions') }}
                  ariaLabel={t('targetProtocol')} value={binding.target.protocol ?? ''} status={visibleError(row, 'protocol') ? 'error' : undefined}
                  options={protocolOptions} placeholder={t('targetProtocolPlaceholder')}
                  onchange={protocol => publish(patchRowDestination(rows, row.id, { target: { ...binding.target, protocol: protocol as AgyTargetProtocol } }), row.id, 'protocol')} />
                {@render fieldError('protocol')}
              </div>
            </div>
          </div>

          <div class="space-y-1.5" role="group" aria-describedby={`${id}-role-hint`}>
            <div class="grid gap-3 sm:grid-cols-2">
              <BCheckbox label={t('orchestratorPlanner')}
                bind:checked={() => binding.orchestratorPlanner === true, orchestratorPlanner => publish(patchRowDestination(rows, row.id, { orchestratorPlanner }))} />
              <BCheckbox label={t('orchestratorExecutor')}
                bind:checked={() => binding.orchestratorExecutor === true, orchestratorExecutor => publish(patchRowDestination(rows, row.id, { orchestratorExecutor }))} />
            </div>
            <p id={`${id}-role-hint`} class="text-sm text-zinc-400">{t('orchestratorHint')}</p>
          </div>

          <div class="space-y-1 border-l-2 border-carbon-500 pl-3" data-testid="agy-binding-preview">
            <span class="nx-label block">{t('preview')}</span>
            <p class="break-words font-mono text-sm text-zinc-400">
              <span class="text-zinc-200">{preview.clientId || '—'}</span>
              → {preview.model || '—'} · {preview.protocolLabel ?? '—'} · {preview.targetDisplay ?? '—'}
            </p>
            {#if preview.hasCatalogEfforts}<p class="text-sm text-zinc-400">{t('previewEffortsHint')}</p>{/if}
          </div>

          <div class="border-t border-carbon-600 pt-2">
            <button type="button" class="flex min-h-8 w-full items-center gap-2 text-left text-sm text-zinc-400 hover:text-zinc-200 focus-visible:outline focus-visible:outline-nexus-500"
              aria-controls={`${id}-advanced`} aria-expanded={!!expanded}
              aria-disabled={advancedError || undefined} onclick={() => { if (!advancedError) advancedOpen[row.id] = !expanded; }}>
              <ChevronRight aria-hidden="true" class={expanded ? 'h-4 w-4 rotate-90' : 'h-4 w-4'} />
              {t('advanced')}
              {#if advancedError}<span class="ml-auto text-xs text-red-400">{t('advancedHasError')}</span>
              {:else if !expanded && customized}<span class="ml-auto nx-label">{t('advancedCustomized')}</span>{/if}
            </button>
            <div id={`${id}-advanced`} hidden={!expanded}>
              {#if expanded}
                {@const labelError = visibleError(row, 'label')}
                <div class="mt-2 grid gap-3 {row.mode === 'add' || advancedContext ? 'sm:grid-cols-2' : ''}">
                  {#if row.mode === 'add'}
                    {@const error = visibleError(row, 'alias')}
                    <div class="min-w-0 space-y-1.5">
                      <Label class="block" for={`${id}-alias`}>{t('alias')}</Label>
                      <div class="flex min-w-0 items-stretch">
                        <span aria-hidden="true" class="inline-flex shrink-0 items-center whitespace-nowrap border-2 border-r-0 border-carbon-500 bg-carbon-800 px-2 font-mono text-xs text-zinc-400">{AGY_MODEL_PREFIX}</span>
                        <Input id={`${id}-alias`} value={row.aliasCustomized ? row.alias : ''} maxlength={maxName}
                          placeholder={row.alias || t('aliasPlaceholder')} aria-invalid={error ? true : undefined}
                          aria-describedby={`${id}-alias-hint${error ? ` ${id}-alias-error` : ''}`}
                          class={error ? 'min-w-0 border-red-500' : 'min-w-0'}
                          oninput={event => publish(changeRowAlias(rows, row.id, event.currentTarget.value), row.id, 'alias')} />
                      </div>
                      <p id={`${id}-alias-hint`} class="text-sm text-zinc-400">{t('aliasHint')}</p>
                      {@render fieldError('alias')}
                    </div>
                  {/if}
                  <div class="min-w-0 space-y-1.5">
                    <Label class="block" for={`${id}-label`}>{t('label')}</Label>
                    <Input id={`${id}-label`} value={binding.label ?? ''} maxlength={maxName}
                      placeholder={row.catalogName || preview.clientId || undefined} class={labelError ? 'border-red-500' : undefined}
                      aria-invalid={labelError ? true : undefined} aria-describedby={labelError ? `${id}-label-error` : undefined}
                      oninput={event => publish(changeRowLabel(rows, row.id, event.currentTarget.value), row.id, 'label')} />
                    {@render fieldError('label')}
                  </div>
                  {#if advancedContext}{@render contextField()}{/if}
                </div>
              {/if}
            </div>
          </div>
        </div>
      </PanelCard>
    </div>
  {/each}
  <div class="flex flex-wrap gap-3">
    <Button variant="outline" onclick={() => add('add')}>{t('addModel')}</Button>
    <Button variant="outline" onclick={() => add('replace')}>{t('replaceModel')}</Button>
  </div>
</div>
