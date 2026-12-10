import { waitForAdmissionHandoff } from './admission-handoff';
import type { PublicationScheduler, ServingConfigWorker } from './coordinator-types';
import type { ConfigProcessIdentity } from './types';
import type { WorkerPrepareVersionCommand, WorkerVersionTargetCommand } from './worker-runtime-contract';
import type { InPlacePublicationRecord, InPlacePublicationWorkerProof } from '../config-storage/in-place-publication-store';
import type { PreparedInPlaceConfigurationPublication } from '../config-storage/config-repository';
import type { ConfigurationOperation, FinalizePublicationOutcome } from '../config-storage/repository-types';
import { admissionSetIdentity, type AdmissionSet } from '../ingress/admission-set';
import { MasterIngressControllerError, type PreparedInPlaceIngressAdmission } from '../ingress/master-controller';
import type { IngressStatusPayload } from '../ingress/supervision-http';
import type { WorkerStatusPayload } from '../master-runtime/supervised-worker-client';
import type { ProcessIdentity } from '../supervision/protocol';

type MaybePromise<T> = T | Promise<T>;

/** The repository surface the in-place ledger needs; every call is awaited. */
export type InPlacePublicationRepository = {
  markInPlacePublicationCutoverConfirmed(mutationId: string, now: number): MaybePromise<unknown>;
  markInPlacePublicationSealed(mutationId: string, now: number): MaybePromise<unknown>;
  markInPlacePublicationReleased(mutationId: string, now: number): MaybePromise<unknown>;
  markInPlacePublicationAborted(mutationId: string, now: number): MaybePromise<unknown>;
  finalizePublication(mutationId: string, outcome: FinalizePublicationOutcome, updatedAt: number): MaybePromise<ConfigurationOperation>;
};

export type InPlacePublicationOutcome =
  | { readonly kind: 'converged'; readonly operation: ConfigurationOperation | null;
      readonly serving: readonly ServingConfigWorker[] }
  | { readonly kind: 'degraded'; readonly operation: ConfigurationOperation; readonly error_detail: string;
      readonly serving: readonly ServingConfigWorker[] }
  | { readonly kind: 'outcome_unknown'; readonly error: unknown; readonly serving: readonly ServingConfigWorker[] }
  /** Nothing durable happened: the candidate and the prepared ingress admission were discarded. */
  | { readonly kind: 'preflight_failed'; readonly error: unknown };

export type SealAndAwaitReclaimResult = 'reclaimed' | 'blocked' | 'timeout' | 'cancelled';

export type SealAndAwaitReclaimOptions = {
  readonly clock: { now(): number };
  readonly scheduler: PublicationScheduler;
  readonly drainTimeoutMs: number;
  /** Statuses observed right before sealing; they reveal the previous slot's admission binding. */
  readonly observed?: readonly WorkerStatusPayload[];
  readonly signal?: AbortSignal;
  /** Durable write performed once, after every worker acknowledged the first seal round. */
  readonly onSealed: () => MaybePromise<void>;
};

type SlotSnapshot = {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
  readonly state: string;
  readonly admission_sequence: number | null;
  readonly reclaim_blocked: boolean;
};

function slotsOf(status: WorkerStatusPayload | null | undefined): readonly SlotSnapshot[] {
  return (status?.version_slots ?? []) as readonly SlotSnapshot[];
}

function sameVersion(slot: SlotSnapshot, set: AdmissionSet): boolean {
  return slot.revision === set.revision && slot.content_hash === set.content_hash
    && slot.plugin_catalog_hash === set.plugin_catalog_hash;
}

/** True when the worker holds a live slot for this version, optionally in one of these states. */
export function hasSlot(
  status: WorkerStatusPayload | null | undefined, set: AdmissionSet, allowedStates?: readonly string[],
): boolean {
  return slotsOf(status).some(slot => sameVersion(slot, set)
    && (allowedStates === undefined || allowedStates.includes(slot.state)));
}

/** True when the previous version is still held; a reclaimed slot is removed from the snapshot. */
export function hasLiveSlot(status: WorkerStatusPayload | null | undefined, set: AdmissionSet): boolean {
  return hasSlot(status, set);
}

function reclaimBlocked(status: WorkerStatusPayload | null | undefined, set: AdmissionSet): boolean {
  return slotsOf(status).some(slot => sameVersion(slot, set) && slot.reclaim_blocked);
}

