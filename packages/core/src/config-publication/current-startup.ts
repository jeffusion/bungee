import { resolvePublicationPolicy, type Sha256Digest } from '@jeffusion/bungee-types';
import type { RepositorySnapshot } from '../config-storage/repository-types';
import { ConfigRepositoryError } from '../config-storage/repository-types';
import type { ConfigPublicationIdentity, StartWorkerCommand } from './types';
import {
  MasterConfigPublicationError,
  type ConfigPublicationWorkerFactory,
  type PublicationFailure,
  type PublicationScheduler,
  type PendingConfigWorker,
  type ServingConfigWorker,
  type StartupPublicationOutcome,
  type WorkerAdmissionController,
  type PreparedWorkerAdmission,
  type CreationPermit,
} from './coordinator-types';
import { cleanupConfirmed, OwnedProcessCollection } from './process-cleanup';
import { waitForAdmissionHandoff } from './admission-handoff';
import { ProcessIdentityAllocator, validateReplacementProcess } from './process-identity';
import { waitForApply } from './worker-wait';
import { allDrainExitsConfirmed, drainFailures, drainWorkersUntilKnown } from './drain-workers';
import {
  isPublicationCancelled,
  throwIfPublicationCancelled,
  type PublicationCancellationSignal,
} from './publication-runner';

type CurrentStartupOptions = {
  readonly workerFactory: ConfigPublicationWorkerFactory;
  readonly workerCount: number;
  readonly scheduler: PublicationScheduler;
  readonly monotonicNowMs?: () => number;
  readonly applyTimeoutMs: number;
  readonly drainTimeoutMs: number;
  readonly identities: ProcessIdentityAllocator;
  readonly pluginCatalogHash: Sha256Digest;
  readonly admission: WorkerAdmissionController;
  readonly retireWorkers: readonly ServingConfigWorker[];
  readonly signal?: PublicationCancellationSignal;
  /** Shared creation gate; called immediately before any missing slot is forked. */
  readonly ensureCreationPermitted: () => Promise<CreationPermit>;
  readonly prospective?: {
    readonly publication: ConfigPublicationIdentity;
    publish(workers: readonly ServingConfigWorker[], admission: PreparedWorkerAdmission): Promise<boolean>;
  };
};

function processError(error: unknown, slot: number): PublicationFailure {
  const detail = error instanceof Error && error.message.trim().length > 0
    ? error.message.slice(0, 512) : 'worker command failed';
  return { slot, code: 'apply_failed', detail, recovery_disposition: 'retryable' };
}

function isOutcomeUnknown(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ['outcome_unknown', 'control_recovering'].includes(
    (error as { readonly code?: unknown }).code as string,
  );
}

function isDefinitelyNotCommitted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ['invalid_options', 'not_committed', 'admission_not_committed', 'rejected'].includes(
    (error as { readonly code?: unknown }).code as string,
  );
}

