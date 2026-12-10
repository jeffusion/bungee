import { validateDigest } from '../config-storage/repository-validation';
import { isLowercaseUuid } from '../config-storage/validation';
import type { TrustedServingTarget } from '../config-worker/private-transport';
import {
  MasterConfigPublicationError,
  type PreparedWorkerAdmission,
  type ServingConfigWorker,
  type WorkerAdmissionController,
} from '../config-publication/coordinator-types';
import {
  exactRoot,
  PROCESS_IDENTITY_FIELDS,
  processIdentity,
  publicationIdentity,
  snapshotMessage,
} from '../config-publication/message-fields';
import { validateProcessSet } from '../config-publication/process-identity';
import type { AdmissionSet } from '../ingress/admission-set';

const SERVING_FIELDS = new Set([
  'process', 'revision', 'content_hash', 'plugin_catalog_hash', 'private_port', 'publication',
]);
const EMPTY_ADMISSION: readonly ServingConfigWorker[] = Object.freeze([]);

/** Freezes the serving target for a worker whose boot nonce has been verified; absent evidence yields none. */
export function servingTargetForWorker(
  worker: ServingConfigWorker,
  ingressBootNonce?: string,
): TrustedServingTarget | undefined {
  if (worker.boot_nonce === undefined) return undefined;
  return Object.freeze({
    master_generation: worker.process.identity.master_generation,
    worker_instance_id: worker.process.identity.worker_instance_id,
    boot_nonce: worker.boot_nonce,
    worker_slot: worker.process.slot,
    revision: worker.revision,
    content_hash: worker.content_hash,
    plugin_catalog_hash: worker.plugin_catalog_hash,
    ...(ingressBootNonce === undefined ? {} : { ingress_boot_nonce: ingressBootNonce }),
  });
}

function invalid(): never {
  throw new MasterConfigPublicationError('invalid_options', 'serving worker admission evidence is invalid');
}

function validateExactWorker(worker: ServingConfigWorker): void {
  const descriptors = Object.getOwnPropertyDescriptors(worker);
  const keys = Object.keys(descriptors);
  const fields = descriptors.boot_nonce === undefined ? SERVING_FIELDS : new Set([...SERVING_FIELDS, 'boot_nonce']);
  if (keys.length !== fields.size || keys.some((key) => !fields.has(key))) invalid();
  for (const field of fields) {
    const descriptor = descriptors[field];
    if (descriptor === undefined || !('value' in descriptor)) invalid();
  }
  if (worker.boot_nonce !== undefined && !isLowercaseUuid(worker.boot_nonce)) invalid();
  if (!Number.isSafeInteger(worker.revision) || worker.revision <= 0
    || !validateDigest(worker.content_hash) || !validateDigest(worker.plugin_catalog_hash)
    || !Number.isSafeInteger(worker.private_port) || worker.private_port <= 0 || worker.private_port > 65_535) {
    invalid();
  }
  const identity = snapshotMessage(worker.process.identity);
  exactRoot(identity, new Set(PROCESS_IDENTITY_FIELDS));
  processIdentity(identity);
  if (worker.publication !== null) {
    publicationIdentity(snapshotMessage(worker.publication), 'publication');
  }
}

function frozenWorker(worker: ServingConfigWorker): ServingConfigWorker {
  const publication = worker.publication === null ? null : Object.freeze({ ...worker.publication });
  return Object.freeze({
    process: worker.process,
    revision: worker.revision,
    content_hash: worker.content_hash,
    plugin_catalog_hash: worker.plugin_catalog_hash,
    private_port: worker.private_port,
    ...(worker.boot_nonce === undefined ? {} : { boot_nonce: worker.boot_nonce }),
    publication,
  });
}

export class WorkerAdmissionRegistry implements WorkerAdmissionController {
  private admitted = EMPTY_ADMISSION;
  private nextIndex = 0;

  prepare(workers: readonly ServingConfigWorker[]): Promise<PreparedWorkerAdmission> & PreparedWorkerAdmission {
    try {
      if (!Array.isArray(workers) || workers.length === 0) invalid();
      for (const worker of workers) validateExactWorker(worker);
      const first = workers[0];
      if (first === undefined) invalid();
      validateProcessSet(workers, first.process.identity.master_generation, Number.POSITIVE_INFINITY);
      if (workers.some((worker) => worker.revision !== first.revision
        || worker.content_hash !== first.content_hash
        || worker.plugin_catalog_hash !== first.plugin_catalog_hash
        || worker.process.identity.master_generation !== first.process.identity.master_generation)) {
        invalid();
      }
    } catch (error) {
      if (error instanceof MasterConfigPublicationError) throw error;
      invalid();
    }
    const prepared = Object.freeze(workers.map(frozenWorker)
      .sort((left, right) => left.process.slot - right.process.slot));
    let committed = false;
    let aborted = false;
    const commit = (): void => {
      if (committed || aborted) return;
      committed = true;
      this.admitted = prepared;
      this.nextIndex = 0;
    };
    const abort = (): void => { aborted = true; };
    const handle = Object.freeze({
      commit: async () => { commit(); },
      abort: async () => { abort(); },
      releaseRetiredAfterExitProof: async () => undefined,
    });
    const promise = Promise.resolve(handle) as Promise<PreparedWorkerAdmission> & PreparedWorkerAdmission;
    promise.commit = handle.commit;
    promise.abort = handle.abort;
    promise.releaseRetiredAfterExitProof = handle.releaseRetiredAfterExitProof;
    return promise;
  }

  adoptCommitted(workers: readonly ServingConfigWorker[], remote: AdmissionSet): void {
    if (workers.length !== remote.workers.length) invalid();
    for (const worker of workers) validateExactWorker(worker);
    validateProcessSet(workers, remote.master_generation, remote.workers.length);
    const bySlot = new Map(workers.map((worker) => [worker.process.slot, worker]));
    for (const expected of remote.workers) {
      const worker = bySlot.get(expected.worker_slot);
      if (worker === undefined || worker.process.identity.master_generation !== expected.master_generation
        || worker.process.identity.worker_instance_id !== expected.worker_instance_id
        || (worker.boot_nonce !== undefined && worker.boot_nonce !== expected.boot_nonce)
        || worker.revision !== remote.revision || worker.content_hash !== remote.content_hash
        || worker.plugin_catalog_hash !== remote.plugin_catalog_hash || worker.private_port !== expected.private_port) invalid();
    }
    this.admitted = Object.freeze([...workers].sort((left, right) => left.process.slot - right.process.slot).map(frozenWorker));
    this.nextIndex = 0;
  }

  select(): ServingConfigWorker | null {
    const snapshot = this.admitted;
    if (snapshot.length === 0) return null;
    const index = this.nextIndex % snapshot.length;
    this.nextIndex = (index + 1) % snapshot.length;
    return snapshot[index] ?? null;
  }

  snapshot(): readonly ServingConfigWorker[] {
    return this.admitted;
  }

  acquire(): { readonly worker: ServingConfigWorker | null; readonly servingTarget?: TrustedServingTarget; release(): void } {
    // Public traffic and the handoff barrier belong to the ingress registry.
    const worker = this.select();
    return { worker, servingTarget: worker === null ? undefined : servingTargetForWorker(worker), release() {} };
  }

  clear(): void {
    this.admitted = EMPTY_ADMISSION;
    this.nextIndex = 0;
  }
}