export function versionTargetOf(identity: ConfigProcessIdentity, set: AdmissionSet): WorkerVersionTargetCommand {
  return {
    master_generation: identity.master_generation,
    worker_instance_id: identity.worker_instance_id,
    worker_slot: identity.worker_slot,
    revision: set.revision,
    content_hash: set.content_hash,
    plugin_catalog_hash: set.plugin_catalog_hash,
    admission_sequence: set.admission_sequence,
  };
}

function unboundTarget(identity: ConfigProcessIdentity, set: AdmissionSet): WorkerVersionTargetCommand {
  const { admission_sequence: _bound, ...target } = versionTargetOf(identity, set);
  return target;
}

/**
 * Chooses the slot address to seal. Without a fresh observation the slot is addressed
 * directly (a reclaimed slot answers an idempotent seal); a worker that already dropped
 * the previous version from its snapshot needs no seal round at all.
 */
function sealTargetOf(
  identity: ConfigProcessIdentity, set: AdmissionSet, observed: WorkerStatusPayload | null | undefined,
): { readonly target: WorkerVersionTargetCommand; readonly live: boolean } {
  if (observed === undefined) return { target: versionTargetOf(identity, set), live: true };
  const slot = slotsOf(observed).find(candidate => sameVersion(candidate, set));
  if (slot === undefined) return { target: unboundTarget(identity, set), live: false };
  return {
    target: slot.admission_sequence === null
      ? unboundTarget(identity, set)
      : { ...versionTargetOf(identity, set), admission_sequence: slot.admission_sequence },
    live: true,
  };
}

export function workerProofsOf(
  workers: readonly ServingConfigWorker[], candidate: AdmissionSet,
): readonly InPlacePublicationWorkerProof[] {
  return [...workers].sort((left, right) => left.process.identity.worker_slot - right.process.identity.worker_slot)
    .map(worker => {
      const { identity, pid } = worker.process;
      if (worker.boot_nonce === undefined || worker.boot_nonce.length === 0) {
        throw new Error('in-place publication worker is missing its boot nonce');
      }
      const kernelBootId = worker.process.kernelBootId;
      if (kernelBootId === undefined || kernelBootId.length === 0) {
        throw new Error('in-place publication worker is missing its kernel boot identity');
      }
      return {
        identity: { master_generation: identity.master_generation, worker_instance_id: identity.worker_instance_id,
          worker_slot: identity.worker_slot },
        boot_nonce: worker.boot_nonce,
        pid,
        private_port: worker.private_port,
        kernel_boot_id: kernelBootId,
        prepared_revision: candidate.revision,
        prepared_content_hash: candidate.content_hash,
        prepared_plugin_catalog_hash: candidate.plugin_catalog_hash,
      } satisfies InPlacePublicationWorkerProof;
    });
}

/** Promotes the candidate on every worker; the same call is idempotent after a crash. */
export async function promoteAllWorkers(
  workers: readonly ServingConfigWorker[], candidateAdmission: AdmissionSet,
): Promise<readonly WorkerStatusPayload[]> {
  return await Promise.all(workers.map(async worker => {
    const { process } = worker;
    if (process.promoteVersion === undefined) throw new Error('serving worker does not support version promotion');
    const status = await process.promoteVersion(versionTargetOf(process.identity, candidateAdmission));
    if (!hasSlot(status, candidateAdmission, ['active'])) {
      throw new Error(`worker ${process.identity.worker_slot} did not report an active candidate version after promotion`);
    }
    return status;
  }));
}

/** Best-effort discard of a candidate that was never promoted. */
export async function abortPreparedOnWorkers(
  workers: readonly ServingConfigWorker[], candidateAdmission: AdmissionSet,
): Promise<void> {
  await Promise.all(workers.map(async worker => {
    const { process } = worker;
    if (process.abortPreparedVersion === undefined) return;
    try { await process.abortPreparedVersion(versionTargetOf(process.identity, candidateAdmission)); }
    catch { /* the candidate may already be gone or superseded; never mask the primary failure */ }
  }));
}

function waitBeforeAudit(
  scheduler: PublicationScheduler, delayMs: number, signal?: AbortSignal,
): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    let handle: { cancel(): void } | undefined;
    const finish = (resumed: boolean): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      try { handle?.cancel(); } catch { /* a completed audit does not need its timer */ }
      resolve(resumed);
    };
    const abort = (): void => finish(false);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try { handle = scheduler.schedule(delayMs, () => finish(true)); }
    catch { finish(false); }
  });
}

