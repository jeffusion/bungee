<script lang="ts">
  import { Button } from '$components/ui/button';
  import { onMount, onDestroy, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { location, pop, querystring } from 'svelte-spa-router';
  import { isEqual, sortBy } from 'lodash-es';
  import { RoutesAPI, RouteStaleError } from '$api/routes';
  import { ConfigurationStaleError, getConfigSnapshot } from '$api/config';
  import { outboundBindings, outboundSample, redactionPlugins, RedactionRuleConflictError, validBindings } from '$api/redaction-commit';
  import { consumeRouteSourceHandoff, prepareRouteSourceHandoff, RouteSourceHandoffError, type RouteSourceHandoffErrorCode } from '$api/source-handoff';
  import type { ConfigurationRoute, RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
  import type { Route, Service } from '$api/routes';
  import { ServicesAPI } from '$api/services';
  import { validateRoute, validateWeights, type ValidationError } from '$validation';
  import RouteTemplates from '$components/domain/route/RouteTemplates.svelte';
  import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
  import { loadPluginBindingCatalog, type PluginBindingCatalog } from '$api/plugins';
  import PluginEditor from '$components/domain/plugin/PluginEditor.svelte';
  import RedactionReviewDialog from '$components/domain/config/RedactionReviewDialog.svelte';
  import { getPluginBindingName, isInlineBindingIncomplete } from '$components/domain/plugin/plugin-binding-model';
  import EditorNavigation from '$components/shell/EditorNavigation.svelte';
  import BasicInfoSection from '$components/domain/route/sections/BasicInfoSection.svelte';
  import UpstreamTargetSection from '$components/domain/route/sections/UpstreamTargetSection.svelte';
  import ServiceTargets from '$components/domain/service/ServiceTargets.svelte';
  import ModificationSection from '$components/domain/route/sections/ModificationSection.svelte';
  import RouteBodyPlan from '$components/domain/route/RouteBodyPlan.svelte';
  import CorsSection from '$components/domain/route/sections/CorsSection.svelte';
  import RateLimitSection from '$components/domain/route/sections/RateLimitSection.svelte';
  import RetrySection from '$components/domain/route/sections/RetrySection.svelte';
  import DirectResponseSection from '$components/domain/route/sections/DirectResponseSection.svelte';
  import { toast } from '$stores/toast';
  import { editorDirty } from '$stores/navigation-guard';
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { getPluginText } from '$utils/plugin-i18n';
  import { v4 as uuidv4 } from 'uuid';
  import { isEditorShortcutBlocked, isModifierPressed } from '$utils/platform';
  import { DEFAULT_REQUEST_MS } from '$utils/route-timeouts';
  import { BSwitch, LoadingIndicator, PanelCard, StatusBadge, StatusDot } from '$components/industrial';

  let { params = {} }: { params?: { path?: string } } = $props();
  const handoffText = (key: string) => $isLoading ? '' : getPluginText(key, 'chatgpt-oauth', $_);
  const handoffErrorKeys: Record<RouteSourceHandoffErrorCode, string> = {
    invalid_handoff: 'ui.routeHandoffInvalid',
    route_changed: 'ui.routeHandoffChanged',
    unsupported_target: 'ui.routeHandoffUnsupported',
    source_unavailable: 'ui.routeHandoffSourceUnavailable',
    account_unavailable: 'ui.routeHandoffAccountUnavailable',
  };
  const handoffErrorText = (error: unknown) => {
    const code = error instanceof RouteSourceHandoffError ? error.code : error === 'invalid_handoff' ? 'invalid_handoff' : null;
    return handoffText(code ? handoffErrorKeys[code] : 'ui.routeDraftError');
  };
  const lifetime = new AbortController();
  let baseline = $state.raw<ConfigurationRoute | null>(null);
  let conflictMessage = $state(''), handoffMessage = $state('');
  let handoffError = $state.raw<unknown>(null);
  let reloading = $state(false);
  let handoffDraft = false;
  let editorPath = '';
  const currentEditor = () => !lifetime.signal.aborted && window.location.hash.slice(1).split('?')[0] === editorPath;

  let isEditMode = $state(false);
  let originalPath = $state('');
  let loading = $state(true);
  let saving = $state(false);
  let pluginCatalog = $state.raw<PluginBindingCatalog | null>();
  function reviewPluginName(name: string) {
    const label = pluginCatalog?.schemas[name]?.metadata?.name;
    return $isLoading ? name : getPluginText(label, name, $_) || name;
  }
  let savedSignature = $state('');
  let baselineReady = $state(false);

  let showTemplates = $state(false);
  let breadcrumbHeight = $state(0);
  let actionsHeight = $state(0);
  type RouteEditorSection = 'match' | 'target' | 'forward' | 'processing' | 'policy' | 'response' | 'plugins' | 'review';
  let activeSection = $state<RouteEditorSection>('match');
  let showValidationDetails = $state(false);

  function isRouteEditorSection(value: string | null): value is RouteEditorSection {
    const valid: RouteEditorSection[] = ['match', 'target', 'forward', 'processing', 'policy', 'response', 'plugins', 'review'];
    return value !== null && (valid as string[]).includes(value);
  }

  function selectSection(section: RouteEditorSection) {
    activeSection = section;
    if (typeof window === 'undefined' || !currentEditor()) return;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    const path = queryStart < 0 ? hash : hash.slice(0, queryStart);
    const search = new URLSearchParams(queryStart < 0 ? '' : hash.slice(queryStart + 1));
    if (search.get('section') === section) return;
    search.set('section', section);
    const nextHash = `#${path}?${search.toString()}`;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${nextHash}`);
    if (path === get(location)) window.dispatchEvent(new Event('hashchange'));
  }

  $effect(() => {
    if ($querystring) {
      const p = new URLSearchParams($querystring);
      const s = p.get('section');
      if (isRouteEditorSection(s)) activeSection = s;
    }
  });

  let route = $state<Route>(normalizeRoute({
    path: '',
    endpoints: [{ _uid: uuidv4(), target: '', weight: 100, priority: 1 }],
    request: {},
    response: {},
    plugins: [],
  }));
  let redactionCatalog = $state<RedactionCatalog>({ rules: [], logRuleIds: [] });
  let pendingRedactionRules = $state<RedactionRule[]>([]);
  let redactionReviewOpen = $state(false);
  let sample = $state(outboundSample);
  const pluginNames = $derived(redactionPlugins(pluginCatalog));
  const before = $derived(outboundBindings(baseline?.plugins, pluginNames));
  const after = $derived(outboundBindings(route.plugins, pluginNames));
  const redactionChanged = $derived(!isEqual(before, after));
  const actionsValid = $derived(validBindings({ ...redactionCatalog, rules: [...redactionCatalog.rules, ...pendingRedactionRules] }, after));
  let pendingRestore = $state.raw<{ draft: Route; pendingRules: RedactionRule[]; initialRoute: string } | null>(null);
  const draftSignature = $derived(JSON.stringify({ route, pendingRedactionRules }));
  const dirty = $derived(baselineReady && draftSignature !== savedSignature);
  const canNavigateToPluginSettings = $derived(!!baseline?.id && !dirty && !saving && !loading && !reloading && !conflictMessage);
  const pluginSettingsBlockedReason = $derived($isLoading || canNavigateToPluginSettings ? ''
    : conflictMessage ? $_('plugin.settingsWriteBlocked')
      : saving || loading || reloading ? $_('plugin.settingsBusy') : $_('plugin.settingsSaveFirst'));
  $effect(() => {
    if (!loading && !baselineReady) { savedSignature = draftSignature; baselineReady = true; }
  });
  $effect(() => { editorDirty.set(dirty); });

  $effect(() => {
    const pending = pendingRestore;
    if (!pending) return;
    if (!currentEditor() || isEditMode || handoffDraft || JSON.stringify(route) !== pending.initialRoute) {
      pendingRestore = null;
      return;
    }
    if (loading || $isLoading) return;
    pendingRestore = null;
    showConfirm(
      $_('confirmDialog.restoreDraftTitle'),
      $_('confirmDialog.restoreDraftMessage'),
      () => {
        if (currentEditor() && !isEditMode && !handoffDraft && JSON.stringify(route) === pending.initialRoute) {
          route = normalizeRoute(pending.draft);
          pendingRedactionRules = pending.pendingRules;
        }
      }
    );
  });

  let services = $state<Service[]>([]);

  let errors = $state<ValidationError[]>([]);
  let weightErrors = $state<ValidationError[]>([]);
  let allErrors = $state<ValidationError[]>([]);
  let isValid = $state(false);

  let lastAutoSave = $state<number | null>(null);
  let autoSaveInterval: any = null;

  // Confirm dialog state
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
    if (confirmDialogCallback) { confirmDialogCallback(); confirmDialogCallback = null; }
  }
  function handleConfirmNo() {
    showConfirmDialog = false;
    confirmDialogCallback = null;
  }

  function handleKeydown(event: KeyboardEvent) {
    if (isEditorShortcutBlocked(event)) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 's') {
      event.preventDefault();
      if (isValid && !saving && !loading && !reloading && !conflictMessage) void handleSave();
    }
    if (event.key === 'Escape') handleCancel();
    if (event.key >= '1' && event.key <= '8' && isModifierPressed(event) && !event.altKey) {
      const target = navItems[parseInt(event.key) - 1]?.id;
      if (target && !(event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"]')) { selectSection(target); event.preventDefault(); }
    }
  }
  function cancelPendingRestoreOnNavigation() {
    if (!currentEditor()) pendingRestore = null;
  }

  function autoSaveDraft() {
    if (!isEditMode && !loading && !pendingRestore && !showConfirmDialog && currentEditor()) {
      try {
        localStorage.setItem('bungee-route-draft', draftSignature);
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
    try {
      const routeErrors = await validateRoute(route, services);
      const routeWeightErrors = validateWeights([...(route.endpoints ?? []), ...(route.service_references ?? []).map(reference => ({ ...reference, target: reference.service_id }))]);
      errors = routeErrors;
      weightErrors = routeWeightErrors;
      allErrors = [...routeErrors, ...routeWeightErrors];
      isValid = allErrors.every(error => error.level === 'warning');
    } catch (error) {
      console.error('Validation failed:', error);
      isValid = false;
    }
  }

  $effect(() => {
    if ($isLoading) return;
    JSON.stringify(route); JSON.stringify(services);
    const timer = setTimeout(() => void performValidation(), 300);
    return () => clearTimeout(timer);
  });

  async function handleSave(confirmed = false) {
    if (!isValid || saving || loading || reloading || conflictMessage || !currentEditor()) {
      toast.show($_('routeEditor.saveFailed', { values: { error: $_('common.error') } }), 'error');
      return;
    }
    // What the user saw when they submitted; later edits stay unsaved and dirty.
    if (route.plugins?.some(binding => isInlineBindingIncomplete(binding, pluginCatalog?.schemas[getPluginBindingName(binding)]))) {
      selectSection('plugins');
      toast.show($_('plugin.completeBeforeSave'), 'error');
      return;
    }
    if (!actionsValid || (!pluginCatalog && (route.plugins?.length || baseline?.plugins.length || pendingRedactionRules.length))) {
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
    const submitted = draftSignature;
    const beforeSave = JSON.stringify({ route, pendingRedactionRules: [] });
    try {
      saving = true;
      // Debounced form validation may not have run for the latest keystroke.
      await performValidation();
      if (!isValid) {
        if (allErrors.some((error) => error.field.startsWith('timeouts.'))) selectSection('forward');
        return;
      }
      if (submitted !== draftSignature || !currentEditor()) return;
      const hasDirectResponse = route.direct_response?.enabled || route.redirect?.enabled;
      const sortedRoute = {
        ...route,
        endpoints: !hasDirectResponse && route.endpoints && route.endpoints.length > 0
          ? sortBy(route.endpoints, [(endpoint: any) => endpoint.priority ?? 1, (endpoint: any) => endpoint._position ?? 0])
          : undefined,
        service_references: hasDirectResponse ? undefined : route.service_references,
      };
      if (!sortedRoute.endpoints) delete sortedRoute.endpoints;

      const redactionContext = { pluginNames, pendingRules: pendingRedactionRules, baselineRules: redactionCatalog.rules };
      if (isEditMode) {
        if (!baseline) throw new Error($_('routeEditor.routeStale'));
        baseline = await RoutesAPI.update(originalPath, sortedRoute, baseline, redactionContext);
        originalPath = sortedRoute.path;
      } else {
        baseline = await RoutesAPI.create(sortedRoute, redactionContext);
        originalPath = sortedRoute.path;
        isEditMode = true;
        localStorage.removeItem('bungee-route-draft');
      }
      const used = new Set(outboundBindings(baseline.plugins, pluginNames).flatMap(item => item.actions.map(action => action.ruleId)));
      redactionCatalog.rules = [...redactionCatalog.rules, ...pendingRedactionRules.filter(rule => used.has(rule.id))];
      pendingRedactionRules = [];
      // Keep reloads on the persisted path, including after a rename.
      if (currentEditor()) replaceEditorPath(sortedRoute.path);
      savedSignature = beforeSave;
      toast.show($_('editor.saved'), 'success');
    } catch (e: any) {
      if (e instanceof RouteStaleError || e instanceof ConfigurationStaleError || e instanceof RedactionRuleConflictError) {
        if (e instanceof RedactionRuleConflictError) {
          conflictMessage = $_('outboundRedaction.conflict');
          toast.show(conflictMessage, 'error');
        } else if (isEditMode) {
          conflictMessage = $_('routeEditor.routeStale');
          toast.show(conflictMessage, 'error');
        } else {
          // Create has no persisted route to reload. Keep the draft and let the
          // next explicit save read a fresh configuration snapshot.
          toast.show($_('routeEditor.saveConflict'), 'error');
        }
        return;
      }
      toast.show(handoffDraft ? handoffText('ui.routeSaveError') : $_('routeEditor.saveFailed', { values: { error: e.message } }), 'error');
    } finally {
      saving = false;
    }
  }

  function replaceEditorPath(path: string) {
    const target = `/routes/edit/${encodeURIComponent(path)}`;
    const hash = window.location.hash.slice(1);
    const queryStart = hash.indexOf('?');
    if ((queryStart < 0 ? hash : hash.slice(0, queryStart)) === target) return;
    const query = queryStart < 0 ? '' : hash.slice(queryStart);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${target}${query}`);
    editorPath = target;
  }

  function handleCancel() {
    if (!dirty) { if (currentEditor()) pop(); return; }
    showConfirm($_('confirmDialog.cancelTitle'), $_('confirmDialog.cancelMessage'), () => pop());
  }

  function normalizeRoute(loaded: Route): Route {
    return {
      ...loaded,
      request: loaded.request || {},
      response: loaded.response || {},
      plugins: loaded.plugins || [],
      endpoints: loaded.endpoints?.map((u, index) => ({
        ...u, _uid: u._uid ?? uuidv4(), _position: u._position ?? index,
        request: u.request || {},
        response: u.response || {},
      })),
    };
  }

  async function loadExistingRoute() {
    const loaded = await RoutesAPI.getForEdit(originalPath, baseline?.id);
    if (!loaded) throw new Error($_('routeEditor.routeStale'));
    if (!currentEditor()) return;
    baseline = loaded.baseline;
    originalPath = loaded.route.path;
    route = normalizeRoute(loaded.route);
    pendingRedactionRules = [];
    redactionCatalog = loaded.catalog ?? { rules: [], logRuleIds: [] };
    savedSignature = JSON.stringify({ route, pendingRedactionRules }); baselineReady = true;
    conflictMessage = ''; handoffMessage = '';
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

  function requestReload() {
    if (!isEditMode) { void reloadRules(); return; }
    showConfirm($_('routeEditor.reloadTitle'), $_('routeEditor.reloadConfirm'), async () => {
      reloading = true;
      try { await loadExistingRoute(); }
      catch { if (currentEditor()) conflictMessage = $_('routeEditor.routeStale'); }
      finally { reloading = false; }
    });
  }

  function handleTemplateSelect(event: CustomEvent<Partial<Route>>) {
    const template = event.detail;
    route = normalizeRoute({
      ...route,
      ...template,
      service_references: template.service_references,
      request: template.request || route.request,
      response: template.response || route.response,
      endpoints: template.endpoints?.map((u) => ({
        ...u,
        _uid: uuidv4(),
        request: u.request || {},
        response: u.response || {},
      })) || route.endpoints,
    });
    toast.show($_('routeEditor.templateApplied'), 'success');
  }

  onMount(() => {
    let active = true;
    void loadPluginBindingCatalog().then(result => { if (active) pluginCatalog = result; })
      .catch(() => { if (active) pluginCatalog = null; });
    return () => { active = false; };
  });

  onMount(async () => {
    const hash = window.location.hash.slice(1), queryStart = hash.indexOf('?');
    editorPath = queryStart < 0 ? hash : hash.slice(0, queryStart);
    const query = queryStart < 0 ? '' : hash.slice(queryStart + 1);
    const consumed = consumeRouteSourceHandoff(query);
    handoffDraft = !!consumed.handoff || !!consumed.error;
    if (consumed.query !== query) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${editorPath}${consumed.query ? `?${consumed.query}` : ''}`);
    if (consumed.error) handoffError = consumed.error;
    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('hashchange', cancelPendingRestoreOnNavigation);
    autoSaveInterval = setInterval(() => autoSaveDraft(), 30000);
    try { const loadedServices = await ServicesAPI.list(); if (currentEditor()) services = loadedServices; }
    catch { if (currentEditor()) toast.show('无法加载服务，请刷新后重试。', 'error'); }
    if (!currentEditor()) return;

    if (!params.path) await reloadRules();
    if (params.path) {
      isEditMode = true;
      originalPath = decodeURIComponent(params.path);
      try {
        await loadExistingRoute();
      } catch (e: any) {
        if (!currentEditor()) return;
        toast.show(handoffDraft ? handoffErrorText(e) : $_('routeEditor.saveFailed', { values: { error: e.message } }), 'error');
        pop();
        return;
      }
    } else if (!handoffDraft) {
      try {
        const draft = localStorage.getItem('bungee-route-draft');
        if (draft) {
          const parsed = JSON.parse(draft);
          const { route: parsedDraft, pendingRedactionRules: parsedPending } = parsed;
          if (!parsedDraft || !Array.isArray(parsedPending)) throw new Error($_('outboundRedaction.badDraft'));
          pendingRestore = {
            draft: parsedDraft,
            pendingRules: parsedPending,
            initialRoute: JSON.stringify(route),
          };
        }
      } catch (e) {
        toast.show(e instanceof Error ? e.message : '无法加载路由配置。', 'error');
      }
    }
    // A new-route handoff draft is unsaved: baseline the empty initial draft before applying it.
    if (!isEditMode && !baselineReady) { savedSignature = draftSignature; baselineReady = true; }
    let focusIndex = -1;
    if (consumed.handoff && (!isEditMode || baseline) && currentEditor()) {
      const before = JSON.stringify(route);
      try {
        const result = await prepareRouteSourceHandoff(JSON.parse(before), consumed.handoff, lifetime.signal);
        if (!currentEditor()) return;
        if (JSON.stringify(route) !== before) throw new RouteSourceHandoffError('route_changed');
        route = normalizeRoute(result.route);
        focusIndex = result.index;
        selectSection('target');
        handoffMessage = handoffText(result.duplicate ? 'ui.routeDraftExisting' : 'ui.routeDraftAdded');
      } catch (error) {
        if (currentEditor()) handoffError = error;
      }
    }
    if (!currentEditor()) return;
    loading = false;
    if (focusIndex >= 0) {
      await tick();
      if (currentEditor()) {
        // The list is displayed by priority, while handoff.index refers to the original array.
        const selected = route.endpoints?.[focusIndex];
        const visibleIndex = [...(route.endpoints ?? [])].map((endpoint, index) => ({ endpoint, index }))
          .sort((a, b) => (a.endpoint.priority ?? 1) - (b.endpoint.priority ?? 1))
          .findIndex(item => item.index === focusIndex);
        const rows = document.querySelectorAll<HTMLElement>('[data-testid="route-target-section"] [role="listitem"][draggable="true"]');
        const button = rows[visibleIndex]?.querySelector<HTMLElement>('[data-testid="upstream-edit-button"]');
        if (selected && button) { button.scrollIntoView({ block: 'center' }); button.focus(); }
      }
    }
  });

  onDestroy(() => {
    lifetime.abort();
    pendingRestore = null;
    editorDirty.set(false);
    window.removeEventListener('keydown', handleKeydown);
    window.removeEventListener('hashchange', cancelPendingRestoreOnNavigation);
    if (autoSaveInterval) clearInterval(autoSaveInterval);
  });

  // Navigation items
  let navItems = $derived(loading || $isLoading ? [] : ([
    {
      id: 'match'      as RouteEditorSection,
      label: $_('routeEditor.builder.match'),
      icon: 'M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z',
      badge: '',
    },
    {
      id: 'target'     as RouteEditorSection,
      label: $_('routeEditor.builder.target'),
      icon: 'M13 10V3L4 14h7v7l9-11h-7z',
      badge: (route.direct_response?.enabled || route.redirect?.enabled)
        ? '—'
        : [`EP·${route.endpoints?.length ?? 0}`, `SVC·${route.service_references?.length ?? 0}`].join(' '),
    },
    {
      id: 'forward'    as RouteEditorSection,
      label: $_('routeEditor.builder.forward'),
      icon: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z',
      badge: (route.timeouts?.request_ms !== undefined || route.timeouts?.first_response_ms !== undefined || route.retry?.enabled || route.websocket?.enabled) ? '✓' : '',
    },
    {
      id: 'processing' as RouteEditorSection,
      label: $_('routeEditor.builder.processing'),
      icon: 'M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10',
      badge: '',
    },
    {
      id: 'policy'     as RouteEditorSection,
      label: $_('routeEditor.builder.policy'),
      icon: 'M9 12l2 2 4-4m5.618-4.016A9 9 0 112.683 13.317',
      badge: (route.rate_limit?.enabled || route.cors?.enabled) ? '✓' : '',
    },
    {
      id: 'response'   as RouteEditorSection,
      label: $_('routeEditor.builder.response'),
      icon: 'M14 5l7 7m0 0l-7 7m7-7H3',
      badge: (route.response_rules?.some((r) => r.enabled) || route.direct_response?.enabled || route.redirect?.enabled) ? '✓' : '',
    },
    {
      id: 'plugins'    as RouteEditorSection,
      label: $_('routeEditor.builder.plugins'),
      icon: 'M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a2 2 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a2 2 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 011-1h1a2 2 0 100-4H7a1 1 0 01-1-1V7a1 1 0 011-1h3a1 1 0 001-1V4z',
      // "×N" so "Plugins" + "2" doesn't read as "Plugins #2"
      badge: route.plugins?.length ? `×${route.plugins.length}` : '',
    },
    {
      id: 'review'     as RouteEditorSection,
      label: $_('routeEditor.builder.review'),
      icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4',
      badge: '',
    },
  ]));
</script>

<div class="min-h-0 flex-1 flex flex-col" style:--editor-breadcrumb-height={`${breadcrumbHeight}px`} style:--editor-actions-height={`${actionsHeight}px`}>
  <!-- ===== Breadcrumb ============================================ -->
  <div class="border-b border-carbon-600 bg-carbon-900/70 backdrop-blur sticky top-[var(--app-header-height)] z-30" bind:offsetHeight={breadcrumbHeight}>
    <div class="nx-page py-3">
      <nav class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-label uppercase tracking-command sm:flex-nowrap">
        <button type="button" class="hidden shrink-0 text-zinc-500 hover:text-nexus-300 transition-colors sm:inline-flex" onclick={() => (window.location.hash = '/')}>
          {$_('breadcrumb.home')}
        </button>
        <span class="hidden text-zinc-700 sm:inline">/</span>
        <button type="button" class="shrink-0 text-zinc-500 hover:text-nexus-300 transition-colors" onclick={() => (window.location.hash = '/routes')}>
          {$_('breadcrumb.routes')}
        </button>
        <span class="text-zinc-700">/</span>
        <span class="contents text-nexus-300 sm:flex sm:min-w-0 sm:items-center sm:gap-2">
          <span class="shrink-0">{isEditMode ? $_('breadcrumb.editRoute') : $_('breadcrumb.newRoute')}</span>
          {#if isEditMode}
            <code class="w-full min-w-0 select-all break-all whitespace-normal px-1.5 py-0.5 border border-carbon-500 bg-carbon-900 text-zinc-300 normal-case sm:w-auto sm:truncate" title={originalPath}>{originalPath}</code>
          {/if}
        </span>
      </nav>
    </div>
  </div>

  {#if loading}
    <LoadingIndicator label="LOADING ROUTE" class="flex-1" height="none" />
  {:else}
    <div class="nx-page flex flex-col lg:flex-row gap-4 pt-4 sm:pt-6 pb-[calc(var(--editor-actions-height)+1rem)] sm:pb-[calc(var(--editor-actions-height)+1.5rem)]">
      <!-- ===== Side nav =========================================== -->
      <EditorNavigation
        items={navItems}
        {activeSection}
        onselect={selectSection}
        title={$_('routeEditor.builderTitle')}
        tag={$_('routeEditor.builderNavTag')}
        testId="builder-nav"
        itemTestIdPrefix="route-nav"
        shortcuts={{
          title: $_('shortcuts.title'), tag: $_('shortcuts.tag'),
          save: $_('shortcuts.save'), switchSection: $_('shortcuts.switchSection'), cancel: $_('shortcuts.cancel'),
        }}
      >
        {#snippet betweenPanels()}
          {#if !isEditMode}
            <Button variant="ghost" class="w-full justify-center" onclick={() => (showTemplates = true)}>
              <svg viewBox="0 0 24 24" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              {$_('routeEditor.useTemplate')}
            </Button>
          {/if}
        {/snippet}
      </EditorNavigation>

      <!-- ===== Content panel ===================================== -->
      <section class="flex-1 min-w-0 space-y-4">
        {#if handoffMessage}<div role="status" class="border-l-2 border-nexus-500 bg-carbon-800 px-3 py-2 text-sm text-zinc-200" data-testid="route-handoff-notice">{handoffMessage}</div>{/if}
        {#if handoffError && !$isLoading}<div role="alert" class="border-l-2 border-amber-500 bg-carbon-800 px-3 py-2 text-sm text-amber-300" data-testid="route-handoff-error">{handoffErrorText(handoffError)}</div>{/if}
        {#if conflictMessage}<div role="alert" class="flex flex-wrap items-center gap-3 border-l-2 border-amber-500 bg-carbon-800 px-3 py-2 text-sm text-amber-300" data-testid="route-stale-warning"><span class="flex-1">{conflictMessage}</span><Button variant="ghost" size="sm" disabled={reloading} onclick={requestReload}>{$_('routeEditor.reload')}</Button></div>{/if}
        {#if activeSection === 'match'}
          <PanelCard title={$_('routeEditor.builder.match')} tag="MA-01">
            <div data-testid="section-match" class="space-y-5">
              <BasicInfoSection bind:route {errors} showOnly="path" />
              <BasicInfoSection bind:route {errors} showOnly="rewrite" />
            </div>
          </PanelCard>

        {:else if activeSection === 'target'}
          <div data-testid="route-target-section" data-testid-section="target" class="space-y-4">
            <UpstreamTargetSection
              bind:route
              {errors}
              {weightErrors}
              bind:services
            />
          </div>

        {:else if activeSection === 'forward'}
          <div data-testid="section-forward" class="space-y-4">
            <PanelCard title="WebSocket" tag={route.websocket?.enabled ? 'ENABLED' : 'IDLE'} stripe={route.websocket?.enabled ? 'orange' : 'zinc'}>
              <div class="space-y-3" data-testid="route-websocket-setting">
                <BSwitch checked={route.websocket?.enabled ?? false} onchange={(enabled) => (route.websocket = { enabled })} label={$_('routeEditor.enableWebsocket')} />
                <p class="text-xs text-zinc-500">{$_('routeEditor.websocketHelp')}</p>
                <p class="text-xs text-zinc-500">{$_('routeEditor.websocketBudgetHelp')}</p>
              </div>
            </PanelCard>
            <PanelCard title={$_('routeEditor.timeoutSettings')} tag="TO-01">
              <BasicInfoSection bind:route {errors} showOnly="timeouts" />
            </PanelCard>

            <PanelCard title={$_('routeEditor.retry')} tag={route.retry?.enabled ? 'ENABLED' : 'IDLE'} stripe={route.retry?.enabled ? 'orange' : 'zinc'}>
              <RetrySection bind:route />
            </PanelCard>
          </div>

        {:else if activeSection === 'processing'}
          <div data-testid="section-processing" class="space-y-4">
            <PanelCard title={$_('routeEditor.builder.processing')} tag="MOD">
              <ModificationSection bind:route />
              {#if baseline}{#key baseline.id}<RouteBodyPlan routeId={baseline.id} />{/key}{/if}
            </PanelCard>
          </div>

        {:else if activeSection === 'policy'}
          <div data-testid="section-policy" class="space-y-4">

            <PanelCard title={$_('routeEditor.cors')} tag={route.cors?.enabled ? 'ENABLED' : 'IDLE'} stripe={route.cors?.enabled ? 'orange' : 'zinc'}>
              <CorsSection bind:route />
            </PanelCard>

            <PanelCard title={$_('routeEditor.rateLimit')} tag={route.rate_limit?.enabled ? 'ENABLED' : 'IDLE'} stripe={route.rate_limit?.enabled ? 'orange' : 'zinc'}>
              <RateLimitSection bind:route />
            </PanelCard>
          </div>

        {:else if activeSection === 'response'}
          <div data-testid="section-response">
            <DirectResponseSection bind:route />
          </div>

        {:else if activeSection === 'plugins'}
          <PluginEditor bind:plugins={route.plugins} scope="route" title={$_('routeEditor.builder.plugins')}
            scopeId={baseline?.id ?? ''} canNavigateToSettings={canNavigateToPluginSettings}
            settingsBlockedReason={pluginSettingsBlockedReason} catalog={pluginCatalog}
            {redactionCatalog} {saving} bind:sample bind:pendingRedactionRules />

        {:else if activeSection === 'review'}
          <div data-testid="section-review" class="space-y-4">
            <PanelCard title={$_('routeEditor.builder.match')} tag="REVIEW">
              <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <span class="nx-label-sm block mb-1">{$_('routes.path')}</span>
                  <code class="font-mono text-sm text-zinc-100">{route.path || '—'}</code>
                </div>
                {#if route.path_rewrite && Object.keys(route.path_rewrite).length > 0}
                  <div>
                    <span class="nx-label-sm block mb-1">{$_('routeEditor.pathRewrite')}</span>
                    <div class="space-y-1">
                      {#each Object.entries(route.path_rewrite) as [pattern, replacement]}
                        <div class="font-mono text-label border border-carbon-600 bg-carbon-900/60 px-2 py-1 flex items-center gap-2">
                          <span class="text-zinc-200">{pattern}</span>
                          <svg viewBox="0 0 24 24" class="h-3 w-3 text-zinc-500" fill="none" stroke="currentColor" stroke-width="2">
                            <path stroke-linecap="round" stroke-linejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
                          </svg>
                          <span class="text-nexus-300">{replacement}</span>
                        </div>
                      {/each}
                    </div>
                  </div>
                {/if}
              </div>
            </PanelCard>

            <PanelCard title={$_('routeEditor.review.requestConfiguration')} tag="REVIEW">
              <div class="space-y-3">
                {#if (route.request?.headers && Object.keys(route.request?.headers).length > 0) || (route.request?.body && Object.keys(route.request?.body).length > 0) || (route.request?.query && Object.keys(route.request?.query).length > 0)}
                  <div>
                    <span class="nx-label-sm block mb-1.5">{$_('routeEditor.builder.processing')}</span>
                    <div class="flex flex-wrap gap-1.5">
                      {#if route.request?.headers && Object.keys(route.request?.headers).length > 0}
                        <StatusBadge variant="muted">{$_('routeEditor.review.headersModification')}</StatusBadge>
                      {/if}
                      {#if route.request?.body && Object.keys(route.request?.body).length > 0}
                        <StatusBadge variant="muted">{$_('routeEditor.review.bodyModification')}</StatusBadge>
                      {/if}
                      {#if route.request?.query && Object.keys(route.request?.query).length > 0}
                        <StatusBadge variant="muted">{$_('routeEditor.review.queryModification')}</StatusBadge>
                      {/if}
                    </div>
                  </div>
                {/if}

                <div>
                  <span class="nx-label-sm block mb-1.5">{$_('routeEditor.builder.forward')}</span>
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <span class="nx-field-label block mb-1">{$_('routeEditor.requestTimeoutMs')}</span>
                      <span class="nx-display text-sm text-zinc-200">{route.timeouts?.request_ms ?? DEFAULT_REQUEST_MS}</span>
                      {#if route.timeouts?.request_ms === undefined}<span class="ml-2 text-sm text-zinc-400">{$_('routeEditor.review.defaultValue')}</span>{/if}
                    </div>
                    <div>
                      <span class="nx-field-label block mb-1">{$_('routeEditor.firstResponseMs')}</span>
                      {#if route.timeouts?.first_response_ms !== undefined}
                        <span class="nx-display text-sm text-zinc-200">{route.timeouts.first_response_ms}</span>
                      {:else}
                        <span class="text-sm text-zinc-400">{$_('routeEditor.review.noAdditionalHeaderDeadline')}</span>
                      {/if}
                    </div>
                  </div>
                  <div class="mt-2">
                    {#if route.retry?.enabled}<StatusBadge variant="active" dot>{$_('routeEditor.review.retry')}</StatusBadge>{:else}<StatusBadge variant="muted">{$_('routeEditor.review.retry')}</StatusBadge>{/if}
                    {#if route.websocket?.enabled}<StatusBadge variant="active" dot>WebSocket</StatusBadge>{:else}<StatusBadge variant="muted">WebSocket</StatusBadge>{/if}
                  </div>
                </div>

                <div>
                  <span class="nx-label-sm block mb-1.5">{$_('routeEditor.builder.policy')}</span>
                  <div class="flex flex-wrap gap-1.5">
                    {#if route.cors?.enabled}<StatusBadge variant="active" dot>{$_('routeEditor.review.cors')}</StatusBadge>{:else}<StatusBadge variant="muted">{$_('routeEditor.review.cors')}</StatusBadge>{/if}
                    {#if route.rate_limit?.enabled}<StatusBadge variant="active" dot>{$_('routeEditor.review.rateLimit')}</StatusBadge>{:else}<StatusBadge variant="muted">{$_('routeEditor.review.rateLimit')}</StatusBadge>{/if}
                  </div>
                </div>

                {#if route.plugins && route.plugins.length > 0}
                  <div>
                    <span class="nx-label-sm block mb-1.5">{$_('routeEditor.builder.plugins')}</span>
                    <div class="flex flex-wrap gap-1">
                      {#each route.plugins as plugin}
                        <StatusBadge variant="info">
                          {reviewPluginName(getPluginBindingName(plugin))}
                        </StatusBadge>
                      {/each}
                    </div>
                  </div>
                {/if}
              </div>
            </PanelCard>

            <PanelCard title={$_('routeEditor.builder.target')} tag="REVIEW">
              <div class="overflow-x-auto"><ServiceTargets service={route} {services} /></div>
            </PanelCard>

            <PanelCard title={$_('routeEditor.builder.response')} tag="REVIEW">
              <div class="space-y-2">
                {#if route.direct_response?.enabled}
                  <div class="flex items-center gap-2">
                    <StatusBadge variant="online">{$_('routeEditor.review.directResponse')}</StatusBadge>
                    <span class="font-mono text-label text-zinc-400">{$_('routeEditor.review.status')}: {route.direct_response.status}</span>
                  </div>
                {/if}
                {#if route.redirect?.enabled}
                  <div class="flex items-center gap-2">
                    <StatusBadge variant="online">{$_('routeEditor.review.redirect')}</StatusBadge>
                    <span class="font-mono text-label text-zinc-400">{$_('routeEditor.review.url')}: {route.redirect.url} ({$_('routeEditor.review.status')}: {route.redirect.status ?? 302})</span>
                  </div>
                {/if}
                {#if route.response_rules && route.response_rules.some((r) => r.enabled)}
                  <div>
                    <span class="nx-label-sm block mb-1.5">{$_('routeEditor.review.responseRules')}</span>
                    <div class="space-y-1">
                      {#each route.response_rules.filter((r) => r.enabled) as rule}
                        <div class="border border-carbon-600 bg-carbon-900/60 px-2 py-1 flex justify-between items-center font-mono text-label">
                          <span class="text-zinc-200">{rule.path} ({rule.match_type ?? 'exact'})</span>
                          <StatusBadge variant="muted">{rule.type}</StatusBadge>
                        </div>
                      {/each}
                    </div>
                  </div>
                {/if}
                {#if !route.direct_response?.enabled && !route.redirect?.enabled && (!route.response_rules || !route.response_rules.some((r) => r.enabled))}
                  <span class="font-mono text-label uppercase tracking-command text-zinc-500">— {$_('routeEditor.review.noResponseRules')}</span>
                {/if}
              </div>
            </PanelCard>
          </div>
        {/if}
      </section>
    </div>
  {/if}

  <!-- ===== Bottom action bar ==================================== -->
  <div class="fixed bottom-0 right-0 left-[var(--app-sidebar-width,0px)] bg-carbon-950 border-t border-carbon-600 shadow-industrial-lg z-40" bind:offsetHeight={actionsHeight}>
    <div class="nx-page py-3">
      <div class="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div class="flex items-center gap-4 min-w-0">
          {#if allErrors.length > 0}
            <div class="flex items-center gap-2 min-w-0">
              <StatusDot status="danger" />
              <span class="font-mono text-label uppercase tracking-command text-red-300">
                {allErrors.length} {$_('validation.errors')}
              </span>
              <button class="font-mono text-2xs uppercase tracking-command text-zinc-400 hover:text-nexus-300 hover:underline transition-colors" onclick={() => (showValidationDetails = !showValidationDetails)} data-testid="route-validation-toggle">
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
          <Button variant="ghost" onclick={handleCancel} disabled={saving} data-testid="route-editor-back">
            {$_('common.back')}
          </Button>
          <Button disabled={!isValid || !actionsValid || saving || loading || reloading || !!conflictMessage} onclick={() => void handleSave()} data-testid="route-save-button">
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
        <div class="mt-3 border border-red-500/40 bg-red-500/5 px-3 py-2" data-testid="route-validation-message">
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

  <!-- Templates modal -->
  <RouteTemplates bind:showTemplates on:select={handleTemplateSelect} />

  <!-- Confirm dialog -->
  {#if showConfirmDialog}
    <ConfirmDialog
      open={true}
      title={confirmDialogTitle}
      message={confirmDialogMessage}
      confirmText={$_('confirmDialog.yes')}
      cancelText={$_('confirmDialog.no')}
      confirmVariant="default"
      on:confirm={handleConfirmYes}
      on:cancel={handleConfirmNo}
    />
  {/if}
  <RedactionReviewDialog
    bind:open={redactionReviewOpen}
    targetLabel={`${$_('outboundRedaction.route')} · ${route.path || originalPath}`}
    {before} {after} bind:sample catalog={redactionCatalog}
    pendingRules={pendingRedactionRules}
    busy={saving}
    onconfirm={() => void handleSave(true)}
    oncancel={() => { redactionReviewOpen = false; }}
  />
</div>
