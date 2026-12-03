<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { _, isLoading } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import CodexTargetPicker from '$components/domain/codex-router/CodexTargetPicker.svelte';
  import { loadCodexGatewayTargets, type CodexGatewayTarget } from '$components/domain/codex-router/gateway-targets';
  import { BSelect, PanelCard } from '$components/industrial';
  import { Input } from '$components/ui/input';
  import { NumberInput } from '$components/ui/number-input';
  import { Label } from '$components/ui/label';
  import { Button } from '$components/ui/button';
  import { AGY_MODEL_PREFIX, AGY_TARGET_PROTOCOLS } from './model-bindings';

  type Protocol = keyof typeof AGY_TARGET_PROTOCOLS;
  type Binding = {
    alias: string;
    label?: string;
    model: string;
    contextWindow?: number;
    target: { type: 'route' | 'service'; id: string; protocol?: Protocol };
  };

  let { value = [], onchange, onvalidate }: {
    value?: Binding[];
    onchange: (value: Binding[]) => void;
    onvalidate: (error: string | null) => void;
  } = $props();

  const componentId = $props.id();
  const maxBindings = 100;
  const minContext = 8192;
  const maxContext = 2000000;
  const aliasPattern = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
  const protocolOptions = Object.entries(AGY_TARGET_PROTOCOLS).map(([value, label]) => ({ value, label }));
  const t = (key: string) => $isLoading ? '' : getPluginText(`editor.${key}`, 'agy-router', $_);
  let nextRowId = 0;
  // The dialog owns the session. Keep raw text while publishing normalized option values.
  let rows = $state(untrack(() => value.map(binding => ({ id: nextRowId++, binding }))));
  let targets = $state<CodexGatewayTarget[]>([]);
  let targetsLoading = $state(true);
  let targetsError = $state(false);
  let alive = false;

  function bindingError(binding: Binding): string | null {
    if (!aliasPattern.test(binding.alias) || binding.alias.startsWith(AGY_MODEL_PREFIX)) return 'aliasInvalid';
    if (!binding.model.trim()) return 'modelRequired';
    const context = binding.contextWindow;
    if (context === undefined || !Number.isInteger(context) || context < minContext || context > maxContext) return 'contextInvalid';
    const { type, id, protocol } = binding.target;
    if ((type !== 'route' && type !== 'service') || !id || !protocol || !Object.hasOwn(AGY_TARGET_PROTOCOLS, protocol)) return 'targetRequired';
    if (!targetsLoading && !targetsError && !targets.some(target => target.type === type && target.id === id)) return 'targetRequired';
    return null;
  }

  const error = $derived.by(() => {
    if (rows.length > maxBindings) return 'bindingLimit';
    const aliases = new Set<string>();
    for (const { binding } of rows) {
      const error = bindingError(binding);
      if (error) return error;
      if (aliases.has(binding.alias)) return 'aliasConflict';
      aliases.add(binding.alias);
    }
    return null;
  });

  $effect(() => {
    if ($isLoading) return;
    const message = error ? t(error) : null;
    untrack(() => onvalidate(message));
  });

  function publish() {
    onchange(rows.map(({ binding: { label, ...binding } }) => {
      const displayName = label?.trim();
      return { ...binding, target: { ...binding.target }, model: binding.model.trim(), ...(displayName ? { label: displayName } : {}) };
    }));
  }

  function update(index: number, patch: Partial<Binding>) {
    rows[index].binding = { ...rows[index].binding, ...patch };
    publish();
  }

  function add() {
    const id = nextRowId++;
    rows.push({
      id,
      binding: { alias: '', model: '', contextWindow: 131072, target: { type: 'route', id: '' } },
    });
    publish();
    void tick().then(() => document.getElementById(`${componentId}-${id}-alias`)?.focus());
  }

  function remove(index: number) {
    rows.splice(index, 1);
    publish();
  }

  async function loadTargets() {
    targetsLoading = true;
    targetsError = false;
    try {
      const next = await loadCodexGatewayTargets();
      if (alive) targets = next;
    } catch {
      if (alive) targetsError = true;
    } finally {
      if (alive) targetsLoading = false;
    }
  }

  onMount(() => {
    alive = true;
    void loadTargets();
    return () => { alive = false; };
  });