/**
 * Seals the previously serving version on every worker, records the seal durably once, then
 * waits until each worker proves the slot reclaimed. A blocked or expired reclaim keeps the
 * publication sealed so the next recovery resumes at this audit instead of re-cutting over.
 */
export async function sealAndAwaitReclaim(
  workers: readonly ServingConfigWorker[], previousAdmission: AdmissionSet, options: SealAndAwaitReclaimOptions,
): Promise<SealAndAwaitReclaimResult> {
  const targets = workers.map((worker, index) =>
    sealTargetOf(worker.process.identity, previousAdmission, options.observed?.[index]));
  const live = targets.map(entry => entry.live);
  const sealRound = async (): Promise<(WorkerStatusPayload | null)[]> => await Promise.all(workers.map(async (worker, index) => {
    if (!live[index]) return null;
    const { process } = worker;
    if (process.sealVersion === undefined) throw new Error('serving worker does not support version sealing');
    return await process.sealVersion(targets[index]!.target);
  }));
  let latest = await sealRound();
  if (options.signal?.aborted) return 'cancelled';
  await options.onSealed();
  const verdict = (statuses: readonly (WorkerStatusPayload | null)[]): SealAndAwaitReclaimResult | 'draining' => {
    if (statuses.some(status => reclaimBlocked(status, previousAdmission))) return 'blocked';
    const pending = statuses.some((status, index) => live[index] === true && (status === null || hasLiveSlot(status, previousAdmission)));
    return pending ? 'draining' : 'reclaimed';
  };
  const deadline = options.clock.now() + options.drainTimeoutMs;
  while (true) {
    const current = verdict(latest);
    if (current !== 'draining') return current;
    if (options.signal?.aborted) return 'cancelled';
    const remaining = deadline - options.clock.now();
    if (remaining <= 0) return 'timeout';
    if (!await waitBeforeAudit(options.scheduler, Math.min(100, remaining), options.signal)) return 'cancelled';
    latest = await sealRound();
  }
}

export type RunInPlacePublicationOptions = {
  readonly mutationId: string;
  readonly snapshot: { readonly revision: number; readonly content_hash: string };
  readonly aggregate: unknown;
  readonly activatedPluginNames: readonly string[];
  readonly workers: readonly ServingConfigWorker[];
  readonly preparedIngress: PreparedInPlaceIngressAdmission;
  /** Durable ledger write: commits the configuration and binds the in-place publication atomically.
   * Resolves `true` only when the ledger was verified durable; `false` means nothing was accepted. */
  readonly commit: (publication: PreparedInPlaceConfigurationPublication) => MaybePromise<boolean>;
  readonly repository: InPlacePublicationRepository;
  readonly clock: { now(): number };
  readonly scheduler: PublicationScheduler;
  readonly drainTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly dataAdmission?: unknown;
  /** The ingress accepted the cutover: the master must now route by the candidate admission. */
  readonly onCutoverConfirmed: (promoted: readonly ServingConfigWorker[], candidateAdmission: AdmissionSet) => MaybePromise<void>;
  readonly markDraining: () => MaybePromise<void>;
};

const CUTOVER_ABORT_DETAIL = 'in-place cutover was rejected by the ingress';

/**
 * Binds a serving worker to the candidate version. `boot_nonce` may be inherited rather than owned
 * by the serving record, so a plain spread would silently drop the process's lifetime identity.
 */
function withCandidateVersion(worker: ServingConfigWorker, candidate: AdmissionSet): ServingConfigWorker {
  return Object.freeze({
    ...worker,
    ...(worker.boot_nonce === undefined ? {} : { boot_nonce: worker.boot_nonce }),
    revision: candidate.revision, content_hash: candidate.content_hash, plugin_catalog_hash: candidate.plugin_catalog_hash,
  });
}

