<script lang="ts">
  import { onMount } from 'svelte';
  import { BarChart3, Check, Copy, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-svelte';
  import { _, isLoading, locale } from 'svelte-i18n';
  import { copyToClipboard } from '$utils/clipboard';
  import { getPluginText } from '$utils/plugin-i18n';
  import { requestPluginControl, api } from '$api/client';
  import { keysApi, type ApiKey } from '$api/keys';
  import { Button } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { PanelCard, IndustrialDialog, LoadingIndicator, StatusBadge, BSelect, BSwitch, BCheckbox } from '$components/industrial';
  import TokenBudgetUsageDialog from './TokenBudgetUsageDialog.svelte';
  import {
    conditionExpressionFor,
    formatBudgetLimit,
    formatScaled,
    periodLabels,
    type BudgetMode,
    type BudgetRuleSummary,
    type BudgetRuleUsageResponse,
    type BudgetSubjectView,
    type BudgetUnit,
  } from './budget-view';

  type ConfigOption = { id: string; label: string };
  type EndpointOption = { id: string; label: string; ownerLabel: string };

  let { pluginName = 'token-budget' }: { pluginName?: string; apiBase?: string } = $props();

  const t = (key: string, values?: Record<string, string | number>) =>
    $isLoading ? '' : getPluginText(key, pluginName, (id, options) => $_(id, { ...options, values }));

  let pageEl = $state<HTMLDivElement | null>(null);
  let loading = $state(true);
  let saving = $state(false);
  let active = $state(false);
  let rules = $state<BudgetRuleSummary[]>([]);
  let search = $state('');
  let error = $state('');
  let feedback = $state('');
  let copyError = $state(false);
  let copiedRule = $state<string>();
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  // Config options loaded for pickers
  let routeOptions = $state<ConfigOption[]>([]);
  let serviceOptions = $state<ConfigOption[]>([]);
  let endpointOptions = $state<EndpointOption[]>([]);
  let keyOptions = $state<ApiKey[]>([]);

  // Rule editor dialog state
  let editOpen = $state(false);
  let editingExisting = $state(false);
  let draftId = $state('');
  let draftName = $state('');
  let draftDescription = $state('');
  let draftEnabled = $state(true);
  let draftUnit = $state<BudgetUnit>('usd');
  let draftMode = $state<BudgetMode>('daily');
  let draftLimit = $state<string>('10');
  let draftRoutes = $state<string[]>([]);
  let draftServices = $state<string[]>([]);
  let draftEndpoints = $state<string[]>([]);
  let draftModelsText = $state('');
  let draftSubjectKind = $state<'all' | 'per_key' | 'keys_shared' | 'keys_per_key'>('all');
  let draftKeyIds = $state<string[]>([]);
  let dialogError = $state('');

  // Delete dialog state
  let deleteOpen = $state(false);
  let deleteTarget = $state<BudgetRuleSummary | null>(null);

  // Usage details are fetched into the dedicated responsive dialog.
  let usageOpen = $state(false);
  let usageLoading = $state(false);
  let usageData = $state<BudgetRuleUsageResponse | null>(null);
  let usageError = $state('');

  const filteredRules = $derived(
    rules.filter(rule => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      const haystack = [
        rule.id,
        rule.name,
        rule.description ?? '',
        ...(rule.match.models ?? []),
        ...(rule.match.routes ?? []),
        ...(rule.match.services ?? []),
        ...(rule.match.endpoints ?? []),
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    }),
  );

  function statusVariant(status: string): 'active' | 'standby' | 'muted' | 'fault' {
    if (status === 'active') return 'active';
    if (status === 'exhausted') return 'standby';
    if (status === 'unknown') return 'fault';
    return 'muted';
  }

  function routeLabel(id: string): string {
    return routeOptions.find(opt => opt.id === id)?.label ?? id;
  }

  function serviceLabel(id: string): string {
    return serviceOptions.find(opt => opt.id === id)?.label ?? id;
  }

  function endpointLabel(id: string): string {
    const found = endpointOptions.find(opt => opt.id === id);
    return found ? `${found.ownerLabel} · ${found.label}` : id;
  }

  function toggleSelection(list: string[], id: string, checked: boolean): string[] {
    if (checked) return list.includes(id) ? list : [...list, id];
    return list.filter(item => item !== id);
  }

  function formatScopeSummary(rule: BudgetRuleSummary): string[] {
    const tags: string[] = [];
    if (rule.match.routes?.length) tags.push(`R:${rule.match.routes.length}`);
    if (rule.match.services?.length) tags.push(`S:${rule.match.services.length}`);
    if (rule.match.endpoints?.length) tags.push(`E:${rule.match.endpoints.length}`);
    if (rule.match.models?.length) tags.push(`M:${rule.match.models.join(',')}`);
    return tags;
  }

  function formatSubjectSummary(subject: BudgetSubjectView): string {
    if (subject.scope === 'all') return t('ui.subjectAll');
    if (subject.scope === 'per_key') return t('ui.subjectPerKey');
    return `${subject.isolation === 'shared' ? t('ui.subjectKeysShared') : t('ui.subjectKeysPerKey')} (${subject.keyIds.length})`;
  }

  async function loadConfigAndKeys() {
    try {
      const configRes = await api.get<{
        config?: {
          logical_configuration?: {
            routes?: Array<{ id: string; path: string; endpoints?: Array<{ id: string; target: string }> }>;
            services?: Array<{ id: string; name: string; endpoints?: Array<{ id: string; target: string }> }>;
          };
        };
      }>('/config');
      const logical = configRes.config?.logical_configuration;
      routeOptions = (logical?.routes ?? []).map(route => ({ id: route.id, label: route.path }));
      serviceOptions = (logical?.services ?? []).map(service => ({ id: service.id, label: service.name }));
      endpointOptions = [
        ...(logical?.routes ?? []).flatMap(route =>
          (route.endpoints ?? []).map(endpoint => ({ id: endpoint.id, label: endpoint.target, ownerLabel: route.path })),
        ),
        ...(logical?.services ?? []).flatMap(service =>
          (service.endpoints ?? []).map(endpoint => ({ id: endpoint.id, label: endpoint.target, ownerLabel: service.name })),
        ),
      ];
    } catch { /* Pickers fall back to empty when config cannot be read. */ }
    try {
      keyOptions = (await keysApi.list()).keys;
    } catch {
      keyOptions = [];
    }
  }

  async function refresh() {
    loading = true;
    error = '';
    try {
      const res = await requestPluginControl<{ version: number; active: boolean; rules: BudgetRuleSummary[] }>(pluginName, '/rules', 'GET');
      rules = res.rules ?? [];
      active = Boolean(res.active);
    } catch {
      error = 'error.load';
    } finally {
      loading = false;
    }
  }

  function openCreate() {
    editingExisting = false;
    draftId = '';
    draftName = '';
    draftDescription = '';
    draftEnabled = true;
    draftUnit = 'usd';
    draftMode = 'daily';
    draftLimit = '10';
    draftRoutes = [];
    draftServices = [];
    draftEndpoints = [];
    draftModelsText = '';
    draftSubjectKind = 'all';
    draftKeyIds = [];
    dialogError = '';
    editOpen = true;
  }

  function openEdit(rule: BudgetRuleSummary) {
    editingExisting = true;
    draftId = rule.id;
    draftName = rule.name;
    draftDescription = rule.description ?? '';
    draftEnabled = rule.enabled;
    draftUnit = rule.unit;
    draftMode = rule.mode;
    draftLimit = String(rule.limit);
    draftRoutes = [...(rule.match.routes ?? [])];
    draftServices = [...(rule.match.services ?? [])];
    draftEndpoints = [...(rule.match.endpoints ?? [])];
    draftModelsText = (rule.match.models ?? []).join(', ');
    if (rule.subject.scope === 'all') {
      draftSubjectKind = 'all';
      draftKeyIds = [];
    } else if (rule.subject.scope === 'per_key') {
      draftSubjectKind = 'per_key';
      draftKeyIds = [];
    } else {
      draftSubjectKind = rule.subject.isolation === 'shared' ? 'keys_shared' : 'keys_per_key';
      draftKeyIds = [...rule.subject.keyIds];
    }
    dialogError = '';
    editOpen = true;
  }

  async function saveRule(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;
    dialogError = '';
    const trimmedId = draftId.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmedId)) {
      dialogError = 'error.invalidId';
      return;
    }
    if (!draftName.trim()) {
      dialogError = 'error.invalidName';
      return;
    }
    const parsedLimit = Number(draftLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit <= 0
      || (draftUnit === 'tokens' ? !Number.isSafeInteger(parsedLimit) : Number(parsedLimit.toFixed(6)) !== parsedLimit)) {
      dialogError = 'error.invalidLimit';
      return;
    }
    if ((draftSubjectKind === 'keys_shared' || draftSubjectKind === 'keys_per_key') && draftKeyIds.length === 0) {
      dialogError = 'error.keysRequired';
      return;
    }
    const models = draftModelsText
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);
    const subject: BudgetSubjectView =
      draftSubjectKind === 'all'
        ? { scope: 'all' }
        : draftSubjectKind === 'per_key'
          ? { scope: 'per_key' }
          : { scope: 'keys', keyIds: draftKeyIds, isolation: draftSubjectKind === 'keys_shared' ? 'shared' : 'per_key' };
    const payload = {
      id: trimmedId,
      name: draftName.trim(),
      ...(draftDescription.trim() ? { description: draftDescription.trim() } : {}),
      enabled: draftEnabled,
      unit: draftUnit,
      mode: draftMode,
      limit: parsedLimit,
      subject,
      match: {
        routes: draftRoutes.length ? draftRoutes : null,
        services: draftServices.length ? draftServices : null,
        endpoints: draftEndpoints.length ? draftEndpoints : null,
        models: models.length ? [...new Set(models)] : null,
      },
    };
    saving = true;
    feedback = '';
    try {
      if (editingExisting) {
        await requestPluginControl(pluginName, `/rules/${encodeURIComponent(trimmedId)}`, 'PUT', payload);
      } else {
        await requestPluginControl(pluginName, '/rules', 'POST', payload);
      }
      editOpen = false;
      feedback = 'feedback.saved';
      await refresh();
    } catch {
      dialogError = 'error.save';
    } finally {
      saving = false;
    }
  }

  async function toggleRuleEnabled(rule: BudgetRuleSummary, enabled: boolean) {
    feedback = '';
    error = '';
    try {
      await requestPluginControl(pluginName, `/rules/${encodeURIComponent(rule.id)}`, 'PUT', {
        id: rule.id,
        name: rule.name,
        ...(rule.description ? { description: rule.description } : {}),
        enabled,
        match: rule.match,
        subject: rule.subject,
        unit: rule.unit,
        mode: rule.mode,
        limit: rule.limit,
      });
      await refresh();
    } catch {
      error = 'error.save';
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    saving = true;
    feedback = '';
    error = '';
    try {
      await requestPluginControl(pluginName, `/rules/${encodeURIComponent(deleteTarget.id)}`, 'DELETE');
      deleteOpen = false;
      deleteTarget = null;
      feedback = 'feedback.deleted';
      await refresh();
    } catch {
      error = 'error.delete';
    } finally {
      saving = false;
    }
  }

  function keyLabel(id: string): string {
    return keyOptions.find(key => key.id === id)?.name ?? id;
  }

  async function openUsage(rule: BudgetRuleSummary) {
    usageOpen = true;
    usageLoading = true;
    usageData = null;
    usageError = '';
    try {
      usageData = await requestPluginControl<BudgetRuleUsageResponse>(pluginName, `/rules/${encodeURIComponent(rule.id)}/usage`, 'GET');
    } catch {
      usageError = 'error.usage';
    } finally {
      usageLoading = false;
    }
  }

  async function copyCondition(ruleId: string) {
    clearTimeout(copyTimer);
    copiedRule = undefined;
    copyError = false;
    feedback = '';
    if (await copyToClipboard(conditionExpressionFor(ruleId), pageEl)) {
      feedback = 'ui.copied';
      copiedRule = ruleId;
      copyTimer = setTimeout(() => { copiedRule = undefined; }, 1500);
    } else {
      copyError = true;
    }
  }

  onMount(() => {
    void loadConfigAndKeys();
    void refresh();
    return () => clearTimeout(copyTimer);
  });
</script>

<div bind:this={pageEl} class="budget-page min-w-0 space-y-4" data-testid="token-budget-page">
  <PanelCard title={t('ui.title')} tag={t('ui.tag')}>
    <div class="space-y-3 mb-4">
      <p class="text-sm text-zinc-300">{t('ui.description')}</p>
      <p class="text-xs text-zinc-400">{t('ui.behavior')}</p>
      <div class="flex flex-wrap items-center gap-2.5">
        <label class="min-w-0 flex-1 basis-56">
          <span class="sr-only">{t('ui.searchPlaceholder')}</span>
          <Input placeholder={t('ui.searchPlaceholder')} bind:value={search} data-testid="budget-search-input" />
        </label>
        <Button variant="ghost" class="budget-toolbar-icon-btn" disabled={loading || saving} onclick={refresh}
          title={t('ui.refresh')} aria-label={t('ui.refresh')}>
          <RefreshCw class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span class="budget-toolbar-label">{t('ui.refresh')}</span>
        </Button>
        <Button disabled={!active || saving} onclick={openCreate} data-testid="budget-create-button">
          <Plus class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{t('ui.create')}
        </Button>
      </div>
    </div>

    {#if feedback}<p role="status" class="text-sm text-emerald-400 mb-3">{t(feedback)}</p>{/if}
    {#if copyError}<p role="alert" class="mb-3 text-sm text-red-400">{t('ui.copyConditionError')}</p>{/if}
    {#if error}<p role="alert" class="text-sm text-red-400 mb-3">{t(error)}</p>{/if}

    {#if loading}
      <LoadingIndicator label={t('ui.loading')} height="sm" />
    {:else if !rules.length && !error}
      <p class="text-sm text-zinc-400 py-6">{t('ui.empty')}</p>
    {:else if !filteredRules.length}
      <p class="text-sm text-zinc-400 py-6">{t('ui.noMatches')}</p>
    {:else}
      <div class="overflow-x-auto">
        <table class="budget-rule-table w-full text-left text-sm">
          <thead class="text-zinc-400 font-mono text-2xs uppercase tracking-chiseled">
            <tr>
              <th class="px-2 py-3">{t('ui.rule')}</th>
              <th class="px-2 py-3">{t('ui.scope')}</th>
              <th class="px-2 py-3">{t('ui.budget')}</th>
              <th class="px-2 py-3">{t('ui.usedRemaining')}</th>
              <th class="px-2 py-3">{t('ui.status')}</th>
              <th class="px-2 py-3 text-right">{t('ui.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {#each filteredRules as rule (rule.id)}
              {@const scopeTags = formatScopeSummary(rule)}
              <tr class="budget-rule-row border-t border-carbon-600 align-middle" data-testid={`budget-rule-row-${rule.id}`}>
                <td class="budget-identity px-2 py-3">
                  <div class="flex items-center gap-2">
                    <BSwitch size="small" showChildren={false} checked={rule.enabled} onchange={(checked) => toggleRuleEnabled(rule, checked)} />
                    <div class="min-w-0 [overflow-wrap:anywhere]">
                      <p class="text-zinc-100">{rule.name}</p>
                      <p class="font-mono text-2xs text-zinc-500">{rule.id}</p>
                    </div>
                  </div>
                </td>
                <td class="budget-scope px-2 py-3">
                  <span class="budget-cell-label nx-label-sm text-zinc-400">{t('ui.scope')}</span>
                  <div class="flex flex-wrap gap-1 mb-1">
                    {#if !scopeTags.length}
                      <span class="font-mono text-2xs text-zinc-400">{t('ui.anyScope')}</span>
                    {:else}
                      {#each scopeTags as tag}
                        <span class="border border-carbon-600 bg-carbon-950 px-1.5 py-0.5 font-mono text-2xs text-zinc-300">{tag}</span>
                      {/each}
                    {/if}
                  </div>
                  <p class="text-xs text-zinc-400">{formatSubjectSummary(rule.subject)}</p>
                </td>
                <td class="budget-limit px-2 py-3">
                  <span class="budget-cell-label nx-label-sm text-zinc-400">{t('ui.budget')}</span>
                  <p class="font-mono text-zinc-200">{formatBudgetLimit(rule.limit, rule.unit, $locale ?? undefined)} {t(rule.unit === 'usd' ? 'unit.usd' : 'unit.tokens')}</p>
                  <p class="text-xs text-zinc-400">{t(periodLabels[rule.mode])}</p>
                </td>
                <td class="budget-usage px-2 py-3">
                  <span class="budget-cell-label nx-label-sm text-zinc-400">{t('ui.usedRemaining')}</span>
                  {#if rule.primaryUsage}
                    <p class="font-mono text-zinc-200">{t('ui.usedValue', { value: formatScaled(rule.primaryUsage.usedScaled, rule.unit, $locale ?? undefined) })}</p>
                    <p class="text-xs text-zinc-400">{t('ui.remainingValue', { value: formatScaled(Math.max(0, rule.primaryUsage.limitScaled - rule.primaryUsage.usedScaled), rule.unit, $locale ?? undefined) })}</p>
                  {:else}
                    <p class="text-xs text-zinc-400">{t('ui.bucketsCount', { count: rule.bucketCount })}</p>
                  {/if}
                </td>
                <td class="budget-status px-2 py-3">
                  <StatusBadge variant={statusVariant(rule.status)}>{t(`status.${rule.status}`)}</StatusBadge>
                </td>
                <td class="budget-operations px-2 py-3">
                  <div class="budget-actions grid grid-cols-4 gap-1.5 whitespace-nowrap">
                    <Button variant="ghost" size="sm" class="budget-action-btn" onclick={() => copyCondition(rule.id)}
                      title={t('ui.copyConditionTitle')} aria-label={`${t('ui.copyConditionTitle')} · ${rule.name}`}>
                      {#if copiedRule === rule.id}<Check class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{:else}<Copy class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{/if}
                      <span class="budget-action-label">{t('ui.copyCondition')}</span>
                    </Button>
                    <Button variant="ghost" size="sm" class="budget-action-btn" onclick={() => openUsage(rule)}
                      title={t('ui.usage')} aria-label={`${t('ui.usage')} · ${rule.name}`}>
                      <BarChart3 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span class="budget-action-label">{t('ui.usage')}</span>
                    </Button>
                    <Button variant="ghost" size="sm" class="budget-action-btn" onclick={() => openEdit(rule)}
                      title={t('ui.edit')} aria-label={`${t('ui.edit')} · ${rule.name}`}>
                      <Pencil class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span class="budget-action-label">{t('ui.edit')}</span>
                    </Button>
                    <Button variant="ghost" size="sm" class="budget-action-btn hover:border-red-500 hover:text-red-300" onclick={() => { deleteTarget = rule; deleteOpen = true; }}
                      title={t('ui.delete')} aria-label={`${t('ui.delete')} · ${rule.name}`}>
                      <Trash2 class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span class="budget-action-label">{t('ui.delete')}</span>
                    </Button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </PanelCard>
</div>

<IndustrialDialog
  bind:open={editOpen}
  title={editingExisting ? t('ui.editTitle', { name: draftName || draftId }) : t('ui.createTitle')}
  description={t('ui.editDescription')}
  width="46rem"
  busy={saving}
  scrollBody
>
  {#snippet body()}
    <form id="token-budget-rule-form" onsubmit={saveRule} class="space-y-4">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label class="block space-y-1.5">
          <span class="nx-field-label">{t('ui.ruleId')}</span>
          <Input placeholder={t('ui.ruleIdPlaceholder')} bind:value={draftId} disabled={editingExisting || saving} required data-testid="budget-rule-id-input" />
          <span class="text-xs text-zinc-500">{t('ui.ruleIdHelp')}</span>
        </label>
        <label class="block space-y-1.5">
          <span class="nx-field-label">{t('ui.ruleName')}</span>
          <Input placeholder={t('ui.ruleNamePlaceholder')} bind:value={draftName} disabled={saving} required data-testid="budget-rule-name-input" />
        </label>
      </div>

      <label class="block space-y-1.5">
        <span class="nx-field-label">{t('ui.ruleDescription')}</span>
        <Input bind:value={draftDescription} disabled={saving} />
      </label>

      <div class="flex items-center justify-between border border-carbon-600 bg-carbon-950/60 px-3 py-2">
        <span class="text-sm text-zinc-200">{t('ui.enabled')}</span>
        <BSwitch size="small" showChildren={false} checked={draftEnabled} onchange={(v) => { draftEnabled = v; }} />
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="space-y-1.5">
          <span class="nx-field-label">{t('ui.unit')}</span>
          <BSelect ariaLabel={t('ui.unit')} bind:value={draftUnit} disabled={saving} options={[
            { value: 'usd', label: t('ui.usdOption') },
            { value: 'tokens', label: t('ui.tokensOption') },
          ]} />
        </div>
        <div class="space-y-1.5">
          <span class="nx-field-label">{t('ui.period')}</span>
          <BSelect ariaLabel={t('ui.period')} bind:value={draftMode} disabled={saving} options={[
            { value: 'daily', label: t('period.daily') },
            { value: 'weekly', label: t('period.weekly') },
            { value: 'monthly', label: t('period.monthly') },
            { value: 'cumulative', label: t('period.cumulative') },
          ]} />
        </div>
        <label class="block space-y-1.5">
          <span class="nx-field-label">{draftUnit === 'usd' ? t('ui.limitUsd') : t('ui.limitTokens')}</span>
          <Input type="number" step={draftUnit === 'usd' ? '0.000001' : '1'} min={draftUnit === 'usd' ? '0.000001' : '1'} bind:value={draftLimit} required data-testid="budget-rule-limit-input" />
        </label>
      </div>

      <div class="space-y-2">
        <span class="nx-field-label">{t('ui.subject')}</span>
        <BSelect ariaLabel={t('ui.subject')} bind:value={draftSubjectKind} disabled={saving} options={[
          { value: 'all', label: t('ui.subjectAll') },
          { value: 'per_key', label: t('ui.subjectPerKey') },
          { value: 'keys_shared', label: t('ui.subjectKeysShared') },
          { value: 'keys_per_key', label: t('ui.subjectKeysPerKey') },
        ]} />
        {#if (draftSubjectKind === 'keys_shared' || draftSubjectKind === 'keys_per_key') && keyOptions.length}
          <div class="max-h-36 overflow-y-auto border border-carbon-600 bg-carbon-950/60 p-2 space-y-1.5">
            {#each keyOptions as key (key.id)}
              <BCheckbox
                checked={draftKeyIds.includes(key.id)}
                onchange={(v) => { draftKeyIds = toggleSelection(draftKeyIds, key.id, v); }}
                label={`${key.name} (${key.prefix}…)`}
              />
            {/each}
          </div>
        {/if}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1.5">
          <span class="nx-field-label">{t('ui.matchRoutes')}</span>
          <div class="max-h-36 overflow-y-auto border border-carbon-600 bg-carbon-950/60 p-2 space-y-1.5">
            {#if !routeOptions.length}
              <p class="text-xs text-zinc-500">{t('ui.allOption')}</p>
            {:else}
              {#each routeOptions as route (route.id)}
                <BCheckbox checked={draftRoutes.includes(route.id)} onchange={(v) => { draftRoutes = toggleSelection(draftRoutes, route.id, v); }} label={route.label} />
              {/each}
            {/if}
          </div>
        </div>
        <div class="space-y-1.5">
          <span class="nx-field-label">{t('ui.matchServices')}</span>
          <div class="max-h-36 overflow-y-auto border border-carbon-600 bg-carbon-950/60 p-2 space-y-1.5">
            {#if !serviceOptions.length}
              <p class="text-xs text-zinc-500">{t('ui.allOption')}</p>
            {:else}
              {#each serviceOptions as service (service.id)}
                <BCheckbox checked={draftServices.includes(service.id)} onchange={(v) => { draftServices = toggleSelection(draftServices, service.id, v); }} label={service.label} />
              {/each}
            {/if}
          </div>
        </div>
      </div>

      <div class="space-y-1.5">
        <span class="nx-field-label">{t('ui.matchEndpoints')}</span>
        <div class="max-h-40 overflow-y-auto border border-carbon-600 bg-carbon-950/60 p-2 space-y-1.5">
          {#if !endpointOptions.length}
            <p class="text-xs text-zinc-500">{t('ui.allOption')}</p>
          {:else}
            {#each endpointOptions as ep (ep.id)}
              <BCheckbox checked={draftEndpoints.includes(ep.id)} onchange={(v) => { draftEndpoints = toggleSelection(draftEndpoints, ep.id, v); }} label={`${ep.ownerLabel} · ${ep.label}`} />
            {/each}
          {/if}
        </div>
      </div>

      <label class="block space-y-1.5">
        <span class="nx-field-label">{t('ui.matchModels')}</span>
        <Input placeholder={t('ui.matchModelsPlaceholder')} bind:value={draftModelsText} disabled={saving} />
      </label>

      {#if draftId.trim()}
        <div class="border border-carbon-600 bg-carbon-950/60 p-2.5 space-y-1">
          <span class="nx-label-sm">{t('ui.conditionPreview')}</span>
          <code class="block font-mono text-xs text-nexus-300 break-all">{conditionExpressionFor(draftId.trim())}</code>
        </div>
      {/if}

      {#if dialogError}<p role="alert" class="text-sm text-red-400">{t(dialogError)}</p>{/if}
    </form>
  {/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={() => editOpen = false}>{t('ui.cancel')}</Button>
    <Button type="submit" form="token-budget-rule-form" disabled={saving} data-testid="budget-rule-save-button">{saving ? t('ui.saving') : t('ui.save')}</Button>
  {/snippet}
</IndustrialDialog>

<IndustrialDialog
  bind:open={deleteOpen}
  title={t('ui.deleteConfirmTitle')}
  description={deleteTarget ? t('ui.deleteConfirmMessage', { name: deleteTarget.name, id: deleteTarget.id }) : ''}
  busy={saving}
>
  {#snippet body()}{/snippet}
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={() => deleteOpen = false}>{t('ui.cancel')}</Button>
    <Button variant="destructive" disabled={saving} onclick={confirmDelete}>{t('ui.delete')}</Button>
  {/snippet}
</IndustrialDialog>

<TokenBudgetUsageDialog bind:open={usageOpen} loading={usageLoading} error={usageError} data={usageData} t={t}
  routeLabel={routeLabel} endpointLabel={endpointLabel} keyLabel={keyLabel} subjectLabel={formatSubjectSummary} />


<style>
  .budget-page { container: budget-page / inline-size; }
  .budget-rule-table td { overflow-wrap: anywhere; }
  .budget-cell-label { display: none; }
  .budget-status { white-space: nowrap; }
  .budget-actions { width: max-content; margin-inline-start: auto; }

  @container budget-page (width < 520px) {
    .budget-page :global(.budget-toolbar-icon-btn) {
      inline-size: 2.25rem;
      padding-inline: 0;
      gap: 0;
    }
    .budget-toolbar-label { display: none; }
  }

  @container budget-page (width < 440px) or (760px <= width < 1040px) {
    .budget-actions :global(.budget-action-btn) {
      inline-size: 1.8571rem;
      padding-inline: 0;
      gap: 0;
    }
    .budget-action-label { display: none; }
  }

  @container budget-page (width < 760px) {
    .budget-rule-table, .budget-rule-table tbody { display: block; }
    .budget-rule-table thead { display: none; }
    .budget-rule-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      grid-template-areas: 'identity status' 'scope scope' 'limit usage' 'operations operations';
      gap: .75rem;
      border: 1px solid theme('colors.carbon.600');
      padding: .875rem;
    }
    .budget-rule-row + .budget-rule-row { margin-block-start: .75rem; }
    .budget-rule-row td { min-inline-size: 0; padding: 0; }
    .budget-cell-label { display: block; margin-block-end: .25rem; }
    .budget-identity { grid-area: identity; }
    .budget-scope { grid-area: scope; }
    .budget-limit { grid-area: limit; }
    .budget-usage { grid-area: usage; }
    .budget-status { grid-area: status; justify-self: end; align-self: center; }
    .budget-rule-row .budget-operations {
      grid-area: operations;
      border-block-start: 1px solid theme('colors.carbon.600');
      padding-block-start: .75rem;
    }
  }
</style>
