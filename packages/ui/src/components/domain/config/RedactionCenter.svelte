<script lang="ts">
  import { onMount } from 'svelte';
  import { v4 as uuid } from 'uuid';
  import { ArrowLeft, Copy, FlaskConical, Pencil, Plus, RefreshCw, Save, Trash2 } from 'lucide-svelte';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { MAX_REDACTION_CATALOG_RULES, MAX_REDACTION_RULE_NAME_LENGTH, resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
  import { _, isLoading } from '$i18n';
  import { ConfigurationStaleError, getConfigSnapshot, type ConfigurationSnapshot } from '$api/config';
  import { saveLogicalConfiguration } from '$api/configuration-save';
  import { PluginsAPI } from '$api/plugins';
  import { settingsDirty } from '$stores/navigation-guard';
  import { configurationWrite } from '$stores/configuration-write';
  import { toast } from '$stores/toast';
  import { IndustrialDialog, LoadingIndicator, PanelCard, StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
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
  const logical = $derived(snapshot?.config.logical_configuration);
  const catalog = $derived<RedactionCatalog>(logical?.logging?.redaction ?? { rules: [], logRuleIds: [] });
  const usage = $derived(logical ? collectRedactionReferences(logical, {
    logs: t('logs'), global: t('global'), routes: t('routes'), services: t('services'), endpoint: t('endpoint'),
  }, providers) : new Map<string, RedactionReference[]>());
  const refs = $derived(selected ? usage.get(selected.id) ?? [] : []);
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
    } catch {
      snapshot = undefined;
      error = afterSave ? t('refreshFailed') : $_('common.error');
    } finally { loading = false; }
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

{#snippet referenceList(locations: readonly RedactionReference[], deletingId?: string)}
  <div class="flex min-w-0 items-start gap-2 text-sm text-zinc-400 {deletingId ? 'flex-col' : 'max-sm:flex-col'}">
    <span class="shrink-0 font-mono text-zinc-200">
      <span class={deletingId ? '' : 'lg:sr-only'}>{t('references')} · </span>{locations.length}
    </span>
    <ul class="min-w-0 max-w-full space-y-1 break-all {deletingId ? '' : 'max-h-32 overflow-y-auto'}">
      {#each locations as ref}
        <li>
          {#if ref.href && !saving}
            <a href={ref.href} class="inline-flex max-w-full items-center text-nexus-300 underline underline-offset-2 hover:text-nexus-400 max-md:min-h-control-touch">{ref.label}</a>
          {:else}
            <span class="text-zinc-200">{ref.label}</span>
          {/if}
          {#if ref.disabled} · {t('disabled')}{/if}
          {#if deletingId && ref.kind === 'out' && ref.actions.every(action => action.ruleId === deletingId)}
            <p class="break-normal text-amber-300">{t('disableBinding')}</p>
          {/if}
        </li>
      {:else}
        <li>{t('unused')}</li>
      {/each}
    </ul>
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
        <Button variant="ghost" class="max-md:min-h-control-touch" disabled={loading || saving} onclick={() => load()}><RefreshCw class="h-4 w-4" aria-hidden="true" />{t('refresh')}</Button>
        <Button class="max-md:min-h-control-touch" disabled={!snapshot || loading || saving || full} data-testid="redaction-create-rule"
          onclick={() => openRule({ id: uuid(), name: '', type: 'literal', pattern: '' })}><Plus class="h-4 w-4" />{t('create')}</Button>
      </div>
    </div>
    {#if error && !selected}<p role="alert" class="text-sm text-red-400">{error}</p>{/if}
    {#if loading}<LoadingIndicator label={$_('common.loading')} />
    {:else if snapshot}
      {#if Stats && snapshot.config.plugin_activations.some(item => item.plugin_name === plugin)}<Stats />{/if}
      <PanelCard title={`${t('library')} · ${catalog.rules.length}`} flush>
        <div data-testid="redaction-shared-library" class="divide-y divide-carbon-600">
          {#if catalog.rules.length}
            <div class="nx-field-label hidden gap-3 px-4 py-2 lg:grid lg:grid-cols-[1fr_1.2fr_1.3fr_10rem]">
              <span>{t('name')}</span><span>{t('pattern')}</span><span>{t('references')}</span><span class="text-right">{t('actions')}</span>
            </div>
          {/if}
          {#each catalog.rules as rule (rule.id)}
            {@const locations = usage.get(rule.id) ?? []}
            <div class="grid min-w-0 items-center gap-3 px-4 py-3 hover:bg-carbon-700 md:grid-cols-2 lg:grid-cols-[1fr_1.2fr_1.3fr_10rem]" data-rule-id={rule.id}>
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <strong class="break-all text-zinc-100">{rule.name}</strong><StatusBadge variant="muted">{t(rule.type)}</StatusBadge>
              </div>
              <code class="max-h-28 overflow-auto whitespace-pre-wrap break-all text-sm text-zinc-200">{rule.pattern}</code>
              {@render referenceList(locations)}
              <div class="flex flex-wrap gap-1.5 md:justify-end">
                {#each rowActions as { action, icon: Icon, label }}
                  {@const limit = action === 'copy' && full}
                  {@const hint = limit ? t('limit', { max: MAX_REDACTION_CATALOG_RULES }) : t(label)}
                  <span class="inline-flex" title={hint}>
                    <Button variant="ghost" size="icon-sm" class="max-md:min-h-control-touch max-md:min-w-control-touch"
                      data-action={action} aria-label={`${t(label)} · ${rule.name}`} title={hint}
                      disabled={saving || limit} onclick={() => openRule(rule, action)}>
                      <Icon class="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </span>
                {/each}
              </div>
            </div>
          {:else}<p class="p-4 text-sm text-zinc-400">{t('empty')}</p>{/each}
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
            <p class="text-zinc-400">{t('exampleScope')}</p><pre class="whitespace-pre-wrap break-all">{sample}</pre>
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
              {@render referenceList(refs, original.id)}
            {/if}
          {/if}
          {#if error}<p role="alert" class="text-red-400">{error}</p>{/if}
          {#if !saving && $configurationWrite.pending}<p role="status" class="text-amber-300">{$_('settings.tracking')}</p>{/if}
        </div>
      {/snippet}
      {#snippet footer()}
        <Button class="max-md:min-h-control-touch" variant="ghost" disabled={saving} onclick={back}>
          {#snippet icon()}<ArrowLeft class="h-4 w-4" aria-hidden="true" />{/snippet}
          {t('back')}
        </Button>
        <Button class="max-md:min-h-control-touch" variant={proposed ? 'default' : 'destructive'} data-testid="redaction-confirm-rule"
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
{/if}
