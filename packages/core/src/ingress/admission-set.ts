import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { MAX_WEBSOCKET_MAX_MESSAGE_BYTES, type Sha256Digest } from '@jeffusion/bungee-types';
import { canonicalJson } from '../config-storage/content-hash';
import { snapshotJsonGraph } from '../config-storage/json-preflight';
import { validateDigest } from '../config-storage/repository-validation';
import { isLowercaseUuid } from '../config-storage/validation';

export type AdmissionWorker = {
  /** PID is intentionally absent: it is diagnostic only, not identity/fencing. */
  readonly master_generation: string;
  readonly worker_instance_id: string;
  readonly boot_nonce: string;
  readonly worker_slot: number;
  readonly private_port: number;
};

export type AdmissionSet = {
  readonly websocket_max_connections: number | null;
  readonly websocket_max_message_bytes: number;
  /** PID is deliberately absent: identity/fencing uses generation, instance, boot nonce and slot. */
  readonly master_generation: string;
  readonly admission_sequence: number;
  readonly revision: number;
  readonly content_hash: Sha256Digest;
  readonly plugin_catalog_hash: Sha256Digest;
  readonly request_log_collector_entry?: string;
  readonly workers: readonly AdmissionWorker[];
};

const SET_FIELDS = new Set([
  'master_generation', 'admission_sequence', 'revision', 'content_hash',
  'plugin_catalog_hash', 'workers', 'websocket_max_connections', 'websocket_max_message_bytes',
]);
const WORKER_FIELDS = new Set([
  'master_generation', 'worker_instance_id', 'boot_nonce', 'worker_slot', 'private_port',
]);

export class AdmissionSetError extends Error {
  readonly name = 'AdmissionSetError';
  constructor(readonly code: 'malformed' | 'mixed_generation' | 'duplicate_slot', message: string) {
    super(message);
  }
}

function fail(message: string, code: AdmissionSetError['code'] = 'malformed'): never {
  throw new AdmissionSetError(code, message);
}

function plainObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) fail('admission set must be a plain object');
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, fields: Set<string>, optional?: string): void {
  const keys = Object.keys(value).filter((key) => key !== optional);
  if (keys.length !== fields.size || keys.some((key) => !fields.has(key))) fail('admission set has extra or missing fields');
}

function integer(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum
    || (value as number) >= Number.MAX_SAFE_INTEGER) fail('admission integer is invalid');
  return value as number;
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isLowercaseUuid(value)) fail('admission UUID is invalid');
  return value;
}

function digest(value: unknown): Sha256Digest {
  if (typeof value !== 'string' || !validateDigest(value)) fail('admission digest is invalid');
  return value as Sha256Digest;
}

export function parseAdmissionSet(input: unknown): AdmissionSet {
  let snapshot: unknown;
  try {
    snapshot = snapshotJsonGraph(input);
  } catch {
    fail('admission set is not a strict JSON graph');
  }
  const root = plainObject(snapshot);
  exact(root, SET_FIELDS, 'request_log_collector_entry');
  const collectorEntry = root.request_log_collector_entry;
  if (collectorEntry !== undefined && (typeof collectorEntry !== 'string' || collectorEntry.includes('\0')
    || !isAbsolute(collectorEntry) || normalize(collectorEntry) !== collectorEntry)) fail('request log collector entry is invalid');
  const maxConnections = root.websocket_max_connections;
  if (maxConnections !== null && (!Number.isSafeInteger(maxConnections)
    || (maxConnections as number) < 1 || (maxConnections as number) > 0x7fffffff)) fail('WebSocket connection limit is invalid');
  const maxMessageBytes = root.websocket_max_message_bytes;
  if (!Number.isSafeInteger(maxMessageBytes) || (maxMessageBytes as number) < 1
    || (maxMessageBytes as number) > MAX_WEBSOCKET_MAX_MESSAGE_BYTES) fail('WebSocket message limit is invalid');
  const generation = uuid(root.master_generation);
  const workersValue = root.workers;
  if (!Array.isArray(workersValue) || workersValue.length === 0) fail('workers must be non-empty');
  const workerIds = new Set<string>();
  const bootNonces = new Set<string>();
  const ports = new Set<number>();
  const workers = workersValue.map((value) => {
    const worker = plainObject(value);
    exact(worker, WORKER_FIELDS);
    const workerGeneration = uuid(worker.master_generation);
    if (workerGeneration !== generation) fail('workers have mixed master generations', 'mixed_generation');
    const slot = integer(worker.worker_slot, 0);
    const workerId = uuid(worker.worker_instance_id);
    const bootNonce = uuid(worker.boot_nonce);
    if (workerIds.has(workerId) || bootNonces.has(bootNonce)) fail('worker identity is duplicated', 'duplicate_slot');
    workerIds.add(workerId);
    bootNonces.add(bootNonce);
    const privatePort = integer(worker.private_port, 1);
    if (privatePort > 65_535) fail('private port is invalid');
    if (ports.has(privatePort)) fail('private port is duplicated', 'duplicate_slot');
    ports.add(privatePort);
    return Object.freeze({
      master_generation: workerGeneration,
      worker_instance_id: workerId,
      boot_nonce: bootNonce,
      worker_slot: slot,
      private_port: privatePort,
    });
  });
  workers.sort((left, right) => left.worker_slot - right.worker_slot);
  if (workers.some((worker, index) => worker.worker_slot !== index)) {
    fail('worker slots must be complete and sorted', 'duplicate_slot');
  }
  return Object.freeze({
    websocket_max_connections: maxConnections as number | null,
    websocket_max_message_bytes: maxMessageBytes as number,
    master_generation: generation,
    admission_sequence: integer(root.admission_sequence, 1),
    revision: integer(root.revision, 1),
    content_hash: digest(root.content_hash),
    plugin_catalog_hash: digest(root.plugin_catalog_hash),
    ...(collectorEntry === undefined ? {} : { request_log_collector_entry: collectorEntry }),
    workers: Object.freeze(workers),
  });
}

export function admissionSetIdentity(set: AdmissionSet): string {
  return canonicalJson(set);
}

export function admissionSetRetiredId(set: AdmissionSet): string {
  return `sha256:${createHash('sha256').update(admissionSetIdentity(set)).digest('hex')}`;
}

/** True when both lists address the exact same physical worker batch, slot for slot. */
export function samePhysicalWorkerBatch(left: readonly AdmissionWorker[], right: readonly AdmissionWorker[]): boolean {
  if (left.length === 0 || left.length !== right.length) return false;
  return left.every((worker, index) => {
    const candidate = right[index]!;
    return worker.worker_slot === index && candidate.worker_slot === index
      && worker.master_generation === candidate.master_generation
      && worker.worker_instance_id === candidate.worker_instance_id
      && worker.boot_nonce === candidate.boot_nonce
      && worker.private_port === candidate.private_port;
  });
}

/** An in-place cutover may only change configuration content, never the serving processes or their limits. */
export function inPlaceAdmissionCompatible(current: AdmissionSet, next: AdmissionSet): boolean {
  return current.master_generation === next.master_generation
    && current.plugin_catalog_hash === next.plugin_catalog_hash
    && current.websocket_max_connections === next.websocket_max_connections
    && current.websocket_max_message_bytes === next.websocket_max_message_bytes
    && current.request_log_collector_entry === next.request_log_collector_entry
    && samePhysicalWorkerBatch(current.workers, next.workers);
}