export async function runInPlacePublication(options: RunInPlacePublicationOptions): Promise<InPlacePublicationOutcome> {
  const { workers, preparedIngress, repository, clock } = options;
  const candidate = preparedIngress.admission;
  const previous = preparedIngress.previousActive;
  const pluginCatalogHash = candidate.plugin_catalog_hash;
  const unknown = (error: unknown, serving: readonly ServingConfigWorker[]): InPlacePublicationOutcome =>
    ({ kind: 'outcome_unknown', error, serving });
  const promotedWorkers = (): readonly ServingConfigWorker[] => workers.map(worker =>
    withCandidateVersion(worker, candidate));

  // 1. Preflight compiles the candidate on every worker. Nothing durable has happened yet,
  //    so any refusal simply discards the candidate and the prepared ingress admission.
  let prepared: readonly WorkerStatusPayload[];
  try {
    prepared = await Promise.all(workers.map(async worker => {
      const { process } = worker;
      if (process.prepareVersion === undefined) throw new Error('serving worker does not support version preparation');
      const status = await process.prepareVersion({
        ...versionTargetOf(process.identity, candidate),
        activated_plugin_names: options.activatedPluginNames,
        aggregate: options.aggregate as WorkerPrepareVersionCommand['aggregate'],
      });
      if (!hasSlot(status, candidate, ['prepared'])) {
        throw new Error(`worker ${process.identity.worker_slot} did not report a prepared candidate version`);
      }
      return status;
    }));
  } catch (error) {
    await abortPreparedOnWorkers(workers, candidate);
    try { await preparedIngress.abort(); } catch { /* recovery owns an unconfirmed abort */ }
    return { kind: 'preflight_failed', error };
  }

  // 2. The ledger becomes durable inside the configuration commit, before any worker is promoted.
  let durableCommit = false;
  let commitError: unknown;
  try {
    durableCommit = await options.commit({
      mode: 'in_place',
      pluginCatalogHash,
      previousRevision: previous.revision,
      previousContentHash: previous.content_hash,
      ingressInstanceId: preparedIngress.ingressIdentity.process_instance_id,
      ingressBootNonce: preparedIngress.ingressIdentity.boot_nonce,
      previousAdmission: previous,
      candidateAdmission: candidate,
      workerProofs: workerProofsOf(workers, candidate),
    });
  } catch (error) {
    commitError = error;
  }
  if (!durableCommit) {
    await abortPreparedOnWorkers(workers, candidate);
    try { await preparedIngress.abort(); } catch { /* recovery owns an unconfirmed abort */ }
    return { kind: 'preflight_failed', error: commitError ?? new Error('in-place configuration commit was not accepted') };
  }

  // 3. The ingress commit is the atomic cutover point. Only a proven refusal may be undone;
  //    an unknown outcome leaves the ledger pending for the recovery path to resolve.
  try {
    await preparedIngress.commit(options.dataAdmission as never);
  } catch (error) {
    if (error instanceof MasterIngressControllerError && error.code === 'admission_not_committed') {
      await abortPreparedOnWorkers(workers, candidate);
      try { await preparedIngress.abort(); } catch { /* the ingress already proved it never admitted the candidate */ }
      await repository.markInPlacePublicationAborted(options.mutationId, clock.now());
      const operation = await repository.finalizePublication(options.mutationId, {
        outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: CUTOVER_ABORT_DETAIL,
        recovery_disposition: 'retryable',
      }, clock.now());
      return { kind: 'degraded', operation, error_detail: CUTOVER_ABORT_DETAIL, serving: workers };
    }
    return unknown(error, workers);
  }
  await repository.markInPlacePublicationCutoverConfirmed(options.mutationId, clock.now());
  const promoted = promotedWorkers();
  await options.onCutoverConfirmed(promoted, candidate);
  await options.markDraining();

  // 4. Workers switch their new-request routing to the candidate; the previous version keeps
  //    serving everything it already accepted.
  let promotedStatuses: readonly WorkerStatusPayload[];
  try {
    promotedStatuses = await promoteAllWorkers(workers, candidate);
  } catch (error) {
    return unknown(error, promoted);
  }

  // 5. Wait until the ingress hands the previous admission over: no request can still be
  //    admitted on the previous sequence while its in-flight streams keep draining.
  let handoff: Awaited<ReturnType<typeof waitForAdmissionHandoff>>;
  try {
    handoff = await waitForAdmissionHandoff(
      { commit: async () => undefined, abort: async () => undefined, releaseRetiredAfterExitProof: async () => undefined,
        handoffStatus: () => preparedIngress.handoffStatus() },
      options.scheduler, true, options.signal);
  } catch (error) {
    return unknown(error, promoted);
  }
  if (handoff.kind !== 'complete') {
    return unknown(new Error(`in-place ingress handoff is unknown: ${handoff.reason}`), promoted);
  }

  // 6. Seal the previous version and wait for every worker to reclaim it.
  let reclaim: SealAndAwaitReclaimResult;
  try {
    reclaim = await sealAndAwaitReclaim(workers, previous, {
      clock, scheduler: options.scheduler, drainTimeoutMs: options.drainTimeoutMs, observed: promotedStatuses,
      signal: options.signal,
      onSealed: async () => { await repository.markInPlacePublicationSealed(options.mutationId, clock.now()); },
    });
  } catch (error) {
    return unknown(error, promoted);
  }
  if (reclaim !== 'reclaimed') {
    return unknown(new Error(`in-place previous version reclaim did not complete: ${reclaim}`), promoted);
  }

  // 7. Release the logical retirement, then converge. A failure after the release is retried
  //    by recovery from the `sealed` state without cutting over again.
  try {
    await preparedIngress.releaseLogicalRetired();
  } catch (error) {
    return unknown(error, promoted);
  }
  await repository.markInPlacePublicationReleased(options.mutationId, clock.now());
  const operation = await repository.finalizePublication(options.mutationId,
    { outcome: 'converged', in_place_released: true }, clock.now());
  return { kind: 'converged', operation, serving: promoted };
}

