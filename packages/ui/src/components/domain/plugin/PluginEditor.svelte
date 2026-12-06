<script lang="ts">
  import { pluginConfigConstraintSatisfied } from '@jeffusion/bungee-types';
  import { createEventDispatcher, onMount, tick } from 'svelte';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import { PluginsAPI, type Plugin, type PluginSchema } from '$api/plugins';
  import { buildSeparatePluginEntries, isSeparatelyManagedPlugin, type SeparatePluginEntry } from './separate-management';
  import DynamicPluginForm from './DynamicPluginForm.svelte';
  import PluginConfigDisplay from './PluginConfigDisplay.svelte';
  import { _ } from '$i18n';
  import type { EditorPluginBinding } from '$api/config-adapters';
  import { isVirtualField } from '$utils/field-transform';
  import { getPluginText } from '$utils/plugin-i18n';
  import { Button } from '$components/ui/button';
  import { BSelect, IndustrialDialog, StatusBadge } from '$components/industrial';

  let { plugins = $bindable(), protectedBindingIds = [], label = 'Plugins', scope = '', scopeName = '', scopeId = '' }:
    { plugins?: Array<EditorPluginBinding | string>; protectedBindingIds?: readonly string[]; label?: string;
      scope?: 'global' | 'route' | 'service' | 'upstream' | ''; scopeName?: string; scopeId?: string } = $props();
  function isProtected(index: number): boolean {
    const binding = plugins?.[index];
    return typeof binding !== 'string' && !!binding?._uid && protectedBindingIds.includes(binding._uid);
  }

  const dispatch = createEventDispatcher();

  let allSchemas = $state<PluginSchema[]>([]);
  let catalogPlugins = $state<Plugin[]>([]);
  let catalogReady = $state(false);
  const availablePlugins = $derived(allSchemas.filter(plugin => !isSeparatelyManagedPlugin(plugin.name)));
  const globalPluginNames = $derived(new Set(catalogPlugins.filter(plugin => plugin.runtimeScope === 'global').map(plugin => plugin.name)));
  const separatePlugins = $derived(buildSeparatePluginEntries({ scope, scopeId, plugins, catalog: catalogPlugins, schemas: allSchemas }));
  const configuredSeparatePlugins = $derived(separatePlugins.filter(entry => entry.configured));
  const availableSeparatePlugins = $derived(separatePlugins.filter(entry => !entry.configured));
  let visiblePlugins = $derived((plugins ?? []).map((plugin, index) => ({ plugin, index }))
    .filter(({ plugin }) => {
      const name = typeof plugin === 'string' ? plugin : plugin.name;
      return !isSeparatelyManagedPlugin(name) && (scope === 'global' || !globalPluginNames.has(name));
    }));
  const hasConfiguredPlugins = $derived(visiblePlugins.length > 0 || configuredSeparatePlugins.length > 0);
  let showAddDialog = $state(false);
  let selectedPluginName = $state<string | null>(null);
  let editingPluginIndex = $state<number | null>(null);
  let pluginConfig = $state<Record<string, any>>({});
  let configErrors = $state<Record<string, string>>({});
  let dialogOpener = $state<HTMLElement | null>(null);
  onMount(async () => {
    try {
      const [schemas, catalog] = await Promise.all([
        PluginsAPI.getEnabledSchemas(scope || 'route'), PluginsAPI.list(),
      ]);
      allSchemas = Object.values(schemas);
      catalogPlugins = catalog;
      catalogReady = true;

      if (allSchemas.length === 0) {
        console.warn('No enabled plugins available. Please enable plugins in Plugin Management first.');
      }
    } catch (error) {
      console.error('Failed to load plugin schemas:', error);
    }
  });

  let pluginOptions = $derived(availablePlugins.map(p => ({
    value: p.name,
    metaName: p.metadata?.name ?? p.name,
    name: p.name,
    version: p.version,
  })));

  function captureOpener() {
    dialogOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  function handleAddPlugin() {
    captureOpener();
    showAddDialog = true;
    selectedPluginName = null;
    pluginConfig = {};
    configErrors = {};
    editingPluginIndex = null;
  }

  function handleEditPlugin(index: number) {
    if (isProtected(index)) return;
    captureOpener();
    showAddDialog = true;
    editingPluginIndex = index;
    const plugin = plugins?.[index];
    if (!plugin) return;

    if (typeof plugin === 'string') {
      selectedPluginName = plugin;
      pluginConfig = {};
    } else {
      selectedPluginName = plugin.name;
      pluginConfig = JSON.parse(JSON.stringify(plugin.options || {}));
    }

    configErrors = {};
  }

  function handleRemovePlugin(index: number) {
    if (isProtected(index)) return;
    plugins = (plugins ?? []).filter((_, i) => i !== index);
    dispatch('change', plugins);
  }

  function handlePluginSelect(value: string | string[]) {
    selectedPluginName = (Array.isArray(value) ? value[0] : value) || null;
    pluginConfig = {};
    configErrors = {};
  }

  function handleConfigChange(next: Record<string, any>) {
    pluginConfig = next;
    const plugin = availablePlugins.find(p => p.name === selectedPluginName);
    for (const constraint of plugin?.configConstraints ?? []) {
      const key = constraint.fields[0]!;
      const message = constraint.message ? getPluginText(constraint.message, plugin.name, $_) : $_('plugin.invalidOptionTuple');
      if (configErrors[key] === message) {
        const { [key]: ignored, ...rest } = configErrors;
        configErrors = rest;
      }
    }
  }

  function handleConfigValidate(next: Record<string, string>) {
    configErrors = next;
  }

  function handleSavePlugin() {
    if (!selectedPluginName) return;
    if (editingPluginIndex !== null && isProtected(editingPluginIndex)) return;

    const plugin = availablePlugins.find(p => p.name === selectedPluginName);
    if (plugin && plugin.configSchema.length > 0) {
      const requiredFields = plugin.configSchema.filter((f: any) => f.required);
      for (const field of requiredFields) {
        if (isVirtualField(field)) {
          if (field.fieldTransform?.fields) {
            const missingFields = field.fieldTransform.fields.filter(
              (realField: string) => !pluginConfig[realField]
            );
            if (missingFields.length > 0) {
              configErrors = {
                ...configErrors,
                [field.name]: $_('plugin.fieldRequired', { values: { field: getPluginText(field.label, plugin.name, $_) } })
              };
              return;
            }
          }
        }
        else if (!pluginConfig[field.name]) {
          configErrors = {
            ...configErrors,
            [field.name]: $_('plugin.fieldRequired', { values: { field: getPluginText(field.label, plugin.name, $_) } })
          };
          return;
        }
      }
    }

    for (const constraint of plugin?.configConstraints ?? []) {
      if (!pluginConfigConstraintSatisfied(pluginConfig, constraint)) {
        configErrors = { ...configErrors, [constraint.fields[0]!]: constraint.message ? getPluginText(constraint.message, plugin!.name, $_) : $_('plugin.invalidOptionTuple') };
        return;
      }
    }

    if (Object.keys(configErrors).length > 0) {
      return;
    }

    const existing = editingPluginIndex === null ? undefined : plugins?.[editingPluginIndex];
    const newPlugin: EditorPluginBinding = {
      ...(typeof existing === 'object' ? existing : {}),
      name: selectedPluginName,
    };
    if (Object.keys(pluginConfig).length > 0) {
      newPlugin.options = { ...pluginConfig };
    } else {
      delete newPlugin.options;
    }
    if (editingPluginIndex !== null) {
      plugins = (plugins ?? []).map((p, i) => i === editingPluginIndex ? newPlugin : p);
    } else {
      plugins = [...(plugins ?? []), newPlugin];
    }

    dispatch('change', plugins);
    showAddDialog = false;
    // Saving closes programmatically, so restore focus after the modal releases it.
    void tick().then(() => dialogOpener?.focus({ preventScroll: true }));
  }

  function handleCancelDialog() {
    showAddDialog = false;
    selectedPluginName = null;
    pluginConfig = {};
    configErrors = {};
    editingPluginIndex = null;
    const opener = dialogOpener;
    void tick().then(() => { if (!showAddDialog) opener?.focus({ preventScroll: true }); });
  }

  let selectedPluginSchema = $derived(selectedPluginName
    ? availablePlugins.find(p => p.name === selectedPluginName)?.configSchema || []
    : []);
</script>

{#snippet pluginSettingsAction(entry: SeparatePluginEntry)}
  {#if entry.href}
    <a href={entry.href} class="nx-btn-outline nx-btn-sm inline-flex items-center gap-1.5">
      {$_('plugin.openPluginSettings')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  {:else if catalogReady && !entry.pluginEnabled}
    <a href="/#/plugins" class="nx-btn-ghost nx-btn-sm">{$_('nav.plugins')}</a>
  {:else if entry.pluginEnabled && !scopeId}
    <p class="text-xs text-zinc-400">{$_('plugin.saveRouteBeforeConfigure')}</p>
  {/if}
{/snippet}

<div class="space-y-3">
  <div class="flex items-center justify-between gap-2">
    <div class="min-w-0">
      {#if scope === 'route'}
        {#if hasConfiguredPlugins}<h3 class="nx-label">// {$_('plugin.configuredPlugins')}</h3>{/if}
      {:else}
        {#if label}
          <div class="flex items-center gap-2">
            <span class="font-mono text-[11px] uppercase tracking-command text-zinc-400">// {label}</span>
            {#if scope}
              <span class="border border-nexus-500/40 bg-nexus-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-command text-nexus-300">
                {scope} scope
              </span>
            {/if}
          </div>
        {/if}
        {#if scope && scopeName}
          <p class="mt-1 font-mono text-[10px] uppercase tracking-command text-zinc-500 truncate">
            Applies at {scope} boundary: <span class="text-zinc-300">{scopeName}</span>
          </p>
        {:else if scope}
          <p class="mt-1 font-mono text-[10px] uppercase tracking-command text-zinc-500">
            Applies at {scope} boundary
          </p>
        {/if}
      {/if}
    </div>
    <div class="flex-shrink-0">
      <Button
        variant="outline"
        size="sm"
        onclick={handleAddPlugin}
      >
        <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" />
        </svg>
        {$_('plugin.addPlugin')}
      </Button>
    </div>
  </div>

  {#if scope && scope !== 'route'}
    <div class="border border-carbon-600 bg-carbon-950/50 px-3 py-2">
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div>
          <span class="font-mono text-[10px] uppercase tracking-command text-zinc-500 block mb-1">Scope</span>
          <p class="font-mono text-[11px] uppercase tracking-command text-nexus-300">{scope}</p>
        </div>
        <div class="sm:col-span-2 min-w-0">
          <span class="font-mono text-[10px] uppercase tracking-command text-zinc-500 block mb-1">Execution Boundary</span>
          <p class="font-mono text-[11px] uppercase tracking-command text-zinc-300 truncate">{scopeName || 'CURRENT CONFIGURATION'}</p>
        </div>
      </div>
    </div>
  {/if}

  {#if hasConfiguredPlugins}
    <div class="space-y-2">
      {#each visiblePlugins as { plugin, index }}
        {@const pluginName = typeof plugin === 'string' ? plugin : plugin.name}
        {@const pluginOptions = typeof plugin === 'string' ? null : plugin.options}
        {@const pluginMeta = availablePlugins.find(p => p.name === pluginName)}
        <div class="border border-carbon-600 bg-carbon-950/60 p-3 shadow-industrial">
            <div class="flex items-start justify-between gap-3">
              <div class="flex-1 min-w-0">
                <h4 class="font-semibold text-sm mb-1">{pluginMeta?.metadata?.name ? getPluginText(pluginMeta.metadata.name, pluginName, $_) : pluginName}</h4>
                {#if isProtected(index)}
                  <p class="text-xs text-nexus-300">{$_('upstream.managedProtected')}</p>
                {/if}
                {#if !pluginMeta || (typeof plugin !== 'string' && plugin.enabled === false)}
                  <p class="text-xs text-amber-300">{$_('upstream.managedUnavailable')}</p>
                {/if}
                {#if pluginOptions && Object.keys(pluginOptions).length > 0 && pluginMeta}
                  <PluginConfigDisplay
                    schema={pluginMeta.configSchema || []}
                    {pluginName}
                    config={pluginOptions}
                  />
                {/if}
              </div>
              <div class="flex gap-1 flex-shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => handleEditPlugin(index)}
                  disabled={isProtected(index)}
                >
                  {$_('common.edit')}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onclick={() => handleRemovePlugin(index)}
                  disabled={isProtected(index)}
                >
                  {$_('plugin.removePlugin')}
                </Button>
              </div>
            </div>
        </div>
      {/each}
      {#each configuredSeparatePlugins as entry (entry.name)}
        {@const title = entry.plugin?.metadata?.name ?? entry.name}
        <div class="min-w-0 space-y-3 border border-carbon-600 bg-carbon-950/60 p-3 shadow-industrial"
          data-testid="separate-managed-plugin" data-plugin={entry.name} data-configured="true">
          <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
            <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <h4 class="break-words text-sm font-semibold">{getPluginText(title, entry.name, $_)}</h4>
              {#if catalogReady && !entry.pluginEnabled}<StatusBadge variant="muted">{$_('plugin.pluginDisabled')}</StatusBadge>{/if}
              {#if !entry.bindingEnabled}<StatusBadge variant="muted">{$_('plugin.bindingDisabled')}</StatusBadge>{/if}
            </div>
            {@render pluginSettingsAction(entry)}
          </div>
          {#if entry.options && Object.keys(entry.options).length > 0}
            <PluginConfigDisplay schema={entry.schema?.configSchema || []} pluginName={entry.name} config={entry.options} />
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <div class="border-l-2 border-l-sky-500 bg-sky-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-sky-200">
      <span>{$_('plugin.noPluginsConfigured')}</span>
    </div>
  {/if}

  {#if availableSeparatePlugins.length}
    <section class="space-y-2 border-t border-carbon-600 pt-3" aria-label={$_('plugin.availableDedicatedPlugins')} data-testid="available-separate-plugins">
      <h3 class="nx-label">// {$_('plugin.availableDedicatedPlugins')}</h3>
      {#each availableSeparatePlugins as entry (entry.name)}
        {@const title = entry.plugin?.metadata?.name ?? entry.name}
        {@const description = entry.plugin?.metadata?.description}
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border border-carbon-600 bg-carbon-950/40 px-3 py-2.5"
          data-testid="separate-managed-plugin" data-plugin={entry.name} data-configured="false">
          <div class="min-w-0 space-y-1">
            <h4 class="break-words text-sm font-semibold">{getPluginText(title, entry.name, $_)}</h4>
            {#if description}<p class="break-words text-xs text-zinc-400">{getPluginText(description, entry.name, $_)}</p>{/if}
          </div>
          {@render pluginSettingsAction(entry)}
        </div>
      {/each}
    </section>
  {/if}
</div>

{#snippet editorBody()}
        <div class="space-y-4">
          <div class="space-y-1.5">
            <span class="font-mono text-[11px] uppercase tracking-command text-zinc-400">// {$_('plugin.selectPlugin')}</span>
            <BSelect
              options={pluginOptions.map(o => ({
                value: o.value,
                label: `${getPluginText(o.metaName, o.name, $_)} ${o.version ? `(v${o.version})` : ''}`
              }))}
              value={selectedPluginName || ''}
              ariaLabel={$_('plugin.selectPlugin')}
              placeholder={availablePlugins.length === 0 ? $_('plugin.noEnabledPlugins') + '...' : $_('plugin.selectPluginPrompt')}
              onchange={handlePluginSelect}
              disabled={editingPluginIndex !== null || availablePlugins.length === 0}
            />
          </div>

          {#if availablePlugins.length === 0}
            <div class="border-l-2 border-l-amber-500 bg-amber-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-amber-200">
              <span>{$_('plugin.noEnabledPlugins')} <a href="#/plugins" class="text-nexus-300 underline decoration-nexus-500/60 underline-offset-2">{$_('nav.plugins')}</a></span>
            </div>
          {:else if selectedPluginName}
            {@const plugin = availablePlugins.find(p => p.name === selectedPluginName)}
            {@const description = plugin?.description || plugin?.metadata?.description}
            {#if plugin && description}
              <p class="text-sm text-zinc-400">{getPluginText(description, plugin.name, $_)}</p>
            {/if}
          {/if}

          {#if selectedPluginName && selectedPluginSchema.length > 0}
            <div class="border-t border-carbon-600 pt-3">
              <div class="text-sm font-semibold text-zinc-200 mb-3">{$_('plugin.pluginConfiguration')}</div>
              <DynamicPluginForm
                pluginName={selectedPluginName}
                schema={selectedPluginSchema}
                bind:value={pluginConfig}
                bind:errors={configErrors}
                onchange={handleConfigChange}
                onvalidate={handleConfigValidate}
              />
            </div>
          {:else if selectedPluginName}
            <div class="border-l-2 border-l-sky-500 bg-sky-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-sky-200">
              <span>{$_('plugin.noConfigurationRequired')}</span>
            </div>
          {/if}

        </div>
{/snippet}
{#snippet editorFooter()}
            <Button variant="ghost" onclick={handleCancelDialog}>{$_('common.cancel')}</Button>
            <Button
              variant="default"
              disabled={!selectedPluginName || Object.keys(configErrors).length > 0}
              onclick={handleSavePlugin}
              data-testid="plugin-config-save-button"
            >
              {editingPluginIndex !== null ? $_('plugin.update') : $_('common.add')}
            </Button>
{/snippet}
<IndustrialDialog bind:open={showAddDialog} width="42rem" scrollBody={selectedPluginName === 'codex-router' || selectedPluginSchema.some(field => field.type === 'model_mapping')}
  title={editingPluginIndex !== null ? $_('plugin.editPlugin') : $_('plugin.addPlugin')}
  description={$_('plugin.pluginConfiguration')} closeLabel={$_('common.close')}
  returnFocus={dialogOpener} body={editorBody} footer={editorFooter}
  onOpenChange={open => { if (!open) handleCancelDialog(); }} />
