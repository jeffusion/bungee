<script lang="ts">
  import type { Snippet } from 'svelte';
  import { querystring, replace } from 'svelte-spa-router';
  import { _, isLoading } from '$i18n';
  import { guardedLocation as location } from '$stores/navigation-guard';
  import { PluginsAPI, type Plugin } from '$api/plugins';
  import ModelMappingCatalogManager from '$components/domain/model-mapping/ModelMappingCatalogManager.svelte';
  import PluginHost from '$components/shell/PluginHost.svelte';
  import { toast } from '$stores/toast';
  import { getPluginText } from '$utils/plugin-i18n';
  import PluginIcon from '$components/shell/PluginIcon.svelte';
  import { LoadingIndicator, PanelCard, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { generatedWidgetRegistry, componentSourceMap } from '$components/native-widgets/generated';
  import { resolveNativeNavigation } from '$components/native-widgets/navigation-resolution';
  import { resolveNativeSettings } from '$components/native-widgets/settings-resolution';

  let { params = { name: '' } }: { params?: { name: string; path?: string } } = $props();

  let plugin = $state<Plugin | null>(null);
  let loading = $state(true);
  let activeTabPath = $state('');
  const navigation = $derived(plugin && resolveNativeNavigation(plugin, activeTabPath, generatedWidgetRegistry, componentSourceMap));
  const activeNavigation = $derived(plugin?.metadata?.contributes?.navigation?.find(page => page.path === activeTabPath));
  const pageTitle = $derived(!$isLoading && activeNavigation?.label
    ? getPluginText(activeNavigation.label, plugin?.name ?? '', $_)
    : '');
  let settings = $derived(plugin ? (navigation
    ?? (params.path !== undefined
      ? (plugin.uiExtensionMode === 'native-static' ? { kind: 'none' as const } : { kind: 'sandbox' as const })
      : resolveNativeSettings(plugin, activeTabPath, generatedWidgetRegistry, componentSourceMap))) : null);
  const StandaloneComponent = $derived(!loading && plugin && params.path !== undefined && navigation?.kind === 'native' && navigation.layout === 'standalone' ? navigation.component : null);
  const NativeSettingsComponent = $derived(settings?.kind === 'native' ? settings.component : null);
  const activePluginName = $derived(plugin?.name ?? '');
  const activePluginApiBase = $derived(plugin ? `/api/plugins/${encodeURIComponent(plugin.name)}/control` : '');
  const activePluginKey = $derived(plugin ? `${plugin.name}:${activeTabPath}` : '');
  let headerActions = $state<Snippet>();
  function setHeaderActions(actions: Snippet | undefined) {
    headerActions = actions;
  }
  let headerMeta = $state<{ title?: string; description?: string }>();
  function setHeaderMeta(meta: typeof headerMeta) {
    headerMeta = meta;
  }
  let loadGeneration = 0;

  // The unsaved-changes guard keeps this page mounted while another target is being
  // confirmed; only locations below this plugin's own prefix move the active tab.
  function internalPathOf(fullPath: string, name: string): string | null {
    const prefix = params.path !== undefined ? `/extensions/${name}` : `/plugins/${name}`;
    return fullPath === prefix || fullPath.startsWith(`${prefix}/`) ? fullPath.slice(prefix.length) : null;
  }

  $effect(() => {
    const internalPath = internalPathOf($location, params.name);
    if (internalPath === null) return;
    activeTabPath = '/' + internalPath.slice(1);
    if (plugin && (internalPath === '' || internalPath === '/') && !loading) {
      redirectToDefaultTab();
    }
  });

  async function loadPlugin(name: string) {
    const generation = ++loadGeneration;
    loading = true; plugin = null;
    try {
      const plugins = await PluginsAPI.list();
      if (generation !== loadGeneration) return;
      plugin = plugins.find((p) => p.name === name) || null;
      if (!plugin) {
        toast.show($_('pluginActivation.notFound', {values:{name}}), 'error');
      } else {
        const internalPath = internalPathOf($location, name);
        if (internalPath === null) return;
        const settingsPath = plugin.metadata?.contributes?.settings || plugin.metadata?.ui?.settings;
        const page = plugin.metadata?.contributes?.navigation?.find(page => page.path === internalPath && page.component !== undefined);
        // Navigation-only plugins have one canonical page, including old settings bookmarks.
        if (params.path === undefined && !settingsPath && page) {
          await replace(`/extensions/${name}${page.path}${$querystring ? `?${$querystring}` : ''}`);
        } else if (!internalPath || internalPath === '/') redirectToDefaultTab();
      }
    } catch (e: any) {
      if (generation === loadGeneration) toast.show($_('pluginActivation.detailFailed'), 'error');
    } finally {
      if (generation === loadGeneration) loading = false;
    }
  }

  function redirectToDefaultTab() {
    if (!plugin) return;
    if (plugin.metadata?.contributes?.settings || plugin.metadata?.ui?.settings) {
      const settingsPath = plugin.metadata?.contributes?.settings || plugin.metadata?.ui?.settings;
      replace(`/plugins/${plugin.name}${settingsPath}${$querystring ? `?${$querystring}` : ''}`);
    } else {
      const page = plugin.metadata?.contributes?.navigation?.[0];
      if (page?.path) replace(`/extensions/${plugin.name}${page.path}${$querystring ? `?${$querystring}` : ''}`);
    }
  }

  $effect(() => {
    void loadPlugin(params.name);
    return () => { loadGeneration++; };
  });
</script>

{#if StandaloneComponent}
  {#key activePluginKey}
    <StandaloneComponent pluginName={activePluginName} apiBase={activePluginApiBase} />
  {/key}
{:else}
<div class="nx-page py-5">
<div class="space-y-6">
  {#if loading}
    <PanelCard title={$_('common.loading')} tag="WAIT">
      <LoadingIndicator label={$_('common.loading')} height="sm" />
    </PanelCard>
  {:else if !plugin}
    <PanelCard title={$_('plugins.notFound')} tag="404" stripe="red">
      <div class="py-6 text-center">
        <Button href="/#/plugins">{$_('plugins.backToPlugins')}</Button>
      </div>
    </PanelCard>
  {:else}
    <!-- Plugin header -->
    <div class="flex items-center gap-4 border-b border-carbon-600 pb-5">
      <span class="flex h-14 w-14 items-center justify-center border border-carbon-500 bg-carbon-950 text-nexus-400 shrink-0">
        <PluginIcon icon={plugin.metadata?.icon} fallback={plugin.name} sizeClass="h-6 w-6" />
      </span>
      <div class="flex-1 min-w-0">
        <div class="flex items-center gap-3 flex-wrap">
          <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em] truncate">
            {pageTitle || (NativeSettingsComponent && headerMeta?.title) || getPluginText(plugin.metadata?.name, plugin.name, $_) || plugin.name}
          </h1>
          <span class="font-mono text-label uppercase tracking-command text-zinc-500">
            {plugin.version && plugin.version !== 'unknown' ? `v${plugin.version}` : $_('plugins.unversioned')}
          </span>
          {#if plugin.enabled}
            <StatusBadge variant="active" dot>{$_('plugins.enabled')}</StatusBadge>
          {:else}
            <StatusBadge variant="muted">{$_('plugins.disabled')}</StatusBadge>
          {/if}
        </div>
        <p class="text-sm text-zinc-400 mt-1 truncate">
          {(NativeSettingsComponent && headerMeta?.description) || getPluginText(plugin.metadata?.description, plugin.name, $_) || $_('plugins.noDescription')}
        </p>
      </div>
      {#if NativeSettingsComponent && headerActions}
        <div class="shrink-0 self-end">{@render headerActions()}</div>
      {/if}
    </div>

    <!-- Content panel -->
    {#if NativeSettingsComponent}
      {#key activePluginKey}
        <NativeSettingsComponent pluginName={activePluginName} apiBase={activePluginApiBase} {setHeaderActions} {setHeaderMeta} />
      {/key}
    {:else}
      <PanelCard
        title={plugin.name.toUpperCase()}
        tag={activeTabPath ? activeTabPath.toUpperCase() : 'DETAIL'}
        flush
      >
        {#if settings?.kind === 'disabled'}
          <p role="status" class="p-4 text-sm text-zinc-400">{$_('plugins.disabled')}</p>
        {:else if settings?.kind === 'error'}
          <p role="alert" class="p-4 text-sm text-red-300">{settings.message}</p>
        {:else if settings?.kind === 'none'}
          <div class="space-y-4 p-6" data-testid="plugin-no-settings">
            {#if plugin.bodyRedaction}
              <p class="text-sm text-zinc-300">{$_('plugins.noSettingsRedaction')}</p>
              <div class="flex flex-wrap gap-2">
                <Button href="/#/redaction">{$_('redaction.title')}</Button>
                <Button variant="ghost" href="/#/plugins">{$_('plugins.backToPlugins')}</Button>
              </div>
            {:else}
              <p class="text-sm text-zinc-300">{$_('plugins.noSettingsPage')}</p>
              <div class="flex flex-wrap gap-2">
                <Button variant="ghost" href="/#/plugins">{$_('plugins.backToPlugins')}</Button>
              </div>
            {/if}
          </div>
        {:else if plugin.name === 'model-mapping' && activeTabPath === '/catalog'}
          <ModelMappingCatalogManager />
        {:else if settings?.kind === 'sandbox' && activeTabPath}
          {#key plugin.name}<PluginHost pluginName={plugin.name} path={activeTabPath} height="calc(100dvh - 220px)" />{/key}
        {:else}
          <div class="flex justify-center items-center h-64 font-mono text-label uppercase tracking-command text-zinc-500">
            Select a tab to view content
          </div>
        {/if}
      </PanelCard>
    {/if}
  {/if}
</div>
</div>
{/if}
