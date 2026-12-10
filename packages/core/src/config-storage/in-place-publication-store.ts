import type { Database } from 'bun:sqlite';
import type { Sha256Digest } from '@jeffusion/bungee-types';
import type { ConfigProcessIdentity } from '../config-publication/types';
import { inPlaceAdmissionCompatible, parseAdmissionSet, type AdmissionSet } from '../ingress/admission-set';
import { ConfigRepositoryError } from './repository-types';
import { canonicalJson } from './content-hash';
import { snapshotJsonGraph } from './json-preflight';
import { validateDigest, validateMutationId } from './repository-validation';
import { isLowercaseUuid } from './validation';
import { sqliteAll, sqliteGet } from './sqlite-query';
import { CURRENT_RUNTIME_EPOCH, isCurrentRuntimeOperation } from './runtime-cutover';

export type InPlacePublicationState = 'cutover_pending' | 'cutover_confirmed' | 'sealed' | 'released' | 'aborted';

/** Per-slot evidence that the serving worker compiled the candidate version before promotion. */
export type InPlacePublicationWorkerProof = Readonly<{
  identity: ConfigProcessIdentity;
  boot_nonce: string;
  pid: number;
  private_port: number;
  kernel_boot_id: string;
  prepared_revision: number;
  prepared_content_hash: Sha256Digest;
  prepared_plugin_catalog_hash: Sha256Digest;
}>;

export type CreateInPlacePublicationInput = Readonly<{
  mutation_id: string;
  previous_revision: number;
  previous_content_hash: Sha256Digest;
  plugin_catalog_hash: Sha256Digest;
  ingress_instance_id: string;
  ingress_boot_nonce: string;
  previous_admission: AdmissionSet;
  candidate_admission: AdmissionSet;
  worker_proofs: readonly InPlacePublicationWorkerProof[];
}>;

export type InPlacePublicationRecord = CreateInPlacePublicationInput & Readonly<{
  state: InPlacePublicationState;
  updated_at: number;
}>;

type Row = {
  readonly mutation_id: string;
  readonly previous_revision: number;
  readonly previous_content_hash: string;
  readonly plugin_catalog_hash: string;
  readonly ingress_instance_id: string;
  readonly ingress_boot_nonce: string;
  readonly previous_admission_json: string;
  readonly candidate_admission_json: string;
  readonly worker_proofs_json: string;
  readonly state: string;
  readonly updated_at: number;
};

const STATES: ReadonlySet<InPlacePublicationState> = new Set([
  'cutover_pending', 'cutover_confirmed', 'sealed', 'released', 'aborted',
]);
const PROOF_FIELDS = new Set([
  'identity', 'boot_nonce', 'pid', 'private_port', 'kernel_boot_id',
  'prepared_revision', 'prepared_content_hash', 'prepared_plugin_catalog_hash',
]);
const IDENTITY_FIELDS = new Set(['master_generation', 'worker_instance_id', 'worker_slot']);
const COLUMNS = `p.mutation_id AS mutation_id,p.previous_revision AS previous_revision,
  p.previous_content_hash AS previous_content_hash,p.plugin_catalog_hash AS plugin_catalog_hash,
  p.ingress_instance_id AS ingress_instance_id,p.ingress_boot_nonce AS ingress_boot_nonce,
  p.previous_admission_json AS previous_admission_json,p.candidate_admission_json AS candidate_admission_json,
  p.worker_proofs_json AS worker_proofs_json,p.state AS state,p.updated_at AS updated_at`;
const BASE = 'FROM configuration_in_place_publications p';

