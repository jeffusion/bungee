<script lang="ts">
  import DispatchAuthConfirmDialog from '$components/domain/plugin/DispatchAuthConfirmDialog.svelte';
  import { getRouteDispatchAuthorization, type DispatchAuthorization } from '$api/dispatch-authorization';
  let dispatchReview = $state.raw<{review: DispatchAuthorization; signature: string} | null>(null);
  import { isEqual } from 'lodash-es';
  import { onMount } from 'svelte';
  import { querystring } from 'svelte-spa-router';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import { _, isLoading } from '$i18n';
  import { ConfigurationValidationError } from '$api/config';
  import { LoadingIndicator, PanelCard, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import PluginScopeWorkspace from '$components/domain/plugin/PluginScopeWorkspace.svelte';
  import { parseRequestedScopeId, scopeItemKey, type PluginScopeItem } from '$components/domain/plugin/scope-workspace';
  import { confirmAction } from '$stores/confirmation';
  import { editorDirty } from '$stores/navigation-guard';
  import { getPluginText } from '$utils/plugin-i18n';
  import AgyModelsEditor from './AgyModelsEditor.svelte';
  import type { AgyModelBinding } from './model-bindings';
  import { AGY_ROUTER_PLUGIN, AgyRouteConflictError, agyRouteBindingStatus, selectInitialAgyRouteId, type AgyRouteBinding } from './route-binding-model';
  import { loadAgyRoutes, saveAgyRouteBinding } from './route-bindings';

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
  const status = $derived(route ? agyRouteBindingStatus(route) : 'unconfigured');
  const statusTone = $derived(status === 'configured' ? 'active' : status === 'pending' ? 'standby' : 'muted');
  const dirty = $derived(!!route && !isEqual(draft, route.binding?.models ?? []));
  const canCommit = $derived(!loadFailed && !validationError && (dirty || status === 'disabled') && draft.length > 0);
  const canRemove = $derived(!loadFailed && !!route?.binding);
  const busy = $derived(loading || saving);
  const configured = $derived(routes.filter(isConfigured).length);
  const routeCount = $derived(t('configuredTotal', { configured, total: routes.length }));
  const scopeItems = $derived<PluginScopeItem[]>(routes.map(item => {
    const itemStatus = agyRouteBindingStatus(item);
    return {
      key: scopeItemKey('route', item.id), id: item.id, kind: 'route', label: item.path,
      configured: isConfigured(item), meta: item.binding ? String(item.binding.models.length) : undefined,
      statusTone: itemStatus === 'configured' ? 'ok' : itemStatus === 'unconfigured' ? 'idle' : 'warn',
      statusText: t(itemStatus),
      dirty: item.id === selected && dirty,
    };
  }));
  const scopeLabels = $derived({
    switchScope: t('switchRoute'), chooseScope: t('chooseRoute'), search: t('search'), filterAria: t('filterRoutes'),
    hiddenSelection: t('hiddenRoute'), noMatch: t('noMatch'),
  });
  const routeHref = $derived(route ? `/#/routes/edit/${encodeURIComponent(route.path)}?section=plugins` : '');

  function isConfigured(item: AgyRouteBinding) {
    const status = agyRouteBindingStatus(item);
    return status === 'configured' || status === 'disabled';
  }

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

  async function commit(removing: boolean, reviewedSignature?: string) {
    if (reviewedSignature !== undefined && reviewedSignature !== JSON.stringify(draft)) return null;
    const baseline = route;
    if (!baseline || conflict || busy || !(removing ? canRemove : canCommit)) return;
    if (removing && !await confirmAction({
      title: t('removeTitle'), message: t('removeMessage', { path: baseline.path }),
      confirmText: t('removeConfirm'), cancelText: t('cancel'),
    })) return;
    if (!mounted || route !== baseline || conflict || busy || !(removing ? canRemove : canCommit)) return;

    saving = true;
    saveFailed = false;
    saveErrorDetail = '';
    notice = null;
    try {
      const models = removing ? null : $state.snapshot(draft);
      const signature = JSON.stringify(draft);
      if (models && reviewedSignature === undefined) {
        const ids = [...new Set(models.flatMap(model => model.target?.type === 'route' && model.target.id !== baseline.id ? [model.target.id] : []))];
        if (ids.length) {
          const review = await getRouteDispatchAuthorization(baseline.id, ids);
          if (!mounted || route !== baseline || signature !== JSON.stringify(draft)) return null;
          if (review.targets.some(item => item.protected && !item.authorized)) {
            dispatchReview = {review, signature};
            return null;
          }
        }
      }
      const {route: result, revision: committedRevision, mutationId} = await saveAgyRouteBinding($state.snapshot(baseline), models);
      if (!mounted) return;
      routes = routes.map(item => item.id === result.id ? result : item);
      openRoute(result.id);
      notice = removing ? 'removed' : 'saved';
      return {id: result.id, revision: committedRevision, mutationId};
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
        <Button href="/#/routes">{t('goRoutes')}</Button>
      </div>
    </PanelCard>
  {:else if routes.length && route}
    <PluginScopeWorkspace items={scopeItems} selectedKey={scopeItemKey('route', selected)} onselect={selectScope}
      title={t('routes')} tag={routeCount} labels={scopeLabels} disabled={busy}>
      <PanelCard title={t('currentRoute')}>
        <div slot="title-extra" class="flex min-w-0 items-center gap-2">
          <code class="min-w-0 truncate border border-carbon-600 bg-carbon-950 px-2 py-0.5 font-mono text-sm font-medium normal-case tracking-normal text-zinc-100" title={route.path}>{route.path}</code>
          <span class="hidden shrink-0 items-center gap-1.5 sm:inline-flex">
            <StatusBadge variant={statusTone} dot>{t(status)}</StatusBadge>
            {#if dirty}<StatusBadge variant="online" dot>{t('unsaved')}</StatusBadge>{/if}
          </span>
        </div>
        <div slot="actions" class="hidden sm:flex">
          <Button href={routeHref} variant="ghost" size="sm">{t('editRoute')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
        </div>

        <div class="flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-2 sm:hidden">
            <div class="flex flex-wrap items-center gap-1.5">
              <StatusBadge variant={statusTone} dot>{t(status)}</StatusBadge>
              {#if dirty}<StatusBadge variant="online" dot>{t('unsaved')}</StatusBadge>{/if}
            </div>
            <Button href={routeHref} variant="ghost" size="sm">{t('editRoute')}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
          </div>
          {#if !route.cloudCodeOrigin && !route.usesServiceReference}
            <div role="note" class="space-y-1 border-l-2 border-nexus-500 bg-nexus-500/5 px-3 py-2 text-sm">
              <p class="font-medium text-zinc-200">{t('originTitle')}</p>
              <p class="text-zinc-400">{t('originHint')}</p>
            </div>
          {/if}
          {#if conflict || saveFailed}
            <div role="alert" class="space-y-1 border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              <p>{t(conflict ? 'conflict' : 'saveError')}</p>
              {#if saveErrorDetail}<p class="whitespace-pre-wrap break-words">{saveErrorDetail}</p>{/if}
            </div>
          {/if}
          {#if notice}<p role="status" class="border-l-2 border-emerald-500 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">{t(notice)}</p>{/if}
          <div inert={busy}>
            <AgyModelsEditor value={draft} resetKey={revision} excludeRouteId={route.id}
              onchange={models => { draft = models; notice = null; }} onvalidate={error => { validationError = error; }} />
          </div>
        </div>

        <div slot="foot" class="flex flex-wrap items-center justify-between gap-3">
          <div>
            {#if !conflict && !busy}
              {#if validationError && draft.length}
                <p class="text-sm text-red-300">{validationError}</p>
              {:else if dirty && !draft.length && route.binding}
                <p class="text-sm text-zinc-400">{t('removeHint')}</p>
              {:else if !dirty && status === 'configured'}
                <p class="text-sm text-zinc-400">{t('savedConfig')}</p>
              {:else if !dirty && status === 'disabled'}
                <p class="text-sm text-amber-300">{t('disabledHint')}</p>
              {/if}
            {/if}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            {#if conflict}
              <Button variant="outline" disabled={busy} onclick={reload}>{t('reload')}</Button>
            {:else}
              {#if dirty}<Button variant="ghost" disabled={busy} onclick={() => openRoute(selected)}>{t('discard')}</Button>{/if}
              {#if route.binding}
                <Button variant="destructive" disabled={!canRemove || busy} onclick={() => commit(true)}>{t('removeBinding')}</Button>
              {/if}
              <Button variant="default" disabled={!canCommit || busy}
                aria-busy={saving} onclick={() => commit(false)}>
                {#if saving}<LoadingIndicator label="" size="xs" tone="dark" centered={false} />{/if}{t(saving ? 'saving' : (!dirty && status === 'disabled' ? 'enableAndSave' : 'save'))}</Button>
            {/if}
          </div>
        </div>
      </PanelCard>
    </PluginScopeWorkspace>
  {/if}
</div>

{#if dispatchReview && route}
  <DispatchAuthConfirmDialog review={dispatchReview.review} entryPath={route.path}
    save={async () => (await commit(false, dispatchReview?.signature)) ?? null}
    close={() => { dispatchReview = null; }} />
{/if}
