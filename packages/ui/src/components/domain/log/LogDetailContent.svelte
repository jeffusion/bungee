<script lang="ts">
  import { _, isLoading } from '$i18n';
  import { Check, ChevronRight, CodeXml, Copy, CopyPlus, FileText, Settings2, Sparkle, User, X } from 'lucide-svelte';
  import { formatSSELog } from '@jeffusion/bungee-types';
  import { ApiError } from '$api/client';
  import { loadBodyById, loadHeaderById, type LogDiagnosticEntry, type LogEntry, type LoggedBody } from '$api/logs';
  import { BCheckbox, LoadingIndicator, BSegmentedControl } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import { copyToClipboard } from '$utils/clipboard';
  import JsonBodyViewer from './JsonBodyViewer.svelte';
  import RedactionEvidence from './RedactionEvidence.svelte';
  import { readingBlocks, readingSections, readingState } from './reading';
  import { bodyStatus, transportExplanation } from './outcomes';

  type Direction = 'input' | 'output';
  type Headers = Record<string, string>;
  type Props = { log: LogEntry; onRefresh: () => void } | { log: LogDiagnosticEntry; onRefresh?: never };
  let { log, onRefresh }: Props = $props();
  let side = $state<Direction>('input');
  const t = (key: string, values?: any) => ($isLoading ? key : $_(key, values));
  const roleIcons = { user: User, assistant: Sparkle, developer: CodeXml, system: Settings2, tool: CodeXml, message: FileText, call: CodeXml };
  const uid = $props.id();
  let raw = $state(false);
  let expandedBlocks = $state<Record<string, boolean>>({});
  let copyFeedback = $state<{ key: string; copied: boolean }>();
  const labels = $derived('diagnostic' in log
    ? ['logs.detail.tabUpstreamRequest', 'logs.detail.tabUpstreamResponse']
    : log.transportType === 'websocket'
      ? ['logs.chain.inbound', 'logs.chain.outbound']
      : ['logs.content.input', 'logs.content.output']);

  function selectSide(value: string) {
    side = value as Direction;
    raw = false;
  }

  $effect(() => {
    if (!copyFeedback) return;
    const timer = setTimeout(() => copyFeedback = undefined, 1500);
    return () => clearTimeout(timer);
  });

  async function copy(text: string, key: string) {
    copyFeedback = { key, copied: await copyToClipboard(text) };
  }

  async function loadPacket(headerId?: string, bodyId?: string) {
    const [headers, body] = await Promise.all([
      headerId ? loadHeaderById(headerId).catch(() => null) : undefined,
      bodyId ? loadBodyById(bodyId).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404 && error.message === 'Body not found') {
          return 'expired' as const;
        }
        return null;
      }) : undefined,
    ]);
    const expired = body === 'expired';
    return { headers, expired, body: expired ? undefined
      : bodyId && (!body || body.bodyId !== bodyId || body.content === undefined) ? null : body };
  }

  // Refresh metadata without reloading unchanged, potentially large packets in other rows.
  const headerId = $derived(side === 'output' ? log.respHeaderId : 'diagnostic' in log ? log.reqHeaderId : log.originalReqHeaderId);
  const bodyId = $derived.by(() => {
    if ('diagnostic' in log) return side === 'input' ? log.reqBodyId : log.respBodyId;
    const ref = log[side].nativeRef;
    return ref.state === 'available' ? ref.ref : undefined;
  });
  const acceptHeaderId = $derived('diagnostic' in log && side === 'output' && bodyId ? log.reqHeaderId : undefined);
  let retry = $state(0);
  const packet = $derived.by(() => {
    retry;
    return Promise.all([
      loadPacket(headerId, bodyId),
      acceptHeaderId ? loadHeaderById(acceptHeaderId).catch(() => undefined) : undefined,
    ]);
  });

  function header(headers: Headers | null | undefined, name: string): string {
    return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';
  }
</script>

