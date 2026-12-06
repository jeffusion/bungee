<script lang="ts">
  import { isEqual } from 'lodash-es';
  import { onMount } from 'svelte';
  import { querystring } from 'svelte-spa-router';
  import { _, isLoading } from '$i18n';
  import { ConfigurationValidationError } from '$api/config';
  import { LoadingIndicator, PanelCard, StatusBadge, SystemAlertBar } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import PluginScopeWorkspace from '$components/domain/plugin/PluginScopeWorkspace.svelte';
  import { parseRequestedScopeId, scopeItemKey, type PluginScopeItem } from '$components/domain/plugin/scope-workspace';
  import { confirmAction } from '$stores/confirmation';
  import { editorDirty } from '$stores/navigation-guard';
  import { getPluginText } from '$utils/plugin-i18n';
  import AgyModelsEditor from './AgyModelsEditor.svelte';
  import type { AgyModelBinding } from './model-bindings';
  import { AGY_ROUTER_PLUGIN, AgyRouteConflictError, selectInitialAgyRouteId, type AgyRouteBinding } from './route-binding-model';
  import { agyConfigurationWrite, loadAgyRoutes, saveAgyRouteBinding } from './route-bindings';

  const t = (key: string, values?: Record<string, string | number>) => $isLoading ? '' :
    getPluginText(`settings.${key}`, AGY_ROUTER_PLUGIN, (id, options) => $_(id, { ...options, values }));

  let routes = $state<AgyRouteBinding[]>([]);
  let selected = $state('');
  let draft = $state<AgyModelBinding[]>([]);
  let validationError = $state<string | null>(null);
  let revision = $state(0);
  let loading = $state(true);
  let saving = $state(false);
  let loadFailed = $state(false);
  let conflict = $state(false);
  let saveFailed = $state(false);
  let saveErrorDetail = $state('');
  let notice = $state<'saved' | 'removed' | null>(null);
  let mounted = false;

  const route = $derived(routes.find(item => item.id === selected));
  const dirty = $derived(!!route && !isEqual(draft, route.binding?.models ?? []));
  const isRemoving = $derived(!!route?.binding && draft.length === 0);
  const canCommit = $derived(!loadFailed && !validationError && (isRemoving || (dirty && draft.length > 0)));
  const writeBlocked = $derived($agyConfigurationWrite.corrupt || !!($agyConfigurationWrite.pending && !$agyConfigurationWrite.pending.accepted));
  const busy = $derived(loading || saving);
  const configured = $derived(routes.filter(item => item.binding).length);
  const routeCount = $derived(t('configuredTotal', { configured, total: routes.length }));
  const scopeItems = $derived<PluginScopeItem[]>(routes.map(item => ({
    key: scopeItemKey('route', item.id), id: item.id, kind: 'route', label: item.path,
    configured: !!item.binding, meta: item.binding ? String(item.binding.models.length) : undefined,
    dirty: item.id === selected && dirty,
  })));
  const scopeLabels = $derived({
    switchScope: t('switchRoute'), chooseScope: t('chooseRoute'), search: t('search'), filterAria: t('filterRoutes'),
    hiddenSelection: t('hiddenRoute'), noMatch: t('noMatch'),
  });
  const routeHref = $derived(route ? `/#/routes/edit/${encodeURIComponent(route.path)}?section=plugins` : '');

  function status(item: AgyRouteBinding) { return item.binding ? 'configured' : 'unconfigured'; }

  onMount(() => {
    mounted = true;
    void refresh();
    return () => { mounted = false; editorDirty.set(false); };
  });
  $effect(() => { editorDirty.set(dirty || saving); });

  function openRoute(id: string) {
    selected = id;
    draft = $state.snapshot(routes.find(item => item.id === id)?.binding?.models ?? []);
    validationError = null;
    conflict = false;
    saveFailed = false;
    saveErrorDetail = '';
    notice = null;
    revision++;
  }

  async function refresh() {
    loading = true;
    loadFailed = false;
    try {
      const next = await loadAgyRoutes();
      if (!mounted) return;
      routes = next;
      const requestedId = selected || parseRequestedScopeId($querystring, 'route');
      openRoute(selectInitialAgyRouteId(next, requestedId));
    } catch {
      if (mounted) loadFailed = true;
    } finally {
      if (mounted) loading = false;
    }
  }

  function confirmDiscard() {
    return confirmAction({ title: t('discardTitle'), message: t('discardMessage'), confirmText: t('discard'), cancelText: t('keep') });
  }

  async function selectScope(key: string) {
    const item = scopeItems.find(item => item.key === key);
    if (!item || item.id === selected || busy) return;
    const before = revision;
    if (dirty && !await confirmDiscard()) return;
    if (mounted && !busy && revision === before) openRoute(item.id);
  }

  async function reload() {
    if (busy) return;
    const before = revision;
    if (dirty && !await confirmDiscard()) return;
    if (mounted && !busy && revision === before) await refresh();
  }

  function explainError(error: unknown): string {
    if (error instanceof ConfigurationValidationError && Array.isArray(error.errors)) {
      const messages = error.errors.flatMap(item => typeof item?.message === 'string' ? [item.message] : []);
      if (messages.length) return [...new Set(messages)].join('\n');
    }
    return error instanceof Error ? error.message : '';
  }

  async function commit() {
    const baseline = route;
    if (!baseline || conflict || busy || writeBlocked || !canCommit) return;
    const removing = isRemoving;
    if (removing && !await confirmAction({
      title: t('removeTitle'), message: t('removeMessage', { path: baseline.path }),
      confirmText: t('removeConfirm'), cancelText: t('cancel'),
    })) return;
    if (!mounted || route !== baseline || busy || writeBlocked || !canCommit || removing !== isRemoving) return;

    saving = true;
    saveFailed = false;
    saveErrorDetail = '';
    notice = null;
    try {
      const result = await saveAgyRouteBinding($state.snapshot(baseline), removing ? null : $state.snapshot(draft));
      if (!mounted) return;
      routes = routes.map(item => item.id === result.id ? result : item);
      openRoute(result.id);
      notice = removing ? 'removed' : 'saved';
    } catch (error) {
      if (!mounted) return;
      conflict = error instanceof AgyRouteConflictError;
      saveFailed = !conflict;
      saveErrorDetail = saveFailed ? explainError(error) : '';
    } finally {
      if (mounted) saving = false;
    }
  }