/** Only the ingress controller can prove which admission it committed and which it retired. */
export type InPlaceRecoveryIngress = {
  status(): Promise<IngressStatusPayload>;
  /** The authenticated ingress boot; a recovered abort is only legal on the boot that recorded it. */
  identity(): ProcessIdentity | null;
  recoverInPlaceAdmission(expected: AdmissionSet, retiredLogical: AdmissionSet): Promise<PreparedInPlaceIngressAdmission>;
  abortPreparedAdmission(set: AdmissionSet): Promise<void>;
  releaseLogicalRetired(set: AdmissionSet): Promise<void>;
};

export type RecoverInPlacePublicationOptions = {
  readonly record: InPlacePublicationRecord;
  /** The durable owner operation, or `null` when the ledger has no active publication. */
  readonly active: { readonly operation: { readonly state: string } } | null;
  readonly repository: InPlacePublicationRepository;
  readonly ingress: InPlaceRecoveryIngress;
  readonly adoptWorkers: (admission: AdmissionSet, allowPreparedCandidate: boolean) =>
    Promise<readonly ServingConfigWorker[] | null>;
  /** Called once the adopted batch is promoted and the master routes by the candidate. */
  readonly onServingAdopted: (workers: readonly ServingConfigWorker[], admission: AdmissionSet) => MaybePromise<void>;
  /** Re-marks the owner operation as draining when the cutover was already confirmed. */
  readonly markDraining?: () => MaybePromise<void>;
  readonly clock: { now(): number };
  readonly scheduler: PublicationScheduler;
  readonly drainTimeoutMs: number;
  readonly signal?: AbortSignal;
};

const INCOMPLETE_CUTOVER_DETAIL = 'in-place cutover was not committed before master recovery';

function logicalRetains(status: IngressStatusPayload, set: AdmissionSet): boolean {
  const identity = admissionSetIdentity(set);
  return (status.registry.logical_retired ?? []).some(entry => admissionSetIdentity(entry.admission) === identity);
}

function sameActiveAdmission(status: IngressStatusPayload, set: AdmissionSet): boolean {
  return status.registry.active !== null && admissionSetIdentity(status.registry.active) === admissionSetIdentity(set);
}

/**
 * Resumes an in-place publication from its durable ledger. The ledger state, never a guess,
 * decides whether the cutover happened: a pending cutover is rolled back only when the
 * ingress proves it still serves the previous admission on the recorded boot.
 */
