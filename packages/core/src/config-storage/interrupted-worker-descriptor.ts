import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { deriveWorkerSupervisionCredential, deriveWorkerSupervisionSeed, type SupervisionRootKeyMaterial } from '../supervision/protocol';
import { parseWorkerDescriptor, type WorkerDescriptor } from '../supervision/worker-descriptor';
import { canonicalJson } from './content-hash';
import type { PublicationRetirementMember, PublicationServingMember } from './retirement-store';
import type { WorkerLaunchAllocation } from './worker-launch-store';

const MAX_DESCRIPTOR_BYTES = 1_048_576;
type FrozenMember = PublicationRetirementMember | PublicationServingMember;
export type InPlaceDescriptorEvidence = {
  previousVersion: Pick<FrozenMember, 'revision' | 'content_hash' | 'plugin_catalog_hash'>;
  allocation: WorkerLaunchAllocation | null;
};
type DescriptorBlock = 'worker_descriptor_missing' | 'worker_descriptor_invalid' | 'worker_descriptor_conflict' | 'worker_cleanup_failed';

/** A signed descriptor records failure or identity; the lifetime fence proves exit. */
export function checkInterruptedWorkerDescriptor(path: string, member: FrozenMember,
  rootKey: SupervisionRootKeyMaterial, exitDeadlineNs: string | null,
  inPlace?: InPlaceDescriptorEvidence): DescriptorBlock | null {
  let file: number | undefined;
  let descriptor: WorkerDescriptor;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size < 1 || stat.size > MAX_DESCRIPTOR_BYTES) return 'worker_descriptor_invalid';
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const size = readSync(file, bytes);
    if (size !== Number(stat.size)) return 'worker_descriptor_invalid';
    const { master_generation, worker_instance_id, worker_slot } = member.identity;
    const seed = deriveWorkerSupervisionSeed(rootKey, master_generation, worker_instance_id, worker_slot);
    const credential = deriveWorkerSupervisionCredential(seed, member.boot_nonce);
    descriptor = parseWorkerDescriptor(JSON.parse(bytes.subarray(0, size).toString('utf8')), credential);
    const observed = lstatSync(path, { bigint: true });
    if (observed.dev !== stat.dev || observed.ino !== stat.ino) return 'worker_descriptor_conflict';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'worker_descriptor_missing' : 'worker_descriptor_invalid';
  } finally {
    if (file !== undefined) closeSync(file);
  }

  const message = descriptor.evidence.message;
  const held = descriptor.lifetime_guard;
  if (held === undefined || message === undefined || descriptor.phase === 'candidate') return 'worker_descriptor_conflict';
  const { held: _held, ...guard } = held;
  const version = descriptor.revision === inPlace?.previousVersion.revision ? inPlace.previousVersion : member;
  // An in-place promotion keeps the original launch allocation, even when the
  // descriptor records the newly promoted configuration version.
  const publicationMatches = inPlace === undefined
    ? canonicalJson(message.publication) === canonicalJson(member.publication)
    : inPlace.allocation === null ? message.publication === null
    : message.publication?.mutation_id === inPlace.allocation.mutation_id
      && message.publication.attempt_no === inPlace.allocation.attempt_no;
  if (descriptor.pid !== member.pid || descriptor.private_port !== member.private_port ||
      descriptor.master_generation !== member.identity.master_generation || descriptor.worker_instance_id !== member.identity.worker_instance_id ||
      descriptor.worker_slot !== member.identity.worker_slot || descriptor.boot_nonce !== member.boot_nonce ||
      descriptor.revision !== version.revision || descriptor.content_hash !== version.content_hash ||
      descriptor.plugin_catalog_hash !== version.plugin_catalog_hash || canonicalJson(guard) !== canonicalJson(member.guard) ||
      message.pid !== member.pid || message.boot_nonce !== member.boot_nonce || message.master_generation !== member.identity.master_generation ||
      message.worker_instance_id !== member.identity.worker_instance_id || message.worker_slot !== member.identity.worker_slot ||
      !publicationMatches) return 'worker_descriptor_conflict';

  const cleanup = descriptor.cleanup;
  if (message.status === 'config-apply-failed' || message.revision !== version.revision || message.content_hash !== version.content_hash ||
      message.plugin_catalog_hash !== version.plugin_catalog_hash ||
      (message.status === 'config-ready' && (descriptor.phase === 'draining' || message.private_port !== member.private_port)) ||
      ('drain_id' in message && (descriptor.phase === 'serving' || !('drain_id' in member) || message.drain_id !== member.drain_id ||
        ('boot_id' in message && message.boot_id !== member.deadline_boot_id))) ||
      (exitDeadlineNs !== null && (!('exit_deadline_ns' in message) || message.exit_deadline_ns !== exitDeadlineNs))) {
    return 'worker_descriptor_conflict';
  }
  if (cleanup && (descriptor.phase !== 'stopped' || cleanup.revision !== version.revision || cleanup.content_hash !== version.content_hash ||
      cleanup.plugin_catalog_hash !== version.plugin_catalog_hash || canonicalJson(cleanup.publication) !== canonicalJson(message.publication))) {
    return 'worker_descriptor_conflict';
  }
  if (cleanup?.cleanup_state === 'failed' || ('cleanup_state' in message && message.cleanup_state === 'failed')) {
    return 'worker_cleanup_failed';
  }
  // The parser requires HTTP stop evidence. A terminal refresh may report zero remaining time after successful cleanup.
  if (message.status === 'worker-drain-failed' && (descriptor.phase !== 'stopped' || message.cleanup_state !== 'success')) {
    return 'worker_descriptor_conflict';
  }
  return null;
}