function invalid(message: string): never { throw new ConfigRepositoryError('invalid_operation', message); }
function corrupt(message: string): never { throw new ConfigRepositoryError('schema_corrupt', message); }
function natural(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}
function exactKeys(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.size && keys.every(key => fields.has(key));
}
function digest(value: unknown, fail: (message: string) => never): Sha256Digest {
  if (typeof value !== 'string' || !validateDigest(value)) fail('in-place publication digest is invalid');
  return value as Sha256Digest;
}
function admission(value: unknown, fail: (message: string) => never): AdmissionSet {
  try {
    return parseAdmissionSet(value);
  } catch {
    return fail('in-place publication admission set is invalid');
  }
}
function proofs(value: unknown, fail: (message: string) => never): readonly InPlacePublicationWorkerProof[] {
  let input: unknown;
  try {
    input = snapshotJsonGraph(value);
  } catch {
    return fail('in-place publication worker proofs are not a strict JSON graph');
  }
  if (!Array.isArray(input)) return fail('in-place publication worker proofs must be an array');
  const slots = new Set<number>();
  const instances = new Set<string>();
  const nonces = new Set<string>();
  const parsed = input.map((raw): InPlacePublicationWorkerProof => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return fail('in-place publication worker proof is invalid');
    }
    const item = raw as Record<string, unknown>;
    const rawIdentity = item.identity;
    if (typeof rawIdentity !== 'object' || rawIdentity === null || Array.isArray(rawIdentity)
      || !exactKeys(item, PROOF_FIELDS) || !exactKeys(rawIdentity as Record<string, unknown>, IDENTITY_FIELDS)) {
      return fail('in-place publication worker proof has extra or missing fields');
    }
    const identity = rawIdentity as Record<string, unknown>;
    const masterGeneration = identity.master_generation;
    const workerInstanceId = identity.worker_instance_id;
    const workerSlot = identity.worker_slot;
    const bootNonce = item.boot_nonce;
    const pid = item.pid;
    const privatePort = item.private_port;
    const kernelBootId = item.kernel_boot_id;
    const preparedRevision = item.prepared_revision;
    const preparedContentHash = item.prepared_content_hash;
    const preparedCatalogHash = item.prepared_plugin_catalog_hash;
    if (typeof masterGeneration !== 'string' || !isLowercaseUuid(masterGeneration)
      || typeof workerInstanceId !== 'string' || !isLowercaseUuid(workerInstanceId) || !natural(workerSlot)
      || typeof bootNonce !== 'string' || !isLowercaseUuid(bootNonce) || !natural(pid, 1)
      || !natural(privatePort, 1) || privatePort > 65_535 || !natural(preparedRevision, 1)
      || typeof kernelBootId !== 'string' || kernelBootId.length === 0 || kernelBootId.length > 128
      || typeof preparedContentHash !== 'string' || !validateDigest(preparedContentHash)
      || typeof preparedCatalogHash !== 'string' || !validateDigest(preparedCatalogHash)) {
      return fail('in-place publication worker proof is invalid');
    }
    if (slots.has(workerSlot) || instances.has(workerInstanceId) || nonces.has(bootNonce)) {
      return fail('in-place publication worker proofs contain duplicate identities');
    }
    slots.add(workerSlot);
    instances.add(workerInstanceId);
    nonces.add(bootNonce);
    return Object.freeze({
      identity: Object.freeze({ master_generation: masterGeneration, worker_instance_id: workerInstanceId, worker_slot: workerSlot }),
      boot_nonce: bootNonce,
      pid,
      private_port: privatePort,
      kernel_boot_id: kernelBootId,
      prepared_revision: preparedRevision,
      prepared_content_hash: preparedContentHash,
      prepared_plugin_catalog_hash: preparedCatalogHash,
    });
  });
  return Object.freeze(parsed.sort((left, right) => left.identity.worker_slot - right.identity.worker_slot));
}
function recordFromRow(row: Row): InPlacePublicationRecord {
  if (!validateMutationId(row.mutation_id) || !natural(row.previous_revision, 1)
    || !validateDigest(row.previous_content_hash) || !validateDigest(row.plugin_catalog_hash)
    || !isLowercaseUuid(row.ingress_instance_id) || !isLowercaseUuid(row.ingress_boot_nonce)
    || !natural(row.updated_at) || !STATES.has(row.state as InPlacePublicationState)) {
    return corrupt('in-place publication record is invalid');
  }
  let previousAdmissionInput: unknown;
  let candidateAdmissionInput: unknown;
  let workerProofInput: unknown;
  try {
    previousAdmissionInput = JSON.parse(row.previous_admission_json);
    candidateAdmissionInput = JSON.parse(row.candidate_admission_json);
    workerProofInput = JSON.parse(row.worker_proofs_json);
  } catch {
    return corrupt('in-place publication record is not valid JSON');
  }
  return Object.freeze({
    mutation_id: row.mutation_id,
    previous_revision: row.previous_revision,
    previous_content_hash: row.previous_content_hash as Sha256Digest,
    plugin_catalog_hash: row.plugin_catalog_hash as Sha256Digest,
    ingress_instance_id: row.ingress_instance_id,
    ingress_boot_nonce: row.ingress_boot_nonce,
    previous_admission: admission(previousAdmissionInput, corrupt),
    candidate_admission: admission(candidateAdmissionInput, corrupt),
    worker_proofs: proofs(workerProofInput, corrupt),
    state: row.state as InPlacePublicationState,
    updated_at: row.updated_at,
  });
}