</script>

<div class="space-y-4" data-testid="agy-router-settings-page">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <p class="text-sm text-zinc-400">{t('intro')}</p>
    <Button variant="ghost" size="sm" disabled={busy} onclick={reload}>{t('refresh')}</Button>
  </div>

  {#if writeBlocked}
    <SystemAlertBar tone="warn" title={t('writeBlockedTitle')} class="flex-wrap gap-3">
      <p class="text-sm text-zinc-400">{t('writeBlocked')}</p>
      <a slot="action" href="/#/config" class="nx-btn-ghost nx-btn-sm">{t('openConfiguration')}</a>
    </SystemAlertBar>
  {/if}

  {#if loadFailed}
    <PanelCard title={t('routes')} stripe="red">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p role="alert" class="text-sm text-red-300">{t('loadError')}</p>
        <Button variant="outline" size="sm" disabled={busy} onclick={reload}>{t('retry')}</Button>
      </div>
    </PanelCard>
  {/if}

  {#if loading && !routes.length}
    <PanelCard title={t('routes')}><LoadingIndicator label={t('loading')} height="sm" /></PanelCard>
  {:else if !loadFailed && !routes.length}
    <PanelCard title={t('routes')} stripe="zinc">
      <div class="space-y-3 py-8 text-center">
        <p class="text-sm text-zinc-400">{t('noRoutes')}</p>
        <a href="/#/routes" class="nx-btn-primary">{t('goRoutes')}</a>
      </div>
    </PanelCard>
  {:else if routes.length && route}
    <PluginScopeWorkspace items={scopeItems} selectedKey={scopeItemKey('route', selected)} onselect={selectScope}
      title={t('routes')} tag={routeCount} labels={scopeLabels} disabled={busy}>
      <PanelCard title={t('currentRoute')}>
        <code slot="title-extra" class="min-w-0 truncate border border-carbon-600 bg-carbon-950 px-2 py-0.5 font-mono text-xs font-medium normal-case tracking-normal text-zinc-100" title={route.path}>{route.path}</code>
        <div slot="actions" class="hidden items-center gap-1.5 lg:flex">
          {#if dirty}<StatusBadge variant="online">{t('unsaved')}</StatusBadge>{/if}
          <StatusBadge variant={route.binding ? 'active' : 'muted'}>{t(status(route))}</StatusBadge>
          <a href={routeHref} class="nx-btn-ghost nx-btn-sm">{t('editRoute')}</a>
        </div>

        <div class="space-y-3">
          <div class="flex flex-wrap items-center gap-2 lg:hidden">
            {#if dirty}<StatusBadge variant="online">{t('unsaved')}</StatusBadge>{/if}
            <StatusBadge variant={route.binding ? 'active' : 'muted'}>{t(status(route))}</StatusBadge>
            <a href={routeHref} class="nx-btn-ghost nx-btn-sm">{t('editRoute')}</a>
          </div>
          {#if !route.cloudCodeOrigin && !route.usesServiceReference}
            <SystemAlertBar tone="info" title={t('originTitle')} class="flex-wrap gap-3">
              <p class="text-sm text-zinc-400">{t('originHint')}</p>
              <a slot="action" href={routeHref} class="nx-btn-ghost nx-btn-sm">{t('editRoute')}</a>
            </SystemAlertBar>
          {/if}
          {#if conflict || saveFailed}
            <div role="alert" class="space-y-1 border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              <p>{t(conflict ? 'conflict' : 'saveError')}</p>
              {#if saveErrorDetail}<p class="whitespace-pre-wrap break-words">{saveErrorDetail}</p>{/if}
            </div>
          {/if}
          {#if notice}<p role="status" class="border-l-2 border-emerald-500 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">{t(notice)}</p>{/if}
          <div inert={busy}>
            {#key revision}
              <AgyModelsEditor value={draft} excludeRouteId={route.id}
                onchange={models => { draft = models; notice = null; }} onvalidate={error => { validationError = error; }} />
            {/key}
          </div>
        </div>

        <div slot="foot" class="flex flex-wrap items-center justify-between gap-3">
          <div>
            {#if !conflict && !busy}
              {#if validationError && draft.length}
                <p class="text-sm text-red-300">{validationError}</p>
              {:else if isRemoving}
                <p class="text-sm text-zinc-400">{t('removeHint')}</p>
              {:else if !dirty && route.binding}
                <p class="text-sm text-zinc-400">{t('savedConfig')}</p>
              {/if}
            {/if}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            {#if conflict}
              <Button variant="outline" disabled={busy} onclick={reload}>{t('reload')}</Button>
            {:else}
              {#if dirty}<Button variant="ghost" disabled={busy} onclick={() => openRoute(selected)}>{t('discard')}</Button>{/if}
              <Button variant={isRemoving ? 'destructive' : 'default'} disabled={!canCommit || busy || writeBlocked}
                aria-busy={saving} onclick={commit}>{t(saving ? 'saving' : isRemoving ? 'clearAndRemove' : 'save')}</Button>
            {/if}
          </div>
        </div>
      </PanelCard>
    </PluginScopeWorkspace>
  {/if}
</div>