export async function runCurrentStartup(
  options: CurrentStartupOptions,
  snapshot: RepositorySnapshot,
  existingWorkers: readonly ServingConfigWorker[],
): Promise<StartupPublicationOutcome> {
  const existingBySlot = new Map<number, ServingConfigWorker>();
  const publicationPolicy = Object.freeze({
    ...resolvePublicationPolicy(snapshot.aggregate?.logical_configuration?.publication),
  });
  for (const worker of existingWorkers) {
    if (worker.revision !== snapshot.revision || worker.content_hash !== snapshot.content_hash
      || worker.plugin_catalog_hash !== options.pluginCatalogHash
      || !Number.isSafeInteger(worker.private_port) || worker.private_port <= 0 || worker.private_port > 65_535) {
      throw new MasterConfigPublicationError('invalid_options', 'existing current worker evidence is invalid');
    }
    existingBySlot.set(worker.process.slot, worker);
  }
  const missingSlots = Array.from({ length: options.workerCount }, (_, slot) => slot)
    .filter((slot) => !existingBySlot.has(slot));
  const allocated = options.identities.allocate(missingSlots);
  if (allocated.length > 0) {
    const permit = await options.ensureCreationPermitted();
    if (!permit.allowed) {
      return { kind: 'startup_degraded', http_status: 202, error_code: 'admission_outcome_unknown',
        recovery_disposition: 'retryable', failures: [processError(permit.error, -1)],
        serving: existingWorkers };
    }
  }
  const owned = new OwnedProcessCollection();
  const spawned: PendingConfigWorker[] = [];
  let startupError: unknown;
  let admissionState: 'not_committed' | 'committed' | 'outcome_unknown' = 'not_committed';
  let admissionCommitMayHaveBeenSent = false;
  let failures: PublicationFailure[] = [];
  let preparedForCleanup: Awaited<ReturnType<WorkerAdmissionController['prepare']>> | null = null;
  try {
    try {
      throwIfPublicationCancelled(options.signal);
      for (const identity of allocated) {
        throwIfPublicationCancelled(options.signal);
        const process = await options.workerFactory.spawn(identity);
        if ([...existingWorkers, ...options.retireWorkers].some(({ process: current }) => current === process)
          || spawned.some(({ process: current }) => current === process)) {
          throw new MasterConfigPublicationError('invalid_options', 'spawned worker reuses an existing process object');
        }
        validateReplacementProcess(process, identity, [...existingWorkers, ...options.retireWorkers],
          spawned.map(({ process: current }) => current), options.workerCount);
        options.identities.bind(identity, process);
        const publication = options.prospective ? { ...options.prospective.publication } : null;
        const worker = { process, revision: snapshot.revision,
          content_hash: snapshot.content_hash, plugin_catalog_hash: options.pluginCatalogHash,
          boot_nonce: null, publication } satisfies PendingConfigWorker;
        owned.add(process, worker);
        spawned.push(worker);
        throwIfPublicationCancelled(options.signal);
      }
    } catch (error) {
      startupError = error;
    }

  const candidates = startupError === undefined ? spawned : [];
  const waiting = candidates.map((worker) => ({ worker, handle: waitForApply({ process: worker.process,
    expected: { revision: snapshot.revision, contentHash: snapshot.content_hash,
      pluginCatalogHash: options.pluginCatalogHash, publication: worker.publication },
    scheduler: options.scheduler, timeoutMs: options.applyTimeoutMs }) }));
  const sends = waiting.map(({ worker }) => {
    throwIfPublicationCancelled(options.signal);
    const base = {
      ...worker.process.identity, revision: snapshot.revision, content_hash: snapshot.content_hash,
      plugin_catalog_hash: options.pluginCatalogHash, aggregate: snapshot.aggregate,
      activated_plugin_names: Object.freeze(snapshot.aggregate.plugin_activations.map(({ plugin_name }) => plugin_name)) };
    const message: StartWorkerCommand = worker.publication === null
      ? { ...base, command: 'start-current-config-worker', publication: null }
      : { ...base, command: 'start-config-worker', publication: worker.publication };
    return worker.process.send(message).then(
      () => undefined,
      (error) => {
        startupError ??= error;
        const sendFailure = processError(error, worker.process.slot);
        for (const pending of waiting) {
          pending.handle.fail({ ...sendFailure, slot: pending.worker.process.slot });
        }
      },
    );
  });
  const decisionsPromise = Promise.allSettled(waiting.map(({ handle }) => handle.result));
  const stopWaiting = () => {
    for (const { worker, handle } of waiting) handle.fail(processError(options.signal?.reason, worker.process.slot));
  };
  options.signal?.addEventListener('abort', stopWaiting, { once: true });
  if (options.signal?.aborted) stopWaiting();
  const decisionsSettled = await Promise.race([decisionsPromise, Promise.all(sends).then(() => decisionsPromise)])
    .finally(() => options.signal?.removeEventListener('abort', stopWaiting));
  throwIfPublicationCancelled(options.signal);
  const decisions = decisionsSettled.flatMap((settled, index) => {
    if (settled.status === 'fulfilled') {
      const worker = waiting[index]?.worker;
      if (settled.value.kind === 'ready' && worker !== undefined) {
        throwIfPublicationCancelled(options.signal);
        owned.promote(worker.process, settled.value.evidence.private_port, settled.value.evidence.boot_nonce);
      }
      return [settled.value];
    }
    startupError ??= settled.reason;
    return [];
  });
  failures = decisions.flatMap((decision) => decision.kind === 'failed' ? [decision.failure] : []);
  if (startupError === undefined && failures.length === 0) {
    throwIfPublicationCancelled(options.signal);
    const serving = [...existingWorkers, ...owned.serving()]
      .sort((left, right) => left.process.slot - right.process.slot);
    let prepared: Awaited<ReturnType<WorkerAdmissionController['prepare']>>;
    try {
      prepared = options.signal === undefined
        ? await options.admission.prepare(serving, undefined, publicationPolicy.drain_timeout_ms, snapshot.aggregate.logical_configuration.websocket_max_connections, snapshot.aggregate.logical_configuration.websocket_max_message_bytes)
        : await options.admission.prepare(serving, options.signal, publicationPolicy.drain_timeout_ms, snapshot.aggregate.logical_configuration.websocket_max_connections, snapshot.aggregate.logical_configuration.websocket_max_message_bytes);
      preparedForCleanup = prepared;
      throwIfPublicationCancelled(options.signal);
    } catch (error) {
      startupError = error;
    }
    if (startupError === undefined && options.prospective) {
      if (await options.prospective.publish(serving, prepared!)) return { kind: 'startup_ready', serving };
      startupError = new Error('prepared configuration was not committed');
    }
    if (startupError === undefined) {
      try {
        throwIfPublicationCancelled(options.signal);
        admissionCommitMayHaveBeenSent = true;
        await prepared!.commit();
        admissionState = 'committed';
        await options.workerFactory.markCommitted(serving.map(({ process }) => process));
        throwIfPublicationCancelled(options.signal, true);
      } catch (error) {
        if (isPublicationCancelled(error)) throw error;
        // A failure recording an accepted admission cannot make those workers safe to terminate.
        if (admissionState === 'committed') {
          return { kind: 'startup_outcome_unknown', fatal: true, code: 'startup_failure',
            error, failures, serving, pending: [] };
        }
        admissionState = isOutcomeUnknown(error) || !isDefinitelyNotCommitted(error) ? 'outcome_unknown' : 'not_committed';
        if (admissionState === 'outcome_unknown') {
          try { await options.workerFactory.markCommitted(serving.map(({ process }) => process)); }
          catch (recordError) {
            return { kind: 'startup_outcome_unknown', fatal: true, code: 'outcome_unknown',
              error: new AggregateError([error, recordError], 'admission and launch recording are unconfirmed'),
              failures, serving, pending: [] };
          }
          return { kind: 'startup_degraded', http_status: 202, error_code: 'admission_outcome_unknown',
            recovery_disposition: 'fatal', cause: error, failures: [processError(error, -1)], serving };
        }
        startupError = error;
      }
    }
    if (admissionState === 'committed') {
      try {
        const handoff = await waitForAdmissionHandoff(prepared!, options.scheduler,
          options.retireWorkers.length > 0, options.signal);
        if (handoff.kind === 'unknown') return { kind: 'startup_degraded', http_status: 202,
          error_code: 'old_worker_drain_failed', recovery_disposition: 'retryable',
          failures: [processError(new Error(`retired ingress handoff is unknown: ${handoff.reason}`), -1)], serving };
        throwIfPublicationCancelled(options.signal, admissionCommitMayHaveBeenSent);
        if (options.retireWorkers.length > 0) {
          const drainEvidence = await drainWorkersUntilKnown(options.retireWorkers, options.scheduler,
            publicationPolicy, () => throwIfPublicationCancelled(options.signal, admissionCommitMayHaveBeenSent), options.monotonicNowMs);
          throwIfPublicationCancelled(options.signal, admissionCommitMayHaveBeenSent);
          const drainErrors = drainFailures(drainEvidence);
          if (!allDrainExitsConfirmed(drainEvidence)) {
            return { kind: 'startup_degraded', http_status: 202, error_code: 'old_worker_drain_failed',
              recovery_disposition: 'retryable', failures: drainErrors, serving };
          }
          await prepared!.releaseRetiredAfterExitProof();
          throwIfPublicationCancelled(options.signal, admissionCommitMayHaveBeenSent);
          if (drainErrors.length > 0) return { kind: 'startup_degraded', http_status: 202, error_code: 'old_worker_drain_failed',
            recovery_disposition: 'retryable', failures: drainErrors, serving };
        }
        return { kind: 'startup_ready', serving };
      } catch (error) {
        // Retired-worker ownership is retained on drain failure; no release without exit proof.
        return { kind: 'startup_degraded', http_status: 202, error_code: 'old_worker_drain_failed',
          recovery_disposition: 'retryable', failures: [processError(error, -1)], serving };
      }
    }
  }
  if (admissionState !== 'not_committed') {
    return { kind: 'startup_degraded', http_status: 202, error_code: 'admission_outcome_unknown',
      recovery_disposition: 'fatal', failures: [...failures, processError(startupError, spawned.length)], serving: [...existingWorkers, ...owned.serving()] };
  }
  } catch (error) {
    if (isPublicationCancelled(error) && admissionCommitMayHaveBeenSent) throw error;
    startupError ??= error;
  }
  if (preparedForCleanup !== null && (options.prospective || isPublicationCancelled(startupError))) {
    try { await preparedForCleanup.abort(); }
    catch (error) {
      if (isPublicationCancelled(startupError)) Object.defineProperty(startupError, 'cause', { value: error });
      else startupError = new AggregateError([startupError, error], 'candidate admission abort was not confirmed');
    }
  }
  const cleanup = await owned.cleanup(options.scheduler, options.drainTimeoutMs);
  if (cleanupConfirmed(cleanup)) {
    if (isPublicationCancelled(startupError)) throw startupError;
    if (startupError !== undefined) {
      if (startupError instanceof MasterConfigPublicationError || startupError instanceof ConfigRepositoryError) {
        return { kind: 'startup_outcome_unknown', fatal: true, code: 'startup_failure',
          error: startupError, failures, serving: existingWorkers, pending: [] };
      }
      return { kind: 'startup_failed', failures: [...failures, processError(startupError, spawned.length)], serving: existingWorkers };
    }
    return { kind: 'startup_failed', failures, serving: existingWorkers };
  }
  return { kind: 'startup_outcome_unknown', fatal: true, code: 'worker_exit_unconfirmed',
    error: { cause: startupError, cleanup }, failures,
    serving: [...existingWorkers, ...owned.serving()], pending: owned.pending() };
}
