<script lang="ts">
  import { Button, buttonVariants } from '$components/ui/button';
  import { Input } from '$components/ui/input';
  import { cn } from '$utils';
  let { pluginName = "request-logs" }: { pluginName?: string; apiBase?: string } = $props();
  import { defaultLogFilters, countLogFilters } from '$components/domain/log/filter-state';
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { _ } from '$i18n';
  import { queryChains, exportLogs, type ChainEntry, type LogQueryParams, type ResultState, type TransportType, type RequestLogScope } from '$api/logs';
  import { RESULT_STATES, resultStateTone, listResultPresentation, transportTypeLabel, httpStatusLabel, parseStatusFilter } from '$components/domain/log/outcomes';
  import ChainDetailModal from '$components/domain/log/ChainDetailModal.svelte';
  import { BSwitch, LoadingIndicator, PanelCard, BDropdownAction } from '$components/industrial';
  import { BSelect as Select } from '$components/industrial';
  import { toast } from '$stores/toast';
  import * as Sheet from '$components/ui/sheet';
  import { ChevronDown, Download, Menu, RefreshCw, Search, Settings, SlidersHorizontal } from 'lucide-svelte';

  // ---- Select option arrays (i18n-safe, constructed in reactive blocks) ----
import { isLoading } from 'svelte-i18n';

function onTransportTypeChange(value: string | string[]) {
  if (Array.isArray(value)) return;
  transportTypeFilter = value === 'http' || value === 'websocket' ? value : undefined;
}

function onScopeChange(value: string | string[]) {
  if (Array.isArray(value)) return;
  scopeFilter = value === 'request' || value === 'connection' ? value : undefined;
}

const exportItems = [
  { value: 'json', label: 'JSON' },
  { value: 'csv', label: 'CSV' },
];

function onResultSelectChange(value: string | string[]) {
  if (Array.isArray(value)) return;
  resultStateFilter = RESULT_STATES.includes(value as ResultState) ? (value as ResultState) : undefined;
}

