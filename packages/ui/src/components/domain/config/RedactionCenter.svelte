<script lang="ts">
  import { onMount } from 'svelte';
  import { v4 as uuid } from 'uuid';
  import { ArrowLeft, ArrowUpRight, Copy, FlaskConical, Globe, Pencil, Plus, RefreshCw, Route, Save, ScrollText, Server, Trash2 } from 'lucide-svelte';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { MAX_REDACTION_CATALOG_RULES, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULE_NAME_LENGTH, resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import { ConfigurationStaleError, getConfigSnapshot, type ConfigurationSnapshot } from '$api/config';
  import { saveLogicalConfiguration } from '$api/configuration-save';
  import { PluginsAPI } from '$api/plugins';
  import { settingsDirty } from '$stores/navigation-guard';
  import { configurationWrite } from '$stores/configuration-write';
  import { toast } from '$stores/toast';
  import { IndustrialDialog, LoadingIndicator, PanelCard, SegmentedControl, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { Textarea } from '$components/ui/textarea';
  import { getNativeWidget, getWidgetSource } from '$components/native-widgets';
  import { collectRedactionReferences, removeRedactionRule, type RedactionReference } from './redaction-impact';
  import RedactionRuleDialog from './RedactionRuleDialog.svelte';
  import RedactionComparison from './RedactionComparison.svelte';

  const t = (key: string, values?: Record<string, string | number>) => $isLoading ? '' : $_(`redaction.${key}`, { values });
  const plugin = 'request-body-redaction';
  const rowActions = [
    { action: 'test', icon: FlaskConical, label: 'test' },
    { action: 'edit', icon: Pencil, label: 'edit' },
    { action: 'copy', icon: Copy, label: 'duplicate' },
    { action: 'delete', icon: Trash2, label: 'delete' },
  ] as const;
  const Stats = getWidgetSource('RequestBodyRedactionStats') === plugin ? getNativeWidget('RequestBodyRedactionStats') : null;
  type ReferenceScope = 'log' | 'route' | 'service' | 'global';
  const scopeIcons = { log: ScrollText, route: Route, service: Server, global: Globe } as const;
  const scopeOrder: readonly ReferenceScope[] = ['log', 'route', 'service', 'global'];
  const MAX_INLINE_REFS = 2;
  const REF_SEARCH_THRESHOLD = 6;

  function describeReference(ref: RedactionReference): {
    scope: ReferenceScope;
    targetLabel: string;
    isMono: boolean;
  } {
    const scope: ReferenceScope = ref.kind === 'log'
      ? 'log'
      : ref.href?.startsWith('/#/routes/')
        ? 'route'
        : ref.href?.startsWith('/#/services/')
          ? 'service'
          : 'global';
    const sep = ref.label.indexOf(' · ');
    if ((scope === 'route' || scope === 'service') && sep > 0) {
      return { scope, targetLabel: ref.label.slice(sep + 3), isMono: true };
    }
    return { scope, targetLabel: ref.label, isMono: false };
  }

  function scopeTitle(scope: ReferenceScope): string {
    if (scope === 'log') return t('logs');
    if (scope === 'route') return t('routes');
    if (scope === 'service') return t('services');
    return t('global');
  }

  function groupReferences(locations: readonly RedactionReference[]): { scope: ReferenceScope; items: RedactionReference[] }[] {
    const buckets = new Map<ReferenceScope, RedactionReference[]>();
    for (const ref of locations) {
      const { scope } = describeReference(ref);
      const list = buckets.get(scope) ?? [];
      list.push(ref);
      buckets.set(scope, list);
    }
    return scopeOrder
      .filter(scope => (buckets.get(scope)?.length ?? 0) > 0)
      .map(scope => ({ scope, items: buckets.get(scope)! }));
  }
  let snapshot = $state.raw<ConfigurationSnapshot>();
  let providers = $state.raw(new Set<string>());
  let loading = $state(true);
  let saving = $state(false);
  let error = $state('');
  let selected = $state.raw<RedactionRule>();
  let editing = $state.raw<RedactionRule>();
  let testing = $state(false);
  let deleting = $state(false);
  let candidate = $state.raw<RedactionCatalog>();
  let sample = $state('');
  let statsRefreshKey = $state(0);
  let search = $state('');
  let usageFilter = $state<'all' | 'used' | 'unused'>('all');
  let inspecting = $state.raw<RedactionRule>();
  let refSearch = $state('');
  const logical = $derived(snapshot?.config.logical_configuration);
  const catalog = $derived<RedactionCatalog>(logical?.logging?.redaction ?? { rules: [], logRuleIds: [] });
  const usage = $derived(logical ? collectRedactionReferences(logical, {
    logs: t('logs'), global: t('global'), routes: t('routes'), services: t('services'), endpoint: t('endpoint'),
  }, providers) : new Map<string, RedactionReference[]>());
  const usedCount = $derived(catalog.rules.filter(rule => (usage.get(rule.id)?.length ?? 0) > 0).length);
  const unusedCount = $derived(catalog.rules.length - usedCount);
  const filteredRules = $derived.by(() => {
    const query = search.trim().toLowerCase();
    return catalog.rules.filter(rule => {
      const refs = usage.get(rule.id)?.length ?? 0;
      if (usageFilter === 'used' && refs === 0) return false;
      if (usageFilter === 'unused' && refs > 0) return false;
      if (!query) return true;
      return `${rule.name} ${rule.pattern}`.toLowerCase().includes(query);
    });
  });
  const filterOptions = $derived([
    { value: 'all', label: `${t('filterAll')} (${catalog.rules.length})` },
    { value: 'used', label: `${t('filterUsed')} (${usedCount})` },
    { value: 'unused', label: `${t('filterUnused')} (${unusedCount})` },
  ]);
  const refs = $derived(selected ? usage.get(selected.id) ?? [] : []);
  const inspectingRefs = $derived(inspecting ? usage.get(inspecting.id) ?? [] : []);
  const filteredInspectingRefs = $derived.by(() => {
    const query = refSearch.trim().toLowerCase();
    if (!query) return inspectingRefs;
    return inspectingRefs.filter(ref => ref.label.toLowerCase().includes(query));
  });
  const inspectingGroups = $derived(groupReferences(filteredInspectingRefs));
  const proposed = $derived(candidate?.rules.find(r => r.id === selected?.id));
  const invalid = $derived(candidate && refs.some(ref => !resolveRedactionActions(candidate, ref.actions)));
  const full = $derived(catalog.rules.length >= MAX_REDACTION_CATALOG_RULES);
  const blocked = $derived(saving || !!$configurationWrite.pending);

  $effect(() => {
    settingsDirty.set(!!selected && !testing && !deleting);
    return () => settingsDirty.set(false);
  });
  onMount(() => { void load(); });
  async function load(afterSave = false) {
    loading = true;
    error = '';
    try {
      const [current, schemas] = await Promise.all([getConfigSnapshot(), PluginsAPI.getSchemas()]);
      providers = new Set(Object.keys(schemas).filter(name => schemas[name].bodyRedaction));
      snapshot = current;
      statsRefreshKey++;
    } catch {
      snapshot = undefined;
      error = afterSave ? t('refreshFailed') : $_('common.error');
    } finally { loading = false; }
  }
  function openReferences(rule: RedactionRule) {
    refSearch = '';
    inspecting = rule;
  }
  function openRule(rule: RedactionRule, mode: 'edit' | 'test' | 'delete' | 'copy' = 'edit') {
    testing = mode === 'test';
    deleting = mode === 'delete';
    sample = rule.type === 'literal' && rule.pattern ? rule.pattern : 'CUST-1042 · ORD-328';
    const suffix = t('copySuffix');
    selected = mode === 'copy' ? { ...rule, id: uuid(), name: rule.name.slice(0, MAX_REDACTION_RULE_NAME_LENGTH - suffix.length) + suffix } : rule;
  }
  function back() {
    if (saving) return;
    error = '';
    if (!proposed) selected = undefined;
    editing = proposed;
    candidate = undefined;
  }
  function apply(next: RedactionCatalog, review: boolean) {
    if (blocked) return;
    if (review) candidate = next;
    else void save(next);
  }
  async function save(next: RedactionCatalog | undefined) {
    if (!snapshot || !logical || !selected || blocked || invalid || (!deleting && !next)) return;
    saving = true;
    error = '';
    try {
      const config = next
        ? { ...logical, logging: { ...logical.logging, redaction: next } }
        : removeRedactionRule(logical, selected.id, providers);
      await saveLogicalConfiguration(snapshot, config);
    } catch (e) {
      error = e instanceof ConfigurationStaleError ? $_('settings.conflict') : e instanceof Error ? e.message : $_('common.error');
      return;
    } finally { saving = false; }
    candidate = selected = editing = undefined;
    toast.show($_('settings.saved'), 'success');
    await load(true);
  }
</script>

{#snippet referenceChip(ref: RedactionReference)}
  {@const info = describeReference(ref)}
  {@const ScopeIcon = scopeIcons[info.scope]}
  <span class="inline-flex w-6 shrink-0 items-center justify-center border-r border-carbon-600/90 bg-carbon-800/80 py-0.5 {info.scope === 'log' ? 'text-nexus-400' : 'text-zinc-400 group-hover:text-zinc-200'}">
    <ScopeIcon class="h-3 w-3 shrink-0" aria-hidden="true" />
  </span>
  <span class="inline-flex min-w-0 items-center gap-1.5 px-2 py-0.5 text-xs {info.isMono ? 'font-mono text-zinc-100' : 'text-zinc-200'} group-hover:text-nexus-300">
    <span class="truncate">{info.targetLabel}</span>
    {#if ref.disabled}<span class="shrink-0 font-mono text-2xs text-zinc-500">· {t('disabled')}</span>{/if}
    {#if ref.href && !saving}<ArrowUpRight class="h-3 w-3 shrink-0 text-zinc-500 transition-transform group-hover:-translate-y-px group-hover:translate-x-px group-hover:text-nexus-400" aria-hidden="true" />{/if}
  </span>
{/snippet}

{#snippet referenceItem(ref: RedactionReference, onNavigate?: () => void)}
  {@const fullTitle = ref.disabled ? `${ref.label} · ${t('disabled')}` : ref.label}
  {#if ref.href && !saving}
    <a href={ref.href} title={fullTitle} aria-label={fullTitle} onclick={onNavigate}
      class="group inline-flex max-w-full items-stretch border bg-carbon-900 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500 {ref.disabled ? 'border-dashed border-carbon-500/80 opacity-75 hover:border-nexus-500/60' : 'border-carbon-600 hover:border-nexus-500/70 hover:bg-carbon-800'}">
      {@render referenceChip(ref)}
    </a>
  {:else}
    <span title={fullTitle} aria-label={fullTitle}
      class="inline-flex max-w-full items-stretch border border-carbon-600 bg-carbon-900 {ref.disabled ? 'border-dashed opacity-75' : ''}">
      {@render referenceChip(ref)}
    </span>
  {/if}
{/snippet}

{#snippet inlineReferences(rule: RedactionRule, locations: readonly RedactionReference[])}
  {#if locations.length === 0}
    <div class="flex min-w-0 items-center">
      <span class="inline-flex items-center gap-1.5 border border-dashed border-carbon-600 bg-carbon-900/60 px-2 py-0.5 font-mono text-xs text-zinc-500">
        <span class="h-1.5 w-1.5 shrink-0 bg-zinc-600" aria-hidden="true"></span>
        <span>{t('unused')}</span>
      </span>
    </div>
  {:else}
    {@const visible = locations.slice(0, MAX_INLINE_REFS)}
    {@const overflow = locations.length - visible.length}
    <div class="flex min-w-0 items-start gap-2.5 max-lg:flex-col max-lg:gap-1.5">
      {#if overflow > 0}
        <button type="button" onclick={() => openReferences(rule)}
          title={t('viewAllReferences', { count: locations.length })} aria-label={t('viewAllReferences', { count: locations.length })}
          class="inline-flex shrink-0 cursor-pointer items-center gap-1.5 border border-carbon-600 border-l-2 border-l-nexus-500 bg-carbon-900 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-200 transition-colors hover:border-nexus-500/70 hover:bg-carbon-800 hover:text-nexus-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
          <span class="font-normal text-zinc-400 lg:sr-only">{t('references')}</span>
          <span>{locations.length}</span>
        </button>
      {:else}
        <span class="inline-flex shrink-0 items-center gap-1.5 border border-carbon-600 border-l-2 border-l-nexus-500 bg-carbon-900 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-zinc-200">
          <span class="font-normal text-zinc-400 lg:sr-only">{t('references')}</span>
          <span>{locations.length}</span>
        </span>
      {/if}
      <ul class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        {#each visible as ref}
          <li class="max-w-full">{@render referenceItem(ref)}</li>
        {/each}
        {#if overflow > 0}
          <li>
            <button type="button" data-testid="redaction-more-references"
              title={t('viewAllReferences', { count: locations.length })} aria-label={t('viewAllReferences', { count: locations.length })}
              onclick={() => openReferences(rule)}
              class="inline-flex cursor-pointer items-center border border-carbon-500 bg-carbon-800 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-nexus-300 transition-colors hover:border-nexus-500 hover:bg-nexus-500/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
              +{overflow}
            </button>
          </li>
        {/if}
      </ul>
    </div>
  {/if}
{/snippet}

{#snippet deleteReferences(locations: readonly RedactionReference[], deletingId: string)}
  {@const willDisable = locations.filter(ref => ref.kind === 'out' && ref.actions.every(action => action.ruleId === deletingId))}
  {@const others = locations.filter(ref => !willDisable.includes(ref))}
  <div class="space-y-3" data-testid="redaction-delete-references">
    {#if willDisable.length > 0}
      <div class="space-y-2 border border-amber-500/40 border-l-2 border-l-amber-500 bg-amber-500/5 p-3">
        <p class="text-xs text-amber-300">{t('disableBindingsGroup', { count: willDisable.length })}</p>
        <ul class="flex flex-wrap gap-1.5">
          {#each willDisable as ref}
            <li class="max-w-full">{@render referenceItem(ref)}</li>
          {/each}
        </ul>
      </div>
    {/if}
    {#if others.length > 0}
      <div class="space-y-3">
        {#if willDisable.length > 0}<p class="nx-field-label">{t('otherAffectedReferences')}</p>{/if}
        {#each groupReferences(others) as group}
          {@const ScopeIcon = scopeIcons[group.scope]}
          <div class="space-y-2">
            <div class="flex items-center justify-between border-b border-carbon-600/80 pb-1.5">
              <span class="inline-flex items-center gap-1.5"><ScopeIcon class="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" /><span class="nx-field-label">{scopeTitle(group.scope)}</span></span>
              <span class="font-mono text-xs tabular-nums text-zinc-400">{group.items.length}</span>
            </div>
            <ul class="flex flex-wrap gap-1.5">
              {#each group.items as ref}
                <li class="max-w-full">{@render referenceItem(ref)}</li>
              {/each}
            </ul>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

{#if !$isLoading}
  <div class="nx-page space-y-5 py-5" data-testid="page-redaction">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 leading-tight">
        <span class="nx-stripe" aria-hidden="true"></span>
        <h1 class="nx-display text-xl tracking-[0.02em] text-zinc-50">{t('title')}</h1>
        <p class="col-start-2 text-sm text-zinc-400">{t('description')}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <Button variant="ghost" disabled={loading || saving} onclick={() => load()}><RefreshCw class="h-4 w-4" aria-hidden="true" />{t('refresh')}</Button>
        <Button disabled={!snapshot || loading || saving || full} data-testid="redaction-create-rule"
          onclick={() => openRule({ id: uuid(), name: '', type: 'literal', pattern: '' })}><Plus class="h-4 w-4" />{t('create')}</Button>
      </div>
    </div>
    {#if error && !selected}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
    {#if loading}<LoadingIndicator label={$_('common.loading')} />
    {:else if snapshot}
      {#if Stats && snapshot.config.plugin_activations.some(item => item.plugin_name === plugin)}<Stats refreshKey={statsRefreshKey} hideRefresh />{/if}
      <PanelCard title={`${t('library')} · ${catalog.rules.length}`} flush>
        {#if catalog.rules.length}
          <div class="flex flex-col gap-2.5 border-b border-carbon-600 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="redaction-library-filters">
            <Input type="search" size="sm" class="min-w-0 sm:max-w-xs" aria-label={t('searchPlaceholder')} placeholder={t('searchPlaceholder')} bind:value={search} />
            <SegmentedControl value={usageFilter} ariaLabel={t('usageFilter')} options={filterOptions}
              onchange={value => { usageFilter = value === 'used' ? 'used' : value === 'unused' ? 'unused' : 'all'; }} />
          </div>
        {/if}
        <div data-testid="redaction-shared-library" class="divide-y divide-carbon-600">
          {#if filteredRules.length}
            <div class="nx-field-label hidden gap-3 px-4 py-2 lg:grid lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.15fr)_minmax(0,1.6fr)_10rem]">
              <span>{t('name')}</span><span>{t('pattern')}</span><span>{t('references')}</span><span class="text-right">{t('actions')}</span>
            </div>
          {/if}
          {#each filteredRules as rule (rule.id)}
            {@const locations = usage.get(rule.id) ?? []}
            <div class="grid min-w-0 items-center gap-3 px-4 py-3 hover:bg-carbon-700 md:grid-cols-2 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.15fr)_minmax(0,1.6fr)_10rem]" data-rule-id={rule.id}>
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <strong class="break-all text-zinc-100">{rule.name}</strong><StatusBadge variant="muted">{t(rule.type)}</StatusBadge>
              </div>
              <code class="max-h-28 overflow-auto whitespace-pre-wrap break-all text-sm text-zinc-200">{rule.pattern}</code>
              {@render inlineReferences(rule, locations)}
              <div class="flex flex-wrap gap-1.5 md:justify-end">
                {#each rowActions as { action, icon: Icon, label }}
                  {@const limit = action === 'copy' && full}
                  {@const hint = limit ? t('limit', { max: MAX_REDACTION_CATALOG_RULES }) : t(label)}
                  <span class="inline-flex" title={hint}>
                    <Button variant="ghost" size="sm" class="gap-1.5 px-2 md:w-control-sm md:px-0"
                      data-action={action} aria-label={`${t(label)} · ${rule.name}`} title={hint}
                      disabled={saving || limit} onclick={() => openRule(rule, action)}>
                      <Icon class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="md:sr-only">{t(label)}</span>
                    </Button>
                  </span>
                {/each}
              </div>
            </div>
          {:else}
            {#if catalog.rules.length}
              <div class="flex flex-wrap items-center justify-between gap-2 p-4 text-sm text-zinc-400">
                <span>{t('noFilterMatch')}</span>
                <Button variant="ghost" size="sm" onclick={() => { search = ''; usageFilter = 'all'; }}>{t('resetFilter')}</Button>
              </div>
            {:else}<p class="p-4 text-sm text-zinc-400">{t('empty')}</p>{/if}
          {/each}
        </div>
      </PanelCard>
    {/if}
  </div>

  {#if selected && !candidate && !deleting}
    <RedactionRuleDialog rule={selected} initial={editing} {catalog} {testing} bind:sample references={refs}
      busy={saving} tracking={!saving && blocked} {error} onclose={back} onapply={apply} />
  {:else if selected}
    {@const reviewedCatalog = candidate}
    {@const original = selected}
    <IndustrialDialog open title={t(deleting ? 'delete' : 'reviewImpactTitle')} description={t(deleting ? 'deleteHint' : 'impactMatchAll')}
      busy={saving} scrollBody width="52rem" closeLabel={$_('common.close')} onOpenChange={open => { if (!open) back(); }}>
      {#snippet body()}
        <div class="space-y-3 text-sm" data-testid={proposed ? 'redaction-rule-review' : 'redaction-rule-delete'}>
          {#if proposed && reviewedCatalog}
            <div class="grid gap-3 sm:grid-cols-2">
              {#each [original, proposed] as item, i}
                <div class="min-w-0 space-y-1 border border-carbon-600 bg-carbon-900 p-3">
                  <p class="nx-field-label">{t(i ? 'after' : 'before')}</p>
                  <strong class="break-all">{item.name} · {t(item.type)}</strong><pre class="whitespace-pre-wrap break-all">{item.pattern}</pre>
                </div>
              {/each}
            </div>
            <p class="text-zinc-400">{t('exampleScope')}</p>
            <Textarea rows={2} class="min-h-16" maxlength={MAX_REDACTION_FIELD_LENGTH} bind:value={sample} spellcheck={false} />
            {#each refs as ref}
              <div class="space-y-2 border-t border-carbon-600 pt-3">
                <strong class="break-all">{ref.label}{ref.disabled ? ` · ${t('disabled')}` : ''}</strong>
                {#each ref.actions as action}
                  {#if action.ruleId === original.id && action.replacement !== undefined && (original.type === 'regex' || proposed.type === 'regex') && /\$(?:\d|<)/.test(action.replacement)}
                    <p class="break-all text-amber-300">{t('captureCheck')} <code>{action.replacement}</code></p>
                  {/if}
                {/each}
                <RedactionComparison before={catalog} after={reviewedCatalog} actions={ref.actions} {sample} />
              </div>
            {/each}
          {:else}
            <strong class="break-all">{original.name} · {t(original.type)}</strong>
            <pre class="whitespace-pre-wrap break-all">{original.pattern}</pre>
            {#if refs.length}
              <div class="space-y-2 border-t border-carbon-600 pt-3 text-zinc-300">
                {#if refs.some(ref => ref.kind === 'out' && !ref.disabled)}<p>{t('removeOutbound')}</p>{/if}
                {#if refs.some(ref => ref.kind === 'log')}<p>{t('removeLog')}</p>{/if}
                {#if refs.some(ref => ref.disabled)}<p>{t('removeDisabled')}</p>{/if}
                <p>{t('removeReferences')}</p>
              </div>
              {@render deleteReferences(refs, original.id)}
            {/if}
          {/if}
          {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
          {#if !saving && $configurationWrite.pending}<p role="status" class="text-amber-300">{$_('settings.tracking')}</p>{/if}
        </div>
      {/snippet}
      {#snippet footer()}
        <Button variant="ghost" disabled={saving} onclick={back}>
          {#snippet icon()}<ArrowLeft class="h-4 w-4" aria-hidden="true" />{/snippet}
          {t('back')}
        </Button>
        <Button variant={proposed ? 'default' : 'destructive'} data-testid="redaction-confirm-rule"
          disabled={blocked || invalid} pending={saving} onclick={() => save(reviewedCatalog)}>
          {#snippet icon()}
            {@const Icon = proposed ? Save : Trash2}
            <Icon class="h-4 w-4" aria-hidden="true" />
          {/snippet}
          {t(proposed ? 'reviewConfirm' : refs.length ? 'unlinkAndDelete' : 'delete')}
        </Button>
      {/snippet}
    </IndustrialDialog>
  {/if}

  {#if inspecting && !selected}
    {@const rule = inspecting}
    <IndustrialDialog open title={t('references')} description={t('referencesDialogHint', { count: inspectingRefs.length })}
      scrollBody width="42rem" closeLabel={$_('common.close')} onOpenChange={open => { if (!open) inspecting = undefined; }}>
      {#snippet body()}
        <div class="space-y-4" data-testid="redaction-references-dialog">
          <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900 px-3 py-2">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <strong class="break-all text-zinc-100">{rule.name}</strong>
              <StatusBadge variant="muted">{t(rule.type)}</StatusBadge>
            </div>
            <code class="min-w-0 break-all font-mono text-xs text-zinc-300">{rule.pattern}</code>
          </div>
          {#if inspectingRefs.length > REF_SEARCH_THRESHOLD}
            <Input type="search" size="sm" aria-label={t('filterReferencesPlaceholder')} placeholder={t('filterReferencesPlaceholder')} bind:value={refSearch} />
          {/if}
          {#if inspectingGroups.length > 0}
            <div class="space-y-4">
              {#each inspectingGroups as group}
                {@const ScopeIcon = scopeIcons[group.scope]}
                <div class="space-y-2">
                  <div class="flex items-center justify-between border-b border-carbon-600/80 pb-1.5">
                    <span class="inline-flex items-center gap-1.5">{#if group.scope === 'log'}<span class="nx-stripe" aria-hidden="true"></span>{/if}<ScopeIcon class="h-3.5 w-3.5 {group.scope === 'log' ? 'text-nexus-400' : 'text-zinc-400'}" aria-hidden="true" /><span class="nx-field-label">{scopeTitle(group.scope)}</span></span>
                    <span class="font-mono text-xs tabular-nums text-zinc-400">{group.items.length}</span>
                  </div>
                  <ul class="flex flex-wrap gap-1.5">
                    {#each group.items as ref}
                      <li class="max-w-full">{@render referenceItem(ref, () => { inspecting = undefined; })}</li>
                    {/each}
                  </ul>
                </div>
              {/each}
            </div>
          {:else}
            <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900 p-3 text-sm text-zinc-400">
              <span>{t('noReferenceMatch')}</span>
              <Button variant="ghost" size="sm" onclick={() => { refSearch = ''; }}>{t('resetFilter')}</Button>
            </div>
          {/if}
        </div>
      {/snippet}
      {#snippet footer()}
        <Button variant="ghost" onclick={() => { inspecting = undefined; }}>{$_('common.close')}</Button>
      {/snippet}
    </IndustrialDialog>
  {/if}
{/if}
