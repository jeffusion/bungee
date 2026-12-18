<script lang="ts">
  import type { PluginBindingScope, RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { pluginConfigConstraintSatisfied } from '@jeffusion/bungee-types';
  import { resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
  import { createEventDispatcher, onMount } from 'svelte';
  import { isLoading } from 'svelte-i18n';
  import { v4 as uuidv4 } from 'uuid';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Plus from 'lucide-svelte/icons/plus';
  import type { EditorPluginBinding } from '$api/config-adapters';
  import { bindingActions, outboundBindings, outboundSample, redactionPlugins } from '$api/redaction-commit';
  import { loadPluginBindingCatalog, type Plugin, type PluginBindingCatalog } from '$api/plugins';
  import PluginIcon from '$components/shell/PluginIcon.svelte';
  import { IndustrialDialog, PanelCard, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Checkbox } from '$components/ui/checkbox';
  import { Input } from '$components/ui/input';
  import { _ } from '$i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import DynamicPluginForm from './DynamicPluginForm.svelte';
  import InlineRedactionBinding from './InlineRedactionBinding.svelte';
  import PluginConfigDisplay from './PluginConfigDisplay.svelte';
  import {
    filterSelectablePlugins, getPluginBindingDefaults, getPluginBindingName, getPluginConfigMode,
    isInlineBindingIncomplete, isSettingsPageBindingPending,
    missingPluginConfigFields, resolvePluginSettingsHref,
  } from './plugin-binding-model';

  let {
    plugins = $bindable(), scope, scopeId = '', canNavigateToSettings = false,
    settingsBlockedReason = '', title, catalog, loadCatalog = false, protectedBindingIds = [],
    redactionCatalog, pendingRedactionRules = $bindable<RedactionRule[]>([]),
    sample = $bindable(outboundSample), saving = false,
  }: {
    plugins?: Array<EditorPluginBinding | string>; scope: PluginBindingScope; scopeId?: string;
    canNavigateToSettings?: boolean; settingsBlockedReason?: string; title?: string;
    catalog?: PluginBindingCatalog | null; loadCatalog?: boolean; protectedBindingIds?: readonly string[];
    redactionCatalog?: RedactionCatalog; pendingRedactionRules?: RedactionRule[];
    sample?: string; saving?: boolean;
  } = $props();

  const dispatch = createEventDispatcher<{ change: Array<EditorPluginBinding | string> }>();
  let localCatalog = $state.raw<PluginBindingCatalog | null>();
  const directory = $derived(loadCatalog ? localCatalog : catalog);
  const selectable = $derived(filterSelectablePlugins({ scope, catalog: directory, existingBindings: plugins }));
  const byName = $derived(new Map(directory?.plugins.map(plugin => [plugin.name, plugin])));
  onMount(() => {
    if (!loadCatalog) return;
    let active = true;
    void loadPluginBindingCatalog().then(result => { if (active) localCatalog = result; })
      .catch(() => { if (active) localCatalog = null; });
    return () => { active = false; };
  });

  const pickerId = uuidv4();
  const editorUid = $props.id();
  let adding = $state(false);
  let editing = $state(false);
  let query = $state('');
  let selected = $state<string[]>([]);
  let editIndex = $state<number | null>(null);
  let pluginConfig = $state<Record<string, any>>({});
  let configErrors = $state<Record<string, string>>({});
  let submitAttempted = $state(false);
  let expandedKeys = $state<Set<string>>(new Set());
  const editBinding = $derived(editIndex === null ? undefined : plugins?.[editIndex]);
  const editName = $derived(editBinding ? getPluginBindingName(editBinding) : '');
  const editSchema = $derived(directory?.schemas[editName]);
  const filtered = $derived.by(() => {
    const term = query.trim().toLocaleLowerCase();
    return !term ? selectable : selectable.filter(plugin =>
      [plugin.name, nameOf(plugin), descriptionOf(plugin)].some(text => text.toLocaleLowerCase().includes(term)));
  });
  const selection = $derived(selectable.filter(plugin => selected.includes(plugin.name)));
  const mergedRedactionCatalog = $derived<RedactionCatalog>({ rules: [...(redactionCatalog?.rules ?? []), ...pendingRedactionRules], logRuleIds: redactionCatalog?.logRuleIds ?? [] });
  const redactionRuleNames = $derived(new Map(mergedRedactionCatalog.rules.map(rule => [rule.id, rule.name])));
  const expandableKeys = $derived((plugins ?? []).flatMap((binding, index) => {
    const name = getPluginBindingName(binding);
    const plugin = byName.get(name);
    const schema = directory?.schemas[name];
    const options = typeof binding === 'string' ? undefined : binding.options;
    const isBodyRedaction = !!(plugin?.bodyRedaction || schema?.bodyRedaction);
    const inlineRedaction = isBodyRedaction && !!redactionCatalog && (scope === 'route' || scope === 'service') && typeof binding !== 'string';
    const hasDisplay = !!(options && Object.keys(options).length && schema);
    return inlineRedaction || hasDisplay ? [bindingKey(binding, index)] : [];
  }));
  const allExpanded = $derived(expandableKeys.length > 0 && expandableKeys.every(key => expandedKeys.has(key)));

  function bindingKey(binding: EditorPluginBinding | string, index: number) {
    return typeof binding !== 'string' && binding._uid ? binding._uid : `${getPluginBindingName(binding)}-${index}`;
  }
  function isExpanded(key: string) {
    return expandedKeys.has(key);
  }
  function toggleExpanded(key: string) {
    const next = new Set(expandedKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    expandedKeys = next;
  }
  function toggleAll() {
    expandedKeys = allExpanded ? new Set() : new Set(expandableKeys);
  }
  function actionShort(actions: readonly { replacement?: string }[]): string {
    if (actions.length === 1) {
      const action = actions[0];
      if (action.replacement === undefined) return $_( 'outboundRedaction.maskShort');
      if (action.replacement === '') return $_('outboundRedaction.deleteShort');
      return $_('outboundRedaction.customShort');
    }
    return $_('outboundRedaction.ruleCount', { values: { count: actions.length } });
  }

  function nameOf(plugin: Plugin | undefined, fallback = '') {
    return ($isLoading || !plugin ? '' : getPluginText(plugin.metadata?.name, plugin.name, $_)) || plugin?.name || fallback;
  }
  function descriptionOf(plugin: Plugin) {
    return $isLoading ? '' : getPluginText(plugin.metadata?.description ?? plugin.description, plugin.name, $_);
  }
  function safeIcon(plugin?: Plugin) {
    const icon = plugin?.metadata?.icon;
    return icon && /^[a-z][a-z_]*$/.test(icon) ? icon : undefined;
  }
  function isProtected(binding: EditorPluginBinding | string) {
    return typeof binding !== 'string' && !!binding._uid && protectedBindingIds.includes(binding._uid);
  }
  function change(next: Array<EditorPluginBinding | string>) {
    if (pendingRedactionRules.length) {
      const used = new Set(outboundBindings(next, redactionPlugins(directory)).flatMap(item => item.actions.map(action => action.ruleId)));
      pendingRedactionRules = pendingRedactionRules.filter(rule => used.has(rule.id));
    }
    plugins = next;
    dispatch('change', next);
  }
  function openAdd() {
    query = '';
    selected = [];
    adding = true;
  }
  function setSelected(name: string, next: boolean) {
    selected = next
      ? (selected.includes(name) ? selected : [...selected, name])
      : selected.filter(item => item !== name);
  }
  function confirmAdd() {
    if (!selection.length) return;
    const expandedAdditions: string[] = [];
    const additions = selection.map(plugin => {
      const schema = directory?.schemas[plugin.name];
      const mode = getPluginConfigMode(plugin, schema);
      const redaction = plugin.bodyRedaction || schema?.bodyRedaction;
      const uid = uuidv4();
      const binding: EditorPluginBinding = { _uid: uid, name: plugin.name, enabled: !redaction && mode !== 'settings-page' };
      if (!redaction && mode === 'inline') binding.options = getPluginBindingDefaults(schema);
      if (redaction) expandedAdditions.push(uid);
      return binding;
    });
    change([...(plugins ?? []), ...additions]);
    if (expandedAdditions.length) expandedKeys = new Set([...expandedKeys, ...expandedAdditions]);
    adding = false;
  }
  function openEdit(index: number, binding: EditorPluginBinding | string) {
    if (isProtected(binding)) return;
    editIndex = index;
    pluginConfig = typeof binding === 'string' ? {} : JSON.parse(JSON.stringify(binding.options ?? {}));
    configErrors = {};
    submitAttempted = false;
    editing = true;
  }
  function saveEdit() {
    if (editIndex === null || !editBinding || isProtected(editBinding) || !editSchema) return;
    submitAttempted = true;
    const binding: EditorPluginBinding = {
      ...(typeof editBinding === 'string' ? { name: editBinding } : editBinding),
      options: $state.snapshot(pluginConfig),
    };
    if (Object.keys(configErrors).length || isInlineBindingIncomplete(binding, editSchema)) return;
    change((plugins ?? []).map((item, index) => index === editIndex ? binding : item));
    editing = false;
  }
  function remove(index: number, binding: EditorPluginBinding | string) {
    if (isProtected(binding)) return;
    const key = bindingKey(binding, index);
    if (expandedKeys.has(key)) {
      const next = new Set(expandedKeys);
      next.delete(key);
      expandedKeys = next;
    }
    change((plugins ?? []).filter((_, itemIndex) => itemIndex !== index));
  }
  function replaceAt(index: number, next: EditorPluginBinding) {
    change((plugins ?? []).map((item, itemIndex) => itemIndex === index ? next : item));
  }
</script>

{#snippet addAction()}
  <Button variant="default" size="sm" class="gap-1.5" onclick={openAdd} disabled={!directory} data-testid="plugin-add-button">
    <Plus class="h-4 w-4 shrink-0" aria-hidden="true" />{$_('plugin.addPlugin')}
  </Button>
{/snippet}

{#snippet bindingList()}
  <div class="space-y-3" data-testid={title ? 'section-plugins' : undefined}>
    {#if title}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="min-w-0 flex-1 text-sm text-zinc-400">{$_('plugin.bindingHelp')}</p>
        {#if expandableKeys.length >= 2}
          <Button variant="ghost" size="sm" onclick={toggleAll} data-testid="plugin-toggle-all">
            {$_(allExpanded ? 'plugin.collapseAll' : 'plugin.expandAll')}
          </Button>
        {/if}
      </div>
    {/if}
    {#if directory === null}<p role="status" class="text-sm text-amber-300">{$_('plugin.catalogUnavailable')}</p>{/if}
    {#if plugins?.length}
      <ul class="space-y-2">
        {#each plugins as binding, index (typeof binding !== 'string' && binding._uid ? binding._uid : index)}
          {@const name = getPluginBindingName(binding)}
          {@const plugin = byName.get(name)}
          {@const schema = directory?.schemas[name]}
          {@const mode = getPluginConfigMode(plugin, schema)}
          {@const options = typeof binding === 'string' ? undefined : binding.options}
          {@const protectedBinding = isProtected(binding)}
          {@const pending = isSettingsPageBindingPending(binding, mode)}
          {@const incomplete = mode === 'inline' && isInlineBindingIncomplete(binding, schema)}
          {@const disabled = typeof binding !== 'string' && binding.enabled === false}
          {@const href = resolvePluginSettingsHref({ plugin, scope, scopeId, canNavigate: canNavigateToSettings })}
          {@const settingsHint = !href && (settingsBlockedReason || $_('plugin.settingsUnavailable'))}
          {@const isBodyRedaction = !!(plugin?.bodyRedaction || schema?.bodyRedaction)}
          {@const inlineRedaction = isBodyRedaction && !!redactionCatalog && (scope === 'route' || scope === 'service') && typeof binding !== 'string'}
          {@const actions = inlineRedaction && typeof binding !== 'string' ? bindingActions(binding) : []}
          {@const redactionInvalid = inlineRedaction && !!actions.length && !resolveRedactionActions(mergedRedactionCatalog, actions)}
          {@const hasDisplay = !!(options && Object.keys(options).length && schema)}
          {@const hasDetails = inlineRedaction || hasDisplay}
          {@const key = bindingKey(binding, index)}
          {@const expanded = hasDetails && isExpanded(key)}
          {@const panelId = `${editorUid}-panel-${index}`}
          {@const visibleActions = actions.slice(0, 3)}
          <li class="border border-carbon-600 bg-carbon-950/50" data-plugin={name} data-expanded={expanded}>
            <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5">
              {#snippet headContent()}
                <div class="flex h-8 w-8 shrink-0 items-center justify-center border border-carbon-600 bg-carbon-900 text-nexus-300"><PluginIcon icon={safeIcon(plugin)} fallback={name} sizeClass="h-4 w-4" /></div>
                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <h3 class="break-words text-sm font-semibold text-zinc-100">{nameOf(plugin, name)}</h3>
                    <span class="break-all font-mono text-2xs text-zinc-500">{name}</span>
                    {#if directory && !plugin?.enabled}<StatusBadge variant="muted">{$_('plugin.bindingUnavailable')}</StatusBadge>
                    {:else if inlineRedaction && redactionInvalid}<StatusBadge variant="fault" dot>{$_('plugin.invalidItem')}</StatusBadge>
                    {:else if pending}<StatusBadge variant="standby">{!inlineRedaction ? $_('plugin.bindingPending') : $_('outboundRedaction.pending')}</StatusBadge>
                    {:else if inlineRedaction && !actions.length}<StatusBadge variant="standby" dot>{$_('outboundRedaction.pending')}</StatusBadge>
                    {:else if inlineRedaction}
                      {#if disabled}<StatusBadge variant="muted" dot>{$_('outboundRedaction.off')}</StatusBadge>
                      {:else}<StatusBadge variant="active" dot>{$_('outboundRedaction.on')}</StatusBadge>{/if}
                    {:else if incomplete}<StatusBadge variant="standby">{$_('plugin.bindingIncomplete')}</StatusBadge>
                    {:else if disabled}<StatusBadge variant="muted">{$_('plugin.bindingDisabled')}</StatusBadge>{/if}
                  </div>
                  {#if protectedBinding}<p class="text-xs text-nexus-300">{$_('upstream.managedProtected')}</p>{/if}
                  {#if mode === 'settings-page' && !isBodyRedaction && settingsHint}<p class="text-xs text-zinc-400">{settingsHint}</p>{/if}
                </div>
              {/snippet}
              {#if hasDetails}
                <button type="button" data-testid="plugin-card-toggle" aria-expanded={expanded} aria-controls={panelId}
                  onclick={() => toggleExpanded(key)}
                  class="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
                  <ChevronRight class={`h-4 w-4 shrink-0 transition-transform ${expanded ? 'rotate-90 text-zinc-200' : 'text-zinc-500'}`} aria-hidden="true" />
                  {@render headContent()}
                </button>
              {:else}
                <div class="flex min-w-0 flex-1 items-center gap-2.5">
                  {@render headContent()}
                </div>
              {/if}
              <div class="flex shrink-0 flex-wrap items-center gap-1.5">
                {#if inlineRedaction}
                  <Button variant="ghost" size="sm" data-testid="plugin-redaction-configure" disabled={!hasDetails} onclick={() => toggleExpanded(key)}>
                    {$_(expanded ? 'plugin.collapse' : 'plugin.configure')}
                  </Button>
                {:else if mode === 'inline' && plugin?.enabled && !isBodyRedaction}
                  <Button variant="ghost" size="sm" onclick={() => openEdit(index, binding)} disabled={protectedBinding}>{$_('common.edit')}</Button>
                {:else if mode === 'settings-page' && !isBodyRedaction}
                  {#if href && !protectedBinding}
                    <Button variant="ghost" size="sm" class="gap-1.5" {href}>{$_('plugin.openPluginSettings')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
                  {:else}
                    <Button variant="ghost" size="sm" disabled>{$_('plugin.openPluginSettings')}</Button>
                  {/if}
                {/if}
                <Button variant="destructive" size="sm" onclick={() => remove(index, binding)} disabled={protectedBinding || saving}>{$_('plugin.removePlugin')}</Button>
              </div>
            </div>
            {#if !expanded && hasDetails}
              <button type="button" onclick={() => toggleExpanded(key)} aria-label={$_('plugin.configure')}
                class="block w-full cursor-pointer border-t border-carbon-600/70 bg-carbon-900/30 px-3 py-2 text-left transition-colors hover:bg-carbon-900/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500">
                {#if inlineRedaction}
                  <div class="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="plugin-redaction-summary">
                    {#if actions.length === 0}
                      <span class="text-xs text-zinc-500">{$_('outboundRedaction.empty')}</span>
                    {:else}
                      <span class="inline-flex shrink-0 items-center border border-carbon-600 bg-carbon-800/80 px-2 py-0.5 font-mono text-2xs font-semibold tabular-nums text-zinc-200">
                        {$_('outboundRedaction.ruleCount', { values: { count: actions.length } })}
                      </span>
                      {#each visibleActions as action, i}
                        {@const ruleName = redactionRuleNames.get(action.ruleId) ?? $_('plugin.invalidItem')}
                        {@const short = actionShort([action])}
                        <span class="inline-flex max-w-full items-center gap-1 border border-carbon-600 bg-carbon-900 px-2 py-0.5 font-mono text-2xs text-zinc-300 sm:max-w-[16rem]">
                          <span class="shrink-0 tabular-nums text-zinc-500">{String(i + 1).padStart(2, '0')}</span>
                          <span class="min-w-0 truncate text-zinc-100" title={ruleName}>{ruleName}</span>
                          <span class="shrink-0 text-zinc-400">· {short}</span>
                        </span>
                      {/each}
                      {#if actions.length > 3}
                        <span class="inline-flex shrink-0 items-center border border-carbon-500 bg-carbon-800 px-2 py-0.5 font-mono text-2xs font-semibold tabular-nums text-nexus-300">+{actions.length - 3}</span>
                      {/if}
                    {/if}
                  </div>
                {:else if hasDisplay && schema}
                  <PluginConfigDisplay compact schema={schema.configSchema} pluginName={name} config={options} bodyRedaction={schema.bodyRedaction} />
                {/if}
              </button>
            {/if}
            {#if expanded}
              <div id={panelId} data-testid="plugin-card-details" class="border-t border-carbon-600/80 bg-carbon-900/35 p-3">
                {#if inlineRedaction && redactionCatalog && typeof binding !== 'string'}
                  <InlineRedactionBinding {binding} catalog={redactionCatalog} bind:pendingRules={pendingRedactionRules} bind:sample
                    disabled={protectedBinding || saving || !plugin?.enabled} onchange={next => replaceAt(index, next)} />
                {:else if hasDisplay && schema && options}
                  <PluginConfigDisplay schema={schema.configSchema} pluginName={name} config={options} bodyRedaction={schema.bodyRedaction} />
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="border border-dashed border-carbon-600 p-4 text-sm text-zinc-400">{$_('plugin.noPluginsConfigured')}</p>
    {/if}
  </div>
{/snippet}

{#if title}
  <PanelCard {title} tag={`N=${plugins?.length ?? 0}`}>
    <div slot="actions">{@render addAction()}</div>
    {@render bindingList()}
  </PanelCard>
{:else}
  <div class="space-y-2">
    <div class="flex justify-end">{@render addAction()}</div>
    {@render bindingList()}
  </div>
{/if}

{#snippet addBody()}
  <Input type="search" bind:value={query} aria-label={$_('plugin.searchPlugins')} placeholder={$_('plugin.searchPlugins')} />
  {#if filtered.length}
    <div class="grid gap-2 sm:grid-cols-2">
      {#each filtered as plugin (plugin.name)}
        {@const checked = selected.includes(plugin.name)}
        {@const mode = getPluginConfigMode(plugin, directory?.schemas[plugin.name])}
        {@const checkboxId = `${pickerId}-${plugin.name}`}
        <label for={checkboxId} class="flex min-w-0 cursor-pointer items-start gap-3 border bg-carbon-950/60 p-3 text-left transition-colors hover:border-nexus-500 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-nexus-400"
          class:border-nexus-500={checked} class:border-carbon-600={!checked} data-plugin={plugin.name}>
          <span class="flex h-8 w-8 shrink-0 items-center justify-center border border-carbon-600 bg-carbon-900 text-nexus-300"><PluginIcon icon={safeIcon(plugin)} fallback={plugin.name} sizeClass="h-4 w-4" /></span>
          <span class="flex min-w-0 flex-1 flex-col gap-1">
            <span class="break-words text-sm font-semibold text-zinc-100">{nameOf(plugin)}</span>
            <span class="break-all font-mono text-xs text-zinc-400">{plugin.name}</span>
            <span class="break-words text-xs text-zinc-400">{descriptionOf(plugin)}</span>
            <span class="mt-1 text-xs text-nexus-300">{$_(plugin.bodyRedaction || mode === 'inline' ? 'plugin.modeInline' : mode === 'settings-page' ? 'plugin.modeSettings' : 'plugin.noConfigurationRequired')}</span>
          </span>
          <Checkbox id={checkboxId} class="mt-0.5 cursor-pointer"
            bind:checked={() => selected.includes(plugin.name), (next) => setSelected(plugin.name, next === true)} />
        </label>
      {/each}
    </div>
  {:else}
    <p role="status" class="text-sm text-zinc-400">{$_(selectable.length ? 'plugin.noSearchResults' : 'plugin.noSelectablePlugins')}</p>
  {/if}
{/snippet}
{#snippet addFooter()}
  <span class="mr-auto self-center text-sm text-zinc-400" aria-live="polite">{$_('plugin.selectionCount', { values: { count: selection.length } })}</span>
  <Button variant="ghost" onclick={() => { adding = false; }}>{$_('common.cancel')}</Button>
  <Button variant="default" disabled={!selection.length} onclick={confirmAdd} data-testid="plugin-add-confirm-button">{$_('common.add')}</Button>
{/snippet}
<IndustrialDialog bind:open={adding} width="46rem" scrollBody title={$_('plugin.addPlugin')} description={$_('plugin.selectionHelp')}
  closeLabel={$_('common.close')} body={addBody} footer={addFooter} />

{#snippet editBody()}
  {#if editSchema}
    <DynamicPluginForm pluginName={editName} schema={editSchema.configSchema} bind:value={pluginConfig} bind:errors={configErrors} />
    {#if submitAttempted}
      {#each missingPluginConfigFields(pluginConfig, editSchema) as field (field.name)}
        <p role="alert" class="text-sm text-red-300">{$_('plugin.fieldRequired', { values: { field: getPluginText(field.label, editName, $_) } })}</p>
      {/each}
      {#each editSchema.configConstraints ?? [] as constraint}
        {#if !pluginConfigConstraintSatisfied(pluginConfig, constraint)}
          <p role="alert" class="text-sm text-red-300">{constraint.message ? getPluginText(constraint.message, editName, $_) : $_('plugin.invalidOptionTuple')}</p>
        {/if}
      {/each}
    {/if}
  {/if}
{/snippet}
{#snippet editFooter()}
  <Button variant="ghost" onclick={() => { editing = false; }}>{$_('common.cancel')}</Button>
  <Button variant="default" disabled={!editSchema || !!Object.keys(configErrors).length} onclick={saveEdit} data-testid="plugin-config-save-button">{$_('plugin.update')}</Button>
{/snippet}
<IndustrialDialog bind:open={editing} width="42rem" scrollBody={editName === 'codex-router' || !!editSchema?.configSchema.some(field => field.type === 'model_mapping')}
  title={$_('plugin.editPlugin')} description={nameOf(byName.get(editName), editName)} closeLabel={$_('common.close')} body={editBody} footer={editFooter} />
