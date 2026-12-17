<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { DEFAULT_WEBSOCKET_MAX_CONNECTIONS, DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, MAX_WEBSOCKET_MAX_MESSAGE_BYTES, type ConfigurationAggregate, type LogicalConfiguration } from '@jeffusion/bungee-types';
  import { ApiError } from '$api/client';
  import { getToken } from '$stores/auth';
  import { publicationRecovery } from '$stores/runtime';
  import { toast } from '$stores/toast';
  import { confirmAction } from '$stores/confirmation';
  import { settingsDirty } from '$stores/navigation-guard';
  import { token as authToken } from '$stores/auth';
  import {
    getConfigSnapshot, getConfigurationOperation, validateAggregate, validateImport, commitConfiguration, importConfig,
    ConfigurationStaleError, ConfigurationValidationError, isDefinitiveConfigurationRejection,
    type ConfigurationSnapshot, type ConfigurationImportEnvelope, type ConfigurationImportPreview, type ConfigurationOperationState,
  } from '$api/config';
  import { PanelCard, StatusBadge, SystemAlertBar, IndustrialDialog, LoadingIndicator, IndustrialToggle } from '$components/industrial';
  import { NumberInput } from '$components/ui/number-input';
  import { Input } from '$components/ui/input';
  import { Button } from '$components/ui/button';
  import * as Select from '$components/ui/select';
  import { Label } from '$components/ui/label';
  import { Download, Upload, RefreshCw, ChevronDown, ArrowUpRight } from 'lucide-svelte';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import ConfigurationDiff from '$components/domain/config/ConfigurationDiff.svelte';
  import { summarizeRedactionImpacts, summarizeRedactionLogOrder } from '$components/domain/config/redaction-impact';
  import { publicationFields, publicationInputs, parsePublicationInputs, publicationServerErrors, maxPublicationSeconds,
    type PublicationInputs, type PublicationErrors, type PublicationField } from '$components/domain/config/publication-policy';
  import { publicationMessage, runtimeHealthFault } from '$components/domain/config/publication-state';
  import { configurationDiff, parseImportPreview, aggregateCounts, servingStatus, IMPORT_LIMITS } from '$components/domain/config/workspace';
  import { isTerminal, queryFailure, preCommitRejection,
    type SubmissionPhase } from '$components/domain/config/publication-state';
  import { configurationWrite } from '$stores/configuration-write';

  type Draft = { -readonly [K in keyof LogicalConfiguration]: LogicalConfiguration[K] };
  let snapshot = $state<ConfigurationSnapshot | null>(null);
  let draft = $state<Draft | null>(null);
  let websocketValue = $state<number | undefined>(DEFAULT_WEBSOCKET_MAX_CONNECTIONS);
  let websocketMessageValue = $state(String(DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES / 1024 / 1024));
  const websocketMessageBytes = $derived(Number(websocketMessageValue) * 1024 * 1024);
  const websocketMessageInvalid = $derived(!imported && (!websocketMessageValue.trim()
    || !Number.isSafeInteger(websocketMessageBytes) || websocketMessageBytes < 1 || websocketMessageBytes > MAX_WEBSOCKET_MAX_MESSAGE_BYTES));
  const websocketMessageDisplay = $derived(imported
    ? String((websocketConfig?.websocket_max_message_bytes ?? DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES) / 1024 / 1024) : websocketMessageValue);
  const websocketConfig = $derived(imported ? importPreview?.aggregate.logical_configuration : draft);
  const websocketUnlimited = $derived(websocketConfig?.websocket_max_connections === null);
  const websocketDisplay = $derived(imported ? websocketConfig?.websocket_max_connections ?? DEFAULT_WEBSOCKET_MAX_CONNECTIONS : websocketValue);
  const websocketInvalid = $derived(!imported && !websocketUnlimited && (websocketValue === undefined
    || !Number.isSafeInteger(websocketValue) || websocketValue < 1 || websocketValue > 2147483647));
  let publicationRaw = $state<PublicationInputs>(publicationInputs());
  // New object only in resetSettingsInputs; ordinary draft edits must not remount the editor.
  let publicationEdited = $state(false);
  let publicationBackendErrors = $state<PublicationErrors>({});
  const parsedPublication = $derived(parsePublicationInputs(publicationRaw));
  const publicationErrors = $derived({ ...publicationBackendErrors, ...(!imported && publicationEdited ? parsedPublication.errors : {}) });
  const publicationInvalid = $derived(Object.keys(publicationErrors).length > 0);
  const draftInvalid = $derived(publicationInvalid || websocketInvalid || websocketMessageInvalid);
  const invalidDraftMessage = $derived(t(websocketMessageInvalid ? 'websocket.messageInvalidDraft' : websocketInvalid ? 'websocket.invalidDraft' : 'publication.invalidDraft'));
  let imported = $state<ConfigurationImportEnvelope | null>(null);
  let importPreview = $state<ConfigurationImportPreview | null>(null);
  let reviewOpen = $state(false), busy = $state(false), validating = $state(false), loading = $state(true);
  let conflict = $state(false), storageWarning = $state('');
  let phase = $state<SubmissionPhase>('idle');
  let notice = $state(''), validation = $state(''), validSignature = $state('');
  let pendingId = $state<string | null>(null), nextAuthToken = $state('');
  let tracked = $state<ConfigurationOperationState | null>(null);
  let fileInput: HTMLInputElement;
  let reviewGeneration = 0;
  let importGeneration = 0;
  let inspectGeneration = 0;
  let disposed = false;
  let accepted = $state(false);
  let proofForRead = $state<string | undefined>();
  let lastDetailKey = '';
  // The ACK advances the baseline; local edits made during the request stay in the draft.
  let baselinePending = $state(false), rebasing = $state(false), savedRevision = $state<number | null>(null);
  let baselineGeneration = 0;
  const t = (key: string, values?: Record<string, string | number>) => $isLoading ? '' : $_(`settings.${key}`, values ? { values } : undefined);
  // One visible outcome per submission: success is a single toast, problems stay
  // in the page alert. Deduped so polling cannot spam either.
  let announced = '';
  let announcedId: number | null = null;
  function announce(key: string) {
    if (!key || key === announced) return;
    // One outcome toast per save: saved, published and superseded are the same submission.
    if (['saved', 'published', 'superseded'].includes(key) && ['saved', 'published', 'superseded'].includes(announced)) { announced = key; return; }
    announced = key;
    // Replace only this page's own notice, so an older phase cannot sit next to
    // the current one. Other pages' toasts are never touched.
    if (announcedId !== null) { toast.remove(announcedId); announcedId = null; }
    // Warnings and errors stay in the page alert; only outcomes get a toast.
    if (!['saved', 'published', 'superseded'].includes(key)) return;
    const text = t(key);
    if (!text) return;
    announcedId = toast.show(text, ['saved', 'published'].includes(key) ? 'success' : 'info');
  }
  // Before the durable ACK the review cannot be dismissed; after it, tracking
  // continues in the background and the dialog may close.
  const submitting = $derived(busy && !accepted);
  const reviewOutcome = $derived(notice && notice !== 'published' ? notice : '');
  const logLevels = $derived($isLoading ? [] : [
    { value: '', label: t('defaultLogLevel') },
    ...['debug', 'info', 'warn', 'error'].map(value => ({ value, label: t(`logLevels.${value}`) })),
  ]);
  const runtime = $derived($publicationRecovery.runtime);
  const publication = $derived($publicationRecovery.publication);
  const fresh = $derived($publicationRecovery.fresh);
  const serving = $derived(servingStatus(publication, fresh));
  const candidate = $derived(snapshot && draft ? (imported ? importPreview?.aggregate ?? null : { ...snapshot.config, logical_configuration: draft }) : null);
  const publicationDisplay = $derived(imported ? Object.fromEntries(publicationFields.map(field => {
    const policy = importPreview?.aggregate.logical_configuration.publication;
    const value = policy === undefined ? publicationInputs()[field] : typeof policy?.[field] === 'number' ? String(policy[field] / 1000) : '';
    return [field, value];
  })) as PublicationInputs : publicationRaw);
  function publicationSeconds(field: PublicationField) {
    const text = publicationDisplay[field];
    const seconds = Number(text);
    return text.trim() !== '' && Number.isFinite(seconds) ? seconds : undefined;
  }
  const diff = $derived(snapshot && candidate ? configurationDiff(snapshot.config, candidate, [$authToken ?? '', nextAuthToken]) : []);
  const redactionImpacts = $derived(snapshot && candidate && !$isLoading
    ? summarizeRedactionImpacts(snapshot.config.logical_configuration, candidate.logical_configuration, {
      logs: $_('redaction.logs'), global: $_('redaction.global'),
      routes: $_('redaction.routes'), services: $_('redaction.services'), endpoint: $_('redaction.endpoint'),
    }) : []);
  const redactionLogOrder = $derived(snapshot && candidate
    ? summarizeRedactionLogOrder(snapshot.config.logical_configuration, candidate.logical_configuration)
    : { changed: false, rules: [] });
  const dirty = $derived(diff.length > 0 || websocketInvalid || websocketMessageInvalid || publicationEdited && !parsedPublication.policy || imported !== null);
  const changeCount = $derived($isLoading ? '' : $_('settings.changeCount', { values: { count: diff.length } }));
  const signature = $derived(candidate ? JSON.stringify(candidate) : '');
  const nextAuthRequired = false;
  // Our own accepted revision is not a foreign CAS conflict while its outcome is being followed.
  const staleBaseline = $derived(!!snapshot && !!runtime && runtime.revision !== snapshot.revision);
  const runtimeConflict = $derived(!baselinePending && !pendingId && !busy && staleBaseline && !(phase === 'terminal' && tracked?.operation.committed_revision === runtime?.revision));
  const editingLocked = $derived(loading || reviewOpen || !!imported || rebasing);
  const operationId = $derived(pendingId ?? (!fresh && tracked && (!publication?.operation || tracked.operation.committed_revision >= publication.operation.committed_revision)
    ? tracked.operation.mutation_id : publication?.operation?.operation_id ?? tracked?.operation.mutation_id) ?? null);
  const operationState = $derived(pendingId ? tracked?.operation.mutation_id === pendingId ? tracked.operation.state : 'unknown'
    : phase === 'terminal' && tracked?.operation.mutation_id === operationId ? tracked.operation.state
    : !fresh || !publication ? 'unknown' : publication.operation ? publication.operation.state ?? 'unknown' : 'none');
  const authNeedsLogin = $derived(phase === 'terminal' && !!proofForRead && proofForRead.replace(/^Bearer /, '') !== $authToken);
  const canPublish = $derived(reviewOpen && !submitting && !baselinePending && !validating && !draftInvalid
    && !!snapshot && !!candidate && diff.length > 0 && validSignature === signature
    && !conflict && !runtimeConflict && !authNeedsLogin
    && (!nextAuthRequired || nextAuthToken.trim() !== ''));
  const submitReason = $derived(draftInvalid ? invalidDraftMessage
    : submitting ? t('submitting')
    : baselinePending ? t('savedBaselineUnread')
    : diff.length ? changeCount : t('clean'));
  const importCounts = $derived(imported ? aggregateCounts(imported.aggregate) : null);
  const publicationStatusMessage = $derived(publicationMessage(publication, fresh));
  // Only a real publication problem gets a page alert; routine progress stays in the status cell and toast.
  const publicationFault = $derived(fresh && ['degraded', 'supersededFailed', 'drainFailed', 'drainUnconfirmed'].includes(publicationStatusMessage));
  const dependencyFault = $derived(runtimeHealthFault(runtime?.health, fresh));
  const noticeAlert = $derived((!!notice && !['saved', 'published', 'tracking', 'superseded'].includes(notice)) || conflict || runtimeConflict);
  // Only an unresolved result needs a bar; reading status or applying a tracked save is routine.
  const runtimeUncertain = $derived(serving !== 'confirmed' && !publicationFault && !dependencyFault && !noticeAlert && phase !== 'active'
    && !['paused', 'loading'].includes($publicationRecovery.readStatus));
  // One alert only: the current notice wins, then a publication problem, then a dependency problem.
  const showFault = $derived(publicationFault && !noticeAlert);
  const showRuntimeFault = $derived(dependencyFault && !noticeAlert && !publicationFault);
  const runtimeMessage = $derived(fresh ? 'servingNotice' : 'runtimeUnavailable');

  function readHeaders() {
    if (!proofForRead) return undefined;
    return new Headers({ Authorization: proofForRead.startsWith('Bearer ') ? proofForRead : `Bearer ${proofForRead}` });
  }
  function releaseIdentity(next: 'rejected' | 'terminal') {
    if (!configurationWrite.clear()) storageWarning = 'storageCleanupFailed';
    inspectGeneration++; pendingId = null; phase = next;
  }
  async function loadConfig() {
    if (disposed) return;
    baselineGeneration++;
    baselinePending = false; savedRevision = null;
    loading = true;
    try {
      const loaded = await getConfigSnapshot(accepted ? readHeaders() : undefined);
      if (disposed) return;
      snapshot = loaded; draft = JSON.parse(JSON.stringify(loaded.config.logical_configuration));
      imported = null; conflict = false; validSignature = ''; nextAuthToken = ''; resetSettingsInputs();
    } catch { if (!disposed) notice = 'loadError'; }
    finally { if (!disposed) loading = false; }
  }
  /** Advance the editing baseline to the committed revision without replacing the draft. */
  function adoptBaseline(loaded: ConfigurationSnapshot, committedRevision: number): 'adopted' | 'lagging' | 'foreign' {
    if (loaded.revision > committedRevision) {
      // Another client advanced after our ACK. Never attach its revision to our older draft.
      conflict = true; notice = 'conflict'; baselinePending = false;
      return 'foreign';
    }
    if (loaded.revision < committedRevision) {
      // Our own committed revision is not readable yet; keep the draft and block submission.
      baselinePending = true; notice = 'savedBaselineUnread';
      return 'lagging';
    }
    snapshot = loaded; baselinePending = false; conflict = false; validSignature = ''; publicationBackendErrors = {};
    return 'adopted';
  }
  function keepImportedDraft(importedDraft: LogicalConfiguration | undefined) {
    // The user confirmed this import; a conflict must not reveal the pre-import draft.
    if (importedDraft) { draft = JSON.parse(JSON.stringify(importedDraft)); resetSettingsInputs(); }
  }
  async function rebaseAfterCommit(wasImport: boolean, committedRevision: number, importedDraft?: LogicalConfiguration) {
    if (wasImport) rebasing = true;
    const generation = ++baselineGeneration;
    try {
      const loaded = await getConfigSnapshot(readHeaders());
      if (disposed || generation !== baselineGeneration) return;
      const outcome = adoptBaseline(loaded, committedRevision);
      if (outcome === 'foreign' || outcome === 'lagging') { if (wasImport) keepImportedDraft(importedDraft); return; }
      if (wasImport) { draft = JSON.parse(JSON.stringify(loaded.config.logical_configuration)); resetSettingsInputs(); }
    } catch {
      if (!disposed && generation === baselineGeneration) {
        baselinePending = true; notice = 'savedBaselineUnread';
        if (wasImport) keepImportedDraft(importedDraft);
      }
    } finally {
      if (wasImport && !disposed) rebasing = false;
    }
  }
  async function refreshBaseline(committedRevision: number) {
    const generation = ++baselineGeneration;
    try {
      const loaded = await getConfigSnapshot(readHeaders());
      if (disposed || generation !== baselineGeneration) return;
      if (adoptBaseline(loaded, committedRevision) !== 'adopted') return;
      if (notice === 'savedBaselineUnread') notice = '';
    } catch {
      if (!disposed && generation === baselineGeneration) { baselinePending = true; notice = 'savedBaselineUnread'; }
    }
  }
  async function reloadConfig() {
    if (submitting || (dirty && !await confirmAction({ title: t('reload'), message: t('reloadWarning'), confirmText: t('reload'), cancelText: t('stay') }))) return;
    if (disposed) return;
    notice = ''; await loadConfig(); if (disposed) return; await publicationRecovery.refresh(); await focusEditor();
  }
  async function discard() {
    if (submitting || !snapshot || !await confirmAction({ title: t('discard'), message: t('discardWarning'), confirmText: t('discard'), cancelText: t('stay') })) return;
    if (disposed) return;
    draft = JSON.parse(JSON.stringify(snapshot.config.logical_configuration)); imported = null;
    baselinePending = false;
    nextAuthToken = ''; validSignature = ''; notice = ''; resetSettingsInputs();
    await focusEditor();
  }
  async function focusEditor() {
    await tick();
    if (disposed) return;
    (document.querySelector<HTMLElement>('#config-log-level') ?? document.querySelector<HTMLElement>('[data-testid="settings-notice"]'))?.focus();
  }
  function cancelImport() { if (!submitting) { importGeneration++; imported = null; nextAuthToken = ''; validSignature = ''; publicationBackendErrors = {}; } }
  async function selectImport(event: Event) {
    const input = event.currentTarget as HTMLInputElement, file = input.files?.[0];
    input.value = '';
    if (!file || editingLocked) return;
    const generation = ++importGeneration;
    imported = null; validSignature = ''; nextAuthToken = ''; reviewGeneration++; publicationBackendErrors = {};
    try {
      if (file.size > IMPORT_LIMITS.bytes) throw new Error('snapshot_limit');
      const parsed = parseImportPreview(await file.text());
      if (disposed || generation !== importGeneration || editingLocked) return;
      const preview = await validateImport(parsed);
      if (disposed || generation !== importGeneration || editingLocked) return;
      importPreview = preview; imported = parsed; notice = '';
    }
    catch { if (!disposed && generation === importGeneration) notice = 'invalidImport'; }
  }
  function cancelReview() { reviewOpen = false; reviewGeneration++; validSignature = ''; validation = ''; }
  async function review() {
    if (!candidate || !diff.length || submitting || baselinePending || draftInvalid || conflict || runtimeConflict) return;
    notice = '';
    const invalid = [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-testid="page-config"] input, [data-testid="page-config"] select')]
      .find(input => !input.disabled && !input.checkValidity());
    if (invalid) { invalid.reportValidity(); notice = 'invalidCandidate'; return; }
    reviewOpen = true; validating = true; validSignature = ''; validation = '';
    const generation = ++reviewGeneration, reviewed = signature;
    try {
      const result = await validateAggregate(JSON.parse(reviewed));
      if (generation !== reviewGeneration || disposed) return;
      if (result.valid && result.errors.length === 0 && reviewed === signature) validSignature = reviewed;
      else { validation = 'invalidCandidate'; publicationBackendErrors = publicationServerErrors(result.errors); }
    } catch { if (!disposed && generation === reviewGeneration) validation = 'validationUnavailable'; }
    finally { if (!disposed && generation === reviewGeneration) validating = false; }
  }
  function observe(state: ConfigurationOperationState) {
    if (disposed) return;
    if (pendingId && state.operation.mutation_id !== pendingId) throw new Error('operation identity mismatch');
    // Only this page's confirmed operation may supply the revision a baseline retry reads.
    savedRevision = state.operation.committed_revision;
    inspectGeneration++;
    const firstAccepted = !accepted;
    if (firstAccepted && !configurationWrite.markAccepted(state.operation.mutation_id)) storageWarning = 'storageTrackingFailed';
    tracked = state; accepted = true;
    if (isTerminal(state.operation.state)) {
      releaseIdentity('terminal');
    } else { phase = 'active'; }
    // A durable ACK proves which credential can read this publication. Resume
    // real serving reads while the operation waits for old requests to drain.
    if (firstAccepted) void publicationRecovery.resume(readHeaders());
  }
  async function publish() {
    if (!canPublish || !snapshot || !candidate) return;
    const submitted = JSON.parse(signature) as ConfigurationAggregate;
    const submittedImport = imported ? JSON.parse(JSON.stringify(imported)) as ConfigurationImportEnvelope : null;
    busy = true; notice = ''; storageWarning = ''; accepted = false; phase = 'idle'; announced = '';
    proofForRead = nextAuthRequired ? nextAuthToken.trim() : undefined;
    const options = {
      completion: 'committed' as const,
      nextAuthorization: proofForRead,
      onDispatch: (id: string) => {
        if (disposed) return;
        inspectGeneration++; tracked = null; pendingId = id; phase = 'unknown';
        if (!configurationWrite.markDispatched(id)) storageWarning = 'storageUnpersisted';
      },
      onOperation: observe,
    };
    try {
      const acked = submittedImport
        ? await importConfig(snapshot, submittedImport, options)
        : await commitConfiguration(snapshot, submitted, options);
      if (disposed) return;
      proofForRead = undefined; nextAuthToken = '';
      busy = false;
      if (submittedImport) imported = null;
      cancelReview();
      notice = 'saved'; announce('saved');
      // Persistence is confirmed here. The baseline moves; the draft does not.
      await rebaseAfterCommit(submittedImport !== null, acked.operation.committed_revision,
        submittedImport?.aggregate.logical_configuration);
      if (!disposed && baselinePending) { notice = 'savedBaselineUnread'; announce(notice); }
    } catch (error) {
      if (disposed) return;
      validSignature = '';
      const rejection = preCommitRejection(error, accepted);
      if (rejection) {
        releaseIdentity('rejected'); notice = rejection.code;
      } else if (error instanceof ConfigurationStaleError) {
        releaseIdentity('rejected'); conflict = true; notice = 'conflict'; proofForRead = undefined;
      }
      else if (!accepted && error instanceof ConfigurationValidationError) {
        publicationBackendErrors = publicationServerErrors(error.errors);
        releaseIdentity('rejected'); notice = 'rejected'; proofForRead = undefined;
      }
      else if (!accepted && isDefinitiveConfigurationRejection(error)) {
        // A structured pre-commit rejection (for example a 422 invalid_configuration)
        // provably saved nothing, so the identity is released and the draft stays editable.
        releaseIdentity('rejected'); notice = 'rejected'; proofForRead = undefined;
      }
      else {
        notice = accepted ? queryFailure(error instanceof ApiError ? error.status : undefined) : 'unknownAcceptance';
        // An unconfirmed submission must not leave the review dialog stuck on a disabled action.
        if (!accepted) cancelReview();
      }
      announce(notice);
    } finally {
      busy = false;
      // Keep the shared runtime view current, including when the page unmounts mid-request.
      void publicationRecovery.resume(accepted ? readHeaders() : undefined);
    }
  }
  async function inspectOperation(id = operationId) {
    if (!id || busy || disposed) return;
    const generation = ++inspectGeneration, pending = pendingId;
    const current = () => !disposed && generation === inspectGeneration && pendingId === pending;
    try {
      const state = await getConfigurationOperation(id, readHeaders());
      if (!current()) return;
      const wasPending = pendingId === id;
      if (wasPending) {
        observe(state);
        if (isTerminal(state.operation.state)) {
          if (state.operation.state === 'converged') proofForRead = undefined;
          notice = state.operation.state === 'converged' ? 'published'
            : state.operation.state === 'superseded' ? 'superseded'
            : 'degraded';
          // The draft belongs to the user; only the baseline advances to the committed revision.
          if (baselinePending || state.operation.committed_revision > (snapshot?.revision ?? 0)) {
            await refreshBaseline(state.operation.committed_revision);
            if (conflict) notice = 'conflict';
          }
          announce(notice);
          // Close only a dialog that has nothing left to review; a newer draft keeps it open.
          if (!dirty) cancelReview();
          if (!disposed) await publicationRecovery.resume(readHeaders());
        } else {
          notice = 'tracking';
          await publicationRecovery.resume(readHeaders());
        }
      } else tracked = state;
    } catch (error) {
      if (!current()) return;
      // A missing record never proves the write was not committed, even when the
      // snapshot and runtime are readable. Keep the identity and report it as unknown.
      const status = error instanceof ApiError ? error.status : undefined;
      notice = status === 404 && accepted ? 'queryNotFoundAccepted' : queryFailure(status);
    }
  }

  async function exportSnapshot() {
    if (submitting || !await confirmAction({ title: t('export'), message: t('snapshotWarning'), confirmText: t('export'), cancelText: t('stay') })) return;
    if (disposed) return;
    try {
      const response = await fetch('/api/config/export', { credentials: 'same-origin', headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {} });
      if (!response.ok) throw new Error('export failed');
      const blob = await response.blob();
      if (disposed) return;
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = `bungee-config-r${snapshot?.revision ?? 'snapshot'}.json`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch { if (!disposed) notice = 'exportError'; }
  }
  function jumpTo(section: string) {
    const target = document.getElementById(`settings-${section}`);
    target?.focus({ preventScroll: true }); target?.scrollIntoView();
  }
  function globalField(key: 'log_level' | 'body_parser_limit', value: string) {
    if (!draft) return;
    if (value === '') { const next = { ...draft }; delete next[key]; draft = next; }
    else draft = { ...draft, [key]: value };
  }
  function websocketField(value: number | undefined) {
    if (value === websocketValue) return;
    websocketValue = value;
    validSignature = '';
    if (draft && value !== undefined && Number.isSafeInteger(value) && value >= 1 && value <= 2147483647)
      draft = { ...draft, websocket_max_connections: value };
  }
  function websocketLimitDisabled(unlimited: boolean) {
    if (!draft) return;
    websocketValue = draft.websocket_max_connections ?? DEFAULT_WEBSOCKET_MAX_CONNECTIONS;
    draft = { ...draft, websocket_max_connections: unlimited ? null : websocketValue };
    validSignature = '';
  }
  function websocketMessageField(value: string) {
    if (value === websocketMessageValue) return;
    websocketMessageValue = value; validSignature = '';
    const bytes = Number(value) * 1024 * 1024;
    if (draft && value.trim() && Number.isSafeInteger(bytes) && bytes >= 1 && bytes <= MAX_WEBSOCKET_MAX_MESSAGE_BYTES)
      draft = { ...draft, websocket_max_message_bytes: bytes };
  }
  function websocketMessageMiB() {
    const text = websocketMessageDisplay.trim();
    const mib = Number(text);
    return text !== '' && Number.isFinite(mib) ? mib : undefined;
  }
  function websocketMessageChanged(mib: number | undefined) {
    websocketMessageField(mib === undefined ? '' : String(mib));
  }
  function resetSettingsInputs() {
    websocketValue = draft?.websocket_max_connections ?? DEFAULT_WEBSOCKET_MAX_CONNECTIONS;
    websocketMessageValue = String((draft?.websocket_max_message_bytes ?? DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES) / 1024 / 1024);
    publicationRaw = publicationInputs(draft?.publication);
    publicationEdited = false; publicationBackendErrors = {};
  }
  function publicationField(field: PublicationField, value: string) {
    if (!draft || publicationRaw[field] === value) return;
    publicationRaw = { ...publicationRaw, [field]: value };
    publicationEdited = true; publicationBackendErrors = {}; validSignature = '';
    const parsed = parsePublicationInputs(publicationRaw);
    if (parsed.policy) draft = { ...draft, publication: parsed.policy };
  }
  $effect(() => {
    const key = fresh && publication?.operation ? `${publication.operation.operation_id}:${publication.operation.state}` : '';
    const pendingFinished = publication?.operation?.operation_id === pendingId && isTerminal(publication?.operation?.state);
    if (key && key !== lastDetailKey && !busy && (!pendingId || pendingFinished)) {
      lastDetailKey = key; void inspectOperation(publication!.operation!.operation_id);
    }
  });
  $effect(() => { settingsDirty.set(dirty); });
  onMount(() => {
    void (async () => {
      const write = get(configurationWrite);
      pendingId = write.pending?.mutationId ?? null; accepted = write.pending?.accepted ?? false;
      phase = pendingId ? accepted ? 'active' : 'unknown' : 'idle';
      if (pendingId) await inspectOperation(pendingId);
      if (disposed) return;
      if (!snapshot) await loadConfig();
      if (disposed) return;
      loading = false; await publicationRecovery.refresh();
    })();
  });
  onDestroy(() => { disposed = true; reviewGeneration++; inspectGeneration++; importGeneration++; settingsDirty.set(false); });
</script>

<div class="nx-page settings-workspace py-5 space-y-5" data-testid="page-config" data-submission-phase={phase}>
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex min-w-0 items-center gap-3">
      <span class="nx-stripe shrink-0" aria-hidden="true"></span>
      <div class="min-w-0 space-y-1">
        <p class="nx-label">// {t('general')}</p>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{$_('configuration.title')}</h1>
        <p class="text-sm text-zinc-400">{t('responsibility')}</p>
      </div>
    </div>
    <div class="flex shrink-0">
      {#if loading || busy}
        <button type="button" disabled class="inline-flex items-center gap-2 border border-carbon-600 px-3 text-xs text-zinc-300 opacity-50">{t('snapshotActions')}<ChevronDown class="h-4 w-4" aria-hidden="true" /></button>
      {:else}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class="inline-flex items-center gap-2 border border-carbon-600 px-3 text-xs text-zinc-300 transition-colors hover:border-carbon-500 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500">
            {t('snapshotActions')}<ChevronDown class="h-4 w-4" aria-hidden="true" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-44">
            <DropdownMenu.Item class="settings-menu-item gap-2" onclick={exportSnapshot}><Download class="h-4 w-4" aria-hidden="true" />{t('export')}</DropdownMenu.Item>
            <DropdownMenu.Item disabled={!snapshot || editingLocked} class="settings-menu-item gap-2" onclick={() => fileInput.click()}><Upload class="h-4 w-4" aria-hidden="true" />{t('import')}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
      <input bind:this={fileInput} type="file" accept=".json" aria-label={t('import')} class="hidden" onchange={selectImport} data-testid="config-import-input" />
    </div>
  </header>

  <section class="grid gap-3 border-y border-carbon-600 py-3 sm:grid-cols-2" aria-label={t('threeFacts')}>
    <div data-testid="settings-draft-state">
      <p class="nx-field-label">{t('localEdits')}</p>
      <p class="mt-1 text-sm text-zinc-200">{draftInvalid ? invalidDraftMessage : diff.length ? changeCount : t('clean')}</p>
    </div>
    <div data-testid="settings-serving-state">
      <p class="nx-field-label">{t('currentServing')}</p>
      <div class="mt-1 flex flex-wrap items-center gap-2">
        <StatusBadge variant={serving === 'confirmed' ? 'active' : serving === 'unconfirmed' ? 'standby' : 'muted'}>
          {t(`serving.${serving}`)}
        </StatusBadge>
        <button type="button" class="settings-text-action inline-flex items-center gap-1 border-0 bg-transparent px-0.5 text-left text-sm text-zinc-400 hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500 disabled:cursor-not-allowed disabled:opacity-50" onclick={() => publicationRecovery.refresh()} disabled={submitting}><RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{t('refresh')}</button>
      </div>
    </div>
  </section>
  {#if runtimeUncertain}<SystemAlertBar tone="warn"><p class="text-sm text-zinc-300" data-testid="runtime-uncertain">{t(runtimeMessage)}</p></SystemAlertBar>{/if}
  {#if storageWarning}<SystemAlertBar tone="warn"><p class="text-sm" role="status">{t(storageWarning)}</p></SystemAlertBar>{/if}
  {#if authNeedsLogin}<SystemAlertBar tone="warn"><p class="text-sm">{t('authRelogin')}</p><Button variant="outline" href="/#/login">{$_('login.submit')}</Button></SystemAlertBar>{/if}
  {#if noticeAlert}
    <SystemAlertBar tone="warn">
      <p class="text-sm text-zinc-200" role="status" tabindex="-1" data-testid="settings-notice">{!conflict && !runtimeConflict && notice === 'degraded' && fresh && publication?.operation?.error_code === 'old_worker_drain_failed'
        ? $_(`configurationSave.${publicationStatusMessage}`) : t(conflict || runtimeConflict ? 'conflict' : notice)}</p>
      {#if conflict || runtimeConflict}<Button variant="outline" onclick={reloadConfig} disabled={submitting}>{t('reload')}</Button>
      {:else if operationId && (publicationFault || notice === 'degraded' || ['unknownAcceptance', 'queryNotFound', 'queryUnauthorized', 'queryNetwork', 'queryNotFoundAccepted'].includes(notice))}
        <Button variant="outline" onclick={() => inspectOperation()} disabled={submitting}>{t('checkOperation')}</Button>{/if}
      {#if notice === 'queryUnauthorized'}<Button variant="outline" href="/#/login">{$_('login.submit')}</Button>{/if}
      {#if publicationFault || notice === 'degraded'}<Button href="/#/" variant="ghost">{t('dashboardRecovery')}<ArrowUpRight class="h-4 w-4" aria-hidden="true" /></Button>{/if}
      {#if baselinePending}<Button variant="outline" onclick={() => { if (savedRevision !== null) void refreshBaseline(savedRevision); }} disabled={submitting}>{t('retryBaseline')}</Button>{/if}
    </SystemAlertBar>
  {/if}
  {#if showFault}
    <SystemAlertBar tone="warn">
      <p class="text-sm text-zinc-200" role="status" tabindex="-1" data-testid="settings-notice">{$_(`configurationSave.${publicationStatusMessage}`)}</p>
      <div class="flex flex-wrap gap-3">
        {#if operationId}<Button variant="outline" onclick={() => inspectOperation()} disabled={submitting}>{t('checkOperation')}</Button>{/if}
        <Button href="/#/" variant="ghost">{t('dashboardRecovery')}<ArrowUpRight class="h-4 w-4" aria-hidden="true" /></Button>
      </div>
    </SystemAlertBar>
  {/if}
  {#if showRuntimeFault}
    <SystemAlertBar tone="warn">
      <p class="text-sm text-zinc-200" role="status" data-testid="runtime-fault">{t('runtimeHealthAttention')}</p>
      <Button href="/#/" variant="ghost">{t('dashboardRecovery')}<ArrowUpRight class="h-4 w-4" aria-hidden="true" /></Button>
    </SystemAlertBar>
  {/if}

  {#if loading}<LoadingIndicator label={t('loading')} />{:else if draft && snapshot}
    {#if imported && importCounts}
      <PanelCard title={t('importPreview')} stripe="amber">
        <div class="space-y-3" data-testid="import-preview">
          <p class="text-sm text-zinc-300">{t('snapshotWarning')}</p>
          <p class="text-sm text-zinc-300">{t('sourceRevision')}: r{imported.source_revision}</p>
          <p class="break-all font-mono text-xs text-zinc-400">{imported.content_hash}</p>
          <p class="text-sm text-zinc-300">{t('importRoutes')} {importCounts.routes} · {t('importServices')} {importCounts.services} · {t('activations')} {importCounts.activations} · {t('globalBindings')} {importCounts.bindings}</p>
          <p class="text-sm text-zinc-400">{t('importImpact')}</p>
          <ConfigurationDiff changes={diff} testId="import-diff" />
          <Button variant="outline" onclick={cancelImport} disabled={submitting}>{t('cancelImport')}</Button>
        </div>
      </PanelCard>
    {/if}
    <nav class="flex flex-wrap gap-x-4 gap-y-0" aria-label={t('sections')}>
      {#each ['general', 'publication'] as section, index}
        <button type="button" style="transition-property: color" class="group inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent px-0.5 text-left text-sm text-zinc-300 duration-150 hover:text-nexus-300 focus-visible:text-nexus-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-500" onclick={() => jumpTo(section)}>
          <span aria-hidden="true" class="nx-display text-sm text-zinc-500 transition-[color] duration-150 group-hover:text-nexus-400 group-focus-visible:text-nexus-400">0{index + 1}</span>
          <span aria-hidden="true" class="font-mono text-2xs text-zinc-600 transition-[color] duration-150 group-hover:text-nexus-400 group-focus-visible:text-nexus-400">//</span>
          {t(`sectionNav.${section}`)}
        </button>
      {/each}
    </nav>
    <section id="settings-general" tabindex="-1" aria-label={t('general')} class="scroll-mt-20">
      <PanelCard title={t('general')} tag="GLOBAL">
        <fieldset disabled={editingLocked} class="space-y-5">
          <div class="grid gap-x-6 gap-y-1.5 md:grid-cols-2">
            <div class="row-span-3 grid min-w-0 [grid-template-rows:subgrid]" data-testid="config-log-level-select">
              <div class="flex min-h-control-touch items-center sm:min-h-control-lg">
                <Label for="config-log-level">{$_('configuration.logLevel')}</Label>
              </div>
              {#key draft.log_level}
              <Select.Root selected={logLevels.find(option => option.value === (draft?.log_level ?? ''))}
                disabled={editingLocked}
                onSelectedChange={(selected) => { globalField('log_level', selected?.value ?? ''); void focusEditor(); }}>
                <Select.Trigger id="config-log-level" class="focus-visible:border-nexus-500" data-value={draft.log_level ?? ''} aria-describedby="config-log-level-help">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content class="settings-select-list">
                  {#each logLevels as option}<Select.Item value={option.value} label={option.label} />{/each}
                </Select.Content>
              </Select.Root>
              {/key}
              <p id="config-log-level-help" class="text-sm text-zinc-400">{t('logLevelHelp')}</p>
            </div>

            <div class="row-span-3 grid min-w-0 [grid-template-rows:subgrid]">
              <div class="flex min-h-control-touch items-center sm:min-h-control-lg">
                <label class="nx-field-label" id="config-request-limit-label" for="config-request-limit">{$_('configuration.bodyParserLimit')}</label>
              </div>
              <Input id="config-request-limit" aria-labelledby="config-request-limit-label" class="focus-visible:border-nexus-500" value={draft.body_parser_limit ?? ''} placeholder={`${t('useDefault')} (50mb)`} aria-describedby="config-request-limit-help"
                oninput={(e) => globalField('body_parser_limit', e.currentTarget.value)} />
              <p id="config-request-limit-help" class="text-sm text-zinc-400">{t('requestLimitHelp')} {t('defaultHelp')}</p>
            </div>
          </div>

          <div class="grid gap-x-6 gap-y-1.5 md:grid-cols-2">
            <div class="row-span-3 grid min-w-0 [grid-template-rows:subgrid]">
              <div class="flex min-h-control-touch items-center sm:min-h-control-lg">
                <Label for="config-websocket-max-message">{t('websocket.messageLabel')} <span class="normal-case">(MiB)</span></Label>
              </div>
              <NumberInput id="config-websocket-max-message" step="any"
                min={1 / 1024 / 1024} max={MAX_WEBSOCKET_MAX_MESSAGE_BYTES / 1024 / 1024}
                bind:value={() => websocketMessageMiB(), websocketMessageChanged}
                invalid={websocketMessageInvalid}
                increaseLabel={t('websocket.messageIncrease')} decreaseLabel={t('websocket.messageDecrease')}
                invalidMessage={t('websocket.messageInvalid')}
                aria-describedby={`config-websocket-message-help${websocketMessageInvalid ? ' config-websocket-message-error' : ''}`} />
              <div class="space-y-1">
                <p id="config-websocket-message-help" class="text-sm text-zinc-400">{t('websocket.messageHelp')}</p>
                {#if websocketMessageInvalid}<p id="config-websocket-message-error" role="alert" class="text-sm text-red-400">{t('websocket.messageInvalid')}</p>{/if}
              </div>
            </div>

            <div class="row-span-3 grid min-w-0 [grid-template-rows:subgrid]">
              <div class="flex min-h-control-touch flex-wrap items-center gap-3 sm:min-h-control-lg">
                <Label for="config-websocket-max-connections">{t('websocket.label')}</Label>
                <span class="inline-flex items-center gap-2">
                  <span class="font-mono text-sm text-zinc-400">{t('websocket.noLimitShort')}</span>
                  <IndustrialToggle id="config-websocket-unlimited" checked={websocketUnlimited}
                    disabled={editingLocked} label={t('websocket.unlimited')} onchange={websocketLimitDisabled} />
                </span>
              </div>
              <div class="min-w-0">
                <NumberInput id="config-websocket-max-connections" min={1} max={2147483647}
                  required={!websocketUnlimited}
                  bind:value={() => websocketUnlimited ? undefined : websocketDisplay, websocketField}
                  disabled={editingLocked || websocketUnlimited}
                  class={websocketUnlimited ? 'disabled:opacity-100' : undefined}
                  placeholder={websocketUnlimited ? t('websocket.noLimitShort') : undefined}
                  increaseLabel={t('websocket.increase')} decreaseLabel={t('websocket.decrease')} invalidMessage={t('websocket.invalid')}
                  aria-describedby={`config-websocket-help${websocketInvalid ? ' config-websocket-error' : ''}`} />
              </div>
              <div class="space-y-1">
                <p id="config-websocket-help" class="text-sm text-zinc-400">{t('websocket.help')}</p>
                {#if websocketInvalid}<p id="config-websocket-error" role="alert" class="text-sm text-red-400">{t('websocket.invalid')}</p>{/if}
              </div>
            </div>
          </div>
        </fieldset>
      </PanelCard>
    </section>
    <section id="settings-publication" tabindex="-1" aria-label={t('publication.title')} class="scroll-mt-20">
      <PanelCard title={t('publication.title')} tag="CONFIG">
        <div class="space-y-5">
          <p class="text-sm text-zinc-300">{t('publication.scope')}</p>
          <fieldset disabled={editingLocked} class="space-y-5">
            {#each publicationFields as field}
              <div class="space-y-1.5" data-testid={`publication-field-${field}`}>
                <Label for={`config-${field}`}>{t(`publication.${field}.label`)}</Label>
                <div class="max-w-sm">
                  <NumberInput id={`config-${field}`} min={1} max={maxPublicationSeconds} required
                    invalid={!!publicationErrors[field]}
                    bind:value={() => publicationSeconds(field),
                      (seconds) => publicationField(field, seconds === undefined ? '' : String(seconds))}
                    increaseLabel={t('publication.increase')} decreaseLabel={t('publication.decrease')}
                    invalidMessage={t('publication.errors.positiveInteger')}
                    aria-describedby={`config-${field}-help${publicationErrors[field] ? ` config-${field}-error` : ''}`} />
                </div>
                <p id={`config-${field}-help`} class="text-sm text-zinc-400">{t(`publication.${field}.help`)}</p>
                {#if publicationErrors[field]}<p id={`config-${field}-error`} role="alert" class="text-sm text-red-400">{$_(`settings.publication.errors.${publicationErrors[field]}`, { values: { max: maxPublicationSeconds } })}</p>{/if}
              </div>
            {/each}
          </fieldset>
          <SystemAlertBar tone="warn"><p class="text-sm text-zinc-300">{t('publication.resourceWarning')}</p></SystemAlertBar>
        </div>
      </PanelCard>
    </section>
    {#if dirty || submitting}
    <footer class="sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-3 border-2 border-carbon-500 bg-carbon-900 p-3" data-testid="settings-change-bar">
       <p class="text-sm text-zinc-300" id="publication-review-disabled-reason">{submitReason}</p>
      <div class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
        <Button variant="outline" disabled={!dirty || submitting} onclick={discard}>{t('discard')}</Button>
        <Button disabled={!diff.length || submitting || draftInvalid || baselinePending || conflict || runtimeConflict}
          aria-describedby="publication-review-disabled-reason" onclick={review} data-testid="config-save-button">{t('reviewPublish')}</Button>
      </div>
    </footer>
    {/if}
  {/if}
</div>

<IndustrialDialog bind:open={reviewOpen} title={t('reviewTitle')} description={t('reviewDescription')}
  busy={submitting} width="52rem" scrollBody={true} closeLabel={t('closeReview')} onOpenChange={(open) => { if (!open) cancelReview(); }}>
  {#snippet body()}
    <div class="space-y-4" data-testid="config-review">
      <p class="text-sm text-zinc-300">{changeCount}</p>
      <p class="text-sm text-zinc-400">{t('redactionHelp')}</p>
       <ConfigurationDiff changes={diff} />
       {#if redactionImpacts.length || redactionLogOrder.changed}
         <div class="space-y-2 border border-carbon-600 bg-carbon-900 p-3" data-testid="config-redaction-impacts">
           <h3 class="nx-field-label">{$_('redaction.reviewImpactTitle')} · {redactionImpacts.length + (redactionLogOrder.changed ? 1 : 0)}</h3>
           <ul class="divide-y divide-carbon-600 text-sm">
             {#if redactionLogOrder.changed}
               <li class="space-y-1 py-2 first:pt-0 last:pb-0">
                 <p class="font-semibold text-zinc-100">{$_('redaction.reviewLogOrderTitle')}</p>
                 <p class="text-zinc-300">{$_('redaction.reviewLogOrderOnly')}</p>
                 <p class="font-mono text-xs text-zinc-400">
                   {redactionLogOrder.rules.length
                     ? redactionLogOrder.rules.map((r, i) => `${i + 1}. ${r.name}`).join(' → ')
                     : $_('redaction.onlyDefault')}
                 </p>
               </li>
             {/if}
             {#each redactionImpacts as item (item.id)}
               <li class="space-y-1 py-2 first:pt-0 last:pb-0">
                 <p class="font-semibold text-zinc-100">{item.name} · {$_(`settings.diff.${item.action}`)}</p>
                 {#if item.action === 'changed'}
                   {#if item.matchChanged}
                     <p class="text-zinc-300">
                       {item.references.length
                         ? $_('redaction.impactMatchRefs', { values: { refs: item.references.map(r => r.label).join('、') } })
                         : $_('redaction.impactNoTraffic')}
                     </p>
                   {/if}
                   {#if item.nameChanged && !item.matchChanged}
                     <p class="text-zinc-400">{$_('redaction.impactNameOnly')}</p>
                   {/if}
                 {:else if item.references.length}
                   <p class="text-zinc-400">{$_('redaction.impactRefs', { values: { refs: item.references.map(r => r.label).join('、') } })}</p>
                 {/if}
               </li>
             {/each}
           </ul>
         </div>
       {/if}
       {#if draftInvalid}<p role="alert" class="text-sm text-red-400">{invalidDraftMessage}</p>{/if}
      {#if validating}<LoadingIndicator label={t('validating')} size="sm" centered={false} />
      {:else if validation}<p role="alert" class="text-sm text-red-400">{t(validation)}</p>
      {:else if validSignature === signature}<p class="text-sm text-zinc-300">{t('validated')}</p>{/if}
      {#if nextAuthRequired && !nextAuthToken.trim()}<p role="alert" class="text-sm text-amber-300">{t('proofRequired')}</p>{/if}
      {#if conflict || runtimeConflict}<p role="alert" class="text-sm text-amber-300">{t('conflict')}</p>{/if}
      {#if !fresh}<p class="text-sm text-zinc-400">{t('runtimeUnverifiedHelp')}</p>{/if}
      {#if reviewOutcome || pendingId}
        <SystemAlertBar tone={reviewOutcome === '' || reviewOutcome === 'tracking' ? 'info' : 'warn'} class="bg-carbon-900">
          <div class="space-y-1">
            <p id="config-review-outcome" class="text-sm text-zinc-200" role="alert">{t(reviewOutcome || 'tracking')}</p>
            {#if pendingId}<p class="text-sm text-zinc-400" aria-live="polite">{t(`state.${operationState}`)}{#if fresh && publication?.operation} · {$_(`configurationSave.${publicationStatusMessage}`)}{/if}</p>{/if}
          </div>
        </SystemAlertBar>
      {/if}
    </div>
  {/snippet}
  {#snippet footer()}
    <Button size="lg" class="h-control-touch sm:h-control-lg" onclick={publish} disabled={!canPublish}
      aria-describedby={reviewOutcome || pendingId ? 'config-review-outcome' : undefined}
      data-testid="config-confirm-publish">{t(submitting ? 'tracking' : 'publish')}</Button>
  {/snippet}
</IndustrialDialog>

<style>
  :global(html:has([data-testid="page-config"])) { scroll-padding-bottom: 2rem; }
  :global(html:has([data-testid="settings-change-bar"])) { scroll-padding-bottom: 10rem; }
  .settings-workspace :global(button), .settings-workspace :global(a), .settings-workspace :global(input:not([type="file"])) {
    min-height: 44px;
    transition-property: color, background-color, border-color, box-shadow, transform;
    transition-duration: 150ms;
  }
  :global(.settings-menu-item) { min-height: 44px; }
  .settings-workspace :global(button), .settings-workspace :global(a) { white-space: normal; }
  .settings-workspace :global(button:not([role="switch"])), .settings-workspace :global(a) { gap: 0.5rem; }
  .settings-workspace :global(input), .settings-workspace :global([data-select-trigger]) { min-width: 0; }
  .settings-workspace :global(section), .settings-workspace :global(fieldset) { min-width: 0; }
  :global(html:has([data-testid="page-config"]) [data-dialog-overlay]) { backdrop-filter: none; }
  :global(html:has([data-testid="page-config"]) [role="dialog"] button) { min-height: 44px; min-width: 44px; }
  :global(html:has([data-testid="page-config"]) [role="dialog"] > header) { padding-right: 76px; }
  :global(.settings-select-list [role="option"]) { min-height: 44px; }
  @media (min-width: 640px) {
    .settings-workspace :global(button), .settings-workspace :global(a), .settings-workspace :global(input:not([type="file"])), :global(.settings-select-list [role="option"]) { min-height: 40px; }
    :global(html:has([data-testid="page-config"]) [role="dialog"] button) { min-height: 40px; min-width: 40px; }
    :global(.settings-menu-item) { min-height: 40px; }
  }
</style>