{#snippet copyButton(key: string, label: string, text: () => string, kind: 'text' | 'headers' | 'group' = 'text')}
  {@const result = copyFeedback?.key === key ? copyFeedback.copied : undefined}
  {@const title = result === undefined ? label : `${label} · ${t(result ? 'common.copied' : 'common.copyFailed')}`}
  <Button size="icon-sm" variant="ghost" class="shrink-0 text-zinc-400 {kind === 'headers' ? 'border-0' : ''}" {title} aria-label={title} onclick={() => copy(text(), key)}>
    {#if result === undefined && kind === 'group'}<CopyPlus aria-hidden="true" class="size-4" />
    {:else if result === undefined}<Copy aria-hidden="true" class="size-4" />
    {:else if result}<Check aria-hidden="true" class="size-4 text-emerald-400" />
    {:else}<X aria-hidden="true" class="size-4 text-red-400" />{/if}
  </Button>
{/snippet}

{#snippet headersRow(label: string, headers: Headers | null | undefined, key: string, show: boolean)}
  {#if headers === null}
    <p class="text-sm text-red-300">{label} · {t('logs.detail.headerError')}</p>
  {:else if headers}
    {@const open = expandedBlocks[key] ?? show}
    {@const entries = Object.entries(headers)}
    <div class="border border-carbon-600 bg-carbon-900">
      <div class="flex items-center gap-2 bg-carbon-800 px-2 py-0.5">
        <Button variant="ghost" size="sm" class="min-w-0 flex-1 justify-start border-transparent px-0 text-sm font-medium normal-case tracking-normal text-zinc-200"
          aria-expanded={open} aria-controls={`${uid}-${key}`} onclick={() => expandedBlocks[key] = !open}>
          <ChevronRight aria-hidden="true" class="size-4 shrink-0 {open ? 'rotate-90' : ''}" />
          {label} <span class="font-mono text-zinc-400">{t('logs.detail.headersCount', { values: { count: entries.length } })}</span>
        </Button>
        {#if entries.length}
          {@render copyButton(key, t('logs.detail.copyHeaders', { values: { label } }),
            () => entries.map(([name, value]) => `${name}: ${value}`).join('\n'), 'headers')}
        {/if}
      </div>
      <dl id={`${uid}-${key}`} hidden={!open} class="max-h-80 overflow-auto border-t border-carbon-600 px-2 py-1">
        {#each entries as [name, value] (name)}
          <div class="grid grid-cols-[minmax(0,38%)_minmax(0,1fr)] gap-3 border-b border-carbon-600/60 py-1 font-mono text-label last:border-none sm:grid-cols-[minmax(10rem,28%)_minmax(0,1fr)] sm:text-sm">
            <dt class="break-all text-zinc-400">{name}</dt><dd class="break-all text-zinc-200">{value}</dd>
          </div>
        {:else}
          <div class="text-sm text-zinc-400">{t('logs.detail.noHeaders')}</div>
        {/each}
      </dl>
    </div>
  {/if}
{/snippet}

{#snippet jsonBlock(value: unknown, title: string)}
  <JsonBodyViewer {value} {title} emptyText={t('logs.content.emptyNotice')}
    copyText={t(title ? 'common.copy' : 'logs.content.copyRaw')} copiedText={t('common.copied')} copyFailedText={t('common.copyFailed')}
    copySelectionText={t('common.copySelection')} copyAllContentText={t('common.copyAllContent')}
    expandAllText={t('common.expandAll')} collapseAllText={t('common.collapseAll')} />
{/snippet}

{#snippet payload(value: unknown, title: string, type: string, accept = '')}
  {@const display = typeof value === 'string' ? formatSSELog(value, type, undefined, accept) : value}
  {#if typeof display === 'string' && !/^(?:application\/json|[^;]+\+json)(?:;|$)/i.test(type)}
    <div>
      <div class="flex items-center justify-between text-sm font-medium text-zinc-200">
        {title}{@render copyButton(title, `${t('common.copy')} · ${title}`, () => display)}
      </div>
      <pre class="whitespace-pre-wrap font-mono text-sm leading-6 text-zinc-200 [overflow-wrap:anywhere]">{display}</pre>
    </div>
  {:else}
    {@render jsonBlock(display, title)}
  {/if}
{/snippet}

{#snippet disclosure(key: string, label: string, value: unknown, index?: string, file?: string)}
  <details class="group min-w-0 {index ? 'bg-carbon-900' : 'border-t border-carbon-600'}" bind:open={expandedBlocks[key]}>
    <summary class="flex min-h-control-lg cursor-pointer items-center gap-2 break-all py-2.5 text-sm text-zinc-300 focus-visible:outline-nexus-500 {index ? 'px-3 font-mono' : ''}">
      <ChevronRight class="size-4 shrink-0 group-open:rotate-90" aria-hidden="true" />
      <span class="font-medium">{label}</span>
      {#if file}<span class="min-w-0 truncate text-zinc-400">{file}</span>{/if}
    </summary>
    {#if expandedBlocks[key]}{@render jsonBlock(value, index ? `${label} · #${index}` : label)}{/if}
  </details>
{/snippet}

{#snippet messages(blocks: ReturnType<typeof readingSections>)}
  <ol class="divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900">
    {#each blocks.messages as message, i}
      {@const role = message.tool ? 'call' : message.role === 'model' ? 'assistant' : message.role}
      {@const known = Object.hasOwn(roleIcons, role)}
      {@const Icon = known ? roleIcons[role as keyof typeof roleIcons] : FileText}
      {@const label = known ? t(`logs.content.roles.${role}`) : role}
      {@const texts = message.parts.filter(part => part.type === 'text')}
      {@const key = `${side}:${i}`}
      <li class="min-w-0 px-3 py-3 sm:px-4">
        <section class="min-w-0 space-y-1.5">
          <div class="flex items-center gap-2">
            <span class="font-mono text-label text-zinc-400">#{String(i + 1).padStart(2, '0')}</span>
            <h4 class="inline-flex min-w-0 items-center gap-1.5 border border-carbon-500 bg-carbon-800 px-2 py-0.5 font-mono text-label text-zinc-200" title={label}>
              <Icon class="size-4 shrink-0 text-zinc-400" aria-hidden="true" /><span class="truncate">{label}</span>
            </h4>
            <span class="ml-auto"></span>
            {#if texts.length > 1}
              {@render copyButton(key, t('logs.content.copyGroup', { values: { index: i + 1 } }), () => texts.map(part => part.text).join(''), 'group')}
            {:else if texts.length}
              {@render copyButton(key, t('logs.content.copyText', { values: { index: i + 1 } }), () => texts[0]!.text)}
            {:else if message.tool}
              {@render copyButton(key, t('logs.content.copyCall', { values: { index: i + 1 } }), () => JSON.stringify(message.tool!.value, null, 2))}
            {/if}
          </div>
          {#each message.parts as part, j}
            {@const partKey = `${key}:${j}`}
            {#if part.type === 'text'}
              <div class="flex items-start gap-2">
                <pre class="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] font-sans text-base leading-7 text-zinc-200">{part.text}</pre>
                {#if texts.length > 1}
                  {@render copyButton(partKey, t('logs.content.copyPart', { values: { index: i + 1, part: j + 1 } }), () => part.text)}
                {/if}
              </div>
            {:else}
              {@render disclosure(partKey, message.tool?.name || part.label, part.value, `${i + 1}.${j + 1}`, message.tool?.file)}
            {/if}
          {/each}
        </section>
      </li>
    {/each}
  </ol>
  {#if blocks.metadata.length}
    {@render disclosure(`${side}:metadata`, t('logs.content.metadata'), blocks.metadata)}
  {/if}
{/snippet}

{#snippet client(entry: LogEntry, body: LoggedBody | null | undefined, headers: Headers | null | undefined, expired: boolean)}
  {@const view = entry[side]}
  {@const input = side === 'input'}
  {@const type = header(headers, 'content-type')}
  {@const protocol = entry.protocol === 'responses' || entry.protocol === 'gemini'}
  {@const pending = view.capture.state === 'pending' || view.nativeRef.state === 'pending' || view.contentRef.state === 'pending' || entry.result.state === 'running' || entry.observation === 'active'}
  {#if input && entry.query}<p class="break-all text-sm text-zinc-400">{t('logs.detail.query')} <code>{entry.query}</code></p>{/if}
  {@render headersRow(t(input ? 'logs.detail.requestHeaders' : 'logs.detail.responseHeaders'), headers, side, !body)}
  {#if body === null || pending || headers === null}
    <div class="flex flex-wrap items-center gap-2 text-sm text-zinc-300" aria-live="polite">
      {#if body === null}{t('logs.content.readError')}
      {:else if pending}{t('logs.capture.pending')}{/if}
      <Button variant="ghost" size="sm" onclick={() => {
        document.getElementById(uid)?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
        if (body === null || headers === null) retry++;
        onRefresh?.();
      }}>{t('common.refresh')}</Button>
    </div>
  {/if}
  {#if body}
    {@const state = protocol ? readingState(entry, side, body.content, type) : 'body'}
    {@const partial = state === 'partial' || view.capture.state !== 'available'}
    {#if partial && !pending}<p class="text-sm text-amber-300">{t('logs.content.partialNotice')}</p>{/if}
    {#if !protocol}
      {@render payload(body.content, t(input ? 'logs.detail.requestBody' : 'logs.detail.responseBody'), type)}
    {:else if raw}
      {@render jsonBlock(body.content, '')}
    {:else if !pending && !partial && state !== 'partial' && state !== 'pending'}
      {@render messages(readingSections(readingBlocks(body.content, side, state, entry.path)))}
    {/if}
  {:else if !expired && protocol && view.contentRef.state === 'available' && view.nativeRef.state === 'unavailable'}
    <p class="text-sm text-amber-300">{t('logs.content.noOriginal')}</p>
  {/if}
{/snippet}

<div class="min-w-0 space-y-3" data-testid="logs-detail-content">
  {#if 'diagnostic' in log}
    <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-zinc-400 [overflow-wrap:anywhere]">
      <span>{log.method} <code class="ml-2 text-zinc-200">{log.transformedPath || log.path}</code></span>
      {#if log.query}<span>{t('logs.detail.query')} <code class="text-zinc-200">{log.query}</code></span>{/if}
      {#if log.transportOutcome}<span>{t('logs.basis.transport')} · {t(`logs.transport.${log.transportOutcome}`)}</span>{/if}
      {#if log.transportCode}
        {@const explanation = transportExplanation(log.transportCode)}
        <span>{t('logs.detail.transportCode')} <code title={explanation ? t(explanation) : log.transportCode}>{log.transportCode}</code></span>
      {:else if log.transportOutcome === 'cancelled'}<span>{t('logs.detail.transportCodeUnrecorded')}</span>{/if}
      {#if log.protocolCode}<span>{t('logs.detail.protocolCode')} <code>{log.protocolCode}</code></span>{/if}
      {#if log.closeCode != null}<span>{t('logs.closeCode')} <code>{log.closeCode}</code></span>{/if}
    </div>
    {#if log.errorMessage}<p class="text-sm text-red-300 [overflow-wrap:anywhere]">{log.errorMessage}</p>{/if}
  {/if}
  <div id={uid} class="flex flex-wrap items-center justify-between gap-2">
    <BSegmentedControl ariaLabel={t('logs.detail.title')} value={side} onchange={selectSide}
      options={[{ value: 'input', label: t(labels[0]) }, { value: 'output', label: t(labels[1]) }]} />
    {#await packet then [data]}
      {#if 'result' in log}
        {@const view = log[side]}
        {#if data.body}
          <div class="flex flex-wrap items-center gap-4">
            {#if data.body.redaction}<RedactionEvidence evidence={data.body.redaction} compact />{/if}
            {#if log.protocol === 'responses' || log.protocol === 'gemini'}
              <BCheckbox label={t('logs.content.showRaw')} checked={raw} onchange={(checked) => raw = checked} />
            {/if}
          </div>
        {:else if data.body !== null && view.capture.state !== 'pending' && view.nativeRef.state !== 'pending'}
          <span class="text-sm text-zinc-400">{t(side === 'input' ? 'logs.detail.requestBody' : 'logs.detail.responseBody')} · {data.expired ? t('logs.capture.reasons.expired') : bodyStatus(view, t)}</span>
        {/if}
      {/if}
    {/await}
  </div>
  {#await packet}
    <LoadingIndicator label={t('common.loading')} size="sm" />
  {:then [data, requestHeaders]}
    {#if 'diagnostic' in log}
      {@const input = side === 'input'}
      {@const title = t(input ? 'logs.detail.upstreamRequestBody' : 'logs.detail.attemptResponseBody')}
      {@const outbound = log.processingSteps?.find(step => step.step === 'outbound_redaction')?.detail}
      {@render headersRow(t(input ? 'logs.detail.upstreamRequestHeaders' : 'logs.detail.attemptResponseHeaders'), data.headers, side, !data.body)}
      {#if input && (outbound || data.body?.redaction)}
        <RedactionEvidence dual title={t('redaction.upstreamBodyLogCopy')} note={t('redaction.upstreamBodyLogCopyNote')}
          outboundEvidence={outbound} evidence={data.body?.redaction} />
      {:else if !input && data.body?.redaction}
        <RedactionEvidence evidence={data.body.redaction} />
      {/if}
      {#if data.body}
        {@render payload(data.body.content, title, header(data.headers, 'content-type'), header(requestHeaders, 'accept'))}
      {:else if data.expired || data.body === null}
        <p class="text-sm text-red-300">{title} · {t(data.expired ? 'logs.capture.reasons.expired' : 'logs.content.readError')}</p>
      {:else if !data.headers}
        <p class="text-sm text-zinc-400">{t(input ? 'logs.detail.noUpstreamRequestBody' : 'logs.detail.noUpstreamResponseBody')}</p>
      {/if}
      {#if data.body === null || data.headers === null}
        <Button variant="ghost" size="sm" onclick={() => retry++}>{t('common.refresh')}</Button>
      {/if}
    {:else}
      {@render client(log, data.body, data.headers, data.expired)}
    {/if}
  {/await}
</div>
