<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { location, pop, querystring } from 'svelte-spa-router';
  import { isEqual, sortBy } from 'lodash-es';
  import { ServicesAPI, ServiceStaleError, type Service, type ServiceBaseline } from '$api/services';
  import { ConfigurationStaleError, getConfigSnapshot } from '$api/config';
  import { outboundBindings, outboundSample, redactionPlugins, RedactionRuleConflictError, validBindings } from '$api/redaction-commit';
  import type { RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import { validateServiceReferences } from '$validation/service-references';
  import { ManagedBindingError } from '$api/config-adapters';
  import { consumeSourceHandoff, prepareSourceHandoff } from '$api/source-handoff';
  import { RoutesAPI, type Route } from '$api/routes';
  import { validateUpstreamSync, validateWeights, type ValidationError } from '$validation';
  import UpstreamsSection from '$components/domain/route/sections/UpstreamsSection.svelte';
  import FailoverEditor from '$components/domain/service/FailoverEditor.svelte';
  import LoadBalancingSection from '$components/domain/service/LoadBalancingSection.svelte';
  import HealthCheckSection from '$components/domain/service/HealthCheckSection.svelte';
  import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
  import HealthSummary from '$components/domain/service/HealthSummary.svelte';
  import EndpointQuickPreview from '$components/domain/service/EndpointQuickPreview.svelte';
  import { runtimeUpstreams } from '$stores/runtime';
  import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import EditorNavigation from '$components/shell/EditorNavigation.svelte';
  import { getServiceConsumers, getServiceHealthAggregate, getRouteFeatureBadges } from '$utils/route-service-view-model';
  import { toast } from '$stores/toast';
  import { editorDirty } from '$stores/navigation-guard';
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { v4 as uuidv4 } from 'uuid';
import { isEditorShortcutBlocked, isModifierPressed } from '$utils/platform';
import { LoadingIndicator, PanelCard, StatusBadge, StatusDot } from '$components/industrial';
import { Input } from '$components/ui/input';
import { Textarea } from '$components/ui/textarea';
import { Button } from '$components/ui/button';
  import { loadPluginBindingCatalog, type PluginBindingCatalog } from '$api/plugins';
  import PluginEditor from '$components/domain/plugin/PluginEditor.svelte';
  import RedactionReviewDialog from '$components/domain/config/RedactionReviewDialog.svelte';
  import { getPluginBindingName, isInlineBindingIncomplete } from '$components/domain/plugin/plugin-binding-model';
  import { getPluginText } from '$utils/plugin-i18n';

  let { params = {} }: { params?: { name?: string } } = $props();

  let isEditMode = $state(false);
  let originalName = $state('');
  let loading = $state(true);
  let breadcrumbHeight = $state(0);
  let actionsHeight = $state(0);
  let upstreamSection: UpstreamsSection | undefined = $state();
  const lifetime = new AbortController();
  let saving = $state(false);
  let baseline = $state.raw<ServiceBaseline | null>(null);
  let conflictMessage = $state('');
  let reloading = $state(false);
  type SectionId = 'identity' | 'transport' | 'endpoints' | 'availability' | 'consumers' | 'plugins' | 'review';
  let activeSection = $state<SectionId>('identity');
  function isSection(value: string | null): value is SectionId {
    return value !== null && ['identity', 'transport', 'endpoints', 'availability', 'consumers', 'plugins', 'review'].includes(value);
  }
  function selectSection(section: SectionId) {
    activeSection = section;
    if (typeof window === 'undefined' || lifetime.signal.aborted) return;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    const path = queryStart < 0 ? hash : hash.slice(0, queryStart);
    if (path !== '/services/new' && !path.startsWith('/services/edit/')) return;
    const search = new URLSearchParams(queryStart < 0 ? '' : hash.slice(queryStart + 1));
    if (search.get('section') === section) return;
    search.set('section', section);
    const nextHash = `#${path}?${search.toString()}`;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${nextHash}`);
    if (path === get(location)) window.dispatchEvent(new Event('hashchange'));
  }
  $effect(() => {
    const section = new URLSearchParams($querystring).get('section');
    if (isSection(section)) activeSection = section;
  });
  let showValidationDetails = $state(false);
  let allRoutes = $state<Route[]>([]);
  let allServices = $state<Service[]>([]);

let service = $state<Service>({
  name: '',
  description: '',
  endpoints: [{ _uid: uuidv4(), _position: 0, target: '', weight: 100, priority: 1 }],
  failover: { enabled: false },
  health_check: { enabled: false },
  load_balancing: undefined,
  plugins: [],
});
  let pluginCatalog = $state.raw<PluginBindingCatalog | null>();
  function reviewPluginName(name: string) {
    const label = pluginCatalog?.schemas[name]?.metadata?.name;
    return $isLoading ? name : getPluginText(label, name, $_) || name;
  }
  let savedSignature = $state('');
  let baselineReady = $state(false);
  let redactionCatalog = $state<RedactionCatalog>({ rules: [], logRuleIds: [] });
  let pendingRedactionRules = $state<RedactionRule[]>([]);
  let redactionReviewOpen = $state(false);
  let sample = $state(outboundSample);
  const pluginNames = $derived(redactionPlugins(pluginCatalog));
  const before = $derived(outboundBindings(baseline?.plugins, pluginNames));
  const after = $derived(outboundBindings(service.plugins, pluginNames));
  const redactionChanged = $derived(!isEqual(before, after));
  const actionsValid = $derived(validBindings({ ...redactionCatalog, rules: [...redactionCatalog.rules, ...pendingRedactionRules] }, after));
  const draftSignature = $derived(JSON.stringify({ service, pendingRedactionRules }));
  const dirty = $derived(baselineReady && draftSignature !== savedSignature);
  const canNavigateToPluginSettings = $derived(!!baseline?.id && !dirty && !saving && !loading && !reloading && !conflictMessage);
  const pluginSettingsBlockedReason = $derived($isLoading || canNavigateToPluginSettings ? ''
    : conflictMessage ? $_('plugin.settingsWriteBlocked')
      : saving || loading || reloading ? $_('plugin.settingsBusy') : $_('plugin.settingsSaveFirst'));

  $effect(() => {
    if (!loading && !baselineReady) { savedSignature = draftSignature; baselineReady = true; }
  });
  $effect(() => { editorDirty.set(dirty); });

  let errors = $state<ValidationError[]>([]);
  let weightErrors = $state<ValidationError[]>([]);
  let allErrors = $state<ValidationError[]>([]);
  let isValid = $state(false);

  let lastAutoSave = $state<number | null>(null);
  let autoSaveInterval: any = null;

  // Confirm dialog (uses industrial ConfirmDialog now)
  let showConfirmDialog = $state(false);
  let confirmDialogTitle = $state('');
  let confirmDialogMessage = $state('');
  let confirmDialogCallback: (() => void) | null = null;

  function showConfirm(title: string, message: string, callback: () => void) {
    confirmDialogTitle = title;
    confirmDialogMessage = message;
    confirmDialogCallback = callback;
    showConfirmDialog = true;
  }

  function handleConfirmYes() {
    showConfirmDialog = false;
    if (confirmDialogCallback) {
      confirmDialogCallback();
      confirmDialogCallback = null;
    }
  }

  function handleConfirmNo() {
    showConfirmDialog = false;
    confirmDialogCallback = null;
  }

  function handleKeydown(event: KeyboardEvent) {
    if (isEditorShortcutBlocked(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 's') {
      event.preventDefault();
      if (isValid && !saving) handleSave();
    }
    if (event.key === 'Escape') handleCancel();
    if (event.key >= '1' && event.key <= '7' && isModifierPressed(event) && !event.altKey) {
      const field = event.target as HTMLElement | null;
      if (field?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="spinbutton"]')) return;
      const target = navItems[Number(event.key) - 1]?.id;
      if (target) {
        selectSection(target);
        event.preventDefault();
      }
    }
  }

  function autoSaveDraft() {
    if (!isEditMode && !loading && !showConfirmDialog) {
      try {
        localStorage.setItem('bungee-service-draft', draftSignature);
        lastAutoSave = Date.now();
      } catch (e) {
        console.error('Failed to auto-save draft:', e);
      }
    }
  }

  function formatRelativeTime(timestamp: number): string {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return $_('autosave.justNow');
    if (seconds < 3600) return $_('autosave.minutesAgo', { values: { minutes: Math.floor(seconds / 60) } });
    return $_('autosave.hoursAgo', { values: { hours: Math.floor(seconds / 3600) } });
  }

  async function performValidation() {
    const currentErrors: ValidationError[] = [];
    if (!service.name) {
      currentErrors.push({ field: 'name', message: $_('validation.fieldRequired') });
    } else if (!/^[a-z0-9-]+$/.test(service.name)) {
      currentErrors.push({ field: 'name', message: $_('serviceEditor.serviceNameHelp') });
    }
    if (!service.endpoints?.length && !service.service_references?.length) {
      currentErrors.push({ field: 'endpoints', message: $_('validation.upstreamRequired') });
    }
    const upstreamErrors = service.endpoints.flatMap((endpoint, index) => validateUpstreamSync(endpoint, index));
    const currentWeightErrors = validateWeights([...service.endpoints, ...(service.service_references ?? []).map(reference => ({ target: '', weight: reference.weight, is_disabled: reference.is_disabled }))]);
    currentErrors.push(...validateServiceReferences(service.service_references, allServices, service));
    errors = [...currentErrors, ...upstreamErrors];
    weightErrors = currentWeightErrors;
    allErrors = [...errors, ...currentWeightErrors];
    isValid = allErrors.length === 0;
  }

  $effect(() => {
    if ($isLoading) return;
    JSON.stringify(service); JSON.stringify(allServices);
    const timer = setTimeout(() => performValidation(), 300);
    return () => clearTimeout(timer);
  });

  let consumers = $derived(getServiceConsumers(service._uid ?? '', allRoutes, allServices));
  let healthAggregate = $derived(getServiceHealthAggregate(service, $runtimeUpstreams, allServices));

  async function loadExistingService() {
    const loaded = await ServicesAPI.getForEdit(originalName, baseline?.id);
    if (!loaded) throw new ServiceStaleError(originalName, 'deleted');
    baseline = loaded.baseline;
    originalName = loaded.service.name;
    service = {
      ...loaded.service,
      health_check: loaded.service.health_check ?? { enabled: false },
      failover: loaded.service.failover ?? { enabled: false },
    };
    pendingRedactionRules = [];
    redactionCatalog = loaded.catalog ?? { rules: [], logRuleIds: [] };
    savedSignature = JSON.stringify({ service, pendingRedactionRules }); baselineReady = true;
    conflictMessage = '';
  }

  function requestReload() {
    if (!isEditMode) { void reloadRules(); return; }
    showConfirm('重新加载服务', '重新加载成功后将丢弃当前未保存的草稿。是否继续？', async () => {
      reloading = true;
      try {
        await loadExistingService();
      } catch (error: any) {
        conflictMessage = error.message || '重新加载失败，未保存的更改已保留。';
      } finally {
        reloading = false;
      }
    });
  }

  async function reloadRules() {
    reloading = true;
    try {
      const snap = await getConfigSnapshot();
      redactionCatalog = snap.config.logical_configuration.logging?.redaction ?? { rules: [], logRuleIds: [] };
      conflictMessage = '';
    } catch { conflictMessage = $_('outboundRedaction.loadError'); }
    finally { reloading = false; }
  }

  async function handleSave(confirmed = false) {
    if (!isValid || saving || loading || reloading || conflictMessage) return;
    if (service.plugins?.some(binding => isInlineBindingIncomplete(binding, pluginCatalog?.schemas[getPluginBindingName(binding)]))) {
      selectSection('plugins');
      toast.show($_('plugin.completeBeforeSave'), 'error');
      return;
    }
    if (!actionsValid || (!pluginCatalog && (service.plugins?.length || baseline?.plugins.length || pendingRedactionRules.length))) {
      selectSection('plugins');
      toast.show($_(actionsValid ? 'plugin.catalogUnavailable' : 'outboundRedaction.invalid'), 'error');
      return;
    }
    if (!confirmed && redactionChanged) {
      await performValidation();
      if (!isValid) return;
      redactionReviewOpen = true;
      return;
    }
    redactionReviewOpen = false;
    const beforeSave = JSON.stringify({ service, pendingRedactionRules: [] });
    const submitted = draftSignature;
    const redactionContext = { pluginNames, pendingRules: pendingRedactionRules, baselineRules: redactionCatalog.rules };
    try {
      saving = true;
      await performValidation();
      if (!isValid || submitted !== draftSignature) return;
      const sortedService = {
        ...service,
        endpoints: sortBy(service.endpoints, [(e: any) => e.priority ?? 1]),
      };
      if (isEditMode) {
        if (!baseline) return;
        baseline = await ServicesAPI.update(originalName, sortedService, baseline, redactionContext);
        originalName = sortedService.name;
      } else {
        baseline = await ServicesAPI.create(sortedService, redactionContext);
        originalName = sortedService.name;
        isEditMode = true;
        // Continue editing the persisted entity; a reload keeps the edit route.
        replaceEditorPath(sortedService.name);
        localStorage.removeItem('bungee-service-draft');
      }
      const used = new Set(outboundBindings(baseline.plugins, pluginNames).flatMap(item => item.actions.map(action => action.ruleId)));
      redactionCatalog.rules = [...redactionCatalog.rules, ...pendingRedactionRules.filter(rule => used.has(rule.id))];
      pendingRedactionRules = [];
      savedSignature = beforeSave;
      toast.show($_('editor.saved'), 'success');
    } catch (e: any) {
      if (e instanceof ServiceStaleError || e instanceof ConfigurationStaleError || e instanceof RedactionRuleConflictError) {
        conflictMessage = e instanceof RedactionRuleConflictError
          ? $_('outboundRedaction.conflict')
          : e instanceof ServiceStaleError ? e.message
          : '保存期间配置发生变化，本次未保存。未保存的更改已保留，请重新加载配置后再保存。';
        toast.show(conflictMessage, 'error');
        return;
      }
      toast.show(e.message || $_('serviceEditor.saveFailed'), 'error');
    } finally {
      saving = false;
    }
  }

  function replaceEditorPath(name: string) {
    const target = `/services/edit/${encodeURIComponent(name)}`;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    if ((queryStart < 0 ? hash : hash.slice(0, queryStart)) === target) return;
    const query = queryStart < 0 ? '' : hash.slice(queryStart);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${target}${query}`);
  }

  function handleCancel() {
    if (!dirty) { pop(); return; }
    showConfirm(
      $_('confirmDialog.cancelTitle'),
      $_('confirmDialog.cancelMessage'),
      () => pop()
    );
  }

  onMount(() => {
    let active = true;
    void loadPluginBindingCatalog().then(result => { if (active) pluginCatalog = result; })
      .catch(() => { if (active) pluginCatalog = null; });
    return () => { active = false; };
  });

  onMount(async () => {
    const hash = window.location.hash.slice(1), queryStart = hash.indexOf('?');
    const path = queryStart < 0 ? hash : hash.slice(0, queryStart);
    const query = queryStart < 0 ? '' : hash.slice(queryStart + 1);
    const consumed = consumeSourceHandoff(query);
    if (consumed.query !== query) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${path}${consumed.query ? `?${consumed.query}` : ''}`);
    if (consumed.error) toast.show(consumed.error, 'error');
    window.addEventListener('keydown', handleKeydown);
    autoSaveInterval = setInterval(() => autoSaveDraft(), 30000);

    try {
      allRoutes = await RoutesAPI.list();
    } catch (e) {
      console.error('Failed to load routes for consumers:', e);
    }
    if (!params.name) await reloadRules();

    if (params.name) {
      isEditMode = true;
      originalName = decodeURIComponent(params.name);
      try {
        await loadExistingService();
      } catch (e: any) {
        toast.show(e.message, 'error');
        if (e instanceof ManagedBindingError) conflictMessage = e.message;
        else pop();
      }
    } else if (!consumed.handoff) {
      try {
        const draft = localStorage.getItem('bungee-service-draft');
        if (draft) {
          const parsed = JSON.parse(draft);
          const { service: parsedDraft, pendingRedactionRules: parsedPending } = parsed;
          if (!parsedDraft || !Array.isArray(parsedPending)) throw new Error($_('outboundRedaction.badDraft'));
          showConfirm(
            $_('confirmDialog.restoreDraftTitle'),
            $_('confirmDialog.restoreDraftMessage'),
            () => {
              service = {
                ...parsedDraft,
                load_balancing: parsedDraft.load_balancing,
              };
              pendingRedactionRules = parsedPending;
            }
          );
        }
      } catch (e) {
        toast.show($_('outboundRedaction.badDraft'), 'error');
      }
    }
    // A new-service handoff draft is unsaved: baseline the empty initial draft before applying it.
    if (!isEditMode && !baselineReady) { savedSignature = draftSignature; baselineReady = true; }
    let focusIndex = -1;
    if (consumed.handoff && !conflictMessage && (!isEditMode || baseline)) {
      const before = JSON.stringify(service);
      try {
        const result = await prepareSourceHandoff(JSON.parse(before), consumed.handoff, lifetime.signal);
        if (lifetime.signal.aborted) return;
        if (JSON.stringify(service) !== before) throw new Error('草稿已变化，未覆盖你的修改。请重新选择账号。');
        service = result.service;
        focusIndex = result.index;
        selectSection('endpoints');
        toast.show(result.duplicate ? '该账号已在此服务中使用，已定位已有上游。' : '已加入未保存的上游草稿，请检查后保存服务。', 'success');
      } catch (error: any) { if (!lifetime.signal.aborted) toast.show(error.message, 'error'); }
    }
    try { allServices = await ServicesAPI.list(); } catch (error: any) { toast.show(error.message, 'error'); }
    loading = false;
    if (focusIndex >= 0) { await tick(); upstreamSection?.openUpstreamModal(focusIndex); }
  });

  onDestroy(() => {
    lifetime.abort();
    editorDirty.set(false);
    window.removeEventListener('keydown', handleKeydown);
    if (autoSaveInterval) clearInterval(autoSaveInterval);
  });

  // Navigation items for the side rail
  let navItems = $derived(loading || $isLoading ? [] : ([
    {
      id: 'identity'     as SectionId,
      label: $_('serviceEditor.builder.identity'),
      icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
      badge: '',
    },
    {
      id: 'endpoints'    as SectionId,
      label: $_('serviceEditor.builder.endpoints'),
      icon: 'M13 10V3L4 14h7v7l9-11h-7z',
      badge: `×${service.endpoints.length + (service.service_references?.length ?? 0)}`,
    },
    {
      id: 'transport'    as SectionId,
      label: $_('serviceEditor.navigation.transport'),
      icon: 'M8 7h8m-8 5h8m-8 5h8',
      badge: service.load_balancing ? '✓' : '',
    },
    {
      id: 'availability' as SectionId,
      label: $_('serviceEditor.navigation.availability'),
      icon: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z',
      badge: (service.health_check?.enabled || service.failover?.enabled) ? '✓' : '',
    },
  {
    id: 'plugins' as SectionId,
    label: $_('serviceEditor.builder.plugins'),
    icon: 'M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a2 2 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a2 2 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 011-1h1a2 2 0 100-4H7a1 1 0 01-1-1V7a1 1 0 011-1h3a1 1 0 001-1V4z',
    badge: service.plugins?.length ? `×${service.plugins.length}` : '',
  },
  {
    id: 'consumers' as SectionId,
    label: $_('serviceEditor.builder.consumers'),
    icon: 'M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z',
    badge: consumers.count > 0 ? `×${consumers.count}` : '',
  },
  {
      id: 'review'       as SectionId,
      label: $_('serviceEditor.builder.review'),
      icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4',
      badge: '',
    },
  ]));
</script>

<div class="min-h-0 flex-1 flex flex-col" style:--editor-breadcrumb-height={`${breadcrumbHeight}px`} style:--editor-actions-height={`${actionsHeight}px`}>
  <!-- ===== Breadcrumb header ======================================= -->
  <div class="border-b border-carbon-600 bg-carbon-900/70 backdrop-blur sticky top-[var(--app-header-height)] z-30" bind:offsetHeight={breadcrumbHeight}>
    <div class="nx-page py-3">
      <nav class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-label uppercase tracking-command sm:flex-nowrap">
        <button type="button" class="hidden shrink-0 text-zinc-500 hover:text-nexus-300 transition-colors sm:inline-flex" onclick={() => (window.location.hash = '/')}>
          {$_('breadcrumb.home')}
        </button>
        <span class="hidden text-zinc-700 sm:inline">/</span>
        <button type="button" class="shrink-0 text-zinc-500 hover:text-nexus-300 transition-colors" onclick={() => (window.location.hash = '/services')}>
          {$_('breadcrumb.services')}
        </button>
        <span class="text-zinc-700">/</span>
        <span class="contents text-nexus-300 sm:flex sm:min-w-0 sm:items-center sm:gap-2">
          <span class="shrink-0">{isEditMode ? $_('breadcrumb.editService') : $_('breadcrumb.newService')}</span>
          {#if isEditMode}
            <code class="w-full min-w-0 select-all break-all whitespace-normal px-1.5 py-0.5 border border-carbon-500 bg-carbon-900 text-zinc-300 normal-case sm:w-auto sm:truncate" title={originalName}>{originalName}</code>
          {/if}
        </span>
      </nav>
    </div>
  </div>

  {#if loading}
    <LoadingIndicator label="LOADING SERVICE" class="flex-1" height="none" />
  {:else}
    <div class="nx-page flex flex-col lg:flex-row gap-4 pt-4 sm:pt-6 pb-[calc(var(--editor-actions-height)+1rem)] sm:pb-[calc(var(--editor-actions-height)+1.5rem)]">
      <!-- ===== Side nav ============================================== -->
      <EditorNavigation
        items={navItems}
        {activeSection}
        onselect={selectSection}
        title={$_('serviceEditor.navigation.title')}
        testId="service-builder-nav"
        itemTestIdPrefix="service-nav"
        shortcuts={{
          title: $_('shortcuts.title'), tag: 'KEYS',
          save: $_('shortcuts.save'), switchSection: $_('shortcuts.switchSection'), cancel: $_('shortcuts.cancel'),
        }}
      />

      <!-- ===== Content panel ======================================= -->
      <section class="flex-1 min-w-0 space-y-4">
        {#if conflictMessage}
          <div role="alert" data-testid="service-edit-conflict">
            <PanelCard title="服务保存冲突" stripe="amber">
              <div class="flex flex-col sm:flex-row sm:items-center gap-3">
                <p class="flex-1 text-sm text-zinc-300">{conflictMessage}</p>
                <Button variant="outline" onclick={requestReload} disabled={reloading} data-testid="service-reload-button">
                  {reloading ? '正在重新加载…' : '重新加载最新版本'}
                </Button>
              </div>
            </PanelCard>
          </div>
        {/if}
        {#if activeSection === 'identity'}
          <PanelCard title={$_('serviceEditor.builder.identity')} tag="ID-01">
            <div class="space-y-5">
              <label class="block space-y-1.5">
                <span class="nx-field-label">// {$_('serviceEditor.serviceName')} <span class="text-red-400">*</span></span>
                <div class:border-red-500={errors.some((e) => e.field === 'name')}>
                  <Input
                    type="text"
                    value={service.name}
                    oninput={(e) => { service.name = (e.target as HTMLInputElement).value; }}
                    placeholder={$_('serviceEditor.serviceNamePlaceholder')}
                    data-testid="service-name-input"
                  />
                </div>
                <span class="text-sm text-zinc-400">
                  {$_('serviceEditor.serviceNameHelp')}
                </span>
                {#if errors.some((e) => e.field === 'name')}
                  <span class="block font-mono text-2xs uppercase tracking-command text-red-300">
                    {errors.find((e) => e.field === 'name')?.message}
                  </span>
                {/if}
              </label>

              <label class="block space-y-1.5">
                <span class="nx-field-label">// {$_('upstream.description')}</span>
                <Textarea
                  class="h-24 resize-y"
                  value={service.description ?? ''}
                  oninput={(e) => { service.description = (e.target as HTMLTextAreaElement).value; }}
                  placeholder={$_('upstream.descriptionPlaceholder')}
                />
              </label>
            </div>
          </PanelCard>

        {:else if activeSection === 'transport'}
          <div class="space-y-4">

            <PanelCard title={$_('serviceEditor.builder.loadBalancing')} tag="LB-01">
              <LoadBalancingSection bind:load_balancing={service.load_balancing} />
            </PanelCard>
          </div>

        {:else if activeSection === 'endpoints'}
          <div data-testid="service-nav-endpoints" class="space-y-4">
            <UpstreamsSection bind:this={upstreamSection} bind:route={service} {errors} {weightErrors} isService={true} services={allServices} ownerId={service._uid} />
          </div>

        {:else if activeSection === 'availability'}
          <div class="space-y-4">
            <PanelCard title={$_('serviceEditor.builder.healthCheck')} tag="HC-01">
              <HealthCheckSection bind:health_check={service.health_check} />
            </PanelCard>
            <PanelCard title={$_('serviceEditor.builder.failover')} tag="FO-01">
              <div class="space-y-3">
                <p class="text-xs text-zinc-500">{$_('routeEditor.failoverHelp')}</p>
                <FailoverEditor bind:failover={service.failover} label={$_('routeEditor.failoverTitle')} showHelp={true} />
              </div>
            </PanelCard>
          </div>

        {:else if activeSection === 'consumers'}
          <PanelCard title={$_('serviceEditor.consumersTitle')} tag={consumers.count > 0 ? `N=${consumers.count}` : 'NONE'}>
            <p class="text-xs text-zinc-500 mb-4">{$_('serviceEditor.consumersHelp')}</p>

            {#if service.name}
              {#if consumers.count > 0}
                <div class="space-y-2" data-testid="service-consumers-list">
                  {#each consumers.services as consumerService}<div class="border border-carbon-600 px-3 py-2"><RelationshipLink type="service" name={consumerService.name} /></div>{/each}
                  {#each consumers.routes as consumerRoute}
                    <div class="flex items-center justify-between gap-3 border border-carbon-600 bg-carbon-900/60 px-3 py-2 hover:bg-carbon-700/40 transition-colors">
                      <RelationshipLink type="route" name={consumerRoute.path} />
                      <div class="flex items-center gap-1 flex-wrap">
                        {#each getRouteFeatureBadges(consumerRoute) as badge}
                          <FeatureBadge {badge} />
                        {/each}
                      </div>
                    </div>
                  {/each}
                </div>
              {:else}
                <div class="py-10 text-center border border-dashed border-carbon-500">
                  <svg viewBox="0 0 24 24" class="h-10 w-10 mx-auto text-zinc-600 mb-3" fill="none" stroke="currentColor" stroke-width="1.4">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 010 5.656m-5.656 0a4 4 0 010-5.656m9.9-2.12a8 8 0 010 11.314m-14.142 0a8 8 0 010-11.314" />
                  </svg>
                  <p class="font-mono text-label uppercase tracking-command text-zinc-500">{$_('serviceEditor.noConsumers')}</p>
                </div>
              {/if}
            {:else}
              <div class="py-8 text-center">
                <p class="font-mono text-label uppercase tracking-command text-zinc-500">{$_('serviceEditor.consumersNameRequired')}</p>
              </div>
            {/if}
  </PanelCard>

{:else if activeSection === 'plugins'}
  <PluginEditor bind:plugins={service.plugins} scope="service" title={$_('serviceEditor.builder.plugins')}
    scopeId={baseline?.id ?? ''} canNavigateToSettings={canNavigateToPluginSettings}
    settingsBlockedReason={pluginSettingsBlockedReason} catalog={pluginCatalog}
    {redactionCatalog} {saving} bind:sample bind:pendingRedactionRules />

{:else if activeSection === 'review'}
          <div class="space-y-4" data-testid="service-review-summary">
            <PanelCard title={$_('serviceEditor.reviewTitle')} tag="REVIEW">
              <p class="text-xs text-zinc-500 mb-4">{$_('serviceEditor.reviewHelp')}</p>

              <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div class="border border-carbon-600 bg-carbon-900/60 px-3 py-2">
                  <span class="nx-label-sm block mb-1">{$_('serviceEditor.serviceName')}</span>
                  <p class="font-mono text-sm text-zinc-100 truncate" title={service.name}>{service.name || '—'}</p>
                  <p class="font-mono text-2xs text-zinc-500 mt-0.5 truncate">{service.description || $_('serviceEditor.reviewNoDescription')}</p>
                </div>
                <div class="border border-carbon-600 bg-carbon-900/60 px-3 py-2">
                  <span class="nx-label-sm block mb-1">{$_('services.endpointLabel')}</span>
                  <p class="nx-display text-2xl text-nexus-300">EP·{service.endpoints.length} SVC·{service.service_references?.length ?? 0}</p>
                  <p class="font-mono text-2xs text-zinc-500 mt-0.5">
                    {$_('serviceEditor.reviewTotalWeight', { values: { weight: [...service.endpoints, ...(service.service_references ?? [])].reduce((sum, e) => sum + (e.weight || 100), 0) } })}
                  </p>
                </div>
                <div class="border border-carbon-600 bg-carbon-900/60 px-3 py-2">
                  <span class="nx-label-sm block mb-1">{$_('services.consumerLabel')}</span>
                  <p class="nx-display text-2xl text-zinc-100">{consumers.count}</p>
                  <p class="font-mono text-2xs text-zinc-500 mt-0.5">
                    {$_('serviceEditor.consumersRoutesCount', { values: { count: consumers.count } })}
                  </p>
                </div>
              </div>
            </PanelCard>

            <PanelCard title={$_('serviceEditor.builder.endpoints')} tag="EP-LIST">
              <EndpointQuickPreview stateKey={service._uid ?? ''} endpoints={service.endpoints} limit={5} />
              {#each service.service_references ?? [] as reference}<div class="mt-2 font-mono text-sm text-nexus-300">SVC · {allServices.find(service => service._uid === reference.service_id)?.name ?? reference.service_id} · p:{reference.priority} · w:{reference.weight}</div>{/each}
            </PanelCard>

            <PanelCard title={$_('serviceEditor.builder.availability')} tag="AVAIL">
              <div class="space-y-2">
                <div class="flex items-center gap-3">
                  <HealthSummary aggregate={healthAggregate} />
                  <span class="font-mono text-label uppercase tracking-command text-zinc-400">{$_('serviceEditor.reviewHealthStatus')}</span>
                </div>
                <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-carbon-600">
                  {#if service.health_check?.enabled}
                    <StatusBadge variant="active" dot>{$_('serviceEditor.healthCheck')}</StatusBadge>
                  {:else}
                    <StatusBadge variant="muted">{$_('serviceEditor.healthCheck')}</StatusBadge>
                  {/if}
                  {#if service.failover?.enabled}
                    <StatusBadge variant="active" dot>{$_('serviceEditor.failover')}</StatusBadge>
                  {:else}
                    <StatusBadge variant="muted">{$_('serviceEditor.failover')}</StatusBadge>
                  {/if}
                  {#if service.load_balancing}
                    <StatusBadge variant="active" dot>{$_('serviceEditor.builder.loadBalancing')}</StatusBadge>
                  {:else}
                    <StatusBadge variant="muted">{$_('serviceEditor.builder.loadBalancing')}</StatusBadge>
                  {/if}
                </div>
              </div>
            </PanelCard>

            {#if service.plugins && service.plugins.length > 0}
            <PanelCard title={$_('serviceEditor.builder.plugins')} tag={`N=${service.plugins.length}`}>
              <div class="flex flex-wrap gap-2">
                {#each service.plugins as plugin}
                  <StatusBadge variant="online">{reviewPluginName(getPluginBindingName(plugin))}</StatusBadge>
                {/each}
              </div>
            </PanelCard>
            {/if}
          </div>
        {/if}
      </section>
    </div>
  {/if}

  <!-- ===== Bottom action bar ===================================== -->
  <div class="fixed bottom-0 right-0 left-[var(--app-sidebar-width,0px)] bg-carbon-950 border-t border-carbon-600 shadow-industrial-lg z-40" bind:offsetHeight={actionsHeight}>
    <div class="nx-page py-3">
      <div class="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div class="flex items-center gap-4 min-w-0">
          {#if conflictMessage}
            <div class="flex items-center gap-2">
              <StatusDot status="warn" />
              <span class="font-mono text-label text-amber-300">保存冲突 · 草稿已保留</span>
            </div>
          {:else if allErrors.length > 0}
            <div class="flex items-center gap-2 min-w-0">
              <StatusDot status="danger" />
              <span class="font-mono text-label uppercase tracking-command text-red-300">
                {allErrors.length} {$_('validation.errors')}
              </span>
              <button class="font-mono text-2xs uppercase tracking-command text-zinc-400 hover:text-nexus-300 hover:underline transition-colors" onclick={() => (showValidationDetails = !showValidationDetails)}>
                [{showValidationDetails ? $_('common.hide') : $_('common.show')}]
              </button>
            </div>
          {:else if isValid}
            <div class="flex items-center gap-2">
              <StatusDot status="ok" />
              <span class="font-mono text-label uppercase tracking-command text-emerald-300">
                {$_('validation.allGood')}
              </span>
            </div>
          {/if}
          {#if lastAutoSave && !isEditMode}
            <span class="font-mono text-2xs uppercase tracking-command text-zinc-500 hidden md:inline">
              {$_('autosave.lastSaved')}: {formatRelativeTime(lastAutoSave)}
            </span>
          {/if}
        </div>

        <div class="flex items-center justify-end gap-2">
          <Button variant="ghost" onclick={handleCancel} disabled={saving} data-testid="service-editor-back">
            {$_('common.back')}
          </Button>
          <Button variant="default" disabled={!isValid || !actionsValid || saving || loading || reloading || !!conflictMessage} onclick={() => void handleSave()} data-testid="service-save-button">
            {#if saving}
              <LoadingIndicator label="" size="xs" tone="dark" centered={false} />
            {:else}
              <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2.4">
                <path stroke-linecap="round" stroke-linejoin="round" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
              </svg>
            {/if}
            {$_(redactionChanged ? 'outboundRedaction.review' : 'common.save')}
          </Button>
        </div>
      </div>

      {#if showValidationDetails && allErrors.length > 0}
        <div class="mt-3 border border-red-500/40 bg-red-500/5 px-3 py-2">
          <ul class="space-y-1">
            {#each allErrors as err}
              <li class="flex items-start gap-2 font-mono text-label">
                <span class="text-red-400">×</span>
                <span class="text-red-200">{err.field}:</span>
                <span class="text-zinc-400">{err.message}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  </div>

  <!-- Confirm dialog (industrial) -->
  <ConfirmDialog
    bind:open={showConfirmDialog}
    title={confirmDialogTitle}
    message={confirmDialogMessage}
    confirmText={$_('confirmDialog.yes')}
    cancelText={$_('confirmDialog.no')}
  confirmVariant="default"
    on:confirm={handleConfirmYes}
    on:cancel={handleConfirmNo}
  />
  <RedactionReviewDialog
    bind:open={redactionReviewOpen}
    targetLabel={`${$_('outboundRedaction.service')} · ${service.name || originalName}`}
    {before} {after} bind:sample catalog={redactionCatalog}
    pendingRules={pendingRedactionRules}
    busy={saving}
    onconfirm={() => void handleSave(true)}
    oncancel={() => { redactionReviewOpen = false; }}
  />
</div>
