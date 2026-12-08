<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { querystring } from 'svelte-spa-router';
  import { parseRequestedScopeId } from '$components/domain/plugin/scope-workspace';
  import { _, isLoading } from 'svelte-i18n';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Save from 'lucide-svelte/icons/save';
  import Search from 'lucide-svelte/icons/search';
  import { BSelect, LoadingIndicator, PanelCard, SegmentedControl, StatusBadge, SystemAlertBar } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { confirmAction } from '$stores/confirmation';
  import { editorDirty } from '$stores/navigation-guard';
  import { Input } from '$components/ui/input';
  import { getPluginText } from '$utils/plugin-i18n';
  import { compileRedactionRules } from '../rules';
  import RedactionPreviewPanel from './RedactionPreviewPanel.svelte';
  import RedactionRulesEditor from './RedactionRulesEditor.svelte';
  import RequestBodyRedactionStats from './RequestBodyRedactionStats.svelte';
  import { loadRedactionRoutes, RedactionRouteConflictError, redactionConfigurationWrite, redactionRouteBindingStatus, redactionRouteRulesDraft, saveRedactionRouteBinding, type RedactionRouteBinding } from './route-bindings';

  let { pluginName = 'request-body-redaction' }: { pluginName?: string } = $props();
  const uid = $props.id();
  const pickerId = `${uid}-route`;
  const previewId = `${uid}-preview`;

  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));

  type RouteFilter = 'all' | 'configured' | 'unconfigured';

  let routes = $state<RedactionRouteBinding[]>([]);
  let selected = $state('');
  let pickerValue = $state('');
  let searchQuery = $state('');
  let filterState = $state<RouteFilter>('all');
  let draft = $state<unknown>(undefined);
  let previewOpen = $state(false);
  let statsRefreshSignal = $state(0);
  let statsBusy = $state(true);
  let invalid = $state(false);
  let revision = $state(0);
  let loading = $state(true);
  let saving = $state(false);
  let loadFailed = $state(false);
  let problem = $state<'conflict' | 'saveError' | null>(null);
  let notice = $state<'saved' | 'removed' | null>(null);

  const route = $derived(routes.find(item => item.id === selected));
  const dirty = $derived(!!route && JSON.stringify(draft) !== JSON.stringify(redactionRouteRulesDraft(route)));
  const canCommit = $derived(!loadFailed && dirty && !invalid && Array.isArray(draft) && draft.length > 0);
  const canRemove = $derived(!loadFailed && !!route?.binding);
  const routeHref = $derived(route ? `/#/routes/edit/${encodeURIComponent(route.path)}?section=plugins` : '');
  const writeBlocked = $derived($redactionConfigurationWrite.corrupt || !!($redactionConfigurationWrite.pending && !$redactionConfigurationWrite.pending.accepted));

  const configuredTotalCount = $derived(routes.filter(item => item.binding).length);
  const configuredTotalLabel = $derived(t('ui.configuredTotal', { configured: configuredTotalCount, total: routes.length }));
  const filterOptions = $derived([
    { value: 'all', label: t('ui.filterAll'), count: routes.length },
    { value: 'configured', label: t('ui.filterConfigured'), count: configuredTotalCount },
    { value: 'unconfigured', label: t('ui.filterUnconfigured'), count: routes.length - configuredTotalCount },
  ]);

  const filteredRoutes = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return routes.filter(item => {
      if (filterState === 'configured' && !item.binding) return false;
      if (filterState === 'unconfigured' && item.binding) return false;
      if (q && !item.path.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  const hiddenRoute = $derived(!!route && !filteredRoutes.some(item => item.id === selected));
  const copySources = $derived(routes.flatMap(item => item.id !== selected && Array.isArray(item.binding?.rules)
    && compileRedactionRules(item.binding.rules) ? [{ id: item.id, path: item.path, ruleCount: item.binding.rules.length }] : []));
  const mobileRouteOptions = $derived(routes.map(item => ({
    value: item.id, label: `${item.path} · ${t(`ui.${redactionRouteBindingStatus(item)}`)}`,
  })));

  function routeTone(item: RedactionRouteBinding) {
    const status = redactionRouteBindingStatus(item);
    return status === 'configured' ? 'active' : status === 'pending' ? 'standby' : 'muted';
  }

  async function resetFilters() {
    searchQuery = '';
    filterState = 'all';
    await tick();
    document.getElementById(`${uid}-row-${selected}`)?.focus();
  }

  let mounted = false;

  onMount(() => {
    mounted = true;
    void refresh();
    return () => {
      mounted = false;
      editorDirty.set(false);
    };
  });

  $effect(() => { editorDirty.set(dirty || saving); });

  function openRoute(id: string) {
    selected = id;
    pickerValue = id;
    draft = $state.snapshot(redactionRouteRulesDraft(routes.find(item => item.id === id)));
    previewOpen = false;
    invalid = false;
    problem = null;
    notice = null;
    revision++;
  }

  async function refresh() {
    loading = true;
    loadFailed = false;
    try {
      const result = await loadRedactionRoutes();
      if (!mounted) return;
      routes = result;
      const fallback = result.find(item => item.binding)?.id ?? result[0]?.id ?? '';
      const preferred = selected || parseRequestedScopeId($querystring, 'route');
      openRoute(preferred && result.some(item => item.id === preferred) ? preferred : fallback);
    } catch {
      if (mounted) loadFailed = true;
    } finally {
      if (mounted) loading = false;
    }
    previewOpen = false;
  }

  function confirmDiscard() {
    return confirmAction({
      title: t('ui.discardTitle'),
      message: t('ui.discardMessage'),
      confirmText: t('ui.discard'),
      cancelText: t('ui.keep'),
    });
  }

  async function selectRoute(id: string | string[]) {
    if (typeof id !== 'string' || id === selected || saving || loading) return;
    if (dirty && !await confirmDiscard()) {
      pickerValue = selected;
      return;
    }
    if (mounted) openRoute(id);
  }

  async function reload(all = false) {
    if (dirty && !await confirmDiscard()) return;
    if (!mounted || loading || saving) return;
    if (all) statsRefreshSignal++;
    await refresh();
  }

  async function handleCopyFrom(sourceId: string) {
    if (saving || loading || !route || !copySources.some(source => source.id === sourceId)) return;
    const source = routes.find(item => item.id === sourceId);
    if (!source || !Array.isArray(source.binding?.rules)) return;
    const targetId = selected;
    const targetRevision = revision;
    if (Array.isArray(draft) ? draft.length > 0 : draft !== undefined) {
      if (!await confirmAction({
        title: t('ui.copyTitle'), message: t('ui.copyMessage', { path: source.path }),
        confirmText: t('ui.copyConfirm'), cancelText: t('ui.cancel'),
      })) return;
    }
    if (!mounted || loading || saving || selected !== targetId || revision !== targetRevision) return;
    draft = structuredClone($state.snapshot(source.binding.rules));
    notice = null;
    revision++;
  }

  async function commit(removing: boolean) {
    const baseline = route;
    if (!baseline || problem === 'conflict' || loading || saving || writeBlocked || !(removing ? canRemove : canCommit)) return;
    if (removing && !await confirmAction({
      title: t('ui.removeTitle'),
      message: t('ui.removeMessage', { path: baseline.path }),
      confirmText: t('ui.removeConfirm'),
      cancelText: t('ui.cancel'),
    })) return;
    if (!mounted || route !== baseline || problem === 'conflict' || saving || loading || writeBlocked || !(removing ? canRemove : canCommit)) return;

    saving = true;
    problem = null;
    notice = null;
    try {
      const result = await saveRedactionRouteBinding($state.snapshot(baseline), removing ? null : $state.snapshot(draft) as unknown[]);
      if (!mounted || selected !== baseline.id) return;
      routes = routes.map(item => item.id === result.id ? result : item);
      openRoute(result.id);
      notice = removing ? 'removed' : 'saved';
    } catch (error) {
      if (mounted && selected === baseline.id) {
        problem = error instanceof RedactionRouteConflictError ? 'conflict' : 'saveError';
      }
    } finally {
      if (mounted) {
        saving = false;
        if (notice === 'removed') {
          await tick();
          if (mounted) {
            const activeRow = document.getElementById(`${uid}-row-${selected}`);
            const mobilePicker = document.getElementById(pickerId);
            if (activeRow && activeRow.offsetParent !== null) activeRow.focus();
            else mobilePicker?.focus();
          }
        }
      }
    }
  }
</script>

<div class="nx-page space-y-5 py-5" data-testid="request-body-redaction-page">
  <header class="flex flex-wrap items-start justify-between gap-3">
    <div class="space-y-1.5">
      <div class="flex items-center gap-3">
        <span class="nx-stripe" aria-hidden="true"></span>
        <h1 class="nx-display text-xl tracking-[0.02em] text-zinc-50">{t('metadata.name')}</h1>
      </div>
      <p class="text-sm text-zinc-400">{t('ui.intro')}</p>
    </div>
    <Button variant="ghost" size="sm" disabled={loading || saving || statsBusy} onclick={() => reload(true)}>
      <RefreshCw class="h-3.5 w-3.5 {(loading || statsBusy) ? 'motion-safe:animate-spin' : ''}" aria-hidden="true" />
      {t('ui.refresh')}
    </Button>
  </header>

  <RequestBodyRedactionStats {pluginName} refreshSignal={statsRefreshSignal} onbusy={busy => { statsBusy = busy; }} />

  <section aria-label={t('rules.title')} class="space-y-3" data-testid="request-body-redaction-bindings">
    {#if writeBlocked}
      <SystemAlertBar tone="warn" title={t('ui.writeBlockedTitle')} subtitle={t('ui.writeBlocked')}>
        {#snippet action()}<Button href="/#/config" variant="ghost" size="sm">{t('ui.openSettings')}</Button>{/snippet}
      </SystemAlertBar>
    {/if}

    {#if loadFailed && !routes.length}
      <PanelCard title={t('ui.routes')} stripe="red">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-2.5 text-sm text-red-300" role="alert">
            <AlertCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{t('ui.loadError')}</span>
          </div>
          <Button variant="outline" size="sm" onclick={() => reload()} disabled={loading}>{t('ui.retry')}</Button>
        </div>
      </PanelCard>
    {:else if loading && !routes.length}
      <PanelCard title={t('ui.routes')}>
        <LoadingIndicator label={t('ui.loading')} size="md" height="sm" />
      </PanelCard>
    {:else if !routes.length}
      <PanelCard title={t('ui.noRoutesTitle')} stripe="zinc">
        <div class="flex flex-col items-center justify-center gap-3 py-10 text-center">
          <span class="flex h-12 w-12 items-center justify-center border border-carbon-500 bg-carbon-900 text-zinc-400">
            <RouteIcon class="h-5 w-5" aria-hidden="true" />
          </span>
          <div class="max-w-md space-y-1">
            <p class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">{t('ui.noRoutesTitle')}</p>
            <p class="text-sm text-zinc-400">{t('ui.noRoutes')}</p>
          </div>
          <Button href="/#/routes" class="mt-1">{t('ui.goRoutes')}</Button>
        </div>
      </PanelCard>
    {:else}
      {#if loadFailed}
        <div role="alert" class="flex flex-wrap items-center justify-between gap-2 border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          <span>{t('ui.loadError')}</span>
          <Button variant="ghost" size="sm" onclick={() => reload()} disabled={loading}>{t('ui.retry')}</Button>
        </div>
      {/if}

      <!-- Mobile & Tablet Route Switcher (< lg) -->
      <div class="lg:hidden">
        <PanelCard title={t('ui.switchRoute')} tag={configuredTotalLabel} corners={false} variant="flat">
          <div>
            <label for={pickerId} class="sr-only">{t('ui.switchRoute')}</label>
            <BSelect
              id={pickerId}
              searchable
              ariaLabel={t('ui.switchRoute')}
              placeholder={t('ui.chooseRoute')}
              bind:value={pickerValue}
              searchLabels={{ search: t('ui.search'), empty: t('ui.noMatch') }}
              options={mobileRouteOptions}
              disabled={loading || saving}
              onchange={selectRoute}
            />
          </div>
        </PanelCard>
      </div>

      <!-- Desktop Master-Detail Split Grid -->
      <div class="workspace-grid">
        <!-- Left Rail: Route Inventory (Desktop lg+) -->
        <div class="hidden min-w-0 lg:block">
          <PanelCard title={t('ui.routes')} tag={configuredTotalLabel} corners={false} variant="flat" flush>
            <div class="space-y-2.5 border-b border-carbon-600 bg-carbon-900/50 p-3">
              <div class="relative">
                <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" aria-hidden="true" />
                <Input type="text" class="pl-9" bind:value={searchQuery} placeholder={t('ui.search')} aria-label={t('ui.search')} />
              </div>
              <SegmentedControl size="sm" stretch options={filterOptions} value={filterState} ariaLabel={t('ui.routes')}
                onchange={value => { filterState = value as RouteFilter; }} />
              {#if hiddenRoute}
                <div class="space-y-1">
                  <p role="status" class="text-sm text-zinc-400">{t('ui.hiddenRoute')}</p>
                  <Button variant="ghost" size="sm" onclick={resetFilters}>{t('ui.resetFilter')}</Button>
                </div>
              {/if}
            </div>

            {#if filteredRoutes.length === 0 && !hiddenRoute}
              <div class="space-y-2.5 px-4 py-8 text-center">
                <p class="text-xs text-zinc-400">{t('ui.noMatch')}</p>
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={resetFilters}
                >
                  {t('ui.resetFilter')}
                </Button>
              </div>
            {:else}
              <div class="max-h-[600px] overflow-y-auto" role="group" aria-label={t('ui.routes')}>
                {#each filteredRoutes as item (item.id)}
                  {@const isSelected = item.id === selected}
                  <button
                    id={`${uid}-row-${item.id}`}
                    type="button"
                    aria-pressed={isSelected}
                    disabled={loading || saving}
                    onclick={() => selectRoute(item.id)}
                    class="nx-row w-full cursor-pointer gap-3 text-left disabled:cursor-not-allowed disabled:opacity-60 {isSelected ? 'nx-row-active' : ''}"
                  >
                    <div class="min-w-0 flex-1">
                      <div class="truncate font-mono text-sm font-medium {isSelected ? 'text-nexus-300' : 'text-zinc-100'}" title={item.path}>{item.path}</div>
                      {#if item.binding && redactionRouteBindingStatus(item) !== 'pending'}
                        <div class="mt-0.5 text-xs text-zinc-400">{Array.isArray(item.binding.rules) && item.binding.rules.length
                          ? t('ui.ruleCount', { count: item.binding.rules.length }) : t('ui.invalidRuleCount')}</div>
                      {/if}
                    </div>
                    <StatusBadge variant={routeTone(item)}>{t(`ui.${redactionRouteBindingStatus(item)}`)}</StatusBadge>
                  </button>
                {/each}
              </div>
            {/if}
          </PanelCard>
        </div>

        <!-- Right Workbench: Selected Route Rule Pipeline -->
        <div class="min-w-0">
          {#if route}
            <PanelCard title={t('ui.currentRoute')}>
              <div slot="title-extra" class="flex min-w-0 items-center gap-2">
                <code class="min-w-0 truncate border border-carbon-600 bg-carbon-950 px-2 py-0.5 font-mono text-sm font-medium normal-case tracking-normal text-zinc-100" title={route.path}>{route.path}</code>
                <span class="hidden shrink-0 items-center gap-1.5 sm:inline-flex">
                  <StatusBadge variant={routeTone(route)} dot>{t(`ui.${redactionRouteBindingStatus(route)}`)}</StatusBadge>
                  {#if dirty}<StatusBadge variant="online" dot>{t('ui.unsaved')}</StatusBadge>{/if}
                </span>
              </div>
              <div slot="actions" class="hidden sm:flex">
                <Button href={routeHref} variant="ghost" size="sm">{t('ui.editRoute')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
              </div>

              <div class="flex flex-col gap-3">
                <div class="flex flex-wrap items-center justify-between gap-2 sm:hidden">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <StatusBadge variant={routeTone(route)} dot>{t(`ui.${redactionRouteBindingStatus(route)}`)}</StatusBadge>
                    {#if dirty}<StatusBadge variant="online" dot>{t('ui.unsaved')}</StatusBadge>{/if}
                  </div>
                  <Button href={routeHref} variant="ghost" size="sm">{t('ui.editRoute')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
                </div>
                {#if problem}
                  <div role="alert" class="flex items-start gap-2.5 border-l-2 border-red-500 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                    <AlertCircle class="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
                    <span>{t(`ui.${problem}`)}</span>
                  </div>
                {/if}

                {#if notice}
                  <div role="status" class="flex items-start gap-2.5 border-l-2 border-emerald-500 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-200">
                    <CheckCircle2 class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                    <span>{t(`ui.${notice}`)}</span>
                  </div>
                {/if}

                <div inert={saving || loading}>
                  {#key revision}
                    <RedactionRulesEditor
                      value={draft}
                      {pluginName}
                      {copySources}
                      previewOpen={previewOpen}
                      previewControlsId={previewId}
                      ontogglepreview={() => { previewOpen = !previewOpen; }}
                      oncopyfrom={handleCopyFrom}
                      onchange={rules => { draft = rules; notice = null; }}
                      onvalidate={value => { invalid = value; }}
                    />
                  {/key}
                  {#if previewOpen}
                    {#key selected}
                      <div class="mt-3">
                        <RedactionPreviewPanel id={previewId} {pluginName} rules={draft} disabled={loading || saving} onclose={() => { previewOpen = false; }} />
                      </div>
                    {/key}
                  {/if}
                </div>
              </div>

              <div slot="foot" class="flex flex-wrap items-center justify-between gap-3">
                <div>
                  {#if problem !== 'conflict' && !saving && !loading}
                    {#if invalid && Array.isArray(draft) && draft.length > 0}
                      <span class="font-mono text-label text-red-300">{t('ui.fixHint')}</span>
                    {:else if dirty && route.binding && Array.isArray(draft) && draft.length === 0}
                      <span class="font-mono text-label text-zinc-400">{t('ui.removeHint')}</span>
                    {:else if !dirty && redactionRouteBindingStatus(route) === 'configured'}
                      <span class="text-sm text-zinc-400">{t('ui.savedConfig')}</span>
                    {/if}
                  {/if}
                </div>

                <div class="flex flex-wrap items-center gap-2.5">
                  {#if problem === 'conflict'}
                    <Button variant="outline" disabled={saving || loading} onclick={() => reload()}>
                      <RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />
                      {dirty ? t('ui.reload') : t('ui.reloadClean')}
                    </Button>
                  {:else}
                    {#if dirty}
                      <Button variant="ghost" disabled={saving || loading} onclick={() => openRoute(selected)}>
                        {t('ui.discard')}
                      </Button>
                    {/if}
                    {#if route.binding}
                      <Button variant="destructive" disabled={!canRemove || saving || loading || writeBlocked} onclick={() => commit(true)}>{t('ui.removeBinding')}</Button>
                    {/if}
                    <Button variant="default" disabled={!canCommit || saving || loading || writeBlocked} onclick={() => commit(false)}>
                      <Save class="h-3.5 w-3.5" aria-hidden="true" />
                      {t(saving ? 'ui.saving' : 'ui.save')}
                    </Button>
                  {/if}
                </div>
              </div>
            </PanelCard>
          {:else}
            <PanelCard title={t('rules.title')} stripe="zinc">
              <div class="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
                <RouteIcon class="h-6 w-6 text-zinc-500" aria-hidden="true" />
                <p class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">{t('ui.chooseRoute')}</p>
              </div>
            </PanelCard>
          {/if}
        </div>
      </div>
    {/if}
  </section>
</div>

<style>
  .workspace-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }

  @media (min-width: 1024px) {
    .workspace-grid {
      grid-template-columns: 320px minmax(0, 1fr);
    }
  }
</style>
