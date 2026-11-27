<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { locale } from 'svelte-i18n';
  import AlertCircle from 'lucide-svelte/icons/alert-circle';
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import Info from 'lucide-svelte/icons/info';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import RouteIcon from 'lucide-svelte/icons/route';
  import Save from 'lucide-svelte/icons/save';
  import Search from 'lucide-svelte/icons/search';
  import Shield from 'lucide-svelte/icons/shield';
  import Unlink from 'lucide-svelte/icons/unlink';
  import { BSelect, LoadingIndicator, PanelCard, SectionDivider, StatusBadge, StatusDot, SystemAlertBar } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { confirmAction } from '$stores/confirmation';
  import { editorDirty } from '$stores/navigation-guard';
  import RedactionRulesEditor from './RedactionRulesEditor.svelte';
  import RequestBodyRedactionStats from './RequestBodyRedactionStats.svelte';
  import { loadRedactionRoutes, RedactionRouteConflictError, redactionConfigurationWrite, saveRedactionRouteBinding, type RedactionRouteBinding } from './route-bindings';

  let { pluginName = 'request-body-redaction' }: { pluginName?: string } = $props();
  const uid = $props.id();
  const pickerId = `${uid}-route`;

  const copy = $derived($locale?.startsWith('zh') ? {
    section: 'REQUEST BODY SANITIZATION',
    title: '请求脱敏',
    scopeBadge: '仅处理出站 JSON 字符串值',
    intro: '在转发上游前按路由规则替换 JSON 请求正文中的敏感字符串值，不改写键名、非字符串值、请求头或响应。',
    routesSection: '路由脱敏策略',
    routeList: '路由列表',
    route: '当前路由',
    switchRoute: '切换路由',
    choose: '选择路由',
    rules: '脱敏规则管线',
    ready: '已绑定',
    off: '已停用',
    unbound: '未绑定',
    unsaved: '未保存',
    synced: '配置已同步',
    filterAll: '全部',
    filterBound: '已绑定',
    filterUnbound: '未绑定',
    search: '搜索路由路径…',
    noMatch: '没有匹配的路由',
    resetFilter: '重置筛选',
    ruleCount: (n: number) => `${n} 条规则`,
    invalidRuleCount: '规则异常',
    summaryBound: (n: number) => `${n} 生效中`,
    summaryOff: (n: number) => `${n} 已停用`,
    summaryUnbound: (n: number) => `${n} 未绑定`,
    disabledNotice: '当前路由的脱敏绑定处于停用状态，保存规则后将自动重新启用。',
    bind: '绑定并保存规则',
    enable: '启用并保存规则',
    save: '保存规则',
    unbind: '解除绑定',
    cancel: '取消',
    keep: '继续编辑',
    discard: '放弃草稿',
    discardTitle: '放弃草稿？',
    discardMessage: '未保存的修改将丢失。',
    unbindTitle: '解除绑定？',
    unbindMessage: (path: string) => `解绑将删除 ${path} 的脱敏规则。`,
    loading: '正在加载路由配置…',
    noRoutesTitle: '尚无可用路由',
    noRoutes: '请先在路由管理中创建至少一条路由，再为其配置请求脱敏规则。',
    goRoutes: '前往路由管理',
    selectPromptTitle: '选择一条路由以配置规则',
    selectPrompt: '从左侧路由列表中选择需要脱敏的路由，独立管理其字面文本或 RE2 正则替换管线。',
    retry: '重试',
    refreshRoutes: '重载路由',
    saving: '保存中…',
    saved: '规则已保存，工作进程生效可能有短暂延迟。',
    removed: '解绑已保存，工作进程生效可能有短暂延迟。',
    loadError: '无法加载路由列表，请检查控制面状态后重试。',
    saveError: '保存结果未确认，请核对配置状态后再试。',
    conflict: '路由配置已被其他操作变更，本次修改未保存。',
    reload: '放弃草稿并重新加载',
    reloadClean: '重新加载路由',
    writeBlockedTitle: '上次配置写入结果未确认',
    writeBlocked: '请先前往「全局设置」核对当前发布状态，确认无误后再提交脱敏变更。',
    openSettings: '全局设置',
    fixHint: '请先补全或修正标记为红色的规则项',
    needRuleHint: '至少添加 1 条有效规则后可保存',
  } : {
    section: 'REQUEST BODY SANITIZATION',
    title: 'Request Redaction',
    scopeBadge: 'OUTBOUND JSON STRINGS ONLY',
    intro: 'Sanitize sensitive string values in outbound JSON request bodies per route before forwarding. Keys, primitives, headers, and responses remain untouched.',
    routesSection: 'Route Redaction Policies',
    routeList: 'Route Inventory',
    route: 'Active Route',
    switchRoute: 'Switch Route',
    choose: 'Select a route',
    rules: 'Redaction Pipeline',
    ready: 'Bound',
    off: 'Disabled',
    unbound: 'Unbound',
    unsaved: 'Unsaved',
    synced: 'Synced',
    filterAll: 'All',
    filterBound: 'Bound',
    filterUnbound: 'Unbound',
    search: 'Filter route path…',
    noMatch: 'No matching routes',
    resetFilter: 'Reset filter',
    ruleCount: (n: number) => `${n} ${n === 1 ? 'rule' : 'rules'}`,
    invalidRuleCount: 'Invalid',
    summaryBound: (n: number) => `${n} active`,
    summaryOff: (n: number) => `${n} disabled`,
    summaryUnbound: (n: number) => `${n} unbound`,
    disabledNotice: 'Redaction binding on this route is currently disabled. Saving rules will re-enable it.',
    bind: 'Bind & save rules',
    enable: 'Enable & save rules',
    save: 'Save rules',
    unbind: 'Unbind route',
    cancel: 'Cancel',
    keep: 'Keep editing',
    discard: 'Discard draft',
    discardTitle: 'Discard draft?',
    discardMessage: 'Unsaved changes will be lost.',
    unbindTitle: 'Unbind route?',
    unbindMessage: (path: string) => `Unbinding deletes the redaction rules for ${path}.`,
    loading: 'Loading route bindings…',
    noRoutesTitle: 'No routes available',
    noRoutes: 'Create a route in Route Management first, then return here to attach redaction rules.',
    goRoutes: 'Open Route Management',
    selectPromptTitle: 'Select a route to configure',
    selectPrompt: 'Pick a route from the inventory on the left to edit its ordered literal and RE2 regex rules.',
    retry: 'Retry',
    refreshRoutes: 'Reload routes',
    saving: 'Saving…',
    saved: 'Rules saved. Workers may take a moment to converge.',
    removed: 'Unbinding saved. Workers may take a moment to converge.',
    loadError: 'Could not load routes. Check the control plane and retry.',
    saveError: 'Save unconfirmed. Check configuration status before retrying.',
    conflict: 'The route configuration changed elsewhere. Nothing was saved.',
    reload: 'Discard draft & reload',
    reloadClean: 'Reload routes',
    writeBlockedTitle: 'Previous configuration write unconfirmed',
    writeBlocked: 'Verify publication status in Global Settings before submitting further redaction changes.',
    openSettings: 'Global Settings',
    fixHint: 'Resolve highlighted rule errors before saving',
    needRuleHint: 'Add at least 1 valid rule to save',
  });

  type RouteFilter = 'all' | 'bound' | 'unbound';

  let routes = $state<RedactionRouteBinding[]>([]);
  let selected = $state('');
  let pickerValue = $state('');
  let searchQuery = $state('');
  let filterState = $state<RouteFilter>('all');
  let draft = $state<unknown>(undefined);
  let invalid = $state(false);
  let revision = $state(0);
  let loading = $state(true);
  let saving = $state(false);
  let loadFailed = $state(false);
  let problem = $state<'conflict' | 'saveError' | null>(null);
  let notice = $state<'saved' | 'removed' | null>(null);

  const route = $derived(routes.find(item => item.id === selected));
  const dirty = $derived(!!route && JSON.stringify(draft) !== JSON.stringify(route.binding?.rules));
  const canSaveRules = $derived(Array.isArray(draft) && !!draft.length && !invalid && (dirty || route?.binding?.enabled === false));
  const writeBlocked = $derived($redactionConfigurationWrite.corrupt || !!($redactionConfigurationWrite.pending && !$redactionConfigurationWrite.pending.accepted));

  const activeBoundCount = $derived(routes.filter(r => r.binding?.enabled).length);
  const disabledBoundCount = $derived(routes.filter(r => r.binding && !r.binding.enabled).length);
  const boundTotalCount = $derived(activeBoundCount + disabledBoundCount);
  const unboundCount = $derived(routes.length - boundTotalCount);

  const filterOptions = $derived([
    { value: 'all' as const, label: copy.filterAll, count: routes.length },
    { value: 'bound' as const, label: copy.filterBound, count: boundTotalCount },
    { value: 'unbound' as const, label: copy.filterUnbound, count: unboundCount },
  ]);

  function handleFilterKeydown(event: KeyboardEvent, index: number) {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': nextIndex = (index + 1) % filterOptions.length; break;
      case 'ArrowLeft':
      case 'ArrowUp': nextIndex = (index - 1 + filterOptions.length) % filterOptions.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = filterOptions.length - 1; break;
      default: return;
    }
    event.preventDefault();
    filterState = filterOptions[nextIndex].value;
    ((event.currentTarget as HTMLButtonElement).parentElement?.children.item(nextIndex) as HTMLElement | null)?.focus();
  }

  const filteredRoutes = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    return routes.filter(item => {
      if (filterState === 'bound' && !item.binding) return false;
      if (filterState === 'unbound' && item.binding) return false;
      if (q && !item.path.toLowerCase().includes(q)) return false;
      return true;
    });
  });

  const mobileRouteOptions = $derived(routes.map(item => {
    const statusText = item.binding
      ? item.binding.enabled ? copy.ready : copy.off
      : copy.unbound;
    const countSuffix = item.binding && Array.isArray(item.binding.rules)
      ? ` · ${item.binding.rules.length}`
      : '';
    return {
      value: item.id,
      label: `${item.path}  [${statusText}${countSuffix}]`,
    };
  }));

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

  function routeStatusDot(item: RedactionRouteBinding): 'ok' | 'warn' | 'idle' {
    if (!item.binding) return 'idle';
    return item.binding.enabled ? 'ok' : 'warn';
  }

  function routeRuleSummary(item: RedactionRouteBinding): string {
    if (!item.binding) return copy.unbound;
    if (!Array.isArray(item.binding.rules)) return copy.invalidRuleCount;
    return copy.ruleCount(item.binding.rules.length);
  }

  function openRoute(id: string) {
    selected = id;
    pickerValue = id;
    draft = routes.find(item => item.id === id)?.binding?.rules;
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
      const fallback = result.find(item => item.binding?.enabled)?.id
        ?? result.find(item => item.binding)?.id
        ?? result[0]?.id
        ?? '';
      openRoute(result.some(item => item.id === selected) ? selected : fallback);
    } catch {
      if (mounted) loadFailed = true;
    } finally {
      if (mounted) loading = false;
    }
  }

  function confirmDiscard() {
    return confirmAction({
      title: copy.discardTitle,
      message: copy.discardMessage,
      confirmText: copy.discard,
      cancelText: copy.keep,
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

  async function reload() {
    if (dirty && !await confirmDiscard()) return;
    if (mounted) await refresh();
  }

  async function commit(unbind: boolean) {
    const baseline = route;
    if (!baseline || problem === 'conflict' || loading || saving || writeBlocked) return;
    if (unbind) {
      if (!baseline.binding || !await confirmAction({
        title: copy.unbindTitle,
        message: copy.unbindMessage(baseline.path),
        confirmText: copy.unbind,
        cancelText: copy.cancel,
      })) return;
      if (!mounted || route !== baseline || saving || loading || writeBlocked) return;
    } else if (!canSaveRules) return;

    saving = true;
    problem = null;
    notice = null;
    try {
      const result = await saveRedactionRouteBinding($state.snapshot(baseline), unbind ? null : $state.snapshot(draft) as unknown[]);
      if (!mounted || selected !== baseline.id) return;
      routes = routes.map(item => item.id === result.id ? result : item);
      openRoute(result.id);
      notice = unbind ? 'removed' : 'saved';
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
  <!-- Standard §5.2 Page Header -->
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="space-y-1.5">
      <div class="flex items-center gap-3">
        <span class="nx-stripe" aria-hidden="true"></span>
        <div class="flex flex-col leading-tight">
          <span class="nx-label">// {copy.section}</span>
          <h1 class="nx-display text-xl tracking-[0.02em] text-zinc-50">{copy.title}</h1>
        </div>
      </div>
      <p class="text-sm text-zinc-400">{copy.intro}</p>
    </div>

    <div class="flex flex-wrap items-center gap-2 self-start lg:self-center">
      <span class="inline-flex items-center gap-1.5 border border-carbon-600 bg-carbon-900 px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-command text-zinc-300">
        <Shield class="h-3.5 w-3.5 text-nexus-400" aria-hidden="true" />
        {copy.scopeBadge}
      </span>
      <Button variant="ghost" size="sm" disabled={loading || saving} onclick={reload}>
        <RefreshCw class="mr-1.5 h-3.5 w-3.5 {loading ? 'motion-safe:animate-spin' : ''}" aria-hidden="true" />
        {copy.refreshRoutes}
      </Button>
    </div>
  </header>

  <!-- Global Telemetry Strip -->
  <RequestBodyRedactionStats {pluginName} />

  <!-- Route Redaction Policies Section -->
  <section class="space-y-3" data-testid="request-body-redaction-bindings">
    <SectionDivider label={copy.routesSection}>
      <div slot="actions" class="hidden flex-wrap items-center gap-2 sm:flex">
        {#if routes.length > 0}
          <span class="nx-badge-active">{copy.summaryBound(activeBoundCount)}</span>
          {#if disabledBoundCount > 0}
            <span class="nx-badge-standby">{copy.summaryOff(disabledBoundCount)}</span>
          {/if}
          <span class="nx-badge-muted">{copy.summaryUnbound(unboundCount)}</span>
        {/if}
      </div>
    </SectionDivider>
    {#if routes.length > 0}
      <div class="flex flex-wrap items-center gap-2 sm:hidden">
        <span class="nx-badge-active">{copy.summaryBound(activeBoundCount)}</span>
        {#if disabledBoundCount > 0}
          <span class="nx-badge-standby">{copy.summaryOff(disabledBoundCount)}</span>
        {/if}
        <span class="nx-badge-muted">{copy.summaryUnbound(unboundCount)}</span>
      </div>
    {/if}

    {#if writeBlocked}
      <SystemAlertBar tone="warn" title={copy.writeBlockedTitle} subtitle={copy.writeBlocked}>
        <a slot="action" href="/#/config" class="nx-btn-ghost nx-btn-sm">{copy.openSettings}</a>
      </SystemAlertBar>
    {/if}

    {#if loadFailed && !routes.length}
      <PanelCard title={copy.routeList} tag="ERROR" stripe="red">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-2.5 text-sm text-red-300" role="alert">
            <AlertCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{copy.loadError}</span>
          </div>
          <Button variant="outline" size="sm" onclick={reload} disabled={loading}>{copy.retry}</Button>
        </div>
      </PanelCard>
    {:else if loading && !routes.length}
      <PanelCard title={copy.routeList} tag="LOADING">
        <LoadingIndicator label={copy.loading} size="md" height="sm" />
      </PanelCard>
    {:else if !routes.length}
      <PanelCard title={copy.noRoutesTitle} tag="EMPTY" stripe="zinc">
        <div class="flex flex-col items-center justify-center gap-3 py-10 text-center">
          <span class="flex h-12 w-12 items-center justify-center border border-carbon-500 bg-carbon-900 text-zinc-400">
            <RouteIcon class="h-5 w-5" aria-hidden="true" />
          </span>
          <div class="max-w-md space-y-1">
            <p class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">{copy.noRoutesTitle}</p>
            <p class="text-sm text-zinc-400">{copy.noRoutes}</p>
          </div>
          <a href="/#/routes" class="nx-btn-primary mt-1">{copy.goRoutes}</a>
        </div>
      </PanelCard>
    {:else}
      {#if loadFailed}
        <div role="alert" class="flex flex-wrap items-center justify-between gap-2 border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          <span>{copy.loadError}</span>
          <Button variant="ghost" size="sm" onclick={reload} disabled={loading}>{copy.retry}</Button>
        </div>
      {/if}

      <!-- Mobile & Tablet Route Switcher (< lg) -->
      <div class="lg:hidden">
        <PanelCard title={copy.switchRoute} tag={`${boundTotalCount} / ${routes.length}`}>
          <div>
            <label for={pickerId} class="sr-only">{copy.switchRoute}</label>
            <BSelect
              id={pickerId}
              searchable
              ariaLabel={copy.switchRoute}
              placeholder={copy.choose}
              bind:value={pickerValue}
              searchLabels={{ search: copy.search, empty: copy.noMatch }}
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
          <PanelCard title={copy.routeList} tag={`${boundTotalCount} / ${routes.length}`} flush>
            <div class="space-y-2.5 border-b border-carbon-600 bg-carbon-900/50 p-3">
              <div class="relative">
                <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" aria-hidden="true" />
                <input
                  type="text"
                  class="nx-input pl-9"
                  bind:value={searchQuery}
                  placeholder={copy.search}
                  aria-label={copy.search}
                />
              </div>
              <div
                role="radiogroup"
                aria-label={copy.routeList}
                class="grid grid-cols-3 border border-carbon-600 bg-carbon-900"
              >
                {#each filterOptions as opt, index (opt.value)}
                  {@const active = filterState === opt.value}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    tabindex={active ? 0 : -1}
                    class="flex items-center justify-center gap-1 whitespace-nowrap px-2 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-command transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-nexus-500 {active ? 'bg-nexus-500 text-black' : 'text-zinc-400 hover:bg-carbon-700 hover:text-nexus-300'}"
                    onclick={() => { filterState = opt.value; }}
                    onkeydown={event => handleFilterKeydown(event, index)}
                  >
                    <span>{opt.label}</span>
                    <span class="tabular-nums {active ? 'text-black/75' : 'text-zinc-500'}">{opt.count}</span>
                  </button>
                {/each}
              </div>
            </div>

            {#if filteredRoutes.length === 0}
              <div class="space-y-2.5 px-4 py-8 text-center">
                <p class="text-xs text-zinc-400">{copy.noMatch}</p>
                <Button
                  variant="ghost"
                  size="sm"
                  onclick={() => { searchQuery = ''; filterState = 'all'; }}
                >
                  {copy.resetFilter}
                </Button>
              </div>
            {:else}
              <div class="max-h-[600px] overflow-y-auto" role="listbox" aria-label={copy.routeList}>
                {#each filteredRoutes as item (item.id)}
                  {@const isSelected = item.id === selected}
                  <button
                    id={`${uid}-row-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={loading || saving}
                    onclick={() => selectRoute(item.id)}
                    class="nx-row w-full cursor-pointer gap-3 text-left disabled:cursor-not-allowed disabled:opacity-60 {isSelected ? 'nx-row-active' : ''}"
                  >
                    <div class="flex min-w-0 flex-1 items-center gap-2.5">
                      <StatusDot status={routeStatusDot(item)} />
                      <div class="min-w-0 flex-1">
                        <div class="truncate font-mono text-xs font-medium {isSelected ? 'text-nexus-300' : 'text-zinc-100'}" title={item.path}>
                          {item.path}
                        </div>
                        <div class="mt-0.5 font-mono text-[10px] text-zinc-500">
                          {routeRuleSummary(item)}
                        </div>
                      </div>
                    </div>

                    <div class="flex shrink-0 items-center gap-1.5">
                      {#if isSelected && dirty}
                        <span class="border border-nexus-500/60 bg-nexus-500/15 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-chiseled text-nexus-300">
                          {copy.unsaved}
                        </span>
                      {:else if item.binding?.enabled}
                        <span class="nx-feature-tag border-emerald-500/40 bg-emerald-500/10 text-emerald-300">{copy.ready}</span>
                      {:else if item.binding}
                        <span class="nx-feature-tag border-amber-500/40 bg-amber-500/10 text-amber-300">{copy.off}</span>
                      {/if}
                    </div>
                  </button>
                {/each}
              </div>
            {/if}
          </PanelCard>
        </div>

        <!-- Right Workbench: Selected Route Rule Pipeline -->
        <div class="min-w-0">
          {#if route}
            <PanelCard title={copy.route}>
              <code
                slot="title-extra"
                class="ml-1 truncate border border-carbon-600 bg-carbon-950 px-2 py-0.5 font-mono text-xs font-medium normal-case tracking-normal text-zinc-100"
                title={route.path}
              >{route.path}</code>
              <div slot="actions" class="flex flex-wrap items-center gap-2">
                {#if dirty}
                  <StatusBadge variant="online">{copy.unsaved}</StatusBadge>
                {/if}
                <StatusBadge
                  variant={route.binding?.enabled ? 'active' : route.binding ? 'standby' : 'muted'}
                  dot
                >
                  {route.binding ? route.binding.enabled ? copy.ready : copy.off : copy.unbound}
                </StatusBadge>
              </div>

              <div class="space-y-4">
                {#if problem}
                  <div role="alert" class="flex items-start gap-2.5 border-l-2 border-red-500 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                    <AlertCircle class="mt-0.5 h-4 w-4 shrink-0 text-red-400" aria-hidden="true" />
                    <span>{copy[problem]}</span>
                  </div>
                {/if}

                {#if notice}
                  <div role="status" class="flex items-start gap-2.5 border-l-2 border-emerald-500 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-200">
                    <CheckCircle2 class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                    <span>{copy[notice]}</span>
                  </div>
                {/if}

                {#if route.binding && !route.binding.enabled && !problem}
                  <div role="status" class="flex items-start gap-2.5 border-l-2 border-amber-500 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-200">
                    <Info class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                    <span>{copy.disabledNotice}</span>
                  </div>
                {/if}

                <div inert={saving || loading}>
                  {#key revision}
                    <RedactionRulesEditor
                      value={draft}
                      label={copy.rules}
                      onchange={rules => { draft = rules; notice = null; }}
                      onvalidate={value => { invalid = value; }}
                    />
                  {/key}
                </div>
              </div>

              <div slot="foot" class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-2">
                  {#if route.binding && problem !== 'conflict'}
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={saving || loading || writeBlocked}
                      onclick={() => commit(true)}
                    >
                      <Unlink class="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {copy.unbind}
                    </Button>
                  {/if}
                </div>

                <div class="flex flex-wrap items-center gap-2.5">
                  {#if problem !== 'conflict' && !saving && !loading && !canSaveRules}
                    {#if Array.isArray(draft) && draft.length > 0 && invalid}
                      <span class="font-mono text-[11px] text-red-300">{copy.fixHint}</span>
                    {:else if dirty && (!Array.isArray(draft) || draft.length === 0)}
                      <span class="font-mono text-[11px] text-zinc-400">{copy.needRuleHint}</span>
                    {:else if !dirty && route.binding?.enabled}
                      <span class="font-mono text-[10px] uppercase tracking-command text-zinc-500">{copy.synced}</span>
                    {/if}
                  {/if}

                  {#if problem === 'conflict'}
                    <Button variant="outline" disabled={saving || loading} onclick={reload}>
                      <RefreshCw class="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {dirty ? copy.reload : copy.reloadClean}
                    </Button>
                  {:else}
                    {#if dirty}
                      <Button variant="ghost" disabled={saving || loading} onclick={() => openRoute(selected)}>
                        {copy.discard}
                      </Button>
                    {/if}
                    <Button
                      disabled={!canSaveRules || saving || loading || writeBlocked}
                      onclick={() => commit(false)}
                    >
                      <Save class="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      {saving ? copy.saving : !route.binding ? copy.bind : route.binding.enabled ? copy.save : copy.enable}
                    </Button>
                  {/if}
                </div>
              </div>
            </PanelCard>
          {:else}
            <PanelCard title={copy.rules} stripe="zinc">
              <div class="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
                <RouteIcon class="h-6 w-6 text-zinc-500" aria-hidden="true" />
                <p class="font-mono text-xs font-bold uppercase tracking-command text-zinc-200">{copy.selectPromptTitle}</p>
                <p class="max-w-sm text-sm text-zinc-400">{copy.selectPrompt}</p>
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
