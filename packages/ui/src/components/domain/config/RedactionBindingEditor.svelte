<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import type { RedactionAction, RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { MAX_REDACTION_CATALOG_RULES, MAX_REDACTION_RULES } from '@jeffusion/bungee-types/redaction';
  import { v4 as uuid } from 'uuid';
  import { Plus } from 'lucide-svelte';
  import { _, isLoading } from '$i18n';
  import { StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import RedactionRuleDialog from './RedactionRuleDialog.svelte';
  import RedactionRulePicker from './RedactionRulePicker.svelte';
  import RedactionOrderActions from './RedactionOrderActions.svelte';

  let { catalog, actions, pendingRules = $bindable([]), disabled, mode, sample, onchange, header, fields }: {
    catalog: RedactionCatalog;
    actions: RedactionAction[];
    pendingRules?: RedactionRule[];
    disabled: boolean;
    mode: 'log' | 'outbound';
    sample?: string;
    onchange: (next: RedactionAction[]) => void;
    header?: Snippet;
    fields?: Snippet<[RedactionAction, number, string]>;
  } = $props();

  let creating = $state<RedactionRule>();
  let list: HTMLOListElement;
  const t = (key: string, values?: Record<string, number>) => $isLoading ? '' : $_(key, { values });
  const logs = $derived(mode === 'log');
  const merged = $derived({ ...catalog, rules: [...catalog.rules, ...pendingRules] });
  const byId = $derived(new Map(merged.rules.map(rule => [rule.id, rule])));
  const selected = $derived(new Set(actions.map(action => action.ruleId)));
  const selectedCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const action of actions) counts.set(action.ruleId, (counts.get(action.ruleId) ?? 0) + 1);
    return counts;
  });
  const choices = $derived(logs ? merged.rules.filter(rule => !selected.has(rule.id)) : merged.rules);
  const full = $derived(actions.length >= MAX_REDACTION_RULES);
  const hint = $derived(t(logs ? 'redaction.logHint' : 'outboundRedaction.scope'));

  function append(ruleId: string) {
    if (disabled || full || (logs && selected.has(ruleId))) return;
    onchange([...actions, { ruleId }]);
    void tick().then(() => { if (list) list.scrollTop = list.scrollHeight; });
  }
  function applyCreated(next: RedactionCatalog) {
    if (!creating || disabled || full) return;
    const rule = next.rules.find(item => item.id === creating?.id);
    if (!rule) return;
    pendingRules = [...pendingRules, rule];
    creating = undefined;
    append(rule.id);
  }
  function move(index: number, delta: -1 | 1) {
    const next = actions.slice();
    next.splice(index + delta, 0, ...next.splice(index, 1));
    onchange(next);
  }
  function remove(index: number) {
    const next = actions.filter((_, i) => i !== index);
    // Outbound drafts may share a pending definition across multiple plugin bindings.
    if (logs) pendingRules = pendingRules.filter(rule => rule.id !== actions[index]?.ruleId);
    onchange(next);
  }
</script>

<div class="min-w-0 space-y-3" data-testid="redaction-binding-editor">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="flex flex-wrap items-center gap-2">
      <span class="nx-field-label">{t('outboundRedaction.order')} · {actions.length}</span>
      {@render header?.()}
    </div>
    <div class="ml-auto flex flex-wrap justify-end gap-2">
      <RedactionRulePicker rules={choices} disabled={disabled || full} onpick={append} description={logs ? hint : undefined} selectedCounts={logs ? undefined : selectedCounts} />
      <Button size="sm" variant="ghost" disabled={disabled || full || merged.rules.length >= MAX_REDACTION_CATALOG_RULES}
        data-testid="redaction-create-bind" onclick={() => { creating = { id: uuid(), name: '', type: 'literal', pattern: '' }; }}>
        <Plus class="h-3.5 w-3.5" aria-hidden="true" />{t('redaction.create')}
      </Button>
    </div>
  </div>
  <p class="text-sm text-zinc-400">{hint}</p>
  <ol bind:this={list} class="max-h-80 divide-y divide-carbon-600 overflow-y-auto border border-carbon-600 bg-carbon-900">
    {#each actions as action, i (i)}
      {@const rule = byId.get(action.ruleId)}
      {@const name = `${i + 1} · ${rule?.name ?? action.ruleId}`}
      <li class="grid items-center gap-x-3 gap-y-2 px-3 py-2 {logs
        ? 'grid-cols-[auto_minmax(0,1fr)] sm:grid-cols-[auto_minmax(0,1fr)_auto]'
        : 'grid-cols-[auto_minmax(0,1fr)_auto] lg:grid-cols-[auto_minmax(0,1fr)_minmax(19rem,1.5fr)_auto]'}"
        data-binding={action.ruleId} data-rule-id={action.ruleId}>
        <span class="nx-display text-sm text-zinc-400">{String(i + 1).padStart(2, '0')}</span>
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <strong class="break-all text-sm text-zinc-100">{rule?.name ?? action.ruleId}</strong>
            {#if pendingRules.some(item => item.id === action.ruleId)}
              <StatusBadge variant="online">{t('outboundRedaction.newRule')}</StatusBadge>
            {/if}
          </div>
          <p class="truncate font-mono text-sm text-zinc-400" title={rule?.pattern}>{rule?.pattern}</p>
        </div>
        {#if !logs && fields}
          <div class="col-span-3 row-start-2 min-w-0 lg:col-span-1 lg:row-start-auto">
            {@render fields(action, i, name)}
          </div>
        {/if}
        <div class={logs ? 'col-span-2 sm:col-span-1' : 'col-start-3 row-start-1 lg:col-start-4'}>
          <RedactionOrderActions {name} {disabled} first={i === 0} last={i === actions.length - 1}
            onmove={delta => move(i, delta)} onremove={() => remove(i)} />
        </div>
      </li>
    {:else}
      <li class="p-3 text-sm text-zinc-400">{t(logs ? 'redaction.noLogRules' : 'outboundRedaction.empty')}</li>
    {/each}
  </ol>
  {#if full}
    <p class="text-sm text-amber-300">{t('redaction.limit', { max: MAX_REDACTION_RULES })}</p>
  {/if}
</div>

{#if creating}
  <RedactionRuleDialog rule={creating} catalog={merged} {sample} bindOnCreate onclose={() => { creating = undefined; }} onapply={applyCreated} />
{/if}
