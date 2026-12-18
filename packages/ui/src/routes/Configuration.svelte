<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { _ } from '$i18n';
  import { isLoading } from 'svelte-i18n';
  import { DEFAULT_PUBLICATION_POLICY, DEFAULT_WEBSOCKET_MAX_CONNECTIONS, DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, MAX_WEBSOCKET_MAX_MESSAGE_BYTES, type ConfigurationAggregate, type LogicalConfiguration } from '@jeffusion/bungee-types';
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
  import { Button, buttonVariants } from '$components/ui/button';
  import * as Select from '$components/ui/select';
  import { Label } from '$components/ui/label';
  import { Download, Upload, RefreshCw, ChevronDown, ArrowUpRight, TriangleAlert } from 'lucide-svelte';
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
  // Visual indicators only; never feed back into the draft or the diff.
  const changedLabels = $derived(new Set(diff.map(item => item.label)));
  const generalChangedCount = $derived((['logLevel', 'requestLimit', 'websocketMaxMessageBytes', 'websocketMaxConnections'] as const)
    .filter(key => changedLabels.has(key)).length);
  const publicationChangedCount = $derived(publicationFields.filter(field => changedLabels.has(field)).length);
  const pipelinePreview = $derived(publicationFields.map((field, index) => ({ step: `0${index + 1}`, value: publicationDisplay[field]?.trim() || '—' })));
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

