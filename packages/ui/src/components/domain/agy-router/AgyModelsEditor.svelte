<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { requestPluginControl } from '$api/client';
  import CodexTargetPicker from '$components/domain/codex-router/CodexTargetPicker.svelte';
  import { loadCodexGatewayTargets, type CodexGatewayTarget } from '$components/domain/codex-router/gateway-targets';
  import { BCheckbox, BSelect, LoadingIndicator, PanelCard, SegmentedControl } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import { NumberInput } from '$components/ui/number-input';
  import { Label } from '$components/ui/label';
  import { Button } from '$components/ui/button';
  import PriceModelPicker from '@plugins/token-stats/ui/PriceModelPicker.svelte';
  import type { ModelsDevCatalogStatus, ModelsDevProviderSummary } from '@plugins/models-dev/contract';
  import { AGY_MODEL_PREFIX, agyBindingId } from '@plugins/agy-router/server/config';
  import { AGY_TARGET_PROTOCOLS } from './model-bindings';

  type Protocol = keyof typeof AGY_TARGET_PROTOCOLS;
  type Mode = 'add' | 'replace';
  type Destination = {
    label?: string;
    model: string;
    provider?: string;
    contextWindow?: number;
    orchestratorPlanner?: boolean;
    orchestratorExecutor?: boolean;
    target: { type: 'route' | 'service'; id: string; protocol?: Protocol };
  };
  type Binding = Destination & ({ alias: string; source?: never } | { source: string; alias?: never });
  type Row = {
    id: number;
    mode: Mode;
    alias: string;
    source: string;
    destination: Destination;
    manual: boolean;
    catalogName?: string;
    catalogContext?: number;
    savedContext?: number;
  };

  let { value = [], onchange, onvalidate }: {
    value?: Binding[];
    onchange: (value: Binding[]) => void;
    onvalidate: (error: string | null) => void;
  } = $props();

  const componentId = $props.id();
  const maxName = 512;
  const protocolOptions = Object.entries(AGY_TARGET_PROTOCOLS).map(([value, label]) => ({ value, label }));
  const t = (key: string) => $isLoading ? '' : getPluginText(`editor.${key}`, 'agy-router', $_);
  const modeOptions = $derived([{ value: 'add', label: t('addModel') }, { value: 'replace', label: t('replaceModel') }]);
  let nextRowId = 0;
  // Keep input drafts and both client IDs for the lifetime of the dialog.
  let rows = $state<Row[]>(untrack(() => value.map(({ alias, source, ...destination }) => ({
    id: nextRowId++,
    mode: source === undefined ? 'add' : 'replace',
    alias: alias ?? '',
    source: source ?? '',
    destination,
    manual: Boolean(destination.model && !destination.provider),
    savedContext: destination.provider && validContext(destination.contextWindow) ? destination.contextWindow : undefined,
  }))));
  let providers = $state<ModelsDevProviderSummary[]>([]);
  let catalogVersion = $state<number | null>(null);
  let catalogLoading = $state(true);
  let catalogError = $state(false);
  let targets = $state<CodexGatewayTarget[]>([]);
  let targetsLoading = $state(true);
  let targetsError = $state(false);
  const providerOptions = $derived(providers.filter(provider => provider.modelCount > 0)
    .map(provider => ({ value: provider.provider, label: `${provider.name} · ${provider.provider}` })));
  const catalogReady = $derived(!catalogLoading && !catalogError && providerOptions.length > 0);
  const controller = new AbortController();

  function validContext(value: number | undefined): value is number {
    return value !== undefined && Number.isSafeInteger(value) && value > 0;
  }

  function identity(row: Row) {
    return row.mode === 'add' ? { alias: row.alias } : { source: row.source.trim() };
  }

  function clientId(row: Row) {
    return agyBindingId(identity(row));
  }

  function bindingError(row: Row): string | null {
    const { model, contextWindow, target } = row.destination;
    const source = row.source.trim();
    if (row.mode === 'replace' && (!source || source.length > maxName || source.startsWith(AGY_MODEL_PREFIX))) return 'sourceRequired';
    if (!model.trim() || model.trim().length > maxName || (row.mode === 'add' && !row.alias)) return 'modelRequired';
    if (!validContext(contextWindow)) return 'contextInvalid';
    const { type, id, protocol } = target;
    if ((type !== 'route' && type !== 'service') || !id || !protocol || !Object.hasOwn(AGY_TARGET_PROTOCOLS, protocol)) return 'targetRequired';
    if (!targetsLoading && !targetsError && !targets.some(target => target.type === type && target.id === id)) return 'targetRequired';
    return null;
  }

  const error = $derived.by(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      const error = bindingError(row);
      if (error) return error;
      const id = clientId(row);
      if (ids.has(id)) return 'clientIdConflict';
      ids.add(id);
    }
    return null;
  });

  $effect(() => {
    if ($isLoading) return;
    const message = error ? t(error) : null;
    untrack(() => onvalidate(message));
  });

  function publish() {
    onchange(rows.map(row => {
      const { label, provider, model, target, contextWindow, orchestratorPlanner, orchestratorExecutor } = row.destination;
      const displayName = label?.trim() || row.catalogName;
      return {
        ...identity(row), model: model.trim(), target: { ...target }, contextWindow,
        ...(displayName ? { label: displayName } : {}), ...(provider ? { provider } : {}),
        ...(orchestratorPlanner ? { orchestratorPlanner } : {}),
        ...(orchestratorExecutor ? { orchestratorExecutor } : {}),
      };
    }));
  }

  function update(row: Row, patch: Partial<Destination>) {
    row.destination = { ...row.destination, ...patch };
    publish();
  }

  function deriveAlias(model: string, row: Row) {
    const base = model.trim();
    if (!base) return '';
    const aliases = new Set(rows.filter(other => other.id !== row.id).map(other => other.alias));
    let alias = base;
    for (let index = 2; aliases.has(alias); index++) alias = `${base}-${index}`;
    return alias;
  }

  function changeMode(row: Row, mode: string) {
    if ((mode !== 'add' && mode !== 'replace') || mode === row.mode) return;
    row.mode = mode;
    if (mode === 'add' && !row.alias) row.alias = deriveAlias(row.destination.model, row);
    publish();
  }

  function changeModel(row: Row, model: string, provider: string | undefined, entry?: { name?: string; contextWindow?: number }) {
    const modelChanged = row.destination.model.trim() !== model.trim();
    const changed = modelChanged || row.destination.provider !== provider;
    if (changed) {
      if (modelChanged && (row.mode === 'add' || row.alias)) row.alias = deriveAlias(model, row);
      row.savedContext = undefined;
      row.catalogContext = validContext(entry?.contextWindow) ? entry.contextWindow : undefined;
      const name = entry?.name?.trim();
      row.catalogName = name && name.length <= maxName ? name : undefined;
    }
    update(row, { model, provider, ...(changed ? { contextWindow: row.catalogContext } : {}) });
  }

  function toggleManual(row: Row, manual: boolean) {
    row.manual = manual;
    if (manual) {
      row.catalogContext = undefined;
      row.savedContext = undefined;
      update(row, { provider: undefined });
    }
  }

  function add(mode: Mode) {
    const id = nextRowId++;
    rows.push({ id, mode, alias: '', source: '', manual: false,
      destination: { model: '', target: { type: 'route', id: '' } },
    });
    publish();
    const field = mode === 'replace' ? 'source' : !catalogLoading && !catalogReady ? 'model' : 'provider';
    void tick().then(() => document.getElementById(`${componentId}-${id}-${field}`)?.focus());
  }

  function remove(index: number) {
    rows.splice(index, 1);
    publish();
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
      if (!controller.signal.aborted) catalogLoading = false;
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
    return () => controller.abort();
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
    {@const manual = row.manual || (!catalogLoading && !catalogReady)}
    {@const contextDefault = row.catalogContext ?? row.savedContext}
    {@const targetLabel = targets.find(target => target.type === binding.target.type && target.id === binding.target.id)?.label}
    <div class="min-w-0" data-testid="agy-model-binding">
      <PanelCard {title} variant="flat" corners={false} stripe="zinc">
        {#snippet actions()}
          <Button variant="ghost" class="h-[44px] shrink-0 px-2 text-xs sm:h-[40px]"
            aria-label={`${t('remove')} · ${title}`} onclick={() => remove(index)}>{t('remove')}</Button>
        {/snippet}

        {#snippet contextField()}
          <div class="min-w-0 space-y-1.5">
            <Label class="block" for={`${id}-context`}>{t('context')}</Label>
            <NumberInput id={`${id}-context`} min={1} max={Number.MAX_SAFE_INTEGER}
              required={contextDefault === undefined} emptyValue={contextDefault} placeholder={contextDefault?.toString()}
              aria-describedby={contextDefault === undefined ? `${id}-context-hint` : undefined}
              bind:value={() => binding.contextWindow, contextWindow => update(row, { contextWindow })}
              increaseLabel={t('increase')} decreaseLabel={t('decrease')} invalidMessage={t('contextInvalid')} />
            {#if contextDefault === undefined}
              <p id={`${id}-context-hint`} class="text-sm text-zinc-400">{t('manualContext')}</p>
            {/if}
          </div>
        {/snippet}

        <div class="min-w-0 space-y-4">
          <SegmentedControl options={modeOptions} value={row.mode} ariaLabel={t('mode')}
            class="max-w-full [&>button]:min-h-[44px] [&>button]:px-3 sm:[&>button]:min-h-[32px]"
            onchange={mode => changeMode(row, mode)} />
          {#if row.mode === 'replace'}
            <div class="min-w-0 space-y-1.5">
              <Label class="block" for={`${id}-source`}>{t('source')}</Label>
              <Input id={`${id}-source`} value={row.source} maxlength={maxName} required
                aria-describedby={`${id}-source-hint`}
                oninput={event => { row.source = event.currentTarget.value; publish(); }} />
              <p id={`${id}-source-hint`} class="text-sm text-zinc-400">{t('sourceHint')}</p>
            </div>
          {/if}

          <div class="space-y-1.5">
            {#if catalogReady}
              <div class="flex justify-end">
                <Button variant="ghost" class="px-2 text-xs" onclick={() => toggleManual(row, !manual)}>
                  {t(manual ? 'fromCatalog' : 'manual')}
                </Button>
              </div>
            {/if}
            {#if manual}
              <div class="min-w-0 space-y-1.5">
                <Label class="block" for={`${id}-model`}>{t('model')}</Label>
                <Input id={`${id}-model`} value={binding.model} maxlength={maxName} required
                  oninput={event => { row.manual = true; changeModel(row, event.currentTarget.value, undefined); }} />
              </div>
            {:else}
              <div class="grid min-w-0 gap-3 sm:grid-cols-2">
                <div class="min-w-0 space-y-1.5">
                  <Label class="block" for={`${id}-provider`}>{t('provider')}</Label>
                  <BSelect id={`${id}-provider`} searchable searchLabels={{ empty: t('noOptions') }}
                    value={binding.provider ?? ''} options={providerOptions} ariaLabel={t('provider')}
                    placeholder={$_('common.select')} disabled={!catalogReady}
                    onchange={provider => changeModel(row, '', String(provider) || undefined)} />
                </div>
                <div class="min-w-0 space-y-1.5">
                  <Label class="block" for={`${id}-model`}>{t('model')}</Label>
                  <PriceModelPicker id={`${id}-model`} value={binding.model} provider={binding.provider ?? ''} {catalogVersion}
                    catalogPlugin="models-dev" catalogPath="/catalog/models" disabled={!catalogReady}
                    label={t('model')} placeholder={$_('common.select')} searchLabel={t('search')} emptyLabel={t('empty')}
                    loadingLabel={$_('common.loading')} errorLabel={t('catalogError')} retryLabel={t('retry')}
                    loadedLabel={t('loaded')} completeLabel={t('complete')} loadMoreLabel={t('loadMore')}
                    onchange={(model, option) => changeModel(row, model, binding.provider, option)} />
                </div>
              </div>
            {/if}
          </div>

          {#if contextDefault === undefined && binding.model.trim()}{@render contextField()}{/if}

          <CodexTargetPicker id={`${id}-target`} label={t('target')} pluginName="agy-router"
            value={binding.target} {targets} loading={targetsLoading} error={targetsError}
            onchange={target => update(row, { target: { ...binding.target, ...target } })} />
          <div class="space-y-1.5">
            <Label class="block" for={`${id}-protocol`}>{t('targetProtocol')}</Label>
            <BSelect id={`${id}-protocol`} searchable searchLabels={{ empty: t('noOptions') }}
              ariaLabel={t('targetProtocol')} value={binding.target.protocol ?? ''}
              options={protocolOptions} placeholder={$_('common.select')}
              onchange={protocol => update(row, { target: { ...binding.target, protocol: protocol as Protocol } })} />
          </div>

          <div class="grid gap-3 sm:grid-cols-2">
            <BCheckbox label={t('orchestratorPlanner')}
              bind:checked={() => binding.orchestratorPlanner === true, orchestratorPlanner => update(row, { orchestratorPlanner })} />
            <BCheckbox label={t('orchestratorExecutor')}
              bind:checked={() => binding.orchestratorExecutor === true, orchestratorExecutor => update(row, { orchestratorExecutor })} />
          </div>

          <p class="break-words border-l border-carbon-500 pl-3 font-mono text-sm text-zinc-400"
            aria-label={t('preview')} data-testid="agy-binding-preview">
            <span class="text-zinc-200">{clientId(row) || '—'}</span>
            → {binding.model.trim() || '—'} · {targetLabel ?? (binding.target.id || '—')}
          </p>

          <details class="border-t border-carbon-600 pt-3">
            <summary class="cursor-pointer text-sm text-zinc-400 focus-visible:outline focus-visible:outline-nexus-500">{t('advanced')}</summary>
            <div class="mt-3 grid gap-3 sm:grid-cols-2">
              <div class="min-w-0 space-y-1.5">
                <Label class="block" for={`${id}-label`}>{t('label')}</Label>
                <Input id={`${id}-label`} value={binding.label ?? ''} maxlength={maxName} placeholder={row.catalogName}
                  oninput={event => update(row, { label: event.currentTarget.value })} />
              </div>
              {#if contextDefault !== undefined}{@render contextField()}{/if}
            </div>
          </details>
        </div>
      </PanelCard>
    </div>
  {/each}
  <div class="flex flex-wrap gap-3">
    <Button variant="outline" onclick={() => add('add')}>{t('addModel')}</Button>
    <Button variant="outline" onclick={() => add('replace')}>{t('replaceModel')}</Button>
  </div>
</div>