export async function recoverInPlacePublication(
  options: RecoverInPlacePublicationOptions,
): Promise<InPlacePublicationOutcome> {
  const { record, repository, ingress, clock } = options;
  const candidate = record.candidate_admission;
  const previous = record.previous_admission;
  const mutationId = record.mutation_id;
  const unknown = (error: unknown, serving: readonly ServingConfigWorker[]): InPlacePublicationOutcome =>
    ({ kind: 'outcome_unknown', error, serving });
  const promoted = (workers: readonly ServingConfigWorker[]): readonly ServingConfigWorker[] => workers.map(worker =>
    withCandidateVersion(worker, candidate));

  let state = record.state;
  let serving: readonly ServingConfigWorker[] = [];
  let promotedStatuses: readonly WorkerStatusPayload[] | undefined;

  if (state === 'cutover_pending') {
    let status: IngressStatusPayload;
    try { status = await ingress.status(); }
    catch (error) { return unknown(error, serving); }
    if (sameActiveAdmission(status, candidate)) {
      await repository.markInPlacePublicationCutoverConfirmed(mutationId, clock.now());
      state = 'cutover_confirmed';
    } else if (sameActiveAdmission(status, previous)) {
      const identity = ingress.identity();
      if (identity === null || identity.process_instance_id !== record.ingress_instance_id
        || identity.boot_nonce !== record.ingress_boot_nonce) {
        return unknown(new Error('in-place cutover cannot be attributed to the recorded ingress boot'), serving);
      }
      let workers: readonly ServingConfigWorker[] | null;
      try { workers = await options.adoptWorkers(previous, false); }
      catch (error) { return unknown(error, serving); }
      if (workers === null) return unknown(new Error('previous admission could not be re-adopted'), serving);
      serving = workers;
      await options.onServingAdopted(workers, previous);
      await abortPreparedOnWorkers(workers, candidate);
      try {
        if (status.registry.prepared !== null
          && admissionSetIdentity(status.registry.prepared) === admissionSetIdentity(candidate)) {
          await ingress.abortPreparedAdmission(candidate);
        }
      } catch (error) { return unknown(error, serving); }
      await repository.markInPlacePublicationAborted(mutationId, clock.now());
      const operation = await repository.finalizePublication(mutationId, {
        outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: INCOMPLETE_CUTOVER_DETAIL,
        recovery_disposition: 'retryable',
      }, clock.now());
      return { kind: 'degraded', operation, error_detail: INCOMPLETE_CUTOVER_DETAIL, serving };
    } else {
      return unknown(new Error('in-place cutover outcome is unknown to this master'), serving);
    }
  }

  if (state === 'cutover_confirmed' || state === 'sealed') {
    let status: IngressStatusPayload;
    try { status = await ingress.status(); }
    catch (error) { return unknown(error, serving); }
    if (!sameActiveAdmission(status, candidate)) {
      return unknown(new Error('ingress active admission does not match the confirmed in-place cutover'), serving);
    }
    // Adoption tolerates a worker that only prepared the candidate: its status facts still
    // describe the previous version while the candidate waits in a slot.
    try {
      const workers = await options.adoptWorkers(candidate, true);
      if (workers === null) return unknown(new Error('in-place candidate workers could not be adopted'), serving);
      promotedStatuses = await promoteAllWorkers(workers, candidate);
      serving = promoted(workers);
      await options.onServingAdopted(serving, candidate);
    } catch (error) { return unknown(error, serving); }
    if (state === 'cutover_confirmed' && options.active?.operation.state === 'publishing') {
      try {
        if (options.markDraining !== undefined) await options.markDraining();
      } catch (error) { return unknown(error, serving); }
    }
    if (state === 'cutover_confirmed' && logicalRetains(status, previous)) {
      try {
        const recoveredAdmission = await ingress.recoverInPlaceAdmission(candidate, previous);
        const handoff = await waitForAdmissionHandoff(
          { commit: async () => undefined, abort: async () => undefined, releaseRetiredAfterExitProof: async () => undefined,
            handoffStatus: () => recoveredAdmission.handoffStatus() },
          options.scheduler, true, options.signal);
        if (handoff.kind !== 'complete') {
          return unknown(new Error(`in-place recovery handoff is unknown: ${handoff.reason}`), serving);
        }
      } catch (error) { return unknown(error, serving); }
    }
  }

  // Sealing is idempotent: a reclaimed slot disappears from the snapshot, and the durable seal
  // marker is only written when the ledger has not reached it yet.
  let reclaim: SealAndAwaitReclaimResult;
  try {
    reclaim = await sealAndAwaitReclaim(serving, previous, {
      clock, scheduler: options.scheduler, drainTimeoutMs: options.drainTimeoutMs, signal: options.signal,
      onSealed: async () => {
        if (state !== 'sealed') await repository.markInPlacePublicationSealed(mutationId, clock.now());
      },
      ...(promotedStatuses === undefined ? {} : { observed: promotedStatuses }),
    });
  } catch (error) { return unknown(error, serving); }
  if (reclaim !== 'reclaimed') {
    return unknown(new Error(`in-place previous version reclaim did not complete: ${reclaim}`), serving);
  }
  try {
    const status = await ingress.status();
    if (logicalRetains(status, previous)) await ingress.releaseLogicalRetired(previous);
  } catch (error) { return unknown(error, serving); }
  await repository.markInPlacePublicationReleased(mutationId, clock.now());
  const operation = await repository.finalizePublication(mutationId,
    { outcome: 'converged', in_place_released: true }, clock.now());
  return { kind: 'converged', operation, serving };
}
