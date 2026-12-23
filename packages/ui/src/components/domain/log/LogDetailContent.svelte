<script lang="ts">
  import { _, isLoading } from '$i18n';
  import {
    transportTypeLabel,
    protocolTone,
    transportExplanation,
  } from './outcomes';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import JsonBodyViewer from './JsonBodyViewer.svelte';
  import RedactionEvidence from './RedactionEvidence.svelte';
  import type { ContentPart, LoggedBody, LogDiagnosticEntry, LogEntry, TransportType } from '$api/logs';
  import { getContent, loadBodyById, loadHeaderById } from '$api/logs';
  import { LoadingIndicator, SegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { copyToClipboard } from '$utils/clipboard';
  import { formatSSELog } from '@jeffusion/bungee-types';

  let {
    log,
    parentPath,
    parentTransportType,
  }: {
    log: LogEntry | LogDiagnosticEntry;
    parentPath?: string;
    parentTransportType?: TransportType | null;
  } = $props();

  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));

  let isDiagnostic = $derived('diagnostic' in log && log.diagnostic === true);

  let showTransportType = $derived(parentTransportType === undefined || log.transportType !== parentTransportType);
  let hasTransformedPath = $derived(!!(log.transformedPath && log.transformedPath !== log.path));
  let showPath = $derived(hasTransformedPath || log.path !== parentPath);
  let hasProtocolFacts = $derived(
    ('protocolOutcome' in log && !!log.protocolOutcome) ||
    ('transportCode' in log && !!log.transportCode) ||
    ('protocolCode' in log && !!log.protocolCode) ||
    (isDiagnostic && 'connectionId' in log && !!log.connectionId) ||
    log.closeCode !== undefined,
  );
  let hasRequestInfo = $derived(showTransportType || hasProtocolFacts || showPath || !!log.query);

  type Tab = 'input' | 'output' | 'sent' | 'response';
  let selectedTab = $state<Tab>();
  const activeTab = $derived<Tab>(isDiagnostic
    ? selectedTab === 'response' ? 'response' : 'sent'
    : selectedTab === 'output' ? 'output' : 'input');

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
  type Content = Awaited<ReturnType<typeof getContent>>;
  let inputContent = $state<Content | null>(null);
  let outputContent = $state<Content | null>(null);
  let loadingInputContent = $state(false);
  let loadingOutputContent = $state(false);
  let inputContentError = $state<string | null>(null);
  let outputContentError = $state<string | null>(null);

  // Native evidence state (explicit booleans preserve null / false / 0 primitives)
  let showInputNative = $state(false);
  let showOutputNative = $state(false);
  let inputNativeLoaded = $state(false);
  let outputNativeLoaded = $state(false);
  let inputNativeRaw = $state<LoggedBody>();
  let outputNativeRaw = $state<LoggedBody>();
  let loadingInputNative = $state(false);
  let loadingOutputNative = $state(false);
  let inputNativeError = $state<string | null>(null);
  let outputNativeError = $state<string | null>(null);

  // Direct Raw Bodies state (for diagnostic attempts or canonical absence)
  let originalRawBody = $state<LoggedBody>();
  let originalBodyLoaded = $state(false);
  let loadingOriginalBody = $state(false);
  let originalBodyError = $state<string | null>(null);

  let sentRawBody = $state<LoggedBody>();
  let sentBodyLoaded = $state(false);
  let loadingSentBody = $state(false);
  let sentBodyError = $state<string | null>(null);

  let responseRawBody = $state<LoggedBody>();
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

  const uid = $props.id();
  let expandedHeaders = $state<Record<string, boolean>>({});
  const currentView = $derived(activeTab === 'input' ? inputContent?.view : activeTab === 'output' ? outputContent?.view : undefined);
  const canSwitchView = $derived(currentView?.nativeRef.state === 'available' && !(currentView.contentRef.state === 'available' && currentView.contentRef.ref === currentView.nativeRef.ref));
  const showRaw = $derived(activeTab === 'input' ? showInputNative : showOutputNative);
  let copyCandidateFeedback = $state<Record<string, string>>({});

  const BODY_VIEWER_DEFAULT_EXPAND_DEPTH = 2;

  function chipClass(tone = 'border-carbon-500 bg-carbon-700/50 text-zinc-300'): string {
    return `inline-flex items-center gap-1 border px-2 py-0.5 font-mono text-2xs uppercase tracking-command ${tone}`;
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

    sentRawBody = undefined;
    sentBodyLoaded = false;
    loadingSentBody = false;
    sentBodyError = null;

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

  async function loadContent(direction: 'input' | 'output', force = false) {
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
      showInputNative = true;
      if (inputNativeLoaded || loadingInputNative) return;
      const seq = ++inputNativeSeq;
      loadingInputNative = true;
      inputNativeError = null;
      try {
        const body = await loadBodyById(ref);
        if (currentGen !== recordGeneration || seq !== inputNativeSeq) return;
        inputNativeRaw = body;
        inputNativeLoaded = true;
      } catch (err: any) {
        if (currentGen !== recordGeneration || seq !== inputNativeSeq) return;
        inputNativeError = err.message || 'Failed to load native evidence';
      } finally {
        if (currentGen === recordGeneration && seq === inputNativeSeq) {
          loadingInputNative = false;
        }
      }
    } else {
      showOutputNative = true;
      if (outputNativeLoaded || loadingOutputNative) return;
      const seq = ++outputNativeSeq;
      loadingOutputNative = true;
      outputNativeError = null;
      try {
        const body = await loadBodyById(ref);
        if (currentGen !== recordGeneration || seq !== outputNativeSeq) return;
        outputNativeRaw = body;
        outputNativeLoaded = true;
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

  async function loadSentBody() {
    if (!log.reqBodyId || sentBodyLoaded || loadingSentBody) return;
    const currentGen = recordGeneration;
    const seq = ++reqBodySeq;
    loadingSentBody = true;
    sentBodyError = null;
    try {
      const body = await loadBodyById(log.reqBodyId);
      if (currentGen !== recordGeneration || seq !== reqBodySeq) return;
      sentRawBody = body;
      sentBodyLoaded = true;
    } catch (err: any) {
      if (currentGen !== recordGeneration || seq !== reqBodySeq) return;
      sentBodyError = err.message || 'Failed to load request body';
    } finally {
      if (currentGen === recordGeneration && seq === reqBodySeq) {
        loadingSentBody = false;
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

  function loadActiveTabData(tab: Tab) {
    switch (tab) {
      case 'input':
        void loadOriginalHeaders();
        if ('input' in log && log.input.capture.state !== 'empty') void loadContent('input');
        else void loadOriginalBody();
        break;
      case 'output':
        void loadResponseHeaders();
        if ('output' in log && log.output.capture.state !== 'empty') void loadContent('output');
        else void loadResponseBody();
        break;
      case 'sent':
        void loadRequestHeaders();
        void loadSentBody();
        break;
      case 'response':
        void loadResponseHeaders();
        void loadRequestHeaders(); // Accept is needed when the response omits Content-Type.
        void loadResponseBody();
        break;
    }
  }

  function selectTab(nextTab: Tab) {
    if (nextTab === activeTab) return;
    selectedTab = nextTab;
    loadActiveTabData(nextTab);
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
    const generation = recordGeneration;
    const copied = await copyToClipboard(text);
    if (key && generation === recordGeneration) {
      copyCandidateFeedback[key] = copied ? 'common.copied' : 'common.copyFailed';
    }
  }

  $effect(() => {
    const nextKey = computeRecordKey(log);
    if (nextKey !== activeRecordKey) {
      activeRecordKey = nextKey;
      recordGeneration++;
      clearAllCaches();
      expandedHeaders = {};
      copyCandidateFeedback = {};
      loadActiveTabData(activeTab);
    }
  });
</script>

{#snippet headersDisclosure(label: string, headers: Record<string, string> | null, loading: boolean, error: string | null, captured: boolean, key: string)}
  {#if captured || loading || error || headers}
    <div class="border border-carbon-600 bg-carbon-900/60">
      <div class="flex min-h-control-lg items-center justify-between gap-2 px-3">
        <button type="button" class="flex min-h-control-lg min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium text-zinc-200 hover:text-nexus-300 focus-visible:outline-nexus-500"
          aria-expanded={!!expandedHeaders[key]} aria-controls={`${uid}-${key}`} onclick={() => expandedHeaders[key] = !expandedHeaders[key]}>
          <ChevronRight aria-hidden="true" class="size-4 shrink-0 {expandedHeaders[key] ? 'rotate-90' : ''}" />
          {label}
          {#if loading}<span class="text-zinc-400">{t('common.loading')}</span>
          {:else if headers}<span class="font-mono text-zinc-400">{t('logs.detail.headersCount', { values: { count: Object.keys(headers).length } })}</span>{/if}
        </button>
        {#if headers && Object.keys(headers).length}
          <button type="button" class="payload-action" onclick={() => copyTextToClipboard(Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n'), key)}>{t('logs.detail.copyHeaders')}</button>
          <span role="status" class="text-sm text-zinc-300">{copyCandidateFeedback[key] ? t(copyCandidateFeedback[key]) : ''}</span>
        {/if}
      </div>
      <div id={`${uid}-${key}`} hidden={!expandedHeaders[key]} class="border-t border-carbon-600 bg-carbon-950/60">
        {#if error}<p class="break-words px-3 py-2 text-sm text-red-300">{error}</p>
        {:else if headers && Object.keys(headers).length}
          <dl class="max-h-72 overflow-auto divide-y divide-carbon-700/60">
            {#each Object.entries(headers) as [name, value] (name)}
              <div class="grid gap-1 px-3 py-1.5 font-mono text-sm sm:grid-cols-[minmax(12rem,28%)_minmax(0,1fr)] sm:gap-4">
                <dt class="break-all text-zinc-400">{name}</dt>
                <dd class="break-all text-zinc-200">{value}</dd>
              </div>
            {/each}
          </dl>
        {:else if !loading}<p class="px-3 py-2 text-sm text-zinc-400">{t('logs.detail.noHeaders')}</p>{/if}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet emptyBody(label: string)}
  <p class="border border-dashed border-carbon-600 bg-carbon-900/30 px-4 py-8 text-center text-sm text-zinc-400">{label}</p>
{/snippet}

{#snippet canonicalContentView(
  direction: 'input' | 'output',
  content: Content | null,
  loading: boolean,
  error: string | null,
  showNative: boolean,
  nativeLoaded: boolean,
  nativeRaw: LoggedBody | undefined,
  loadingNative: boolean,
  nativeError: string | null
)}
  <div class="space-y-4">
    {#if error}
      <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-2.5 flex items-center justify-between text-xs font-mono text-red-300">
        <span>{error}</span>
        <Button
          variant="ghost"
          size="sm"
          class="text-zinc-300 hover:text-white"
          onclick={() => loadContent(direction, true)}
        >
          {t('common.refresh')}
        </Button>
      </div>
    {/if}

    {#if content}
      {@const view = content.view}
      {@const part = content.parts[0]}
      {@const singleJson = content.parts.length === 1 && part?.type === 'json' && !part.group ? part : undefined}
      {@const sameAsNative = view.contentRef.state === 'available' && view.nativeRef.state === 'available' && view.contentRef.ref === view.nativeRef.ref}
      {@const isRunning = 'result' in log && log.result?.state === 'running'}
      {@const bodyTitle = t(direction === 'input' ? 'logs.detail.requestBody' : 'logs.detail.responseBody')}
      {#if showNative && !sameAsNative && view.nativeRef.state === 'available'}
    {#if nativeError}
      <div class="border-l-2 border-l-red-500 bg-red-500/5 px-4 py-2.5 flex items-center justify-between text-xs font-mono text-red-300">
        <span>{nativeError}</span>
        <Button
          variant="ghost"
          size="sm"
          class="text-zinc-300 hover:text-white"
          onclick={() => loadNativeEvidence(direction)}
          disabled={loading}
        >
          {t('common.refresh')}
        </Button>
      </div>
    {/if}

        {#if loadingNative}<LoadingIndicator label={t('common.loading')} size="sm" />
        {:else if nativeLoaded}
          {#if nativeRaw?.redaction}<RedactionEvidence evidence={nativeRaw.redaction} />{/if}
          <JsonBodyViewer title={t('logs.content.rawView')} value={nativeRaw?.content} emptyText={t('logs.content.emptyNotice')}
            copyText={t('common.copy')} copiedText={t('common.copied')} copyFailedText={t('common.copyFailed')}
            expandAllText={t('common.expandAll')} collapseAllText={t('common.collapseAll')}
            defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH} />
        {/if}
      {:else}
      {#if content.redaction}<RedactionEvidence evidence={content.redaction} />{/if}
      {#if singleJson && sameAsNative && view.capture.state === 'available' && view.projection === 'complete' && !isRunning}
        <JsonBodyViewer
          title={`${bodyTitle} · JSON`}
          value={singleJson.value}
          emptyText={t('logs.content.emptyNotice')}
          copyText={t('common.copy')}
          copiedText={t('common.copied')}
          copyFailedText={t('common.copyFailed')}
          expandAllText={t('common.expandAll')}
          collapseAllText={t('common.collapseAll')}
          defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
        />
      {:else}
      {@const groups = groupParts(content.parts)}
      <div class="space-y-4">
      {#if view.capture.state !== 'available' || view.projection === 'partial' || isRunning || view.nativeRef.state === 'unavailable'}
        <!-- Capture state banner -->
        <div class="flex flex-wrap items-center justify-between gap-2 border border-carbon-600 bg-carbon-900/80 px-3 py-2 text-xs font-mono">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-zinc-400">{t('logs.capture.' + view.capture.state)}</span>
            {#if view.capture.state === 'unavailable' && view.capture.reason}
              <span class="text-amber-400">({view.capture.reason})</span>
            {/if}
            {#if view.projection === 'partial'}
              <span class="border border-nexus-500/60 bg-nexus-500/10 px-1.5 py-0.5 text-2xs text-nexus-300">
                {t('logs.content.partialNotice')}
              </span>
            {/if}
            {#if view.capture.state === 'pending' || isRunning}
              <Button
                variant="ghost"
                size="sm"
                class="text-nexus-300 hover:text-nexus-200 ml-2"
                onclick={() => loadContent(direction, true)}
                title={t('common.refresh')}
              >
                {#if loading}
                  <LoadingIndicator label="" size="xs" tone="light" centered={false} />
                {/if}
                {t('common.refresh')}
              </Button>
            {/if}
          </div>

          {#if view.nativeRef.state === 'unavailable'}
            <span class="text-zinc-500 text-2xs" title={view.nativeRef.reason}>{t('logs.content.nativeUnavailable')}</span>
          {/if}
        </div>
      {/if}

      <!-- Standardized parts & groups -->
      {#if groups.length > 0}
        <div class="space-y-4">
          {#each groups as group, gIdx (group.groupId)}
            <div class="space-y-3 {groups.length > 1 ? 'border border-carbon-600 bg-carbon-900/40 p-3' : ''}">
              {#if group.label}
                <div class="flex items-center justify-between border-b border-carbon-700 pb-2">
                  <span class="font-mono text-xs font-bold uppercase tracking-command text-zinc-300">
                    {group.label}
                  </span>
                  {#if group.textOnly}
                    <Button
                      variant="ghost"
                      size="sm"
                      class="text-zinc-300 hover:text-nexus-300"
                      onclick={() => copyTextToClipboard(group.textOnly, group.groupId)}
                    >
                      {t(copyCandidateFeedback[group.groupId] || 'logs.content.copyText')}
                    </Button>
                  {/if}
                </div>
              {/if}

              <div class="space-y-3">
                {#each group.parts as part, pIdx}
                  {#if part.type === 'text'}
                    <div class="min-w-0 border border-carbon-600 bg-carbon-900">
                      <div class="flex min-h-control-lg items-center justify-between gap-2 border-b border-carbon-600 px-3 py-1">
                        <h3 class="text-sm font-semibold text-zinc-200">{group.parts.filter(item => item.type === 'text').length > 1 ? t('logs.content.textPart', { values: { index: pIdx + 1 } }) : t('logs.content.textContent')}</h3>
                        <button type="button" class="payload-action" onclick={() => copyTextToClipboard(part.text, `${group.groupId}-${pIdx}`)}>{t(copyCandidateFeedback[`${group.groupId}-${pIdx}`] || 'common.copy')}</button>
                      </div>
                      <pre class="whitespace-pre-wrap [overflow-wrap:anywhere] bg-carbon-950/60 px-3.5 py-3 font-mono text-sm leading-relaxed text-zinc-100">{part.text}</pre>
                    </div>
                  {:else if part.type === 'json'}
                    <div class="min-w-0">
                      <JsonBodyViewer
                        title={singleJson ? `${bodyTitle} · JSON` : group.parts.filter(item => item.type === 'json').length > 1 ? t('logs.content.jsonPart', { values: { index: pIdx + 1 } }) : t('logs.content.jsonContent')}
                        value={part.value}
                        emptyText={t('logs.content.emptyNotice')}
                        copyText={t('common.copy')}
                        copiedText={t('common.copied')}
                        copyFailedText={t('common.copyFailed')}
                        expandAllText={t('common.expandAll')}
                        collapseAllText={t('common.collapseAll')}
                        defaultExpandDepth={BODY_VIEWER_DEFAULT_EXPAND_DEPTH}
                      />
                    </div>
                  {:else if part.type === 'blob'}
                    <div class="border border-carbon-700 bg-carbon-950 p-2 font-mono text-xs text-zinc-400 flex items-center justify-between">
                      <span>BLOB ({part.mediaType})</span>
                      <span class="text-2xs text-zinc-500">{part.ref}</span>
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
      {/if}
      {/if}
  {:else if loading}
    <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
      <LoadingIndicator label="" size="sm" centered={false} />
      <span class="text-sm">{t('common.loading')}</span>
    </div>
  {:else if !error && !nativeError}
    {@render emptyBody(t(direction === 'input' ? 'logs.detail.noRequestBody' : 'logs.detail.noResponseBody'))}
  {/if}
  </div>
{/snippet}

<div class="min-w-0 space-y-4" data-testid="logs-detail-content">
  <!-- Path & Query & Protocol Info -->
  {#if hasRequestInfo}
  <div class="text-xs">
    <h4 class="mb-3 font-mono text-xs font-bold uppercase tracking-command text-zinc-100 sr-only">{t('logs.detail.requestInfo')}</h4>
    <div class="space-y-2">
      <div class="flex items-center gap-3 flex-wrap">
        {#if showTransportType}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.transportType')}</div>
            <span class={chipClass()}>{transportTypeLabel(log.transportType)}</span>
          </div>
        {/if}
        {#if isDiagnostic && 'connectionId' in log && log.connectionId}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.connectionId')}</div>
            <span class="font-mono text-xs break-all text-zinc-300 select-all" title={log.connectionId}>{log.connectionId}</span>
          </div>
        {/if}
        {#if 'protocolOutcome' in log && log.protocolOutcome}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.protocolOutcome')}</div>
            <span class={chipClass(protocolTone(log.protocolOutcome))}>{t(`logs.protocolOutcome.${log.protocolOutcome}`)}</span>
          </div>
        {/if}
        {#if 'transportCode' in log && log.transportCode}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.transportCode')}</div>
            <span class={chipClass('border-carbon-600 bg-carbon-800 text-zinc-300')} title={transportExplanation(log.transportCode) ? t(transportExplanation(log.transportCode)!) : log.transportCode}>
              {log.transportCode}
            </span>
          </div>
        {/if}
        {#if 'protocolCode' in log && log.protocolCode}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.protocolCode')}</div>
            <span class={chipClass('border-carbon-600 bg-carbon-800 text-zinc-300')}>{log.protocolCode}</span>
          </div>
        {/if}
        {#if isDiagnostic && log.closeCode !== undefined}
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.closeCode')}</div>
            <span class={chipClass(log.closeCode === 1000 || log.closeCode === 1001 ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-amber-500/60 bg-amber-500/10 text-amber-300')}>{log.closeCode}</span>
          </div>
        {/if}
      </div>

      {#if hasTransformedPath}
        <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.originalPath')}</div>
            <div class="font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200">{log.path}</div>
          </div>
          <div>
            <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.transformedPath')}</div>
            <div class="font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200">{log.transformedPath}</div>
          </div>
        </div>
      {:else if showPath}
        <div>
          <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.path')}</div>
          <div class="font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200">{log.path}</div>
        </div>
      {/if}

      {#if log.query}
        <div>
          <div class="text-label text-zinc-400 mb-0.5">{t('logs.detail.query')}</div>
          <div class="font-mono text-xs bg-carbon-700/50 px-2.5 py-1.5 break-all border border-carbon-600 text-zinc-200">{log.query}</div>
        </div>
      {/if}
    </div>
  </div>
  {/if}

  <!-- Route & Upstream / Transformer -->
  {#if log.routePath || ('transformer' in log && log.transformer)}
    <div class="flex items-center gap-4 flex-wrap text-xs font-mono">
      {#if log.routePath}
        <div>
          <span class="text-label text-zinc-400 mr-1.5">{t('logs.detail.routePath')}:</span>
          <span class="text-zinc-200">{log.routePath}</span>
        </div>
      {/if}
      {#if 'transformer' in log && log.transformer}
        <div>
          <span class="text-label text-zinc-400 mr-1.5">{t('logs.detail.transformer')}:</span>
          <span class="text-zinc-200">{log.transformer}</span>
        </div>
      {/if}
    </div>
  {/if}

  <!-- Error Info -->
  {#if log.errorMessage}
    <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-sm text-red-300 flex items-start gap-2">
      <svg xmlns="http://www.w3.org/2000/svg" class="stroke-current shrink-0 h-5 w-5 mt-0.5" fill="none" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <div>
        <div class="font-bold">{t('logs.detail.errorInfo')}</div>
        <div class="font-mono text-sm [overflow-wrap:anywhere] text-red-100 leading-relaxed">{log.errorMessage}</div>
      </div>
    </div>
  {/if}

  <!-- Auth Info -->
  {#if ('authLevel' in log && log.authLevel) || ('authSuccess' in log && log.authSuccess !== undefined)}
    <div>
      <h4 class="mb-2 font-mono text-xs font-bold uppercase tracking-command text-zinc-100">{t('logs.detail.authInfo')}</h4>
      <div class="grid grid-cols-2 gap-4">
        {#if 'authLevel' in log && log.authLevel}
          <div>
            <div class="text-xs text-zinc-400 mb-1">{t('logs.detail.authLevel')}</div>
            <div class="text-sm font-mono text-zinc-200">{log.authLevel}</div>
          </div>
        {/if}
        {#if 'authSuccess' in log && log.authSuccess !== undefined}
          <div>
            <div class="text-xs text-zinc-400 mb-1">{t('logs.detail.authResult')}</div>
            <span class={chipClass(log.authSuccess ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-red-500/60 bg-red-500/10 text-red-300')}>
              {log.authSuccess ? t('logs.detail.authSuccess') : t('logs.detail.authFailed')}
            </span>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <div class="mt-1">
    <div class="flex flex-wrap items-center justify-between gap-2 pb-3">
      <SegmentedControl
        ariaLabel={t('logs.detail.title')}
        options={isDiagnostic ? [
          { value: 'sent', label: t('logs.detail.tabUpstreamRequest') },
          { value: 'response', label: t('logs.detail.tabUpstreamResponse') },
        ] : [
          { value: 'input', label: t('logs.content.input') },
          { value: 'output', label: t('logs.content.output') },
        ]}
        value={activeTab}
        onchange={(next) => selectTab(next as Tab)}
      />
      {#if canSwitchView}
        <div role="group" aria-label={t('logs.detail.bodyPreview')} class="flex items-center gap-1">
          <button type="button" class="payload-action" aria-pressed={!showRaw} onclick={() => { if (activeTab === 'input') showInputNative = false; else showOutputNative = false; }}>{t('logs.content.normalizedView')}</button>
          <button type="button" class="payload-action" aria-pressed={showRaw} onclick={() => loadNativeEvidence(activeTab === 'input' ? 'input' : 'output')}>{t('logs.content.rawView')}</button>
        </div>
      {/if}
    </div>

    <div class="space-y-3">
      {#if activeTab === 'input'}
        <div class="space-y-6">
          {@render headersDisclosure(t('logs.detail.requestHeaders'), originalRequestHeaders, loadingOriginalHeaders, originalHeadersError, !!log.originalReqHeaderId, 'input-headers')}

          <!-- Body Section -->
          <div>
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
              <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-label uppercase tracking-command text-red-300">
                <span class="text-sm">{originalBodyError}</span>
              </div>
            {:else if originalBodyLoaded && originalRawBody !== undefined}
              {#if originalRawBody.redaction}<RedactionEvidence evidence={originalRawBody.redaction} />{/if}
              <JsonBodyViewer
                title={`${t('logs.detail.requestBody')} · JSON`}
                value={getDisplayBody(originalRawBody.content, originalRequestHeaders)}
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
              {@render emptyBody(t('logs.detail.noRequestBody'))}
            {/if}
          </div>
        </div>
      {:else if activeTab === 'sent'}
        {@const outboundStep = (log.processingSteps ?? []).find(step => step.step === 'outbound_redaction')}
        <div class="space-y-6">
          {@render headersDisclosure(t('logs.detail.upstreamRequestHeaders'), requestHeaders, loadingRequestHeaders, requestHeadersError, !!log.reqHeaderId, 'sent-headers')}

          <!-- Body Section -->
          <div>
            {#if outboundStep?.detail || sentRawBody?.redaction}<RedactionEvidence
              dual
              title={t('redaction.upstreamBodyLogCopy')}
              note={t('redaction.upstreamBodyLogCopyNote')}
              outboundEvidence={outboundStep?.detail}
              evidence={sentBodyLoaded ? sentRawBody?.redaction : undefined}
              logLoading={loadingSentBody}
            />{/if}
            {#if loadingSentBody}
              <div class="flex items-center gap-2 text-sm text-zinc-300 py-4">
                <LoadingIndicator label="" size="sm" centered={false} />
                <span class="text-sm">{t('common.loading')}</span>
              </div>
            {:else if sentBodyError}
              <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-label uppercase tracking-command text-red-300">
                <span class="text-sm">{sentBodyError}</span>
              </div>
            {:else if sentBodyLoaded && sentRawBody !== undefined}
              <JsonBodyViewer
                title={`${t('logs.detail.upstreamRequestBody')} · JSON`}
                value={getDisplayBody(sentRawBody.content, requestHeaders)}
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
              {@render emptyBody(t('logs.detail.noUpstreamRequestBody'))}
            {/if}
          </div>
        </div>
      {:else}
        <div class="space-y-6">
          {@render headersDisclosure(t(isDiagnostic ? 'logs.detail.upstreamResponseHeaders' : 'logs.detail.responseHeaders'), responseHeaders, loadingResponseHeaders, responseHeadersError, !!log.respHeaderId, 'response-headers')}

          <!-- Body Section -->
          <div>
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
              <div class="border-l-2 border-l-red-500 bg-red-500/5 px-3 py-2 font-mono text-label uppercase tracking-command text-red-300">
                <span class="text-sm">{responseBodyError}</span>
              </div>
            {:else if responseBodyLoaded && responseRawBody !== undefined}
              {#if responseRawBody.redaction}<RedactionEvidence evidence={responseRawBody.redaction} />{/if}
              <JsonBodyViewer
                title={`${t(isDiagnostic ? 'logs.detail.upstreamResponseBody' : 'logs.detail.responseBody')} · JSON`}
                value={getDisplayBody(
                  responseRawBody.content,
                  responseHeaders,
                  isDiagnostic ? requestHeaders : originalRequestHeaders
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
              {@render emptyBody(t(isDiagnostic ? 'logs.detail.noUpstreamResponseBody' : 'logs.detail.noResponseBody'))}
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </div>
</div>


<style>
  .payload-action {
    @apply min-h-control-sm shrink-0 px-2 text-sm text-zinc-400 hover:bg-carbon-800 hover:text-zinc-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-nexus-500;
  }
  .payload-action[aria-pressed='true'] {
    @apply bg-carbon-700 text-zinc-100;
  }
</style>