export function readInPlacePublication(db: Database, mutationId: string): InPlacePublicationRecord | null {
  if (typeof mutationId !== 'string' || !validateMutationId(mutationId)) invalid('in-place publication identity is invalid');
  const row = sqliteGet<Row, [string]>(db, `SELECT ${COLUMNS} ${BASE} WHERE p.mutation_id=?`, mutationId);
  return row === null ? null : recordFromRow(row);
}

/** Any durable record that has not been released or aborted still owns the data plane. */
export function readActiveInPlacePublication(db: Database): InPlacePublicationRecord | null {
  const rows = sqliteAll<Row, []>(db, `SELECT ${COLUMNS} ${BASE}
    JOIN configuration_operations o ON o.mutation_id=p.mutation_id
    WHERE p.state NOT IN ('released','aborted') AND o.runtime_epoch=${CURRENT_RUNTIME_EPOCH}`);
  if (rows.length > 1) return corrupt('multiple in-place publications are active for one runtime');
  const row = rows[0];
  return row === undefined ? null : recordFromRow(row);
}

/** Admission may retire the previous processes only after this record is durable in the commit transaction. */
export function createInPlacePublication(
  db: Database, input: CreateInPlacePublicationInput, now: number,
): InPlacePublicationRecord {
  if (typeof input.mutation_id !== 'string' || !validateMutationId(input.mutation_id)
    || !natural(input.previous_revision, 1) || !natural(now)) {
    invalid('in-place publication command is invalid');
  }
  if (typeof input.ingress_instance_id !== 'string' || !isLowercaseUuid(input.ingress_instance_id)
    || typeof input.ingress_boot_nonce !== 'string' || !isLowercaseUuid(input.ingress_boot_nonce)) {
    invalid('in-place publication ingress identity is invalid');
  }
  const previousContentHash = digest(input.previous_content_hash, invalid);
  const pluginCatalogHash = digest(input.plugin_catalog_hash, invalid);
  const previous = admission(input.previous_admission, invalid);
  const candidate = admission(input.candidate_admission, invalid);
  const workerProofs = proofs(input.worker_proofs, invalid);
  if (!inPlaceAdmissionCompatible(previous, candidate)) {
    invalid('in-place publication admission is not compatible with the serving processes');
  }
  if (candidate.admission_sequence <= previous.admission_sequence) {
    invalid('in-place publication admission sequence must advance');
  }
  if (candidate.revision <= previous.revision || previous.revision !== input.previous_revision) {
    invalid('in-place publication revisions do not describe the serving admission');
  }
  if (previous.content_hash !== previousContentHash) {
    invalid('in-place publication previous content hash does not match the serving admission');
  }
  if (previous.plugin_catalog_hash !== pluginCatalogHash || candidate.plugin_catalog_hash !== pluginCatalogHash) {
    invalid('in-place publication catalog identity does not match the serving admission');
  }
  if (workerProofs.length !== candidate.workers.length) {
    invalid('in-place publication worker proofs do not cover every serving worker');
  }
  for (const [index, worker] of candidate.workers.entries()) {
    const proof = workerProofs[index]!;
    if (proof.identity.worker_slot !== worker.worker_slot
      || proof.identity.master_generation !== worker.master_generation
      || proof.identity.worker_instance_id !== worker.worker_instance_id
      || proof.boot_nonce !== worker.boot_nonce || proof.private_port !== worker.private_port) {
      invalid('in-place publication worker proof does not match its serving worker');
    }
    if (proof.prepared_revision !== candidate.revision
      || proof.prepared_content_hash !== candidate.content_hash
      || proof.prepared_plugin_catalog_hash !== candidate.plugin_catalog_hash) {
      invalid('in-place publication worker proof does not carry the candidate version');
    }
  }
  const prior = readInPlacePublication(db, input.mutation_id);
  if (prior !== null) {
    if (prior.previous_revision !== input.previous_revision
      || prior.previous_content_hash !== previousContentHash
      || prior.plugin_catalog_hash !== pluginCatalogHash
      || prior.ingress_instance_id !== input.ingress_instance_id
      || prior.ingress_boot_nonce !== input.ingress_boot_nonce
      || canonicalJson(prior.previous_admission) !== canonicalJson(previous)
      || canonicalJson(prior.candidate_admission) !== canonicalJson(candidate)
      || canonicalJson(prior.worker_proofs) !== canonicalJson(workerProofs)) {
      throw new ConfigRepositoryError('cas_conflict', 'in-place publication identity is already frozen');
    }
    return prior;
  }
  if (!isCurrentRuntimeOperation(db, input.mutation_id)) {
    invalid('in-place publication does not belong to the current runtime');
  }
  const operation = sqliteGet<{ state: string; committed_revision: number }, [string]>(db,
    'SELECT state,committed_revision FROM configuration_operations WHERE mutation_id=?', input.mutation_id);
  if (operation === null || (operation.state !== 'committed' && operation.state !== 'publishing'
    && operation.state !== 'draining') || operation.committed_revision !== candidate.revision) {
    invalid('in-place publication does not match a running publication');
  }
  const active = readActiveInPlacePublication(db);
  if (active !== null && active.mutation_id !== input.mutation_id) {
    invalid('another in-place publication is still active');
  }
  db.run(`INSERT INTO configuration_in_place_publications(mutation_id,previous_revision,previous_content_hash,
    plugin_catalog_hash,ingress_instance_id,ingress_boot_nonce,previous_admission_json,candidate_admission_json,
    worker_proofs_json,state,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'cutover_pending',?)`,
  [input.mutation_id, input.previous_revision, previousContentHash, pluginCatalogHash, input.ingress_instance_id,
    input.ingress_boot_nonce, canonicalJson(previous), canonicalJson(candidate), canonicalJson(workerProofs), now]);
  return readInPlacePublication(db, input.mutation_id)!;
}

