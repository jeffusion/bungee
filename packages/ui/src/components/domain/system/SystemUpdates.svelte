<script lang="ts" module>
  import type { SystemUpdateStatus } from '@jeffusion/bungee-types';
  let cachedStatus: SystemUpdateStatus | null = null;
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { api, ApiError } from '$api/client';
  import { _, isLoading } from '$i18n';
  import { confirmAction } from '$stores/confirmation';
  import { getAuthStateRevision, isAuthenticationStateCurrent } from '$stores/auth';
  import { StatusBadge } from '$components/industrial';
  import { Button } from '$components/ui/button';
  import * as Popover from '$components/ui/popover';
  import * as Tooltip from '$components/ui/tooltip';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import Download from 'lucide-svelte/icons/download';
  import ExternalLink from 'lucide-svelte/icons/external-link';
  import Loader2 from 'lucide-svelte/icons/loader-2';
  import RotateCw from 'lucide-svelte/icons/rotate-cw';
  import TriangleAlert from 'lucide-svelte/icons/triangle-alert';
  import X from 'lucide-svelte/icons/x';
  import { version } from '../../../../../../package.json';

  let { mode = 'brand', returnFocus }: {
    mode?: 'brand' | 'rail';
    returnFocus?: HTMLElement | null;
  } = $props();
  const tipId = $props.id();
  const pendingKey = 'bungee.system-update.pending';
  const reloadKey = 'bungee.system-update.reload';
  let status = $state<SystemUpdateStatus | null>(cachedStatus);
  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
  let tipOpen = $state(false);
  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  let loading = $state(false);
  let checkingRelease = $state(false);
  let submitting = $state(false);
  let confirming = $state(false);
  let pendingId = $state<string | null>(null);
  let reloadIntent = $state<{ id: string; at: number } | null>(null);
  let seconds = $state(10);
  let error = $state<string | null>(null);
  let errorContext = $state<'status' | 'check' | 'operation' | null>(null);
  let destroyed = false;
  let generation = 0;
  const runningVersion = $derived(status?.running_version ?? version);
  const active = $derived(!!status?.operation && !['succeeded', 'failed', 'cancelled'].includes(status.operation.phase));
  const blocked = $derived(submitting || confirming || !!pendingId || !!reloadIntent || active);
  const ready = $derived(status?.operation?.phase === 'awaiting_confirmation');
  const newerRelease = $derived(!!status?.latest && status.latest.version.localeCompare(status.running_version, undefined, { numeric: true }) > 0);
  const operationFailed = $derived(!!status?.operation?.error || status?.operation?.phase === 'failed' || status?.operation?.phase === 'cancelled');
  const unknownResult = $derived(pendingId !== null && error === 'result_unknown' && errorContext === 'operation');
  const checkFailed = $derived(!!status?.check_error || (!!error && errorContext === 'check'));
  const statusReadFailed = $derived(!!error && errorContext === 'status');
  const actionError = $derived(!!error && errorContext !== 'status' && errorContext !== 'check');
  const unavailableRelease = $derived(newerRelease && (status?.can_upgrade === false || !!status?.unavailable_reason)
    && !checkFailed && !statusReadFailed && !operationFailed && !actionError);
  const downloadAction = $derived(newerRelease && status?.can_upgrade === true && !status?.unavailable_reason && !status?.check_error
    && !status?.checking && !checkingRelease && (unknownResult || (!error && !loading)));
  const available = $derived(downloadAction && !blocked && !operationFailed);
  const needsAttention = $derived(available || active || !!pendingId || !!reloadIntent || actionError
    || operationFailed || unavailableRelease || checkingRelease || !!status?.checking || submitting || confirming);
  const triggerState = $derived(available ? 'available'
    : pendingId || reloadIntent ? 'pending'
    : active || submitting || confirming ? 'progress'
    : checkingRelease || status?.checking ? 'checking'
    : loading ? 'reading'
    : operationFailed || actionError ? 'attention'
    : unavailableRelease ? 'unavailable'
    : 'idle');
  const dialogStatus = $derived.by((): { variant: 'active' | 'standby' | 'online' | 'fault' | 'muted' | 'info'; key: string } => {
    if (ready) return { variant: 'online', key: 'ready' };
    if (active || reloadIntent) return { variant: 'online', key: 'inProgress' };
    if (status?.operation?.phase === 'succeeded') return { variant: 'active', key: 'succeeded' };
    if (operationFailed || error || status?.check_error) return { variant: 'fault', key: 'attention' };
    if (pendingId) return { variant: 'standby', key: 'pending' };
    if (checkingRelease || status?.checking) return { variant: 'info', key: 'checking' };
    if (available) return { variant: 'online', key: 'available' };
    if (unavailableRelease || status?.unavailable_reason) return { variant: 'standby', key: 'unavailable' };
    return { variant: 'active', key: 'current' };
  });
  const operationAccent = $derived.by(() => {
    const phase = status?.operation?.phase;
    if (phase === 'succeeded') return 'border-l-emerald-500';
    if (phase === 'failed') return 'border-l-red-500';
    if (phase === 'cancelled') return 'border-l-amber-500';
    return 'border-l-nexus-500';
  });
  const openLabel = $derived.by(() => {
    if ($isLoading) return '';
    return triggerState === 'available'
      ? $_('updates.available', { values: { version: status?.latest?.version ?? '' } })
      : `${$_('updates.title')} · v${runningVersion}`;
  });
  // The brand-mode trigger shares the two-line brand stack: version at rest, upgrade accent when attention is needed.
  const brandTriggerClass = $derived(
    triggerState === 'available'
      ? 'border-nexus-500/50 bg-nexus-500/15 px-1.5 text-nexus-300 hover:border-nexus-400 hover:bg-nexus-500/20 hover:text-nexus-200'
    : triggerState === 'progress'
      ? 'border-nexus-500/45 bg-nexus-500/10 px-1.5 text-nexus-300 hover:border-nexus-400 hover:bg-nexus-500/20'
    : triggerState === 'checking' || triggerState === 'reading'
      ? 'border-sky-500/45 bg-sky-500/10 px-1.5 text-sky-300 hover:border-sky-400 hover:bg-sky-500/20'
    : triggerState === 'attention'
      ? 'border-red-500/50 bg-red-500/10 px-1.5 text-red-300 hover:border-red-400 hover:bg-red-500/20'
    : triggerState === 'pending' || triggerState === 'unavailable'
      ? 'border-amber-500/40 bg-amber-500/10 px-1.5 text-amber-300/90 hover:border-amber-400/70 hover:bg-amber-500/15'
    : open
      ? 'border-carbon-500 bg-carbon-800 px-1.5 text-zinc-100'
      : 'border-transparent bg-transparent px-0 text-zinc-400 hover:text-zinc-200'
  );
  const railDotClass = $derived(
    triggerState === 'available' || triggerState === 'progress' ? 'bg-nexus-500 shadow-glow-orange'
    : triggerState === 'checking' || triggerState === 'reading' ? 'bg-sky-400 shadow-[0_0_5px_rgba(56,189,248,0.8)]'
    : triggerState === 'attention' ? 'bg-red-500 shadow-glow-red'
    : triggerState === 'pending' || triggerState === 'unavailable' ? 'bg-amber-500 shadow-glow-amber'
    : ''
  );
  $effect.pre(() => {
    if (!needsAttention && !open && trigger && document.activeElement === trigger) returnFocus?.focus({ preventScroll: true });
  });
  function clearTipTimer() { if (tipTimer !== undefined) { clearTimeout(tipTimer); tipTimer = undefined; } }
  function showTip() {
    clearTipTimer();
    tipTimer = setTimeout(() => { tipOpen = true; tipTimer = undefined; }, 140);
  }
  function hideTip() { clearTipTimer(); tipOpen = false; }
  function formatTimestamp(value: string | number | null | undefined): string {
    if (!value) return '—';
    return new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
  }
  const releaseUrl = $derived.by(() => {
    try { const url = new URL(status?.latest?.url ?? ''); return url.protocol === 'https:' ? url.href : null; }
    catch { return null; }
  });
  const reasonKeys: Record<string, string> = {
    source_runtime: 'source',
    install_unavailable: 'installation', not_writable: 'writable', unsupported_platform: 'platform', unsupported_architecture: 'platform',
    update_busy: 'busy', asset_not_ready: 'asset', version_conflict: 'stale',
    unauthorized: 'unauthorized', forbidden: 'forbidden',
    release_check_failed: 'check', release_rate_limited: 'check', invalid_release: 'check', status_unavailable: 'status',
    download_failed: 'download', digest_mismatch: 'digest', shutdown_failed: 'shutdown', startup_failed: 'startup',
    update_cancelled: 'cancelled', result_unknown: 'unknown', storage_unavailable: 'storage',
  };
  function reason(code: string, fallback = 'generic') { return $_(`updates.errors.${reasonKeys[code] ?? fallback}`); }
  function requestReason(code: string, fallback = 'generic') {
    const contextFallback = errorContext === 'status' ? 'status' : errorContext === 'check' ? 'check'
      : errorContext === 'operation' ? 'operation' : fallback;
    return reason(code, contextFallback);
  }
  function apply(value: SystemUpdateStatus) {
    status = value;
    cachedStatus = value;
    if (pendingId && value.operation?.id === pendingId) {
      pendingId = null;
      sessionStorage.removeItem(pendingKey);
    }
  }
  async function read(check = false) {
    if (loading || submitting || destroyed) return;
    const requestGeneration = ++generation;
    loading = true;
    checkingRelease = check;
    try {
      const value = check
        ? await api.post<SystemUpdateStatus>('/system/updates/check', {}, { signal: AbortSignal.timeout(15_000) })
        : await api.get<SystemUpdateStatus>('/system/updates', { signal: AbortSignal.timeout(15_000) });
      if (!destroyed && generation === requestGeneration) { apply(value); error = null; errorContext = null; }
    } catch (cause) {
      if (!destroyed && generation === requestGeneration) {
        error = cause instanceof ApiError ? cause.message : check ? 'release_check_failed' : 'status_unavailable';
        errorContext = check ? 'check' : 'status';
      }
    } finally {
      if (!destroyed && generation === requestGeneration) { loading = false; checkingRelease = false; }
    }
  }
  async function upgrade(opener: HTMLElement) {
    if (blocked || loading || !status?.can_upgrade || !status.latest) return;
    const current = status.running_version, target = status.latest.version;
    const revision = getAuthStateRevision();
    confirming = true;
    const accepted = await confirmAction({ opener, title: $_('updates.confirmTitle'),
      message: $_('updates.confirmMessage', { values: { current, target } }),
      confirmText: $_('updates.download'), cancelText: $_('confirmDialog.cancel') });
    confirming = false;
    if (!accepted || destroyed || !isAuthenticationStateCurrent(revision) || blocked || !status?.can_upgrade
      || status.running_version !== current || status.latest?.version !== target) return;
    const id = crypto.randomUUID();
    try { sessionStorage.setItem(pendingKey, id); }
    catch { error = 'storage_unavailable'; return; }
    pendingId = id;
    await submit('/system/updates', { operation_id: id, current_version: current, target_version: target });
  }
  async function install(opener: HTMLElement) {
    if (!ready || confirming || submitting || pendingId || reloadIntent || !status?.operation) return;
    const operation = status.operation, revision = getAuthStateRevision();
    confirming = true;
    const accepted = await confirmAction({ opener, title: $_('updates.installTitle'),
      message: $_('updates.installMessage', { values: { target: operation.target_version } }),
      confirmText: $_('updates.install'), cancelText: $_('confirmDialog.cancel') });
    confirming = false;
    if (!accepted || destroyed || !isAuthenticationStateCurrent(revision) || submitting || pendingId || reloadIntent
      || status?.operation?.id !== operation.id || status.operation.phase !== 'awaiting_confirmation') return;
    const intent = { id: operation.id, at: Date.now() + 10_000 };
    try { sessionStorage.setItem(reloadKey, JSON.stringify(intent)); }
    catch { error = 'storage_unavailable'; return; }
    reloadIntent = intent; seconds = 10;
    await submit('/system/updates/confirm', { operation_id: operation.id,
      current_version: operation.source_version, target_version: operation.target_version });
  }
  async function submit(path: string, input: { operation_id: string; current_version: string; target_version: string }) {
    submitting = true;
    loading = false;
    checkingRelease = false;
    ++generation;
    try {
      const value = await api.post<SystemUpdateStatus>(path, input, { signal: AbortSignal.timeout(15_000) });
      if (!destroyed) { apply(value); error = null; errorContext = null; }
    } catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        pendingId = null; sessionStorage.removeItem(pendingKey);
        if (path.endsWith('/confirm')) { reloadIntent = null; sessionStorage.removeItem(reloadKey); }
      }
      if (!destroyed) { error = cause instanceof ApiError ? cause.message : 'result_unknown'; errorContext = 'operation'; }
    } finally { if (!destroyed) { submitting = false; void read(); } }
  }
  onMount(() => {
    try {
      pendingId = sessionStorage.getItem(pendingKey);
      const stored = sessionStorage.getItem(reloadKey);
      if (stored) {
        const intent = JSON.parse(stored);
        if (typeof intent?.id !== 'string' || !Number.isSafeInteger(intent.at) || intent.at <= 0) throw new Error('Invalid reload intent');
        reloadIntent = intent;
      }
    }
    catch { error = 'storage_unavailable'; }
    void read();
    const timer = setInterval(() => { if (active || pendingId) void read(); }, 2_000);
    const countdown = setInterval(() => {
      if (!reloadIntent) return;
      seconds = Math.max(0, Math.ceil((reloadIntent.at - Date.now()) / 1000));
      if (seconds) return;
      try { sessionStorage.removeItem(reloadKey); reloadIntent = null; window.location.reload(); }
      catch { reloadIntent = null; error = 'storage_unavailable'; }
    }, 250);
    return () => { destroyed = true; ++generation; clearInterval(timer); clearInterval(countdown); };
  });