function onExportSelect(format: string) {
  if (format === 'json' || format === 'csv') {
    handleExport(format);
  }
}

  // 查询参数
  let page = $state(1);
  let limit = 50;
  let searchTerm = $state('');
  let searchInput = $state<HTMLInputElement>();
  let method = $state('');
  let statusFilter = $state('');
  let resultStateFilter: ResultState | undefined = $state(undefined);
  let transportTypeFilter: TransportType | undefined = $state(undefined);
  let scopeFilter: RequestLogScope | undefined = $state(undefined);
  let requestTypeFilter = $state('');
  let sortBy: 'timestamp' | 'duration' | 'status' = $state('timestamp');
  let sortOrder: 'asc' | 'desc' = $state('desc');
  let hasRetryFilter: boolean | undefined = $state(undefined);

  // 时间范围过滤
  let timeRangeType: 'all' | 'recent' | 'custom' = $state('recent');
  let recentHours = $state(1);
  let customStartTime = $state('');
  let customEndTime = $state('');

  // 数据
  let logs: ChainEntry[] = $state([]);
  let total = $state(0);
  let totalPages = $state(0);
  let loading = $state(true);
  let error: string | null = $state(null);

  // 详情模态框
  let selectedChain: ChainEntry | null = $state(null);
  const detailIndex = $derived(logs.findIndex((entry) => entry.chainId === selectedChain?.chainId));

  function navigateDetail(offset: number) {
    if (detailIndex < 0) return;
    const next = logs[detailIndex + offset];
    if (next) selectedChain = next;
  }

  let showDetailModal = $state(false);
  let detailTrigger: HTMLElement | null = null;
  let mobileActionsOpen = $state(false);

  // 自动刷新配置
  let autoRefreshEnabled = $state(true);
  let refreshInterval: '5s' | '10s' | '30s' | '60s' = $state('30s');
  let refreshTimer: number | null = null;
  let lastRefreshTime: number = $state(0);
  let backgroundRefreshing = false;
  let backgroundPageCorrection: number | null = null;

  // 刷新间隔映射（毫秒）
  const REFRESH_INTERVALS = {
    '5s': 5000,
    '10s': 10000,
    '30s': 30000,
    '60s': 60000
  };

  // 用于追踪过滤条件是否改变（避免响应式依赖冲突）
  let lastFilters = '';
  let mounted = $state(false);
  let loadSerial = 0;

  // 加载日志
  async function loadLogs(background = false) {
    if (background && (loading || backgroundRefreshing || !autoRefreshEnabled || document.visibilityState !== 'visible')) return;
    if (background) backgroundRefreshing = true;
    const serial = ++loadSerial;
    try {
      if (!background) {
        loading = true;
        error = null;
      }

      const params: LogQueryParams = {
        page,
        limit,
        sortBy,
        sortOrder,
      };

      // 搜索词
      if (searchTerm.trim()) {
        params.searchTerm = searchTerm.trim();
      }

      // 方法过滤
      if (method) {
        params.method = method;
      }

      // 状态过滤
      if (statusFilter) {
        params.status = parseStatusFilter(statusFilter);
      }

      // 结果过滤
      if (scopeFilter !== undefined) params.scope = scopeFilter;
      if (transportTypeFilter !== undefined) params.transportType = transportTypeFilter;
      if (resultStateFilter !== undefined) {
        params.resultState = resultStateFilter;
      }

      // 请求类型过滤
      if (requestTypeFilter) {
        params.requestType = requestTypeFilter as 'final' | 'retry' | 'recovery';
      }

      // Chain-only: 仅显示有重试
      if (hasRetryFilter !== undefined) {
        params.hasRetry = hasRetryFilter;
      }

      // 时间范围过滤
      if (timeRangeType === 'recent') {
        params.endTime = Date.now();
        params.startTime = Date.now() - recentHours * 60 * 60 * 1000;
      } else if (timeRangeType === 'custom') {
        if (customStartTime) {
          params.startTime = new Date(customStartTime).getTime();
        }
        if (customEndTime) {
          params.endTime = new Date(customEndTime).getTime();
        }
      }

      const result = await queryChains(params);
      if (serial !== loadSerial) return;
      error = null;
      total = result.total;
      totalPages = result.totalPages;
      lastRefreshTime = Date.now();
      const lastPage = Math.max(1, totalPages);
      if (page > lastPage) {
        backgroundPageCorrection = background ? lastPage : null;
        page = lastPage;
        return;
      }
      logs = result.data;
    } catch (e: any) {
      if (serial !== loadSerial || background) return;
      error = e.message === 'logs.invalidStatus' ? $_('logs.invalidStatus') : e.message;
    } finally {
      if (background) backgroundRefreshing = false;
      else if (serial === loadSerial) loading = false;
    }
  }

  // 导出日志
  async function handleExport(format: 'json' | 'csv') {
    try {
      const params: LogQueryParams = {};

      if (searchTerm.trim()) {
        params.searchTerm = searchTerm.trim();
      }
      if (method) {
        params.method = method;
      }
      if (statusFilter) {
        params.status = parseStatusFilter(statusFilter);
      }
      if (scopeFilter !== undefined) params.scope = scopeFilter;
      if (transportTypeFilter !== undefined) params.transportType = transportTypeFilter;
      if (resultStateFilter !== undefined) {
        params.resultState = resultStateFilter;
      }
      if (requestTypeFilter) {
        params.requestType = requestTypeFilter as 'final' | 'retry' | 'recovery';
      }

      if (hasRetryFilter !== undefined) params.hasRetry = hasRetryFilter;

      // 时间范围
      if (timeRangeType === 'recent') {
        params.endTime = Date.now();
        params.startTime = Date.now() - recentHours * 60 * 60 * 1000;
      } else if (timeRangeType === 'custom') {
        if (customStartTime) {
          params.startTime = new Date(customStartTime).getTime();
        }
        if (customEndTime) {
          params.endTime = new Date(customEndTime).getTime();
        }
      }

      const blob = await exportLogs(params, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `access-logs-${Date.now()}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      toast.show(`Export failed: ${e.message}`, 'error');
    }
  }

  // 查看详情
  function viewDetail(chain: ChainEntry, trigger: HTMLElement) {
    detailTrigger = trigger;
    selectedChain = chain;
    showDetailModal = true;
  }

  // 格式化时间
  function formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleString();
  }

  // 格式化持续时间
  function formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
  }

  // 清除所有筛选
  function clearAllFilters() {
    ({ searchTerm, method, statusFilter, resultStateFilter, transportTypeFilter, scopeFilter, requestTypeFilter,
      hasRetryFilter, timeRangeType, recentHours, customStartTime, customEndTime,
      sortBy, sortOrder, page } = defaultLogFilters());
    if (mobileActionsOpen) {
      mobileActionsOpen = false;
    } else {
      searchInput.focus({ preventScroll: true });
    }
  }

  function clearFilter(reset: () => void) {
    reset();
    searchInput.focus({ preventScroll: true });
  }

  // 启动自动刷新
  function startAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
    }

    if (autoRefreshEnabled && document.visibilityState === 'visible') {
      const interval = REFRESH_INTERVALS[refreshInterval];
      refreshTimer = window.setInterval(() => {
        void loadLogs(true);
      }, interval);
    }
  }

  // 停止自动刷新
  function stopAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  // 手动刷新
  async function manualRefresh() {
    await loadLogs();
  }

  // 页面可见性变化处理
  function handleVisibilityChange() {
    if (document.visibilityState === 'visible') {
      // 页面恢复可见时，如果距离上次刷新超过间隔，立即刷新
      const elapsed = Date.now() - lastRefreshTime;
      const interval = REFRESH_INTERVALS[refreshInterval];
      if (autoRefreshEnabled && elapsed >= interval) {
        void loadLogs(true);
      }
      if (autoRefreshEnabled) {
        startAutoRefresh();
      }
    } else {
      // 页面不可见时暂停刷新
      stopAutoRefresh();
    }
  }

  onMount(() => {
    // 恢复刷新配置
    const savedInterval = localStorage.getItem('logsRefreshInterval');
    if (savedInterval && savedInterval in REFRESH_INTERVALS) {
      refreshInterval = savedInterval as typeof refreshInterval;
    }

    const savedAutoRefresh = localStorage.getItem('logsAutoRefresh');
    if (savedAutoRefresh !== null) {
      autoRefreshEnabled = savedAutoRefresh === 'true';
    }

    // 支持从拓扑等视图按 URL 参数预填请求链筛选条件
    if (typeof window !== 'undefined') {
      const hash = window.location.hash;
      const qIndex = hash.indexOf('?');
      if (qIndex >= 0) {
        const params = new URLSearchParams(hash.slice(qIndex + 1));
        const qSearch = params.get('searchTerm')?.trim();
        const qStatus = params.get('status')?.trim();
        const qHours = Number(params.get('hours'));
        if (qSearch) searchTerm = qSearch;
        if (qStatus) statusFilter = qStatus;
        if (Number.isFinite(qHours) && qHours > 0) {
          timeRangeType = 'recent';
          recentHours = qHours;
        }
      }
    }

    mounted = true;

    // 监听页面可见性变化
    document.addEventListener('visibilitychange', handleVisibilityChange);
  });

  onDestroy(() => {
    loadSerial++;
    stopAutoRefresh();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  });

let scopeOptions = $derived($isLoading ? [] : [
  { value: '__all', label: $_('logs.scope.all') },
  { value: 'request', label: $_('logs.scope.request') },
  { value: 'connection', label: $_('logs.scope.connection') },
]);
let scopeSelectValue = $derived(scopeFilter ?? '__all');
let transportTypeOptions = $derived($isLoading ? [] : [
  { value: '__all', label: $_('logs.allTransportTypes') },
  { value: 'http', label: 'HTTP' },
  { value: 'websocket', label: 'WS' },
]);
let transportTypeSelectValue = $derived(transportTypeFilter ?? '__all');
let methodOptions = $derived($isLoading ? [] : [
  { value: '', label: $_('logs.allMethods') },
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'DELETE', label: 'DELETE' },
  { value: 'PATCH', label: 'PATCH' },
]);
let resultOptions = $derived($isLoading ? [] : [
  { value: '__all', label: $_('logs.resultStates.all') },
  ...RESULT_STATES.map(value => ({ value, label: $_(`logs.resultStates.${value}`) })),
]);
let resultSelectValue = $derived(resultStateFilter ?? '__all');
let requestTypeOptions = $derived($isLoading ? [] : [
  { value: '', label: $_('logs.requestType_all') },
  { value: 'final', label: $_('logs.requestType_final') },
  { value: 'retry', label: $_('logs.requestType_retry') },
  { value: 'recovery', label: $_('logs.requestType_recovery') },
]);
let timeRangeOptions = $derived($isLoading ? [] : [
  { value: 'all', label: $_('logs.allTime') },
  { value: 'recent', label: $_('logs.recentTime') },
  { value: 'custom', label: $_('logs.customTime') },
]);
let sortByOptions = $derived($isLoading ? [] : [
  { value: 'timestamp', label: $_('logs.sortByTimestamp') },
  { value: 'duration', label: $_('logs.sortByDuration') },
  { value: 'status', label: $_('logs.sortByStatus') },
]);
let sortOrderOptions = $derived($isLoading ? [] : [
  { value: 'desc', label: $_('logs.desc') },
  { value: 'asc', label: $_('logs.asc') },
]);
let refreshIntervalOptions = $derived($isLoading ? [] : [
  { value: '5s', label: $_('logs.refreshEvery5s') },
  { value: '10s', label: $_('logs.refreshEvery10s') },
  { value: '30s', label: $_('logs.refreshEvery30s') },
  { value: '60s', label: $_('logs.refreshEvery60s') },
]);
  $effect(() => {
    if (!mounted) return;
    if (autoRefreshEnabled) startAutoRefresh();
    else stopAutoRefresh();
    return stopAutoRefresh;
  });
  $effect(() => {
    if (!mounted) return;
    localStorage.setItem('logsRefreshInterval', refreshInterval);
    localStorage.setItem('logsAutoRefresh', String(autoRefreshEnabled));
  });
  // 计算激活的筛选条件数量
  let activeFiltersCount = $derived(countLogFilters({ searchTerm, method, statusFilter, resultStateFilter, transportTypeFilter, scopeFilter,
    requestTypeFilter, hasRetryFilter, timeRangeType, recentHours, customStartTime, customEndTime,
    sortBy, sortOrder, page }));
  let moreFiltersCount = $derived([
    requestTypeFilter,
    hasRetryFilter !== undefined,
    timeRangeType !== 'recent' || recentHours !== 1,
    sortBy !== 'timestamp' || sortOrder !== 'desc',
  ].filter(Boolean).length);
  let hasMoreFilters = $derived(moreFiltersCount > 0);
  // Reset pagination before dispatch, so a changed filter never queries a stale page.
  $effect(() => {
    if (!mounted) return;
    const filters = JSON.stringify({ limit, searchTerm, method, statusFilter, resultStateFilter, transportTypeFilter, scopeFilter,
      requestTypeFilter, hasRetryFilter, sortBy, sortOrder, timeRangeType, recentHours,
      customStartTime: timeRangeType === 'custom' ? customStartTime : '',
      customEndTime: timeRangeType === 'custom' ? customEndTime : '' });
    const changed = lastFilters !== '' && lastFilters !== filters;
    lastFilters = filters;
    if (changed) backgroundPageCorrection = null;
    if (changed && page !== 1) { page = 1; return; }
    // Track page even when the filters did not change.
    page;
    untrack(() => {
      const background = !changed && page === backgroundPageCorrection;
      backgroundPageCorrection = null;
      void loadLogs(background);
    });
  });
</script>

<div class="nx-page py-4 space-y-3" data-testid="page-logs">
  <header class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// REQUEST LOGS</span>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{$_('logs.title')}</h1>
      </div>
    </div>
    <div class="ml-auto flex flex-wrap items-center justify-end gap-2">
      <div class="hidden items-center gap-2 border-r border-carbon-600 pr-3 md:flex">
        <BDropdownAction width="w-64" align="end" triggerVariant="ghost">
          {#snippet trigger()}
            <span class={autoRefreshEnabled ? 'nx-dot-accent' : 'nx-dot-idle'} aria-hidden="true"></span>
            <span>{$_('logs.autoRefreshShort')}</span>
            {#if autoRefreshEnabled}<span class="tabular-nums text-nexus-300">{refreshInterval}</span>{/if}
          {/snippet}
          <div class="space-y-3 p-3">
            <BSwitch bind:checked={autoRefreshEnabled} label={$_('logs.autoRefresh')} class="w-full" />
            {#if autoRefreshEnabled}
              <div class="space-y-1">
                <span class="nx-field-label block">{$_('logs.refreshInterval')}</span>
                <Select options={refreshIntervalOptions} bind:value={refreshInterval} placeholder="30s" ariaLabel={$_('logs.refreshInterval')} />
              </div>
            {/if}
            {#if lastRefreshTime > 0}
              <div class="text-center text-xs text-zinc-500">
                {$_('logs.lastRefreshed')}: {new Date(lastRefreshTime).toLocaleTimeString()}
              </div>
            {/if}
          </div>
        </BDropdownAction>
        <Button variant="secondary" onclick={manualRefresh} pending={loading}>
          {#snippet icon()}<RefreshCw class="size-3.5" aria-hidden="true" />{/snippet}
          {$_('common.refresh')}
        </Button>
        <BDropdownAction items={exportItems} width="w-32" onselect={onExportSelect} triggerVariant="ghost">
          {#snippet trigger()}
            <Download class="h-3.5 w-3.5" aria-hidden="true" />
            <span>{$_('logs.export')}</span>
          {/snippet}
        </BDropdownAction>
      </div>
      <Button href={`/#/plugins/${pluginName}/settings`} variant="ghost" data-testid="request-logs-settings-link">
        <Settings class="size-3.5" aria-hidden="true" />
        {$isLoading ? '' : $_('redaction.logSettings')}
      </Button>
    </div>
  </header>

  <div class="space-y-2.5">
    <div class="flex flex-wrap items-center gap-2" role="group" aria-label={$_('logs.filters')}>
      <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-2">
        <div class="relative min-w-0 flex-1">
          <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
          <Input type="text" bind:ref={searchInput} bind:value={searchTerm} aria-label={$_('logs.searchTerm')}
            placeholder={$_('logs.searchPlaceholder')} class="pl-9" data-testid="logs-filter-path-input" />
        </div>
        <div class="flex shrink-0 items-center md:hidden">
          <Sheet.Root bind:open={mobileActionsOpen} preventScroll>
            <Sheet.Trigger class={cn(buttonVariants({ variant: 'ghost' }), 'shrink-0 whitespace-nowrap')}>
              <Menu class="h-3.5 w-3.5" aria-hidden="true" />
              {$_('logs.actions')}
              {#if activeFiltersCount > 0}<span class="font-mono text-2xs tabular-nums text-nexus-300">({activeFiltersCount})</span>{/if}
            </Sheet.Trigger>
            <Sheet.Content side="bottom" class="!max-h-[90dvh] !gap-0 !p-0 flex flex-col overflow-hidden" aria-describedby={undefined}
              closeLabel={$_('common.close')} closeClass="!right-2 !top-2 flex h-control-touch w-control-touch items-center justify-center"
              data-testid="logs-mobile-actions">
              <Sheet.Title class="shrink-0 border-b border-carbon-600 px-4 py-4 pr-14 font-mono text-sm font-semibold text-zinc-100">{$_('logs.actions')}</Sheet.Title>
              <div class="min-h-0 overflow-y-auto overscroll-contain px-4 py-3" data-testid="logs-mobile-actions-scroll">
                <div class="grid grid-cols-2 gap-x-3 gap-y-3">
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.scopeTitle')}</span>
                    <Select options={scopeOptions} value={scopeSelectValue} onchange={onScopeChange}
                      placeholder={$_('logs.scope.all')} ariaLabel={$_('logs.scopeTitle')} />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.transportType')}</span>
                    <Select options={transportTypeOptions} value={transportTypeSelectValue} onchange={onTransportTypeChange}
                      placeholder={$_('logs.allTransportTypes')} ariaLabel={$_('logs.transportType')} />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.method')}</span>
                    <Select options={methodOptions} bind:value={method} placeholder={$_('logs.allMethods')} ariaLabel={$_('logs.method')} />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <label for="logs-mobile-status" class="nx-field-label !text-xs !tracking-normal">{$_('logs.status')}</label>
                    <Input id="logs-mobile-status" type="text" bind:value={statusFilter} placeholder="200, 404, 5xx" />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.result')}</span>
                    <Select options={resultOptions} value={resultSelectValue} onchange={onResultSelectChange} placeholder={$_('logs.resultStates.all')} ariaLabel={$_('logs.result')} />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.requestTypeFilter')}</span>
                    <Select options={requestTypeOptions} bind:value={requestTypeFilter} placeholder={$_('logs.requestType_all')} ariaLabel={$_('logs.requestTypeFilter')} />
                  </div>
                  <div class="min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.timeRange')}</span>
                    <Select options={timeRangeOptions} bind:value={timeRangeType} placeholder={$_('logs.allTime')} ariaLabel={$_('logs.timeRange')} />
                  </div>
                  {#if timeRangeType === 'recent'}
                    <div class="col-span-2 min-w-0 space-y-1">
                      <label for="logs-mobile-hours" class="nx-field-label !text-xs !tracking-normal">{$_('logs.recentHours')}</label>
                      <Input id="logs-mobile-hours" type="number" bind:value={recentHours} min="1" />
                    </div>
                  {/if}
                  {#if timeRangeType === 'custom'}
                    <div class="col-span-2 min-w-0 space-y-1">
                      <label for="logs-mobile-start" class="nx-field-label !text-xs !tracking-normal">{$_('logs.startTime')}</label>
                      <Input id="logs-mobile-start" type="datetime-local" bind:value={customStartTime} class="min-w-0" />
                    </div>
                    <div class="col-span-2 min-w-0 space-y-1">
                      <label for="logs-mobile-end" class="nx-field-label !text-xs !tracking-normal">{$_('logs.endTime')}</label>
                      <Input id="logs-mobile-end" type="datetime-local" bind:value={customEndTime} class="min-w-0" />
                    </div>
                  {/if}
                  <div class="col-span-2 min-w-0 space-y-1">
                    <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.sortBy')}</span>
                    <div class="flex gap-2">
                      <Select options={sortByOptions} bind:value={sortBy} placeholder={$_('logs.sortByTimestamp')} ariaLabel={$_('logs.sortBy')} class="min-w-0 flex-1" />
                      <Select options={sortOrderOptions} bind:value={sortOrder} placeholder={$_('logs.desc')} ariaLabel={$_('logs.sortBy')} width="w-24 min-w-[6rem]" />
                    </div>
                  </div>
                </div>
                <div class="mt-3 flex items-center justify-between gap-2 border-t border-carbon-600 pt-3">
                  <span class="nx-field-label !text-xs !tracking-normal">{$_('logs.autoRefresh')}</span>
                  <div class="flex min-w-0 items-center gap-2">
                    <BSwitch bind:checked={autoRefreshEnabled} description={$_('logs.autoRefresh')} />
                    {#if autoRefreshEnabled}
                      <Select options={refreshIntervalOptions} bind:value={refreshInterval} placeholder="30s" ariaLabel={$_('logs.refreshInterval')} width="w-24" />
                    {/if}
                  </div>
                </div>
              </div>
              <div class="shrink-0 border-t border-carbon-600 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]" data-testid="logs-mobile-actions-footer">
                <div class="grid grid-cols-2 gap-2">
                  {#if activeFiltersCount > 0}
                    <Button variant="ghost" class="w-full" onclick={clearAllFilters}>{$_('logs.resetFilters')}</Button>
                  {/if}
                  <Button class={cn('w-full', activeFiltersCount === 0 && 'col-span-2')} onclick={manualRefresh} pending={loading}>
                    {$_('common.refresh')}
                  </Button>
                  <Button variant="ghost" class="w-full" onclick={() => handleExport('json')}>JSON</Button>
                  <Button variant="ghost" class="w-full" onclick={() => handleExport('csv')}>CSV</Button>
                </div>
              </div>
            </Sheet.Content>
          </Sheet.Root>
        </div>
      </div>

      <div class="hidden min-w-0 flex-wrap items-center gap-2 md:flex">
        <div class="inline-flex shrink-0" data-testid="logs-filter-scope-select">
          <Select options={scopeOptions} value={scopeSelectValue} onchange={onScopeChange} placeholder={$_('logs.scope.all')}
            ariaLabel={$_('logs.scopeTitle')} autoWidth class={scopeFilter ? 'ring-1 ring-nexus-500' : ''} />
        </div>
        <div class="inline-flex shrink-0" data-testid="logs-filter-type-select">
          <Select options={transportTypeOptions} value={transportTypeSelectValue} onchange={onTransportTypeChange}
            placeholder={$_('logs.allTransportTypes')} ariaLabel={$_('logs.transportType')} autoWidth
            class={transportTypeFilter ? 'ring-1 ring-nexus-500' : ''} />
        </div>
        <div class="inline-flex shrink-0" data-testid="logs-filter-method-select">
          <Select options={methodOptions} bind:value={method} placeholder={$_('logs.allMethods')}
            ariaLabel={$_('logs.method')} autoWidth class={method ? 'ring-1 ring-nexus-500' : ''} />
        </div>
        <Input type="text" bind:value={statusFilter} aria-label={$_('logs.status')}
          title={$_('logs.statusPlaceholder')} placeholder={$_('logs.statusShort')}
          class={cn('w-24 shrink-0', statusFilter && 'ring-1 ring-nexus-500')} />
        <Select options={resultOptions} value={resultSelectValue} onchange={onResultSelectChange}
          placeholder={$_('logs.resultStates.all')} ariaLabel={$_('logs.result')} autoWidth
          class={resultStateFilter !== undefined ? 'ring-1 ring-nexus-500' : ''} />
        <BDropdownAction width="w-96" align="end" triggerVariant={hasMoreFilters ? 'default' : 'ghost'}>
          {#snippet trigger()}
            <SlidersHorizontal class="h-3.5 w-3.5" aria-hidden="true" />
            <span>{$_('logs.moreFilters')}</span>
            {#if hasMoreFilters}<span class="font-mono text-2xs tabular-nums">({moreFiltersCount})</span>{/if}
            <ChevronDown class="h-3 w-3" aria-hidden="true" />
          {/snippet}
          <div class="grid grid-cols-2 gap-3 p-3">
            <div class="min-w-0 space-y-1">
              <span class="nx-field-label block">{$_('logs.requestTypeFilter')}</span>
              <Select options={requestTypeOptions} bind:value={requestTypeFilter} placeholder={$_('logs.requestType_all')}
                ariaLabel={$_('logs.requestTypeFilter')} />
            </div>
            <div class="min-w-0 space-y-1">
              <span class="nx-field-label block">{$_('logs.timeRange')}</span>
              <Select options={timeRangeOptions} bind:value={timeRangeType} placeholder={$_('logs.allTime')}
                ariaLabel={$_('logs.timeRange')} />
            </div>
            {#if timeRangeType === 'recent'}
              <label class="min-w-0 space-y-1">
                <span class="nx-field-label block">{$_('logs.recentHours')}</span>
                <Input type="number" bind:value={recentHours} min="1" />
              </label>
            {:else if timeRangeType === 'custom'}
              <label class="col-span-2 min-w-0 space-y-1">
                <span class="nx-field-label block">{$_('logs.startTime')}</span>
                <Input type="datetime-local" bind:value={customStartTime} class="min-w-0" />
              </label>
              <label class="col-span-2 min-w-0 space-y-1">
                <span class="nx-field-label block">{$_('logs.endTime')}</span>
                <Input type="datetime-local" bind:value={customEndTime} class="min-w-0" />
              </label>
            {/if}
            <div class="col-span-2 min-w-0 space-y-1 border-t border-carbon-600 pt-3">
              <span class="nx-field-label block">{$_('logs.sortBy')}</span>
              <div class="flex items-center gap-2">
                <Select options={sortByOptions} bind:value={sortBy} placeholder={$_('logs.sortByTimestamp')}
                  ariaLabel={$_('logs.sortBy')} class="min-w-0 flex-1" />
                <Select options={sortOrderOptions} bind:value={sortOrder} placeholder={$_('logs.desc')}
                  ariaLabel={$_('logs.sortOrder')} width="w-24 shrink-0" />
              </div>
            </div>
            <div class="col-span-2 border-t border-carbon-600 pt-3">
              <BSwitch checked={hasRetryFilter === true} onchange={(checked) => hasRetryFilter = checked ? true : undefined}
                label={$_('logs.chain.onlyRetries')} class="w-full" />
            </div>
          </div>
        </BDropdownAction>
      </div>
    </div>

    <!-- Filter Chips 展示区 -->
    {#if activeFiltersCount > 0}
      <section aria-label={$_('logs.filters')} class="flex items-center gap-2 flex-wrap">
        {#if scopeFilter !== undefined}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.scopeTitle')}:</span>
            <span class="font-medium">{$_(`logs.scope.${scopeFilter}`)}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => scopeFilter = undefined)}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}
        {#if searchTerm.trim()}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-carbon-500 bg-carbon-900 px-2 font-mono text-label tracking-command text-zinc-300">
            <span class="shrink-0 text-xs uppercase opacity-70">{$_('logs.searchTerm')}:</span>
            <span class="truncate font-medium normal-case" title={searchTerm}>{searchTerm}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => searchTerm = '')}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if transportTypeFilter}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.transportType')}:</span>
            <span class="font-medium">{transportTypeLabel(transportTypeFilter)}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => transportTypeFilter = undefined)}
              aria-label={$_('logs.clearTransportType')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}
        {#if method}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.method')}:</span>
            <span class="font-medium">{method}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => method = '')}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if statusFilter}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.status')}:</span>
            <span class="truncate font-medium" title={statusFilter}>{statusFilter}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => statusFilter = '')}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if resultStateFilter !== undefined}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.result')}:</span>
            <span class="font-medium">{$_(`logs.resultStates.${resultStateFilter}`)}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => resultStateFilter = undefined)}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if requestTypeFilter}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.requestType')}:</span>
            <span class="font-medium">{$_(`logs.requestType_${requestTypeFilter}`)}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => requestTypeFilter = '')}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if hasRetryFilter !== undefined}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.chain.onlyRetries')}:</span>
            <span class="font-medium">{hasRetryFilter ? $_('common.yes') : $_('common.no')}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => hasRetryFilter = undefined)}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        <Button size="sm" variant={hasRetryFilter === true ? 'warn' : 'ghost'}
          aria-pressed={hasRetryFilter === true}
          onclick={() => hasRetryFilter = hasRetryFilter === true ? undefined : true}
        >
          {$_('logs.chain.onlyRetries')}
        </Button>

        {#if timeRangeType === 'recent' && recentHours !== 1}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.timeRange')}:</span>
            <span class="font-medium">{$_('logs.recentTime')} {recentHours}h</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => recentHours = 1)}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if timeRangeType === 'custom'}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.timeRange')}:</span>
            <span class="font-medium">{$_('logs.customTime')}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => { timeRangeType = 'recent'; customStartTime = ''; customEndTime = ''; })}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if timeRangeType === 'all'}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.timeRange')}:</span>
            <span class="font-medium">{$_('logs.allTime')}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => timeRangeType = 'recent')}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}

        {#if sortBy !== 'timestamp' || sortOrder !== 'desc'}
          <div class="inline-flex min-h-control-sm max-w-full items-center gap-1.5 border border-nexus-500/60 bg-nexus-500/10 px-2 font-mono text-label uppercase tracking-command text-nexus-300">
            <span class="shrink-0 text-xs opacity-70">{$_('logs.sortBy')}:</span>
            <span class="font-medium">{$_(`logs.sortBy${sortBy.charAt(0).toUpperCase() + sortBy.slice(1)}`)} {sortOrder === 'asc' ? '↑' : '↓'}</span>
            <button
              type="button"
              class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500"
              onclick={() => clearFilter(() => { sortBy = 'timestamp'; sortOrder = 'desc'; })}
              aria-label={$_('logs.clearFilters')}
            >
              <svg xmlns="http://www.w3.org/2000/svg" class="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        {/if}
        <Button variant="ghost" size="sm" class="ml-auto hidden md:inline-flex" onclick={clearAllFilters}>{$_('common.reset')}</Button>
      </section>
    {/if}
  </div>

  <!-- 日志列表 -->
  {#if loading && logs.length === 0}
    <PanelCard title={$_('logs.title')} tag="LOADING">
      <LoadingIndicator label="LOADING LOG STREAM" height="md" />
    </PanelCard>
  {:else if error}
    <PanelCard title={$_('common.error')} tag="ERR" stripe="red">
      <p class="font-mono text-label uppercase tracking-command text-red-300">{error}</p>
    </PanelCard>
  {:else if logs.length === 0}
    {#if activeFiltersCount > 0}
      <PanelCard title={$_('logs.noMatchingData')} tag="EMPTY" stripe="zinc">
        <div class="py-6 flex flex-col items-center justify-center gap-3 text-center" data-testid="logs-empty-state">
          <span class="font-mono text-label uppercase tracking-command text-zinc-500">
            {$_('logs.noMatchingData')}
          </span>
          <Button
            variant="ghost"
            onclick={clearAllFilters}
          >
            {$_('logs.resetFilters')}
          </Button>
        </div>
      </PanelCard>
    {:else}
      <PanelCard title={$_('logs.noData')} tag="EMPTY" stripe="zinc">
        <div class="py-6 text-center" data-testid="logs-empty-state">
          <span class="font-mono text-label uppercase tracking-command text-zinc-500">
            {$_('logs.noData')}
          </span>
        </div>
      </PanelCard>
    {/if}
  {:else}
    <PanelCard title="REQUEST LOG" tag={`N=${logs.length}/${total}`} flush>
      <div class="w-full min-w-0 overflow-x-auto" data-testid="logs-table-scroll">
        <table class="w-full min-w-[1200px] table-fixed whitespace-nowrap">
          <colgroup>
            <col class="w-48" />
            <col class="w-32" />
            <col class="w-28" />
            <col class="w-20" />
            <col class="w-48" />
            <col class="w-36" />
            <col class="w-[100px]" />
            <col class="w-24" />
            <col class="w-44" />
            <col class="w-28" />
          </colgroup>
          <thead class="whitespace-normal border-b border-carbon-600 bg-carbon-900/60">
            <tr>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.time')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.scopeTitle')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.transportType')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.method')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.path')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.status')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.result')}</th>
              <th class="text-right nx-label py-2.5 px-4">{$_('logs.duration')}</th>
              <th class="text-left nx-label py-2.5 px-4">{$_('logs.upstream')}</th>
              <th class="text-right nx-label py-2.5 px-4">{$_('logs.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {#each logs as log, index (log.chainId)}
              {@const presentation = listResultPresentation(log, $_)}
              <tr class="group border-b border-carbon-600/60 hover:bg-carbon-700/40 transition-colors" data-testid={index === 0 ? 'logs-row-first' : undefined}>
                <td class="py-2.5 px-4 font-mono text-label text-zinc-400">{formatTime(log.startedAt || log.chainStartTs || log.timestamp)}</td>
                <td class="py-2.5 px-4">
                  <span class="nx-feature-tag">{$_(`logs.scope.${log.scope}`)}</span>
                </td>
                <td class="py-2.5 px-4">
                  <span class="nx-feature-tag" title={log.transportType === null ? $_('logs.transportTypeUnrecorded') : undefined}>{transportTypeLabel(log.transportType)}</span>
                </td>
                <td class="py-2.5 px-4"><span class="nx-feature-tag">{log.method || log.operation || '—'}</span></td>
                <td class="py-2.5 px-4 font-mono text-sm text-zinc-200 truncate max-w-xs" title={log.path}>
                  {log.path}
                </td>
                <td class="py-2.5 px-4"><span class="nx-feature-tag">{httpStatusLabel(log.chainStatus ?? log.status)}</span></td>
                <td class="py-2.5 px-4">
                  <span
                    class={`inline-flex border px-2 py-0.5 font-mono text-label ${resultStateTone(log.result.state)}`}
                    title={presentation.title || undefined}
                  >
                    {presentation.text}
                  </span>
                </td>
                <td class="py-2.5 px-4 text-right font-mono text-label text-zinc-300 tabular-nums">
                  {log.result.state === 'running' ? '—' : formatDuration(log.chainDurationMs ?? log.duration)}
                </td>
                <td class="py-2.5 px-4 font-mono text-label text-zinc-400 truncate max-w-xs" title={log.upstream || '-'}>
                  {log.upstream || '—'}
                  {#if log.chainAttempts > 1}
                    <span class="ml-1 text-amber-300 text-2xs">{$_('logs.chain.attemptsSummary', { values: { count: log.chainAttempts } })}</span>
                  {/if}
                </td>
                <td class="py-2.5 px-4 text-right">
                  <Button
                    variant="ghost" size="sm"
                    onclick={(event) => viewDetail(log, event.currentTarget as HTMLElement)}
                  >
                    {$_('logs.viewDetail')}
                  </Button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <!-- Pagination -->
      <div class="flex flex-wrap justify-between items-center gap-2 px-4 py-3 border-t border-carbon-600 bg-carbon-900/60">
        <span class="whitespace-nowrap font-mono text-2xs uppercase tracking-command text-zinc-500">
          {$_('logs.showing', { values: { start: (page - 1) * limit + 1, end: Math.min(page * limit, total), total } })}
        </span>
        <div class="inline-flex shrink-0 whitespace-nowrap border border-carbon-500 bg-carbon-900">
          <button
            class="nx-pager-btn"
            disabled={page <= 1}
            onclick={() => (page = page - 1)}
          >«</button>
          <span class="nx-pager-btn pointer-events-none">
            {$_('logs.page', { values: { page, totalPages } })}
          </span>
          <button
            class="nx-pager-btn"
            disabled={page >= totalPages}
            onclick={() => (page = page + 1)}
          >»</button>
        </div>
      </div>
    </PanelCard>
  {/if}
</div>

<!-- 详情模态框 -->
{#if showDetailModal && selectedChain}
  <ChainDetailModal
    chain={selectedChain}
    hasPrev={detailIndex > 0}
    hasNext={detailIndex >= 0 && detailIndex + 1 < logs.length}
    onPrev={() => navigateDetail(-1)}
    onNext={() => navigateDetail(1)}
    positionLabel={detailIndex >= 0 ? `${detailIndex + 1} / ${logs.length}` : ''}
    onClose={async () => {
      const trigger = detailTrigger;
      showDetailModal = false;
      selectedChain = null;
      detailTrigger = null;
      await tick();
      if (!showDetailModal && trigger?.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    }}
  />
{/if}