function requireRecord(db: Database, mutationId: string, now: number): InPlacePublicationRecord {
  if (!natural(now)) invalid('in-place publication timestamp is invalid');
  const record = readInPlacePublication(db, mutationId);
  if (record === null) invalid('in-place publication is not recorded');
  if (!isCurrentRuntimeOperation(db, mutationId)) {
    invalid('in-place publication does not belong to the current runtime');
  }
  if (now < record.updated_at) invalid('in-place publication timestamp regressed');
  return record;
}

function advance(
  db: Database, mutationId: string, now: number,
  from: InPlacePublicationState, to: InPlacePublicationState, settled: readonly InPlacePublicationState[],
): InPlacePublicationRecord {
  const record = requireRecord(db, mutationId, now);
  if (record.state === to || settled.includes(record.state)) return record;
  if (record.state === 'aborted') {
    throw new ConfigRepositoryError('cas_conflict', 'aborted in-place publication is immutable');
  }
  if (record.state !== from) invalid(`in-place publication cannot move from ${record.state} to ${to}`);
  db.run('UPDATE configuration_in_place_publications SET state=?,updated_at=? WHERE mutation_id=?',
    [to, now, mutationId]);
  return readInPlacePublication(db, mutationId)!;
}

/** The cutover was accepted by the ingress; from here the ledger can never return to pending. */
export function markInPlacePublicationCutoverConfirmed(
  db: Database, mutationId: string, now: number,
): InPlacePublicationRecord {
  return advance(db, mutationId, now, 'cutover_pending', 'cutover_confirmed', ['sealed', 'released']);
}

/** No request can still be admitted on the previous admission sequence. */
export function markInPlacePublicationSealed(
  db: Database, mutationId: string, now: number,
): InPlacePublicationRecord {
  return advance(db, mutationId, now, 'cutover_confirmed', 'sealed', ['released']);
}

/** Every previously admitted request has left, so the ledger stops blocking the next publication. */
export function markInPlacePublicationReleased(
  db: Database, mutationId: string, now: number,
): InPlacePublicationRecord {
  return advance(db, mutationId, now, 'sealed', 'released', []);
}

/** Only a cutover that never reached the ingress may be abandoned. */
export function markInPlacePublicationAborted(
  db: Database, mutationId: string, now: number,
): InPlacePublicationRecord {
  const record = requireRecord(db, mutationId, now);
  if (record.state === 'aborted') return record;
  if (record.state !== 'cutover_pending') {
    throw new ConfigRepositoryError('cas_conflict', 'confirmed in-place publication cannot be aborted');
  }
  db.run("UPDATE configuration_in_place_publications SET state='aborted',updated_at=? WHERE mutation_id=?",
    [now, mutationId]);
  return readInPlacePublication(db, mutationId)!;
}
