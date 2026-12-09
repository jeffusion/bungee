<script lang="ts">
  import { onMount } from 'svelte';
  import { querystring } from 'svelte-spa-router';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Save from 'lucide-svelte/icons/save';
  import { _, isLoading } from 'svelte-i18n';
  import { LoadingIndicator, PanelCard, StatusBadge, SystemAlertBar } from '$components/industrial';
  import PluginScopeWorkspace from '$components/domain/plugin/PluginScopeWorkspace.svelte';
  import { parseRequestedScopeId, type PluginScopeItem } from '$components/domain/plugin/scope-workspace';
  import { Button } from '$components/ui/button';
  import { confirmAction } from '$stores/confirmation';
  import { editorDirty } from '$stores/navigation-guard';
  import { getPluginText } from '$utils/plugin-i18n';
  import { compileRedactionRules } from '../rules';
  import RedactionPreviewPanel from './RedactionPreviewPanel.svelte';
  import RedactionRulesEditor from './RedactionRulesEditor.svelte';
  import RequestBodyRedactionStats from './RequestBodyRedactionStats.svelte';
  import {
    loadRedactionTargets, redactionConfigurationWrite, redactionTargetBindingStatus, redactionTargetKey,
    redactionTargetRulesDraft, RedactionTargetConflictError, saveRedactionTargetBinding,
    type RedactionTargetBinding,
  } from './bindings';

  let { pluginName = 'request-body-redaction' }: { pluginName?: string } = $props();
  const uid = $props.id();
  const previewId = `${uid}-preview`;

  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));

  let targets = $state<RedactionTargetBinding[]>([]);
  let selected = $state('');
  let draft = $state<unknown>([]);
  let previewOpen = $state(false);
  let statsRefreshSignal = $state(0);
  let statsBusy = $state(true);
  let invalid = $state(false);
  let revision = $state(0);
  let loading = $state(true);
  let saving = $state<'rules' | 'removal' | null>(null);
  let loadFailed = $state(false);
  let problem = $state<'conflict' | 'saveError' | null>(null);
  let notice = $state<'saved' | 'cleared' | 'removed' | null>(null);

  const target = $derived(targets.find(item => item.key === selected));
  const status = $derived(target ? redactionTargetBindingStatus(target) : 'unconfigured');
  const draftRules = $derived(Array.isArray(draft) ? draft.length : 0);
  const dirty = $derived(!!target && JSON.stringify(draft) !== JSON.stringify(redactionTargetRulesDraft(target)));
  const clearsRules = $derived(!!target?.binding && dirty && Array.isArray(draft) && draft.length === 0);
  const canCommit = $derived(!loadFailed && !invalid
    && (clearsRules || ((dirty || status === 'disabled') && Array.isArray(draft) && draftRules > 0)));
  const canRemove = $derived(!loadFailed && !!target?.binding);
  const writeBlocked = $derived($redactionConfigurationWrite.corrupt
    || !!($redactionConfigurationWrite.pending && !$redactionConfigurationWrite.pending.accepted));
  const busy = $derived(loading || saving !== null);

  function isConfigured(item: RedactionTargetBinding): boolean {
    const itemStatus = redactionTargetBindingStatus(item);
    return itemStatus === 'configured' || itemStatus === 'disabled';
  }

  const configured = $derived(targets.filter(isConfigured).length);
  const scopeItems = $derived<PluginScopeItem[]>(targets.map(item => {
    const itemStatus = redactionTargetBindingStatus(item);
    const rules = item.binding?.rules;
    return {
      key: item.key, id: item.id, kind: item.scope, label: item.label,
      configured: isConfigured(item),
      meta: Array.isArray(rules) && rules.length > 0 ? String(rules.length) : undefined,
      statusTone: itemStatus === 'configured' ? 'ok' : itemStatus === 'unconfigured' ? 'idle' : 'warn',
      statusText: t(`ui.${itemStatus}`),
      dirty: item.key === selected && dirty,
    };
  }));
  const copySources = $derived(targets.flatMap(item => item.key !== selected && Array.isArray(item.binding?.rules)
    && compileRedactionRules(item.binding.rules)
    ? [{ key: item.key, scope: item.scope, label: item.label, ruleCount: item.binding.rules.length }]
    : []));
  const sourceHref = $derived(target
    ? target.scope === 'route'
      ? `/#/routes/edit/${encodeURIComponent(target.label)}?section=plugins`
      : `/#/services/edit/${encodeURIComponent(target.label)}?section=plugins`
    : '');
  const sourceLabel = $derived(t(target?.scope === 'service' ? 'ui.editService' : 'ui.editRoute'));
  const statusTone = $derived(status === 'configured' ? 'active' : status === 'pending' ? 'standby' : 'muted');

  let mounted = false;

  onMount(() => {
    mounted = true;
    void refresh();
    return () => {
      mounted = false;
      editorDirty.set(false);
    };
  });

  $effect(() => { editorDirty.set(dirty || saving !== null); });

  function openTarget(key: string) {
    selected = key;
    draft = $state.snapshot(redactionTargetRulesDraft(targets.find(item => item.key === key)));
    previewOpen = false;
    invalid = false;
    problem = null;
    notice = null;
    revision++;
  }

  function requestedTargetKey(): string {
    const service = parseRequestedScopeId($querystring, 'service');
    if (service !== undefined) return redactionTargetKey('service', service);
    const route = parseRequestedScopeId($querystring, 'route');
    return route === undefined ? '' : redactionTargetKey('route', route);
  }

  async function refresh() {
    loading = true;
    loadFailed = false;
    try {
      const result = await loadRedactionTargets();
      if (!mounted) return;
      targets = result;
      const requested = selected || requestedTargetKey();
      const fallback = (requested && result.some(item => item.key === requested) ? requested : '')
        || result.find(item => item.binding)?.key || result[0]?.key || '';
      openTarget(fallback);
    } catch {
      if (mounted) loadFailed = true;
    } finally {
      if (mounted) loading = false;
    }
  }

  function confirmDiscard() {
    return confirmAction({
      title: t('ui.discardTitle'), message: t('ui.discardMessage'),
      confirmText: t('ui.discard'), cancelText: t('ui.keep'),
    });
  }

  async function selectTarget(key: string) {
    if (key === selected || busy) return;
    const before = revision;
    if (dirty && !await confirmDiscard()) return;
    if (mounted && !busy && revision === before) openTarget(key);
  }

  async function reload(all = false) {
    if (busy) return;
    const before = revision;
    if (dirty && !await confirmDiscard()) return;
    if (!mounted || busy || revision !== before) return;
    if (all) statsRefreshSignal++;
    await refresh();
  }

  async function copyFrom(sourceKey: string) {
    if (busy || !target || !copySources.some(source => source.key === sourceKey)) return;
    const source = targets.find(item => item.key === sourceKey);
    if (!source || !Array.isArray(source.binding?.rules)) return;
    const targetKey = selected;
    const targetRevision = revision;
    if (Array.isArray(draft) ? draft.length > 0 : draft !== undefined) {
      if (!await confirmAction({
        title: t('ui.copyTitle'), message: t('ui.copyMessage', { path: source.label }),
        confirmText: t('ui.copyConfirm'), cancelText: t('ui.cancel'),
      })) return;
    }
    if (!mounted || busy || selected !== targetKey || revision !== targetRevision) return;
    draft = structuredClone($state.snapshot(source.binding.rules));
    notice = null;
    revision++;
  }

  async function commit(removing: boolean) {
    const baseline = target;
    if (!baseline || problem === 'conflict' || busy || writeBlocked || !(removing ? canRemove : canCommit)) return;
    if (removing && !await confirmAction({
      title: t('ui.removeTitle'),
      message: t('ui.removeMessage', { path: baseline.label }),
      confirmText: t('ui.removeConfirm'),
      cancelText: t('ui.cancel'),
    })) return;
    if (!mounted || target !== baseline || problem === 'conflict' || busy || writeBlocked || !(removing ? canRemove : canCommit)) return;

    saving = removing ? 'removal' : 'rules';
    problem = null;
    notice = null;
    const clearing = !removing && clearsRules;
    try {
      const result = await saveRedactionTargetBinding($state.snapshot(baseline),
        removing ? null : $state.snapshot(draft) as unknown[]);
      if (!mounted || selected !== baseline.key) return;
      targets = targets.map(item => item.key === result.key ? result : item);
      openTarget(result.key);
      notice = removing ? 'removed' : clearing ? 'cleared' : 'saved';
    } catch (error) {
      if (mounted && selected === baseline.key) {
        problem = error instanceof RedactionTargetConflictError ? 'conflict' : 'saveError';
      }
    } finally {
      if (mounted) saving = null;
    }
  }