</script>

<div class="space-y-4" data-testid="agy-model-bindings">
  {#if targetsError}
    <div class="flex flex-wrap items-center gap-2">
      <p role="alert" class="text-sm text-red-400">{t('targetsError')}</p>
      <Button variant="outline" onclick={loadTargets}>{t('retry')}</Button>
    </div>
  {/if}
  {#if !rows.length}<p class="text-sm text-zinc-400">{t('noBindings')}</p>{/if}
  {#each rows as { id: rowId, binding }, index (rowId)}
    {@const id = `${componentId}-${rowId}`}
    {@const title = `${t('binding')} ${index + 1}`}
    <div class="min-w-0" data-testid="agy-model-binding">
      <PanelCard {title} variant="flat" corners={false} stripe="zinc">
        {#snippet actions()}
          <Button variant="ghost" class="h-[44px] shrink-0 px-2 text-xs sm:h-[40px]"
            aria-label={`${t('remove')} · ${title}`} onclick={() => remove(index)}>{t('remove')}</Button>
        {/snippet}

        <div class="space-y-3">
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <Label class="block" for={`${id}-alias`}>{t('alias')}</Label>
              <Input id={`${id}-alias`} value={binding.alias} maxlength={48} required
                aria-describedby={`${id}-alias-hint`}
                oninput={event => update(index, { alias: event.currentTarget.value })} />
            </div>
            <div class="min-w-0 space-y-1.5">
              <Label class="block" for={`${id}-label`}>{t('label')}</Label>
              <Input id={`${id}-label`} value={binding.label ?? ''}
                oninput={event => update(index, { label: event.currentTarget.value })} />
            </div>
          </div>
          <p id={`${id}-alias-hint`} class="text-sm text-zinc-400">{t('aliasHint')}</p>

          <div class="grid gap-3 sm:grid-cols-2">
            <div class="min-w-0 space-y-1.5">
              <Label class="block" for={`${id}-model`}>{t('model')}</Label>
              <Input id={`${id}-model`} value={binding.model} required
                oninput={event => update(index, { model: event.currentTarget.value })} />
            </div>
            <div class="min-w-0 space-y-1.5">
              <Label class="block" for={`${id}-context`}>{t('context')}</Label>
              <NumberInput id={`${id}-context`} min={minContext} max={maxContext} required
                bind:value={() => binding.contextWindow, contextWindow => update(index, { contextWindow })}
                increaseLabel={t('increase')} decreaseLabel={t('decrease')} invalidMessage={t('contextInvalid')} />
            </div>
          </div>

          <CodexTargetPicker id={`${id}-target`} label={t('target')} pluginName="agy-router"
            value={binding.target} {targets} loading={targetsLoading} error={targetsError}
            onchange={target => update(index, { target: { ...binding.target, ...target } })} />
          <div class="space-y-1.5">
            <Label class="block" for={`${id}-protocol`}>{t('targetProtocol')}</Label>
            <BSelect id={`${id}-protocol`} searchable searchLabels={{ empty: t('noOptions') }}
              ariaLabel={t('targetProtocol')} value={binding.target.protocol ?? ''}
              options={protocolOptions} placeholder={$_('common.select')}
              onchange={protocol => update(index, { target: { ...binding.target, protocol: protocol as Protocol } })} />
          </div>
        </div>
      </PanelCard>
    </div>
  {/each}
  <Button variant="outline" disabled={rows.length >= maxBindings} onclick={add}>{t('addModel')}</Button>
</div>
