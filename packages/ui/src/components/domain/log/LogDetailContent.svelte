<script lang="ts">
  import { _, isLoading } from '$i18n';
  import {
    httpStatusLabel,
    diagnosticExport,
    transportTypeLabel,
    transportTone,
    protocolTone,
    resultStateTone,
    entryResultPresentation,
    getStatusToneClass,
    transportExplanation,
  } from './outcomes';
  import JsonBodyViewer from './JsonBodyViewer.svelte';
  import ProcessingTimeline from './ProcessingTimeline.svelte';
  import type { ContentPart, ContentView, LogDiagnosticEntry, LogEntry, TransportType } from '$api/logs';
  import { getContent, loadBodyById, loadHeaderById } from '$api/logs';
  import { LoadingIndicator, SegmentedControl } from '$components/industrial';
  import { formatSSELog } from '@jeffusion/bungee-types';

  let {
    log,
    onClose,
    showHeader = true,
    embedded = false,
    showTimeline = true,
    parentPath,
    parentTransportType,
  }: {
    log: LogEntry | LogDiagnosticEntry;
    onClose?: () => void;
    showHeader?: boolean;
    embedded?: boolean;
    showTimeline?: boolean;
    parentPath?: string;
    parentTransportType?: TransportType | null;
  } = $props();

  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));

  let isDiagnostic = $derived('diagnostic' in log && log.diagnostic === true);

  let showTransportType = $derived(!(embedded && parentTransportType !== undefined && log.transportType === parentTransportType));
  let hasTransformedPath = $derived(!!(log.transformedPath && log.transformedPath !== log.path));
  let showPath = $derived(hasTransformedPath || !embedded || log.path !== parentPath);
  let hasProtocolFacts = $derived(
    ('protocolOutcome' in log && !!log.protocolOutcome) ||
    ('transportCode' in log && !!log.transportCode) ||
    ('protocolCode' in log && !!log.protocolCode) ||
    ('connectionId' in log && !!log.connectionId) ||
    ('scope' in log && !!log.scope) ||
    log.closeCode !== undefined,
  );
  let hasRequestInfo = $derived(showTransportType || hasProtocolFacts || showPath || !!log.query);

  type ActiveTab = 'original' | 'transformed' | 'response';
  let activeTab = $state<ActiveTab>('original');

  // Generation & independent request counters
  let recordGeneration = $state(0);
  let activeRecordKey = $state('');

  let inputContentSeq = 0;
  let outputContentSeq = 0;
  let inputNativeSeq = 0;
  let outputNativeSeq = 0;
  let origHeaderSeq = 0;
  let reqHeaderSeq = 0;
  let respHeaderSeq = 0;
  let origBodySeq = 0;
  let reqBodySeq = 0;
  let respBodySeq = 0;

  // Canonical Content state (main records only)
  let inputContent = $state<{ view: ContentView; parts: ContentPart[] } | null>(null);
  let outputContent = $state<{ view: ContentView; parts: ContentPart[] } | null>(null);
  let loadingInputContent = $state(false);
  let loadingOutputContent = $state(false);
  let inputContentError = $state<string | null>(null);
  let outputContentError = $state<string | null>(null);

  // Native evidence state (explicit booleans preserve null / false / 0 primitives)
  let showInputNative = $state(false);
  let showOutputNative = $state(false);
  let inputNativeLoaded = $state(false);
  let outputNativeLoaded = $state(false);
  let inputNativeRaw = $state<unknown>(undefined);
  let outputNativeRaw = $state<unknown>(undefined);
  let loadingInputNative = $state(false);
  let loadingOutputNative = $state(false);
  let inputNativeError = $state<string | null>(null);
  let outputNativeError = $state<string | null>(null);

  // Direct Raw Bodies state (for diagnostic attempts or canonical absence)
  let originalRawBody = $state<unknown>(undefined);
  let originalBodyLoaded = $state(false);
  let loadingOriginalBody = $state(false);
  let originalBodyError = $state<string | null>(null);

  let transformedRawBody = $state<unknown>(undefined);
  let transformedBodyLoaded = $state(false);
  let loadingTransformedBody = $state(false);
  let transformedBodyError = $state<string | null>(null);

  let responseRawBody = $state<unknown>(undefined);
  let responseBodyLoaded = $state(false);
  let loadingResponseBody = $state(false);
  let responseBodyError = $state<string | null>(null);

  // Headers state
  let originalRequestHeaders = $state<Record<string, string> | null>(null);
  let loadingOriginalHeaders = $state(false);
  let originalHeadersError = $state<string | null>(null);

  let requestHeaders = $state<Record<string, string> | null>(null);
  let loadingRequestHeaders = $state(false);
  let requestHeadersError = $state<string | null>(null);

  let responseHeaders = $state<Record<string, string> | null>(null);
  let loadingResponseHeaders = $state(false);
  let responseHeadersError = $state<string | null>(null);

  // Copy feedback state
  let copyFeedback = $state(false);
  let copyError = $state(false);
  let copyCandidateFeedback = $state<Record<string, boolean>>({});

  const BODY_VIEWER_DEFAULT_EXPAND_DEPTH = 2;

  function formatTime(timestamp: number): string {
    return new Date(timestamp).toLocaleString();
  }

  function formatDuration(ms: number): string {
    if (ms < 1000) return `${Number(ms.toFixed(2))}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    const totalSec = Math.round(ms / 1000);
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}m ${seconds}s`;
  }

  function getRequestTypeToneClass(requestType?: string): string {
    if (requestType === 'final') return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
    if (requestType === 'retry') return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
    if (requestType === 'recovery') return 'border-nexus-500/60 bg-nexus-500/10 text-nexus-300';
    return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  }

  function chipClass(tone = 'border-carbon-500 bg-carbon-700/50 text-zinc-300'): string {
    return `inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-[10px] uppercase tracking-command ${tone}`;
  }

  function getRequestTypeLabel(requestType?: string): string {
    if (!requestType) return '-';
    return t(`logs.requestType_${requestType}`);
  }

  function formatStepName(stepName: string): string {
    const key = `logs.steps.${stepName}`;
    const translated = t(key);
    if (translated !== key) return translated;
    return stepName
      .split('_')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  function bodyContentType(headers: Record<string, string> | null): string {
    return bodyHeader(headers, 'content-type');
  }

  function bodyHeader(headers: Record<string, string> | null, name: string): string {
    return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
  }

  function getDisplayBody(rawBody: unknown, headers: Record<string, string> | null, acceptHeaders?: Record<string, string> | null): unknown {
    if (rawBody === undefined || rawBody === null || typeof rawBody !== 'string') {
      return rawBody;
    }
    const contentType = bodyContentType(headers);
    const accept = bodyHeader(acceptHeaders ?? null, 'accept');
    return formatSSELog(rawBody, contentType, undefined, accept);
  }

  function computeRecordKey(item: LogEntry | LogDiagnosticEntry): string {
    if ('changeId' in item && typeof item.changeId === 'number') {
      return `${item.requestId}:${item.changeId}`;
    }
    return `${item.requestId}:${item.reqBodyId ?? ''}:${item.respBodyId ?? ''}:${item.reqHeaderId ?? ''}:${item.respHeaderId ?? ''}:${item.originalReqBodyId ?? ''}:${item.originalReqHeaderId ?? ''}:${item.status ?? ''}:${item.duration ?? ''}`;
  }

  function clearAllCaches() {
    inputContent = null;
    outputContent = null;
    loadingInputContent = false;
    loadingOutputContent = false;
    inputContentError = null;
    outputContentError = null;

    showInputNative = false;
    showOutputNative = false;
    inputNativeLoaded = false;
    outputNativeLoaded = false;
    inputNativeRaw = undefined;
    outputNativeRaw = undefined;
    loadingInputNative = false;
    loadingOutputNative = false;
    inputNativeError = null;
    outputNativeError = null;

    originalRawBody = undefined;
    originalBodyLoaded = false;
    loadingOriginalBody = false;
    originalBodyError = null;

    transformedRawBody = undefined;
    transformedBodyLoaded = false;
    loadingTransformedBody = false;
    transformedBodyError = null;

    responseRawBody = undefined;
    responseBodyLoaded = false;
    loadingResponseBody = false;
    responseBodyError = null;

    originalRequestHeaders = null;
    loadingOriginalHeaders = false;
    originalHeadersError = null;

    requestHeaders = null;
    loadingRequestHeaders = false;
    requestHeadersError = null;

    responseHeaders = null;
    loadingResponseHeaders = false;
    responseHeadersError = null;
  }

  export async function loadContent(direction: 'input' | 'output', force = false) {
    if (isDiagnostic) return;
    const cached = direction === 'input' ? inputContent : outputContent;
    if (!force && cached && cached.view.capture.state !== 'pending') return;

    if (force) {
      if (direction === 'input') {
        inputNativeSeq++;
        showInputNative = false;
        inputNativeLoaded = false;
        inputNativeRaw = undefined;
        loadingInputNative = false;
        inputNativeError = null;
      } else {
        outputNativeSeq++;
        showOutputNative = false;
        outputNativeLoaded = false;
        outputNativeRaw = undefined;
        loadingOutputNative = false;
        outputNativeError = null;
      }
    }

    const currentGen = recordGeneration;
    if (direction === 'input') {
      const seq = ++inputContentSeq;
      loadingInputContent = true;
      inputContentError = null;
      try {
        const data = await getContent(log.requestId, 'input');
        if (currentGen !== recordGeneration || seq !== inputContentSeq) return;
        inputContent = data;
      } catch (err: any) {
        if (currentGen !== recordGeneration || seq !== inputContentSeq) return;
        inputContentError = err.message || 'Failed to load input content';
      } finally {
        if (currentGen === recordGeneration && seq === inputContentSeq) {
          loadingInputContent = false;
        }
      }
    } else {
      const seq = ++outputContentSeq;
      loadingOutputContent = true;
      outputContentError = null;
      try {
        const data = await getContent(log.requestId, 'output');
        if (currentGen !== recordGeneration || seq !== outputContentSeq) return;
        outputContent = data;
      } catch (err: any) {
        if (currentGen !== recordGeneration || seq !== outputContentSeq) return;
        outputContentError = err.message || 'Failed to load output content';
      } finally {
        if (currentGen === recordGeneration && seq === outputContentSeq) {
          loadingOutputContent = false;
        }
      }
    }
  }

  async function loadNativeEvidence(direction: 'input' | 'output') {
    if (direction === 'input' ? loadingInputContent : loadingOutputContent) return;
    const view = direction === 'input' ? inputContent?.view : outputContent?.view;
    if (!view || view.nativeRef.state !== 'available') return;
    const ref = view.nativeRef.ref;

    const currentGen = recordGeneration;
    if (direction === 'input') {
      if (inputNativeLoaded && !inputNativeError) {
        showInputNative = !showInputNative;
        return;
      }
      const seq = ++inputNativeSeq;
      loadingInputNative = true;
      inputNativeError = null;
      try {
        const body = await loadBodyById(ref);
        if (currentGen !== recordGeneration || seq !== inputNativeSeq) return;
        inputNativeRaw = body;
        inputNativeLoaded = true;
        showInputNative = true;
      } catch (err: any) {
        if (currentGen !== recordGeneration || seq !== inputNativeSeq) return;
        inputNativeError = err.message || 'Failed to load native evidence';
      } finally {
        if (currentGen === recordGeneration && seq === inputNativeSeq) {
          loadingInputNative = false;
        }
      }
    } else {
      if (outputNativeLoaded && !outputNativeError) {
        showOutputNative = !showOutputNative;
        return;
      }
      const seq = ++outputNativeSeq;
      loadingOutputNative = true;
      outputNativeError = null;
      try {
        const body = await loadBodyById(ref);
        if (currentGen !== recordGeneration || seq !== outputNativeSeq) return;
        outputNativeRaw = body;
        outputNativeLoaded = true;
        showOutputNative = true;
      } catch (err: any) {
        if (currentGen !== recordGeneration || seq !== outputNativeSeq) return;
        outputNativeError = err.message || 'Failed to load native evidence';
      } finally {
        if (currentGen === recordGeneration && seq === outputNativeSeq) {
          loadingOutputNative = false;
        }
      }
    }
  }

  async function loadOriginalHeaders() {
    if (!log.originalReqHeaderId || originalRequestHeaders !== null || loadingOriginalHeaders) return;
    const currentGen = recordGeneration;
    const seq = ++origHeaderSeq;
    loadingOriginalHeaders = true;
    originalHeadersError = null;
    try {
      const headers = await loadHeaderById(log.originalReqHeaderId);
      if (currentGen !== recordGeneration || seq !== origHeaderSeq) return;
      originalRequestHeaders = headers;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== origHeaderSeq) return;
      originalHeadersError = err.message || 'Failed to load original headers';
    } finally {
      if (currentGen === recordGeneration && seq === origHeaderSeq) {
        loadingOriginalHeaders = false;
      }
    }
  }

  async function loadRequestHeaders() {
    if (!log.reqHeaderId || requestHeaders !== null || loadingRequestHeaders) return;
    const currentGen = recordGeneration;
    const seq = ++reqHeaderSeq;
    loadingRequestHeaders = true;
    requestHeadersError = null;
    try {
      const headers = await loadHeaderById(log.reqHeaderId);
      if (currentGen !== recordGeneration || seq !== reqHeaderSeq) return;
      requestHeaders = headers;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== reqHeaderSeq) return;
      requestHeadersError = err.message || 'Failed to load request headers';
    } finally {
      if (currentGen === recordGeneration && seq === reqHeaderSeq) {
        loadingRequestHeaders = false;
      }
    }
  }

  async function loadResponseHeaders() {
    if (!log.respHeaderId || responseHeaders !== null || loadingResponseHeaders) return;
    const currentGen = recordGeneration;
    const seq = ++respHeaderSeq;
    loadingResponseHeaders = true;
    responseHeadersError = null;
    try {
      const headers = await loadHeaderById(log.respHeaderId);
      if (currentGen !== recordGeneration || seq !== respHeaderSeq) return;
      responseHeaders = headers;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== respHeaderSeq) return;
      responseHeadersError = err.message || 'Failed to load response headers';
    } finally {
      if (currentGen === recordGeneration && seq === respHeaderSeq) {
        loadingResponseHeaders = false;
      }
    }
  }

  async function loadOriginalBody() {
    if (!log.originalReqBodyId || originalBodyLoaded || loadingOriginalBody) return;
    const currentGen = recordGeneration;
    const seq = ++origBodySeq;
    loadingOriginalBody = true;
    originalBodyError = null;
    try {
      const body = await loadBodyById(log.originalReqBodyId);
      if (currentGen !== recordGeneration || seq !== origBodySeq) return;
      originalRawBody = body;
      originalBodyLoaded = true;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== origBodySeq) return;
      originalBodyError = err.message || 'Failed to load original body';
    } finally {
      if (currentGen === recordGeneration && seq === origBodySeq) {
        loadingOriginalBody = false;
      }
    }
  }

  async function loadTransformedBody() {
    if (!log.reqBodyId || transformedBodyLoaded || loadingTransformedBody) return;
    const currentGen = recordGeneration;
    const seq = ++reqBodySeq;
    loadingTransformedBody = true;
    transformedBodyError = null;
    try {
      const body = await loadBodyById(log.reqBodyId);
      if (currentGen !== recordGeneration || seq !== reqBodySeq) return;
      transformedRawBody = body;
      transformedBodyLoaded = true;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== reqBodySeq) return;
      transformedBodyError = err.message || 'Failed to load request body';
    } finally {
      if (currentGen === recordGeneration && seq === reqBodySeq) {
        loadingTransformedBody = false;
      }
    }
  }

  async function loadResponseBody() {
    if (!log.respBodyId || responseBodyLoaded || loadingResponseBody) return;
    const currentGen = recordGeneration;
    const seq = ++respBodySeq;
    loadingResponseBody = true;
    responseBodyError = null;
    try {
      const body = await loadBodyById(log.respBodyId);
      if (currentGen !== recordGeneration || seq !== respBodySeq) return;
      responseRawBody = body;
      responseBodyLoaded = true;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== respBodySeq) return;
      responseBodyError = err.message || 'Failed to load response body';
    } finally {
      if (currentGen === recordGeneration && seq === respBodySeq) {
        loadingResponseBody = false;
      }
    }
  }

  async function loadActiveTabData(tab: ActiveTab) {
    if (tab === 'original') {
      if (log.originalReqHeaderId) void loadOriginalHeaders();
      if (!isDiagnostic) {
        if ('input' in log && log.input && log.input.capture.state !== 'empty') {
          void loadContent('input');
        } else if (log.originalReqBodyId) {
          void loadOriginalBody();
        }
      } else {
        if (log.originalReqBodyId) void loadOriginalBody();
      }
      return;
    }

    if (tab === 'transformed') {
      if (log.reqHeaderId) void loadRequestHeaders();
      if (log.reqBodyId) void loadTransformedBody();
      return;
    }

    if (tab === 'response') {
      if (log.respHeaderId) void loadResponseHeaders();
      if (!isDiagnostic) {
        if ('output' in log && log.output && log.output.capture.state !== 'empty') {
          void loadContent('output');
        } else if (log.respBodyId) {
          void loadResponseBody();
        }
      } else {
        if (log.respBodyId) void loadResponseBody();
      }
      return;
    }
  }

  function selectTab(nextTab: ActiveTab) {
    if (nextTab === activeTab) return;
    activeTab = nextTab;
    void loadActiveTabData(nextTab);
  }

  function groupParts(parts: ContentPart[]): Array<{ groupId: string; label: string; parts: ContentPart[]; textOnly: string }> {
    const groupMap = new Map<string, ContentPart[]>();
    for (const part of parts) {
      const key = part.group || '__default';
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key)!.push(part);
    }

    const groups: Array<{ groupId: string; label: string; parts: ContentPart[]; textOnly: string }> = [];
    let groupIndex = 1;

    for (const [key, groupPartsList] of groupMap.entries()) {
      const textOnly = groupPartsList
        .filter((p): p is ContentPart & { type: 'text' } => p.type === 'text')
        .map(p => p.text)
        .join('\n');

      const label = groupMap.size > 1
        ? `${t('logs.content.group')} ${groupIndex++}`
        : '';

      groups.push({
        groupId: key,
        label,
        parts: groupPartsList,
        textOnly,
      });
    }

    return groups;
  }

  async function copyTextToClipboard(text: string, key?: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (key) {
        copyCandidateFeedback = { ...copyCandidateFeedback, [key]: true };
        setTimeout(() => {
          copyCandidateFeedback = { ...copyCandidateFeedback, [key]: false };
        }, 2000);
      }
    } catch (err) {
      console.error('Failed to copy text:', err);
    }
  }

  function buildFullExportData(): Record<string, unknown> {
    return {
      ...log,
      ...(isDiagnostic
        ? {}
        : {
            result: 'result' in log ? log.result : undefined,
            transport: 'transport' in log ? log.transport : undefined,
          }),
      loadedData: {
        originalRequestHeaders,
        requestHeaders,
        responseHeaders,
        inputContent,
        outputContent,
        inputNativeBody: inputNativeRaw,
        outputNativeBody: outputNativeRaw,
        originalRequestBody: originalRawBody,
        transformedRequestBody: transformedRawBody,
        responseBody: responseRawBody,
      },
    };
  }

  async function copyFullLogJson() {
    try {
      const data = buildFullExportData();
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      copyFeedback = true;
      copyError = false;
      setTimeout(() => { copyFeedback = false; }, 2000);
    } catch (error) {
      console.error('Failed to copy log JSON:', error);
      copyError = true;
      setTimeout(() => { copyError = false; }, 3000);
    }
  }

  function downloadJson() {
    const data = buildFullExportData();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `log-${log.requestId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  let tabInitialized = false;

  $effect(() => {
    const nextKey = computeRecordKey(log);
    if (nextKey !== activeRecordKey) {
      activeRecordKey = nextKey;
      recordGeneration++;
      clearAllCaches();
      if (!tabInitialized) {
        tabInitialized = true;
        if (isDiagnostic && !log.originalReqHeaderId && !log.originalReqBodyId && (log.reqHeaderId || log.reqBodyId)) {
          activeTab = 'transformed';
        } else if (isDiagnostic && !log.originalReqHeaderId && !log.originalReqBodyId && !log.reqHeaderId && !log.reqBodyId && log.respBodyId) {
          activeTab = 'response';
        } else {
          activeTab = 'original';
        }
      }
      void loadActiveTabData(activeTab);
    }
  });
</script>

{#snippet canonicalContentView(
  direction: 'input' | 'output',
  content: { view: ContentView; parts: ContentPart[] } | null,
  loading: boolean,
  error: string | null,
  showNative: boolean,
  nativeLoaded: boolean,
  nativeRaw: unknown,
  loadingNative: boolean,
  nativeError: string | null
)}
  <div class="space-y-4">
    {#if error}
      <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-2.5 flex items-center justify-between text-xs font-mono text-red-300">
        <span>{error}</span>
        <button
          type="button"
          class="nx-btn-ghost nx-btn-xs text-zinc-300 hover:text-white"
          onclick={() => loadContent(direction, true)}
        >
          {t('common.refresh')}
        </button>
      </div>
    {/if}

    {#if nativeError}
      <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-2.5 flex items-center justify-between text-xs font-mono text-red-300">
        <span>{nativeError}</span>
        <button
          type="button"
          class="nx-btn-ghost nx-btn-xs text-zinc-300 hover:text-white"
          onclick={() => loadNativeEvidence(direction)}
          disabled={loading}
        >
          {t('common.refresh')}
        </button>
      </div>
    {/if}

    {#if content}
      {@const view = content.view}
      {@const groups = groupParts(content.parts)}
      <div class="space-y-4">
      <!-- Capture state banner -->
      <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900/80 px-3 py-2 text-xs font-mono">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-zinc-400">{t('logs.capture.' + view.capture.state)}</span>
          {#if view.capture.state === 'unavailable' && view.capture.reason}
            <span class="text-amber-400">({view.capture.reason})</span>
          {/if}
          {#if view.projection === 'partial'}
            <span class="border border-nexus-500/60 bg-nexus-500/10 px-1.5 py-0.5 text-[10px] text-nexus-300">
              {t('logs.content.partialNotice')}
            </span>
          {/if}
          {#if view.capture.state === 'pending' || ('result' in log && log.result?.state === 'running')}
            <button
              type="button"
              class="nx-btn-ghost nx-btn-xs text-nexus-300 hover:text-nexus-200 ml-2"
              onclick={() => loadContent(direction, true)}
              title={t('common.refresh')}
            >
              {#if loading}
                <LoadingIndicator label="" size="xs" centered={false} />
              {/if}
              {t('common.refresh')}
            </button>
          {/if}
        </div>

        <!-- Native evidence toggle button -->
        {#if view.nativeRef.state === 'available'}
          <button
            type="button"
            class="nx-btn-ghost nx-btn-xs text-nexus-300 hover:text-nexus-200"
            onclick={() => loadNativeEvidence(direction)}
            disabled={loading}
          >
            {#if loadingNative}
              <LoadingIndicator label="" size="xs" centered={false} />
            {/if}
            {showNative && nativeLoaded ? t('common.close') : t('logs.content.loadNative')}
          </button>
        {:else if view.nativeRef.state === 'unavailable'}
          <span class="text-zinc-500 text-[10px]" title={view.nativeRef.reason}>
            {t('logs.content.nativeUnavailable')}
          </span>
        {/if}
      </div>

      <!-- Native raw body drawer (preserves null / false / 0 primitives) -->
      {#if showNative && nativeLoaded}
        <div class="border border-carbon-600 bg-carbon-950 p-3 space-y-2">
          <div class="flex items-center justify-between">
            <span class="font-mono text-[11px] font-bold uppercase tracking-command text-nexus-400">
              {t('logs.content.nativeEvidence')}
            </span>
            <button
              type="button"
              class="nx-btn-ghost nx-btn-xs"
              onclick={() => {
                if (direction === 'input') showInputNative = false;
                else showOutputNative = false;
              }}
            >
              {t('common.close')}
            </button>
          </div>
          <JsonBodyViewer
            value={nativeRaw}
            emptyText={t('logs.content.emptyNotice')}
            copyText={t('common.copy')}
            copiedText={t('common.copied')}
            expandAllText={t('common.expandAll')}
            collapseAllText={t('common.collapseAll')}
            defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
          />
        </div>
      {/if}

      <!-- Standardized parts & groups -->
      {#if groups.length > 0}
        <div class="space-y-4">
          {#each groups as group, gIdx (group.groupId)}
            <div class="border border-carbon-600/80 bg-carbon-900/40 p-3 space-y-3">
              {#if group.label}
                <div class="flex items-center justify-between border-b border-carbon-700 pb-2">
                  <span class="font-mono text-xs font-bold uppercase tracking-command text-zinc-300">
                    {group.label}
                  </span>
                  {#if group.textOnly}
                    <button
                      type="button"
                      class="nx-btn-ghost nx-btn-xs text-zinc-300 hover:text-nexus-300"
                      onclick={() => copyTextToClipboard(group.textOnly, group.groupId)}
                    >
                      {copyCandidateFeedback[group.groupId] ? t('logs.content.copied') : t('logs.content.copyText')}
                    </button>
                  {/if}
                </div>
              {/if}

              <div class="space-y-3">
                {#each group.parts as part, pIdx}
                  {#if part.type === 'text'}
                    <div class="space-y-1">
                      <div class="flex items-center justify-between text-[10px] font-mono text-zinc-400">
                        <span>{t('logs.content.textPart', { values: { index: pIdx + 1 } })}</span>
                        <button
                          type="button"
                          class="text-zinc-500 hover:text-zinc-200"
                          onclick={() => copyTextToClipboard(part.text, `${group.groupId}-${pIdx}`)}
                        >
                          {copyCandidateFeedback[`${group.groupId}-${pIdx}`] ? t('logs.content.copied') : t('common.copy')}
                        </button>
                      </div>
                      <pre class="font-mono text-xs text-zinc-200 bg-carbon-950 border border-carbon-700/60 p-3 whitespace-pre-wrap break-words leading-relaxed select-text">{part.text}</pre>
                    </div>
                  {:else if part.type === 'json'}
                    <div class="space-y-1">
                      <div class="text-[10px] font-mono text-zinc-400">{t('logs.content.jsonPart', { values: { index: pIdx + 1 } })}</div>
                      <JsonBodyViewer
                        value={part.value}
                        emptyText={t('logs.content.emptyNotice')}
                        copyText={t('common.copy')}
                        copiedText={t('common.copied')}
                        expandAllText={t('common.expandAll')}
                        collapseAllText={t('common.collapseAll')}
                        defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
                      />
                    </div>
                  {:else if part.type === 'blob'}
                    <div class="border border-carbon-700 bg-carbon-950 p-2 font-mono text-xs text-zinc-400 flex items-center justify-between">
                      <span>BLOB ({part.mediaType})</span>
                      <span class="text-[10px] text-zinc-500">{part.ref}</span>
                    </div>
                  {/if}
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="text-center py-8 font-mono text-xs text-zinc-500">
          {view.capture.state === 'empty' ? t('logs.content.emptyNotice') : t('logs.content.noParts')}
        </div>
      {/if}
    </div>
  {:else if loading}
    <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
      <LoadingIndicator label="" size="sm" centered={false} />
      <span class="text-sm">{t('common.loading')}</span>
    </div>
  {:else if !error && !nativeError}
    <div class="text-sm font-mono text-zinc-500 py-4 text-center">{t('logs.detail.noBody')}</div>
  {/if}
  </div>
{/snippet}

<div
  class={embedded
    ? 'w-full flex flex-col p-0'
    : 'nx-panel-raised nx-bracketed relative w-full max-w-6xl h-full flex flex-col p-0'}
  role={embedded ? 'group' : 'dialog'}
  aria-labelledby={embedded ? undefined : 'modal-title'}
  data-testid="logs-detail-content"
>
  {#if !embedded}
    <span class="nx-corner nx-corner-tl" aria-hidden="true"></span>
    <span class="nx-corner nx-corner-tr" aria-hidden="true"></span>
    <span class="nx-corner nx-corner-bl" aria-hidden="true"></span>
    <span class="nx-corner nx-corner-br" aria-hidden="true"></span>
  {/if}

  {#if showHeader}
    <!-- Header with actions -->
    <div class="flex items-center justify-between px-6 py-3 border-b border-carbon-600 bg-carbon-900">
      <h3 id="modal-title" class="flex items-center gap-2.5 font-mono text-sm font-bold uppercase tracking-command text-zinc-100">
        <span class="nx-stripe" aria-hidden="true"></span>
        {t('logs.detail.title')}
      </h3>
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="nx-btn-ghost nx-btn-sm"
          onclick={copyFullLogJson}
          title={t('logs.detail.copyToClipboard')}
        >
          {#if copyFeedback}
            <span class="text-emerald-300">{t('logs.detail.copied')}</span>
          {:else if copyError}
            <span class="text-red-300">{t('common.copyFailed')}</span>
          {:else}
            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
            </svg>
            <span class="hidden md:inline">{t('logs.detail.copyToClipboard')}</span>
          {/if}
        </button>
        <button
          type="button"
          class="nx-btn-ghost nx-btn-sm"
          onclick={downloadJson}
          title={t('logs.detail.downloadJson')}
        >
          <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
          </svg>
          <span class="hidden md:inline">{t('logs.detail.downloadJson')}</span>
        </button>
        {#if onClose}
          <button
            type="button"
            class="inline-flex items-center justify-center h-7 w-7 border-2 border-carbon-500 hover:border-nexus-500 hover:text-nexus-300 transition-colors"
            onclick={onClose}
            aria-label={t('common.close')}
          >
            <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Scrollable content -->
  <div class={embedded ? 'flex-1 overflow-y-auto px-2 py-2 space-y-4' : 'flex-1 overflow-y-auto px-6 py-4 space-y-6'}>
    {#if !embedded}
      <!-- Overview Card -->
      <div class="nx-panel-sunken p-4">
        <h4 class="mb-3 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.overview')}</h4>
        <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
          {#if !isDiagnostic && 'result' in log && log.result}
            {@const presentation = entryResultPresentation(log, t)}
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.result')}</div>
              <span class={chipClass(resultStateTone(log.result.state))} title={presentation.title}>
                {presentation.text}
              </span>
            </div>
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.detail.status')}</div>
              <span class={chipClass(getStatusToneClass(log.status))}>{httpStatusLabel(log.status)}</span>
            </div>
          {:else}
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.upstreamStatus')}</div>
              <span class={chipClass(getStatusToneClass(log.status))}>{httpStatusLabel(log.status)}</span>
            </div>
            {#if 'transportOutcome' in log && log.transportOutcome}
              <div>
                <div class="text-xs opacity-60 mb-1">{t('logs.transportOutcome')}</div>
                <span class={chipClass(transportTone(log.transportOutcome))}>
                  {t(`logs.transport.${log.transportOutcome}`)}
                </span>
              </div>
            {/if}
          {/if}

          <div>
            <div class="text-xs opacity-60 mb-1">{t('logs.transportType')}</div>
            <span class={chipClass()}>{transportTypeLabel(log.transportType)}</span>
          </div>

          <div>
            <div class="text-xs opacity-60 mb-1">{t('logs.detail.method')}</div>
            <span class={chipClass()}>{log.method || ('operation' in log && log.operation) || '—'}</span>
          </div>

          <div>
            <div class="text-xs opacity-60 mb-1">{t('logs.requestType')}</div>
            <span class={chipClass(getRequestTypeToneClass(log.requestType))} title={t(`logs.requestType_${log.requestType}_desc`)}>
              {getRequestTypeLabel(log.requestType)}
            </span>
          </div>

          <div>
            <div class="text-xs opacity-60 mb-1">{t('logs.detail.duration')}</div>
            <div class="font-semibold font-mono text-zinc-200">
              {'result' in log && log.result?.state === 'running' ? t('logs.resultStates.running') : formatDuration(log.duration)}
            </div>
          </div>

          <div>
            <div class="text-xs opacity-60 mb-1">{t('logs.detail.timestamp')}</div>
            <div class="text-xs font-mono text-zinc-400">{formatTime(log.timestamp)}</div>
          </div>

          {#if ('transport' in log && log.transport?.closeCode !== undefined) || log.closeCode !== undefined}
            {@const code = ('transport' in log && log.transport?.closeCode !== undefined) ? log.transport.closeCode : log.closeCode}
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.closeCode')}</div>
              <span class={chipClass(code === 1000 || code === 1001 ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/60 bg-amber-500/10 text-amber-300')}>{code}</span>
            </div>
          {/if}

          <div class="col-span-2 md:col-span-3 lg:col-span-6">
            <div class="text-xs opacity-60 mb-1">{t('logs.detail.requestId')}</div>
            <div class="font-mono text-xs text-zinc-300 break-all">{log.requestId}</div>
          </div>

          <div class="col-span-2 md:col-span-3 lg:col-span-6">
            <div class="text-xs opacity-60 mb-1">{t('logs.detail.path')}</div>
            <div class="font-mono text-xs bg-carbon-700/60 p-2 text-zinc-200 break-all border border-carbon-600">{log.path}</div>
          </div>

          {#if log.processingSteps && log.processingSteps.length > 0}
            <div class="col-span-2 md:col-span-3 lg:col-span-6">
              <div class="text-xs opacity-60 mb-1">{t('logs.detail.processingSteps')}</div>
              <div class="flex gap-2 flex-wrap">
                {#each log.processingSteps.slice(0, 3) as step}
                  <span class={chipClass('border-carbon-500 bg-carbon-900 text-zinc-300')}>{formatStepName(step.step)}</span>
                {/each}
                {#if log.processingSteps.length > 3}
                  <span class={chipClass('border-carbon-600 bg-carbon-800 text-zinc-500')}>+{log.processingSteps.length - 3} more</span>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Processing Timeline -->
    {#if showTimeline}
      <ProcessingTimeline {log} />
    {/if}

    <!-- Path & Query & Protocol Info -->
    {#if hasRequestInfo}
    <div class={embedded ? 'text-xs' : 'nx-panel-sunken p-4'}>
      <h4 class="mb-3 font-mono text-xs font-bold uppercase tracking-command text-zinc-100 {embedded ? 'hidden' : ''}">{t('logs.detail.requestInfo')}</h4>
      <div class="space-y-2">
        <div class="flex items-center gap-3 flex-wrap">
          {#if showTransportType}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.transportType')}</div>
              <span class={chipClass()}>{transportTypeLabel(log.transportType)}</span>
            </div>
          {/if}
          {#if 'scope' in log && log.scope}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.scopeTitle')}</div>
              <span class={chipClass()}>{t(`logs.scope.${log.scope}`)}</span>
            </div>
          {/if}
          {#if 'connectionId' in log && log.connectionId}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.connectionId')}</div>
              <span class="font-mono text-xs text-zinc-300 select-all" title={log.connectionId}>{log.connectionId}</span>
            </div>
          {/if}
          {#if 'protocolOutcome' in log && log.protocolOutcome}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.detail.protocolOutcome')}</div>
              <span class={chipClass(protocolTone(log.protocolOutcome))}>{t(`logs.protocolOutcome.${log.protocolOutcome}`)}</span>
            </div>
          {/if}
          {#if 'transportCode' in log && log.transportCode}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>TRANSPORT CODE</div>
              <span class={chipClass('border-carbon-600 bg-carbon-800 text-zinc-300')} title={transportExplanation(log.transportCode) ? t(transportExplanation(log.transportCode)!) : log.transportCode}>
                {log.transportCode}
              </span>
            </div>
          {/if}
          {#if 'protocolCode' in log && log.protocolCode}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>PROTOCOL CODE</div>
              <span class={chipClass('border-carbon-600 bg-carbon-800 text-zinc-300')}>{log.protocolCode}</span>
            </div>
          {/if}
          {#if embedded && isDiagnostic && log.closeCode !== undefined}
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.closeCode')}</div>
              <span class={chipClass(log.closeCode === 1000 || log.closeCode === 1001 ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/60 bg-amber-500/10 text-amber-300')}>{log.closeCode}</span>
            </div>
          {/if}
        </div>

        {#if hasTransformedPath}
          <div class={embedded ? 'grid grid-cols-1 md:grid-cols-2 gap-2' : 'space-y-2'}>
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.detail.originalPath')}</div>
              <div class={embedded ? 'font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200' : 'font-mono text-sm bg-carbon-700/60 p-2 break-all border border-carbon-600 text-zinc-200'}>{log.path}</div>
            </div>
            <div>
              <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.detail.transformedPath')}</div>
              <div class={embedded ? 'font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200' : 'font-mono text-sm bg-carbon-700/60 p-2 break-all border border-carbon-600 text-zinc-200'}>{log.transformedPath}</div>
            </div>
          </div>
        {:else if showPath}
          <div>
            <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.detail.path')}</div>
            <div class={embedded ? 'font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200' : 'font-mono text-sm bg-carbon-700/60 p-2 break-all border border-carbon-600 text-zinc-200'}>{log.path}</div>
          </div>
        {/if}

        {#if log.query}
          <div>
            <div class={embedded ? 'text-[11px] opacity-60 mb-0.5' : 'text-xs opacity-60 mb-1'}>{t('logs.detail.query')}</div>
            <div class={embedded ? 'font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200' : 'font-mono text-sm bg-carbon-700/60 p-2 break-all border border-carbon-600 text-zinc-200'}>{log.query}</div>
          </div>
        {/if}
      </div>
    </div>
    {/if}

    <!-- Route & Upstream / Transformer -->
    {#if log.routePath || ('transformer' in log && log.transformer) || (!embedded && (log.upstream || ('attemptUpstream' in log && log.attemptUpstream)))}
      {#if embedded}
        <div class="flex items-center gap-4 flex-wrap text-xs font-mono">
          {#if log.routePath}
            <div>
              <span class="text-[11px] opacity-60 mr-1.5">{t('logs.detail.routePath')}:</span>
              <span class="text-zinc-200">{log.routePath}</span>
            </div>
          {/if}
          {#if 'transformer' in log && log.transformer}
            <div>
              <span class="text-[11px] opacity-60 mr-1.5">{t('logs.detail.transformer')}:</span>
              <span class="text-zinc-200">{log.transformer}</span>
            </div>
          {/if}
        </div>
      {:else}
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          {#if log.routePath}
            <div class="nx-panel-sunken p-4">
              <h4 class="mb-2 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.routePath')}</h4>
              <div class="font-mono text-sm text-zinc-200">{log.routePath}</div>
            </div>
          {/if}
          {#if log.upstream || ('attemptUpstream' in log && log.attemptUpstream)}
            <div class="nx-panel-sunken p-4">
              <h4 class="mb-2 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.upstream')}</h4>
              <div class="font-mono text-sm mb-2 text-zinc-200">{('attemptUpstream' in log && log.attemptUpstream) || log.upstream}</div>
              {#if 'transformer' in log && log.transformer}
                <div class="text-xs opacity-60">{t('logs.detail.transformer')}: {log.transformer}</div>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/if}

    <!-- Error Info -->
    {#if log.errorMessage}
      <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300 flex items-start gap-2">
        <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-5 w-5 mt-0.5" fill="none" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <div>
          <div class="font-bold">{t('logs.detail.errorInfo')}</div>
          <div class="font-mono text-sm break-words normal-case">{log.errorMessage}</div>
        </div>
      </div>
    {/if}

    <!-- Auth Info -->
    {#if ('authLevel' in log && log.authLevel) || ('authSuccess' in log && log.authSuccess !== undefined)}
      <div class={embedded ? '' : 'nx-panel-sunken p-4'}>
        <h4 class="mb-2 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.authInfo')}</h4>
        <div class="grid grid-cols-2 gap-4">
          {#if 'authLevel' in log && log.authLevel}
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.detail.authLevel')}</div>
              <div class="text-sm font-mono text-zinc-200">{log.authLevel}</div>
            </div>
          {/if}
          {#if 'authSuccess' in log && log.authSuccess !== undefined}
            <div>
              <div class="text-xs opacity-60 mb-1">{t('logs.detail.authResult')}</div>
              <span class={chipClass(log.authSuccess ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-red-500/60 bg-red-500/10 text-red-300')}>
                {log.authSuccess ? t('logs.detail.authSuccess') : t('logs.detail.authFailed')}
              </span>
            </div>
          {/if}
        </div>
      </div>
    {/if}

    <!-- Three Tabs with Headers and Body together -->
    <div class={embedded ? 'mt-1' : 'nx-panel-sunken'}>
      <div class={embedded ? 'pt-1 pb-2 flex justify-center' : 'px-4 pt-4 pb-2 flex justify-center'}>
        <SegmentedControl
          ariaLabel={t('logs.detail.title')}
          options={[
            { value: 'original', label: t('logs.detail.tabOriginalRequest') },
            { value: 'transformed', label: t('logs.detail.tabFinalRequest') },
            { value: 'response', label: t('logs.detail.tabResponse') },
          ]}
          value={activeTab}
          onchange={(next) => selectTab(next as ActiveTab)}
        />
      </div>

      <div class={embedded ? 'p-2 min-h-[220px]' : 'p-4 min-h-[400px]'}>
        <!-- TAB 1: Original Request -->
        {#if activeTab === 'original'}
          <div class="space-y-6">
            <!-- Headers Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.requestHeaders')}</div>
              {#if loadingOriginalHeaders}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-3">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if originalHeadersError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{originalHeadersError}</span>
                </div>
              {:else if originalRequestHeaders && Object.keys(originalRequestHeaders).length > 0}
                <div class="border border-carbon-600 bg-carbon-900/60 divide-y divide-carbon-700">
                  {#each Object.entries(originalRequestHeaders ?? {}) as [key, value]}
                    <div class="grid grid-cols-1 sm:grid-cols-[minmax(140px,30%)_1fr] gap-1 sm:gap-3 px-3 py-1.5 font-mono">
                      <div class="text-[11px] uppercase tracking-command text-zinc-400 break-all">{key}</div>
                      <div class="text-xs text-zinc-200 break-all">{value}</div>
                    </div>
                  {/each}
                </div>
              {:else}
                <div class="border border-carbon-600 bg-carbon-900/60">
                  <div class="px-3 py-2 text-xs font-mono text-zinc-500">{t('logs.detail.noHeaders')}</div>
                </div>
              {/if}
            </div>

            <!-- Body Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.requestBody')}</div>
              {#if !isDiagnostic && ('input' in log && log.input && log.input.capture.state !== 'empty')}
                {@render canonicalContentView(
                  'input',
                  inputContent,
                  loadingInputContent,
                  inputContentError,
                  showInputNative,
                  inputNativeLoaded,
                  inputNativeRaw,
                  loadingInputNative,
                  inputNativeError
                )}
              {:else if loadingOriginalBody}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if originalBodyError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{originalBodyError}</span>
                </div>
              {:else if originalBodyLoaded && originalRawBody !== undefined}
                <JsonBodyViewer
                  value={getDisplayBody(originalRawBody, originalRequestHeaders)}
                  emptyText={t('logs.detail.noBody')}
                  copyText={t('common.copy')}
                  copiedText={t('common.copied')}
                  copyFailedText={t('common.copyFailed')}
                  copySelectionText={t('common.copySelection')}
                  copyAllContentText={t('common.copyAllContent')}
                  expandAllText={t('common.expandAll')}
                  collapseAllText={t('common.collapseAll')}
                  defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
                />
              {:else}
                <div class="text-sm font-mono text-zinc-500 py-4 text-center">{t('logs.detail.noBody')}</div>
              {/if}
            </div>
          </div>
        {/if}

        <!-- TAB 2: Transformed Request -->
        {#if activeTab === 'transformed'}
          <div class="space-y-6">
            <!-- Headers Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.requestHeaders')}</div>
              {#if loadingRequestHeaders}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-3">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if requestHeadersError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{requestHeadersError}</span>
                </div>
              {:else if requestHeaders && Object.keys(requestHeaders).length > 0}
                <div class="border border-carbon-600 bg-carbon-900/60 divide-y divide-carbon-700">
                  {#each Object.entries(requestHeaders ?? {}) as [key, value]}
                    <div class="grid grid-cols-1 sm:grid-cols-[minmax(140px,30%)_1fr] gap-1 sm:gap-3 px-3 py-1.5 font-mono">
                      <div class="text-[11px] uppercase tracking-command text-zinc-400 break-all">{key}</div>
                      <div class="text-xs text-zinc-200 break-all">{value}</div>
                    </div>
                  {/each}
                </div>
              {:else}
                <div class="border border-carbon-600 bg-carbon-900/60">
                  <div class="px-3 py-2 text-xs font-mono text-zinc-500">{t('logs.detail.noHeaders')}</div>
                </div>
              {/if}
            </div>

            <!-- Body Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.requestBody')}</div>
              {#if loadingTransformedBody}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if transformedBodyError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{transformedBodyError}</span>
                </div>
              {:else if transformedBodyLoaded && transformedRawBody !== undefined}
                <JsonBodyViewer
                  value={getDisplayBody(transformedRawBody, requestHeaders)}
                  emptyText={t('logs.detail.noBody')}
                  copyText={t('common.copy')}
                  copiedText={t('common.copied')}
                  copyFailedText={t('common.copyFailed')}
                  copySelectionText={t('common.copySelection')}
                  copyAllContentText={t('common.copyAllContent')}
                  expandAllText={t('common.expandAll')}
                  collapseAllText={t('common.collapseAll')}
                  defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
                />
              {:else}
                <div class="text-sm font-mono text-zinc-500 py-4 text-center">{t('logs.detail.noBody')}</div>
              {/if}
            </div>
          </div>
        {/if}

        <!-- TAB 3: Response -->
        {#if activeTab === 'response'}
          <div class="space-y-6">
            <!-- Headers Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.responseHeaders')}</div>
              {#if loadingResponseHeaders}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-3">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if responseHeadersError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{responseHeadersError}</span>
                </div>
              {:else if responseHeaders && Object.keys(responseHeaders).length > 0}
                <div class="border border-carbon-600 bg-carbon-900/60 divide-y divide-carbon-700">
                  {#each Object.entries(responseHeaders ?? {}) as [key, value]}
                    <div class="grid grid-cols-1 sm:grid-cols-[minmax(140px,30%)_1fr] gap-1 sm:gap-3 px-3 py-1.5 font-mono">
                      <div class="text-[11px] uppercase tracking-command text-zinc-400 break-all">{key}</div>
                      <div class="text-xs text-zinc-200 break-all">{value}</div>
                    </div>
                  {/each}
                </div>
              {:else}
                <div class="border border-carbon-600 bg-carbon-900/60">
                  <div class="px-3 py-2 text-xs font-mono text-zinc-500">{t('logs.detail.noHeaders')}</div>
                </div>
              {/if}
            </div>

            <!-- Body Section -->
            <div>
              <div class="text-sm font-semibold mb-2 text-zinc-200 font-mono">{t('logs.detail.responseBody')}</div>
              {#if !isDiagnostic && ('output' in log && log.output && log.output.capture.state !== 'empty')}
                {@render canonicalContentView(
                  'output',
                  outputContent,
                  loadingOutputContent,
                  outputContentError,
                  showOutputNative,
                  outputNativeLoaded,
                  outputNativeRaw,
                  loadingOutputNative,
                  outputNativeError
                )}
              {:else if loadingResponseBody}
                <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
                  <LoadingIndicator label="" size="sm" centered={false} />
                  <span class="text-sm">{t('common.loading')}</span>
                </div>
              {:else if responseBodyError}
                <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-[11px] uppercase tracking-command text-red-300">
                  <span class="text-sm">{responseBodyError}</span>
                </div>
              {:else if responseBodyLoaded && responseRawBody !== undefined}
                <JsonBodyViewer
                  value={getDisplayBody(
                    responseRawBody,
                    responseHeaders,
                    requestHeaders ?? originalRequestHeaders
                  )}
                  emptyText={t('logs.detail.noBody')}
                  copyText={t('common.copy')}
                  copiedText={t('common.copied')}
                  copyFailedText={t('common.copyFailed')}
                  copySelectionText={t('common.copySelection')}
                  copyAllContentText={t('common.copyAllContent')}
                  expandAllText={t('common.expandAll')}
                  collapseAllText={t('common.collapseAll')}
                  defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
                />
              {:else}
                <div class="text-sm font-mono text-zinc-500 py-4 text-center">{t('logs.detail.noBody')}</div>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>