</script>

<div class="space-y-4" data-testid="request-body-redaction-settings">
  <RequestBodyRedactionStats {pluginName} refreshSignal={statsRefreshSignal} onbusy={value => { statsBusy = value; }}>
    {#snippet actions()}
      <Button variant="ghost" size="sm" disabled={busy || statsBusy} onclick={() => reload(true)}>
        <RefreshCw class="h-3.5 w-3.5 {loading || statsBusy ? 'motion-safe:animate-spin' : ''}" aria-hidden="true" />
        {t('ui.refresh')}
      </Button>
    {/snippet}
  </RequestBodyRedactionStats>

  {#if writeBlocked}
    <SystemAlertBar tone="warn" title={t('ui.writeBlockedTitle')} subtitle={t('ui.writeBlocked')}>
      <span slot="action"><Button href="/#/config" variant="ghost" size="sm">{t('ui.openSettings')}</Button></span>
    </SystemAlertBar>
  {/if}

  {#if loadFailed && !targets.length}
    <PanelCard title={t('ui.targets')} stripe="red">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p role="alert" class="text-sm text-red-300">{t('ui.loadError')}</p>
        <Button variant="outline" size="sm" disabled={busy} onclick={() => reload()}>{t('ui.retry')}</Button>
      </div>
    </PanelCard>
  {:else if loading && !targets.length}
    <PanelCard title={t('ui.targets')}><LoadingIndicator label={t('ui.loading')} height="sm" /></PanelCard>
  {:else if !targets.length}
    <PanelCard title={t('ui.noTargetsTitle')} stripe="zinc">
      <div class="space-y-3 py-8 text-center">
        <p class="text-sm text-zinc-400">{t('ui.noTargets')}</p>
        <div class="flex flex-wrap items-center justify-center gap-2">
          <Button href="/#/routes">{t('ui.goRoutes')}</Button>
          <Button href="/#/services" variant="ghost">{t('ui.goServices')}</Button>
        </div>
      </div>
    </PanelCard>
  {:else}
    {#if loadFailed}
      <div role="alert" class="flex flex-wrap items-center justify-between gap-2 border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-300">
        <span>{t('ui.loadError')}</span>
        <Button variant="ghost" size="sm" disabled={busy} onclick={() => reload()}>{t('ui.retry')}</Button>
      </div>
    {/if}

    <PluginScopeWorkspace items={scopeItems} selectedKey={selected} onselect={selectTarget}
      title={t('ui.targets')} tag={t('ui.configuredTotal', { configured, total: targets.length })}
      showFilters="always" disabled={busy} labels={{
        switchScope: t('ui.switchTarget'), chooseScope: t('ui.chooseTarget'), search: t('ui.search'),
        filterAria: t('ui.filterTargets'), hiddenSelection: t('ui.hiddenTarget'), noMatch: t('ui.noMatch'),
      }}>
      {#if target}
        <PanelCard title={t(target.scope === 'route' ? 'ui.currentRoute' : 'ui.currentService')}>
          <div slot="title-extra" class="flex min-w-0 items-center gap-2">
            <code class="min-w-0 truncate border border-carbon-600 bg-carbon-950 px-2 py-0.5 font-mono text-sm font-medium normal-case tracking-normal text-zinc-100" title={target.label}>{target.label}</code>
            <span class="hidden shrink-0 items-center gap-1.5 sm:inline-flex">
              <StatusBadge variant={statusTone} dot>{t(`ui.${status}`)}</StatusBadge>
              {#if dirty}<StatusBadge variant="online" dot>{t('ui.unsaved')}</StatusBadge>{/if}
            </span>
          </div>
          <div slot="actions" class="hidden sm:flex">
            <Button href={sourceHref} variant="ghost" size="sm">{sourceLabel}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
          </div>

          <div class="flex flex-col gap-3">
            <div class="flex flex-wrap items-center justify-between gap-2 sm:hidden">
              <div class="flex flex-wrap items-center gap-1.5">
                <StatusBadge variant={statusTone} dot>{t(`ui.${status}`)}</StatusBadge>
                {#if dirty}<StatusBadge variant="online" dot>{t('ui.unsaved')}</StatusBadge>{/if}
              </div>
              <Button href={sourceHref} variant="ghost" size="sm">{sourceLabel}<ArrowUpRight class="h-3.5 w-3.5" aria-hidden="true" /></Button>
            </div>
            {#if problem}
              <div role="alert" class="border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-200">{t(`ui.${problem}`)}</div>
            {/if}
            {#if notice}
              <div role="status" class="flex items-start gap-2.5 border-l-2 border-emerald-500 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-200">
                <CheckCircle2 class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <span>{t(`ui.${notice}`)}</span>
              </div>
            {/if}

            <div inert={busy}>
              {#key revision}
                <RedactionRulesEditor
                  value={draft}
                  {pluginName}
                  {copySources}
                  previewOpen={previewOpen}
                  previewControlsId={previewId}
                  ontogglepreview={() => { previewOpen = !previewOpen; }}
                  oncopyfrom={copyFrom}
                  onchange={rules => { draft = rules; notice = null; }}
                  onvalidate={value => { invalid = value; }}
                />
              {/key}
              {#if previewOpen}
                {#key selected}
                  <div class="mt-3">
                    <RedactionPreviewPanel id={previewId} {pluginName} rules={draft} disabled={busy} onclose={() => { previewOpen = false; }} />
                  </div>
                {/key}
              {/if}
            </div>
          </div>

          <div slot="foot" class="flex flex-wrap items-center justify-between gap-3">
            <div>
              {#if problem !== 'conflict' && !busy}
                {#if invalid && Array.isArray(draft) && draft.length > 0}
                  <p class="text-sm text-red-300">{t('ui.fixHint')}</p>
                {:else if clearsRules}
                  <p class="text-sm text-zinc-400">{t('ui.clearHint')}</p>
                {:else if !dirty && status === 'configured'}
                  <p class="text-sm text-zinc-400">{t('ui.savedConfig')}</p>
                {:else if !dirty && status === 'disabled'}
                  <p class="text-sm text-amber-300">{t('ui.disabledHint')}</p>
                {/if}
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              {#if problem === 'conflict'}
                <Button variant="outline" disabled={busy} onclick={() => reload()}>
                  <RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{dirty ? t('ui.reload') : t('ui.reloadClean')}
                </Button>
              {:else}
                {#if dirty}<Button variant="ghost" disabled={busy} onclick={() => openTarget(selected)}>{t('ui.discard')}</Button>{/if}
                {#if target.binding}
                  <Button variant="destructive" disabled={!canRemove || busy || writeBlocked} onclick={() => commit(true)}>{t('ui.removeBinding')}</Button>
                {/if}
                <Button variant="default" disabled={!canCommit || loading || saving === 'removal' || writeBlocked}
                  pending={saving === 'rules'} pendingLabel={t('ui.saving')} onclick={() => commit(false)}>
                  {#snippet icon()}<Save class="h-3.5 w-3.5" aria-hidden="true" />{/snippet}
                  {t(!dirty && status === 'disabled' ? 'ui.enableAndSave' : 'ui.save')}
                </Button>
              {/if}
            </div>
          </div>
        </PanelCard>
      {:else}
        <PanelCard title={t('rules.title')} stripe="zinc">
          <p class="py-10 text-center text-sm text-zinc-400">{t('ui.chooseTarget')}</p>
        </PanelCard>
      {/if}
    </PluginScopeWorkspace>
  {/if}
</div>