<div class={`nx-page space-y-5 py-5 ${dirty || submitting ? 'pb-24' : 'pb-8'}`} data-testid="page-config" data-submission-phase={phase}>
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex min-w-0 items-center gap-3">
      <span class="nx-stripe shrink-0" aria-hidden="true"></span>
      <div class="min-w-0 space-y-1">
        <p class="nx-label">// {$_('header.management')}</p>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{$_('configuration.title')}</h1>
        <p class="text-sm text-zinc-400">{t('responsibility')}</p>
      </div>
    </div>
    <div class="flex shrink-0">
      {#if loading || busy}
        <Button variant="secondary" disabled>{t('snapshotActions')}<ChevronDown class="h-3.5 w-3.5" aria-hidden="true" /></Button>
      {:else}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class={buttonVariants({ variant: 'secondary', size: 'default' })}>
            {t('snapshotActions')}<ChevronDown class="h-3.5 w-3.5" aria-hidden="true" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="z-[60] w-48 border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
            <DropdownMenu.Item class="min-h-control-md gap-2 px-2.5 py-1.5 font-mono text-sm" onclick={exportSnapshot}><Download class="h-4 w-4" aria-hidden="true" />{t('export')}</DropdownMenu.Item>
            <DropdownMenu.Item disabled={!snapshot || editingLocked} class="min-h-control-md gap-2 px-2.5 py-1.5 font-mono text-sm" onclick={() => fileInput.click()}><Upload class="h-4 w-4" aria-hidden="true" />{t('import')}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
      <input bind:this={fileInput} type="file" accept=".json" aria-label={t('import')} class="hidden" onchange={selectImport} data-testid="config-import-input" />
    </div>
  </header>

  <section class="grid grid-cols-2 divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900 lg:grid-cols-4 lg:divide-x lg:divide-y-0" aria-label={t('threeFacts')}>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600" data-testid="settings-serving-state">
      <div class="flex items-center justify-between gap-2">
        <p class="nx-label">{t('currentServing')}</p>
        <Button variant="ghost" size="icon-sm" onclick={() => publicationRecovery.refresh()} disabled={submitting} aria-label={t('refresh')} title={t('refresh')}>
          <RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
      <StatusBadge variant={serving === 'confirmed' ? 'active' : serving === 'unconfirmed' ? 'standby' : 'muted'} dot class="self-start">{t(`serving.${serving}`)}</StatusBadge>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3">
      <p class="nx-label">{t('revision')}</p>
      <p class="nx-display text-base text-zinc-100 tabular-nums">{snapshot ? `R${snapshot.revision}` : '—'}</p>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600">
      <p class="nx-label">{t('workers')}</p>
      <div class="flex items-center gap-2">
        <span class={`h-1.5 w-1.5 shrink-0 ${runtime?.workers?.length ? 'bg-emerald-400 shadow-glow-emerald' : 'bg-zinc-600'}`} aria-hidden="true"></span>
        <span class="nx-display text-base text-zinc-100 tabular-nums">{runtime?.workers ? runtime.workers.length : '—'}</span>
      </div>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3" data-testid="settings-draft-state">
      <p class="nx-label">{t('localEdits')}</p>
      <div class="flex items-center gap-2 text-sm">
        {#if draftInvalid}
          <span class="h-1.5 w-1.5 shrink-0 bg-red-400" aria-hidden="true"></span>
          <span class="text-red-300">{invalidDraftMessage}</span>
        {:else if diff.length}
          <span class="h-1.5 w-1.5 shrink-0 bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>
          <span class="font-mono font-semibold text-nexus-300 tabular-nums">{changeCount}</span>
        {:else}
          <span class="h-1.5 w-1.5 shrink-0 bg-zinc-600" aria-hidden="true"></span>
          <span class="text-zinc-400">{t('clean')}</span>
        {/if}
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
      <PanelCard title={t('importPreview')} stripe="amber" tag={`R${imported.source_revision}`}>
        <div class="space-y-4" data-testid="import-preview">
          <p class="text-sm text-zinc-300">{t('snapshotWarning')}</p>
          <div class="grid grid-cols-2 divide-carbon-600 border border-carbon-600 bg-carbon-950/70 sm:grid-cols-4 sm:divide-x">
            <div class="px-4 py-3"><p class="nx-label">{t('importRoutes')}</p><p class="nx-display text-lg text-zinc-100 tabular-nums">{importCounts.routes}</p></div>
            <div class="px-4 py-3 max-sm:border-l max-sm:border-carbon-600 sm:border-l"><p class="nx-label">{t('importServices')}</p><p class="nx-display text-lg text-zinc-100 tabular-nums">{importCounts.services}</p></div>
            <div class="px-4 py-3 max-sm:border-t max-sm:border-carbon-600"><p class="nx-label">{t('activations')}</p><p class="nx-display text-lg text-zinc-100 tabular-nums">{importCounts.activations}</p></div>
            <div class="px-4 py-3 border-l border-t border-carbon-600 sm:border-t-0"><p class="nx-label">{t('globalBindings')}</p><p class="nx-display text-lg text-zinc-100 tabular-nums">{importCounts.bindings}</p></div>
          </div>
          <div class="space-y-1 border border-carbon-700/80 bg-carbon-900 px-3 py-2 font-mono text-xs">
            <p class="text-zinc-400">{t('sourceRevision')}: <span class="text-zinc-200">r{imported.source_revision}</span></p>
            <p class="break-all text-zinc-500">{imported.content_hash}</p>
          </div>
          <p class="text-sm text-zinc-400">{t('importImpact')}</p>
          <ConfigurationDiff changes={diff} testId="import-diff" />
          <Button variant="outline" onclick={cancelImport} disabled={submitting}>{t('cancelImport')}</Button>
        </div>
      </PanelCard>
    {/if}
    <section id="settings-general" tabindex="-1" aria-label={t('general')} class="scroll-mt-20">
      <PanelCard title={t('general')} tag={generalChangedCount ? `${generalChangedCount} MOD` : 'GLOBAL'} flush>
        <fieldset disabled={editingLocked} class="min-w-0">
          <div class="border-b border-carbon-600 bg-carbon-950/70 px-4 py-2 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">// {t('subsections.runtime')}</div>
          <div class="divide-y divide-carbon-600/70">
            <div data-testid="config-log-level-select" class={`grid gap-3 border-l-2 px-4 py-4 md:grid-cols-[minmax(0,1fr)_17rem] md:items-start md:gap-8 ${changedLabels.has('logLevel') ? 'border-l-nexus-500 bg-nexus-500/[0.03]' : 'border-l-transparent'}`}>
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <Label for="config-log-level">{$_('configuration.logLevel')}</Label>
                  <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 font-mono text-2xs text-zinc-500">Info</span>
                  {#if changedLabels.has('logLevel')}<span class="border border-nexus-500/50 bg-nexus-500/10 px-1.5 py-0.5 font-mono text-2xs text-nexus-300">{t('modified')}</span>{/if}
                </div>
                <p id="config-log-level-help" class="max-w-2xl text-sm leading-relaxed text-zinc-400">{t('logLevelHelp')}</p>
              </div>
              {#key draft.log_level}
              <Select.Root selected={logLevels.find(option => option.value === (draft?.log_level ?? ''))}
                disabled={editingLocked}
                onSelectedChange={(selected) => { globalField('log_level', selected?.value ?? ''); void focusEditor(); }}>
                <Select.Trigger id="config-log-level" class="focus-visible:border-nexus-500" data-value={draft.log_level ?? ''} aria-describedby="config-log-level-help">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content class="border-carbon-600 bg-carbon-900">
                  {#each logLevels as option}<Select.Item value={option.value} label={option.label} />{/each}
                </Select.Content>
              </Select.Root>
              {/key}
            </div>

            <div class={`grid gap-3 border-l-2 px-4 py-4 md:grid-cols-[minmax(0,1fr)_17rem] md:items-start md:gap-8 ${changedLabels.has('requestLimit') ? 'border-l-nexus-500 bg-nexus-500/[0.03]' : 'border-l-transparent'}`}>
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <label class="nx-field-label" id="config-request-limit-label" for="config-request-limit">{$_('configuration.bodyParserLimit')}</label>
                  <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 font-mono text-2xs text-zinc-500">50mb</span>
                  {#if changedLabels.has('requestLimit')}<span class="border border-nexus-500/50 bg-nexus-500/10 px-1.5 py-0.5 font-mono text-2xs text-nexus-300">{t('modified')}</span>{/if}
                </div>
                <p id="config-request-limit-help" class="max-w-2xl text-sm leading-relaxed text-zinc-400">{t('requestLimitHelp')} {t('defaultHelp')}</p>
              </div>
              <Input id="config-request-limit" aria-labelledby="config-request-limit-label" class="focus-visible:border-nexus-500" value={draft.body_parser_limit ?? ''} placeholder={`${t('useDefault')} (50mb)`} aria-describedby="config-request-limit-help"
                oninput={(e) => globalField('body_parser_limit', e.currentTarget.value)} />
            </div>
          </div>

          <div class="border-y border-carbon-600 bg-carbon-950/70 px-4 py-2 font-mono text-2xs uppercase tracking-chiseled text-zinc-400">// {t('subsections.websocket')}</div>
          <div class="divide-y divide-carbon-600/70">
            <div class={`grid gap-3 border-l-2 px-4 py-4 md:grid-cols-[minmax(0,1fr)_17rem] md:items-start md:gap-8 ${websocketMessageInvalid ? 'border-l-red-500 bg-red-500/[0.03]' : changedLabels.has('websocketMaxMessageBytes') ? 'border-l-nexus-500 bg-nexus-500/[0.03]' : 'border-l-transparent'}`}>
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <Label for="config-websocket-max-message">{t('websocket.messageLabel')}</Label>
                  <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 font-mono text-2xs text-zinc-500">16 MiB</span>
                  {#if changedLabels.has('websocketMaxMessageBytes')}<span class="border border-nexus-500/50 bg-nexus-500/10 px-1.5 py-0.5 font-mono text-2xs text-nexus-300">{t('modified')}</span>{/if}
                </div>
                <p id="config-websocket-message-help" class="max-w-2xl text-sm leading-relaxed text-zinc-400">{t('websocket.messageHelp')}</p>
              </div>
              <div class="space-y-1.5">
                <div class="flex items-stretch">
                  <div class="min-w-0 flex-1">
                    <NumberInput id="config-websocket-max-message" step="any"
                      min={1 / 1024 / 1024} max={MAX_WEBSOCKET_MAX_MESSAGE_BYTES / 1024 / 1024}
                      bind:value={() => websocketMessageMiB(), websocketMessageChanged}
                      invalid={websocketMessageInvalid}
                      increaseLabel={t('websocket.messageIncrease')} decreaseLabel={t('websocket.messageDecrease')}
                      invalidMessage={t('websocket.messageInvalid')}
                      aria-describedby={`config-websocket-message-help${websocketMessageInvalid ? ' config-websocket-message-error' : ''}`} />
                  </div>
                  <span class="inline-flex h-control-md shrink-0 items-center border border-l-0 border-carbon-500 bg-carbon-950 px-2.5 font-mono text-xs text-zinc-400">MiB</span>
                </div>
                {#if websocketMessageInvalid}<p id="config-websocket-message-error" role="alert" class="text-sm text-red-400">{t('websocket.messageInvalid')}</p>{/if}
              </div>
            </div>

            <div class={`grid gap-3 border-l-2 px-4 py-4 md:grid-cols-[minmax(0,1fr)_17rem] md:items-start md:gap-8 ${websocketInvalid ? 'border-l-red-500 bg-red-500/[0.03]' : changedLabels.has('websocketMaxConnections') ? 'border-l-nexus-500 bg-nexus-500/[0.03]' : 'border-l-transparent'}`}>
              <div class="min-w-0 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <Label for="config-websocket-max-connections">{t('websocket.label')}</Label>
                  <span class="border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 font-mono text-2xs text-zinc-500">512</span>
                  {#if changedLabels.has('websocketMaxConnections')}<span class="border border-nexus-500/50 bg-nexus-500/10 px-1.5 py-0.5 font-mono text-2xs text-nexus-300">{t('modified')}</span>{/if}
                </div>
                <p id="config-websocket-help" class="max-w-2xl text-sm leading-relaxed text-zinc-400">{t('websocket.help')}</p>
              </div>
              <div class="space-y-2">
                <div class="flex items-center justify-between gap-2 border border-carbon-600 bg-carbon-950/70 pl-2.5 pr-0.5 py-0">
                  <span class="font-mono text-xs text-zinc-300">{t('websocket.noLimitShort')}</span>
                  <IndustrialToggle id="config-websocket-unlimited" checked={websocketUnlimited}
                    disabled={editingLocked} label={t('websocket.unlimited')} onchange={websocketLimitDisabled} />
                </div>
                <NumberInput id="config-websocket-max-connections" min={1} max={2147483647}
                  required={!websocketUnlimited}
                  bind:value={() => websocketUnlimited ? undefined : websocketDisplay, websocketField}
                  disabled={editingLocked || websocketUnlimited}
                  class={websocketUnlimited ? 'disabled:opacity-100' : undefined}
                  placeholder={websocketUnlimited ? t('websocket.noLimitShort') : undefined}
                  increaseLabel={t('websocket.increase')} decreaseLabel={t('websocket.decrease')} invalidMessage={t('websocket.invalid')}
                  aria-describedby={`config-websocket-help${websocketInvalid ? ' config-websocket-error' : ''}`} />
                {#if websocketInvalid}<p id="config-websocket-error" role="alert" class="text-sm text-red-400">{t('websocket.invalid')}</p>{/if}
              </div>
            </div>
          </div>
        </fieldset>
      </PanelCard>
    </section>
    <section id="settings-publication" tabindex="-1" aria-label={t('publication.title')} class="scroll-mt-20">
      <PanelCard title={t('publication.title')} tag={publicationChangedCount ? `${publicationChangedCount} MOD` : 'DRAIN PIPELINE'}>
        <div class="space-y-4">
          <div class="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            <p class="max-w-2xl text-sm leading-relaxed text-zinc-300">{t('publication.scope')}</p>
            <div class="inline-flex shrink-0 flex-wrap items-center gap-2 self-start border border-carbon-600 bg-carbon-950 px-3 py-1.5 font-mono text-xs tabular-nums text-zinc-300 lg:self-auto">
              <span class="text-2xs uppercase tracking-chiseled text-zinc-500">{t('publication.pipelineLabel')}</span>
              {#each pipelinePreview as stage, index}
                {#if index > 0}<span class="text-nexus-400" aria-hidden="true">→</span>{/if}
                <span class="inline-flex items-baseline gap-1"><span class="text-zinc-500">{stage.step}</span> <span class="text-zinc-100">{stage.value}{t('publication.stepUnit')}</span></span>
              {/each}
            </div>
          </div>
          <fieldset disabled={editingLocked} class="grid min-w-0 gap-4 lg:grid-cols-3">
            {#each publicationFields as field, index}
              {@const defaultSec = DEFAULT_PUBLICATION_POLICY[field] / 1000}
              {@const isModified = changedLabels.has(field)}
              {@const hasError = !!publicationErrors[field]}
              <div data-testid={`publication-field-${field}`}
                class={`flex min-w-0 flex-col justify-between gap-3.5 border bg-carbon-950/70 p-4 transition-colors ${hasError ? 'border-red-500/70 border-t-2 border-t-red-500' : isModified ? 'border-carbon-500 border-t-2 border-t-nexus-500' : 'border-carbon-600'}`}>
                <div class="space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <span class="inline-flex items-center gap-1.5">
                      <span class="inline-flex items-center border border-carbon-600 bg-carbon-900 px-1.5 py-0.5 nx-display text-2xs text-nexus-400">0{index + 1}</span>
                      {#if isModified}<span class="h-1.5 w-1.5 shrink-0 bg-nexus-500 shadow-glow-orange" aria-hidden="true"></span>{/if}
                    </span>
                    <span class="font-mono text-2xs text-zinc-500">{t('defaultBadge', { value: `${defaultSec}${t('publication.stepUnit')}` })}</span>
                  </div>
                  <Label for={`config-${field}`} class="block leading-snug">{t(`publication.${field}.label`)}</Label>
                  <div class="flex items-stretch">
                    <div class="min-w-0 flex-1">
                      <NumberInput id={`config-${field}`} min={1} max={maxPublicationSeconds} required
                        invalid={!!publicationErrors[field]}
                        bind:value={() => publicationSeconds(field),
                          (seconds) => publicationField(field, seconds === undefined ? '' : String(seconds))}
                        increaseLabel={t('publication.increase')} decreaseLabel={t('publication.decrease')}
                        invalidMessage={t('publication.errors.positiveInteger')}
                        aria-describedby={`config-${field}-help${publicationErrors[field] ? ` config-${field}-error` : ''}`} />
                    </div>
                    <span class="inline-flex h-control-md shrink-0 items-center border border-l-0 border-carbon-500 bg-carbon-900 px-2.5 font-mono text-xs uppercase text-zinc-400">{t('publication.stepUnit')}</span>
                  </div>
                  {#if publicationErrors[field]}<p id={`config-${field}-error`} role="alert" class="text-sm text-red-400">{$_(`settings.publication.errors.${publicationErrors[field]}`, { values: { max: maxPublicationSeconds } })}</p>{/if}
                </div>
                <p id={`config-${field}-help`} class="border-t border-carbon-700/70 pt-3 text-sm leading-relaxed text-zinc-400">{t(`publication.${field}.help`)}</p>
              </div>
            {/each}
          </fieldset>
          <div class="flex items-start gap-2.5 border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-500/5 px-3.5 py-2.5 text-sm text-zinc-300">
            <TriangleAlert class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
            <p class="leading-relaxed">{t('publication.resourceWarning')}</p>
          </div>
        </div>
      </PanelCard>
    </section>
    {#if dirty || submitting}
    <footer class="sticky bottom-3 z-20 flex flex-col gap-3 border border-nexus-500/60 border-l-2 border-l-nexus-500 bg-carbon-900/95 px-4 py-3 shadow-industrial-lg sm:flex-row sm:items-center sm:justify-between" data-testid="settings-change-bar">
       <div class="flex min-w-0 items-center gap-2.5">
         <span class={`h-1.5 w-1.5 shrink-0 ${draftInvalid ? 'bg-red-400' : submitting ? 'bg-amber-400' : 'bg-nexus-500 shadow-glow-orange'}`} aria-hidden="true"></span>
         <p class="text-sm text-zinc-200" id="publication-review-disabled-reason">{submitReason}</p>
       </div>
      <div class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
        <Button variant="ghost" disabled={!dirty || submitting} onclick={discard}>{t('discard')}</Button>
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
                     : $_('redaction.noLogRules')}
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
    <Button size="lg" onclick={publish} disabled={!canPublish}
      aria-describedby={reviewOutcome || pendingId ? 'config-review-outcome' : undefined}
      data-testid="config-confirm-publish">{t(submitting ? 'tracking' : 'publish')}</Button>
  {/snippet}
</IndustrialDialog>