</script>

{#if !$isLoading}
  <div class="flex shrink-0 items-center">
    <Popover.Root bind:open closeOnOutsideClick={!confirming} closeOnEscape={!confirming} onOpenChange={next => { if (next) void read(); }}>
      <Popover.Trigger asChild let:builder>
        <button {...builder} use:builder.action bind:this={trigger}
          type="button" data-testid="system-updates-trigger"
          aria-label={openLabel} aria-expanded={open}
          onpointerenter={showTip} onpointerleave={hideTip} onfocus={showTip} onblur={hideTip}
          onclick={() => hideTip()}
          class={`group shrink-0 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-nexus-500 ${mode === 'brand'
            ? `inline-flex h-[17px] max-w-full items-center gap-1 border font-mono text-label leading-none tracking-[0.03em] tabular-nums ${brandTriggerClass}`
            : `relative flex h-9 w-9 items-center justify-center border ${open
              ? 'border-nexus-500/45 bg-nexus-500/15 text-nexus-300'
              : triggerState === 'available'
                ? 'border-transparent text-nexus-400 hover:border-nexus-500/35 hover:bg-nexus-500/10 hover:text-nexus-300'
                : 'border-transparent text-zinc-400 hover:border-carbon-600 hover:bg-carbon-800 hover:text-zinc-100'}`}`}>
              {#if mode === 'brand'}
                {#if triggerState === 'available'}
                  <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>
                  <span>v{runningVersion}</span>
                  <ArrowUp class="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  {#if status?.latest?.version}<span>v{status.latest.version}</span>{/if}
                {:else if triggerState === 'checking' || triggerState === 'reading' || triggerState === 'progress' || triggerState === 'pending'}
                  <Loader2 class="h-2.5 w-2.5 shrink-0 animate-spin" aria-hidden="true" />
                  <span>v{runningVersion}</span>
                {:else if triggerState === 'attention' || triggerState === 'unavailable'}
                  <TriangleAlert class="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>v{runningVersion}</span>
                {:else}
                  <span>v{runningVersion}</span>
                {/if}
              {:else}
                {#if triggerState === 'checking' || triggerState === 'reading' || triggerState === 'progress' || triggerState === 'pending'}
                  <Loader2 class="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                {:else if triggerState === 'attention' || triggerState === 'unavailable'}
                  <TriangleAlert class="h-4 w-4 shrink-0" aria-hidden="true" />
                {:else}
                  <ArrowUp class="h-4 w-4 shrink-0" aria-hidden="true" />
                {/if}
                {#if railDotClass}
                  <span class={`pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${railDotClass}`} aria-hidden="true"></span>
                {/if}
              {/if}
            </button>
          </Popover.Trigger>

      <Popover.Content data-testid="system-updates-dialog"
        side={mode === 'rail' ? 'right' : 'bottom'}
        align={mode === 'brand' ? 'start' : 'end'}
        sideOffset={mode === 'rail' ? 18 : 8}
        class="z-[60] w-80 max-w-[calc(100vw-24px)] border border-carbon-500 bg-carbon-900 p-0 text-zinc-200 shadow-industrial-lg focus:outline-none">
        <div class="flex items-center justify-between gap-2 border-b border-carbon-600 bg-carbon-950/80 px-3 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            {#if triggerState === 'available'}
              <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>
              <span class="truncate font-mono text-label font-semibold uppercase tracking-command text-zinc-100">
                {$_('updates.newVersionFound')}
                {#if status?.latest?.version}<span class="ml-1 text-nexus-300">v{status.latest.version}</span>{/if}
              </span>
            {:else}
              <ArrowUp class="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
              <span class="truncate font-mono text-label font-semibold uppercase tracking-command text-zinc-100">{$_('updates.title')}</span>
            {/if}
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <StatusBadge variant={dialogStatus.variant} dot class="shrink-0">{$_(`updates.status.${dialogStatus.key}`)}</StatusBadge>
            <button type="button" aria-label={$_('common.close')} title={$_('common.close')}
              onclick={() => { open = false; }}
              class="inline-flex h-control-sm w-control-sm shrink-0 items-center justify-center border border-transparent text-zinc-500 transition-colors hover:border-carbon-600 hover:bg-carbon-800 hover:text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-500">
              <X class="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div data-testid="system-updates-dialog-body" class="space-y-3 p-3.5">
          <section class="border border-carbon-600 bg-carbon-950/60">
            <div class="flex items-start justify-between gap-3 px-3 py-3">
              <dl class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                <div class="min-w-0">
                  <dt class="font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{$_('updates.current')}</dt>
                  <dd class="nx-display mt-1 text-base text-zinc-100 tabular-nums">
                    {status?.running_version ? `v${status.running_version}` : `v${runningVersion}`}
                  </dd>
                </div>
                <ArrowRight class={`mt-4 h-3.5 w-3.5 shrink-0 ${newerRelease ? 'text-nexus-400' : 'text-zinc-600'}`} aria-hidden="true" />
                <div class="min-w-0">
                  <dt class="font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{$_('updates.target')}</dt>
                  <dd class={`nx-display mt-1 text-base tabular-nums ${newerRelease ? 'text-nexus-400' : status?.latest?.version ? 'text-emerald-400' : 'text-zinc-500'}`}>
                    {status?.latest?.version ? `v${status.latest.version}` : '—'}
                  </dd>
                </div>
              </dl>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-carbon-600/80 bg-carbon-900/70 px-3 py-2 text-label text-zinc-400">
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-2xs tabular-nums">
                {#if status?.latest?.published_at}
                  <span>{$_('updates.published')} <span class="text-zinc-300">{formatTimestamp(status.latest.published_at)}</span></span>
                {/if}
                <span>{$_('updates.checked')} <span class="text-zinc-300">{formatTimestamp(status?.checked_at)}</span></span>
              </div>
              {#if releaseUrl}
                <a href={releaseUrl} target="_blank" rel="noopener noreferrer"
                  class="inline-flex shrink-0 items-center gap-1 font-mono text-label text-nexus-300 transition-colors hover:text-nexus-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-nexus-500">
                  <span>{$_('updates.releaseNotes')}</span>
                  <ExternalLink class="h-3 w-3 shrink-0" aria-hidden="true" />
                </a>
              {/if}
            </div>

            {#if status?.selected_version && status.selected_version !== status.running_version}
              <div class="flex items-center justify-between border-t border-carbon-600/80 px-3 py-1.5 text-xs">
                <span class="font-mono text-2xs uppercase tracking-chiseled text-zinc-400">{$_('updates.selected')}</span>
                <span class="font-mono text-zinc-200 tabular-nums">v{status.selected_version}</span>
              </div>
            {/if}
          </section>

          {#if checkingRelease || status?.checking}
            <p role="status" data-testid="updates-checking" class="flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" aria-hidden="true" />
              <span>{$_('updates.checking')}</span>
            </p>
          {:else if loading}
            <p role="status" data-testid="updates-reading" class="flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" aria-hidden="true" />
              <span>{$_('updates.reading')}</span>
            </p>
          {/if}

          {#if status?.operation}
            {@const operation = status.operation}
            <div role="status" data-testid="update-operation" data-phase={operation.phase}
              class={`space-y-1.5 border border-carbon-600 border-l-2 bg-carbon-900 px-3 py-2.5 ${operationAccent}`}>
              <div class="flex items-center gap-2 text-xs font-medium text-zinc-200">
                {#if operation.phase === 'succeeded'}
                  <CheckCircle2 class="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                {:else if operation.phase === 'failed' || operation.phase === 'cancelled'}
                  <TriangleAlert class={`h-3.5 w-3.5 shrink-0 ${operation.phase === 'failed' ? 'text-red-400' : 'text-amber-400'}`} aria-hidden="true" />
                {:else if operation.phase === 'awaiting_confirmation'}
                  <span class="nx-dot-accent shrink-0" aria-hidden="true"></span>
                {:else}
                  <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-nexus-400" aria-hidden="true" />
                {/if}
                <span>{$_(`updates.phases.${operation.phase}`)}</span>
              </div>
              {#if operation.error}
                <p class="text-xs text-red-400">{reason(operation.error, 'operation')}</p>
              {/if}
              {#if operation.phase === 'succeeded' && !reloadIntent}
                <p class="text-xs text-emerald-400">{$_('updates.refreshHint')}</p>
              {/if}
            </div>
          {/if}

          {#if reloadIntent}
            <p role="status" data-testid="update-countdown" class="flex items-center gap-2 px-0.5 text-xs text-zinc-400 tabular-nums">
              <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-nexus-400" aria-hidden="true"></span>
              <span>{$_('updates.countdown', { values: { seconds } })}</span>
            </p>
          {/if}

          {#if error || status?.check_error}
            <p role="alert" class="border-l-2 border-red-500 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error ? requestReason(error) : requestReason(status!.check_error!, 'check')}
            </p>
          {/if}

          {#if pendingId || (reloadIntent && ready)}
            <p role="status" data-testid="update-unknown" class="border-l-2 border-amber-500 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              {$_('updates.unknown')}
            </p>
          {/if}

          {#if status?.unavailable_reason}
            <p role="status" data-testid="updates-unavailable" class="border-l-2 border-amber-500 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              {reason(status.unavailable_reason, 'capability')}
            </p>
          {:else if unavailableRelease && status && !status.operation}
            <p role="status" data-testid="updates-unavailable" class="border-l-2 border-amber-500 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              {$_('updates.notInstallable')}
            </p>
          {/if}

          {#if downloadAction && !active && !reloadIntent && !operationFailed}
            <p data-testid="updates-downtime" class="text-xs text-zinc-500">{$_('updates.downtime')}</p>
          {/if}
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-carbon-600 bg-carbon-950/60 px-3 py-2.5">
          <Button variant="ghost" size="sm" disabled={loading || submitting || confirming} onclick={() => void read(true)} data-testid="updates-check">
            {#if loading || checkingRelease || status?.checking}<Loader2 class="h-3 w-3 animate-spin" aria-hidden="true" />{/if}
            {$_('updates.check')}
          </Button>
          <div class="flex items-center gap-2">
            {#if ready}
              <Button size="sm" disabled={submitting || confirming || !!pendingId || !!reloadIntent} onclick={event => void install(event.currentTarget as HTMLElement)} data-testid="updates-install">
                <RotateCw class="h-3 w-3" aria-hidden="true" />
                <span>{$_('updates.install')}</span>
              </Button>
            {:else if downloadAction}
              <Button size="sm" disabled={blocked || loading || checkingRelease || !!status?.checking} onclick={event => void upgrade(event.currentTarget as HTMLElement)} data-testid="updates-upgrade">
                <Download class="h-3 w-3" aria-hidden="true" />
                <span>{$_('updates.download')}</span>
              </Button>
            {/if}
            <Button variant="ghost" size="sm" disabled={confirming} onclick={() => { open = false; }}>
              {$_('updates.later')}
            </Button>
          </div>
        </div>
      </Popover.Content>
    </Popover.Root>
  </div>
  <Tooltip.SharedContent anchor={tipOpen && !open ? trigger : null} open={tipOpen && !open} id={tipId}
    placement={mode === 'rail' ? 'right' : 'bottom'} sideOffset={mode === 'rail' ? 16 : 8} interactive={false} onclose={hideTip}
    class="z-[70] whitespace-nowrap border border-carbon-500 bg-carbon-800 px-2.5 py-1 font-mono text-label text-zinc-100 shadow-industrial">
    {openLabel}
  </Tooltip.SharedContent>
{/if}
