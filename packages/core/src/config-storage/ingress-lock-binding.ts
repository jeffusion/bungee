import type { Database } from 'bun:sqlite';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readSupervisionState } from '../supervision/state-repository';
import { processLifetimeHostBootId } from '../supervision/process-lifetime-guard';
import { readPublicationOwner } from './active-publication';
import { isLocalLinuxRecoveryFilesystem, signIngressHostProof, verifyIngressHostProof } from './recovery-host-proof';
import { ConfigRepositoryError } from './repository-types';
import { CURRENT_RUNTIME_EPOCH, readRuntimeEpoch } from './runtime-cutover';
import { sqliteGet } from './sqlite-query';

export type IngressLockFileIdentity = Readonly<{ device: string; inode: string }>;
type IngressLockBinding = IngressLockFileIdentity & Readonly<{ lock_path: string }>;
type PublicationIngressLockBinding = IngressLockBinding & Readonly<{
  runtime_epoch: number;
  controller_epoch: number;
  host_boot_id: string | null;
  host_recovery_mac: string | null;
}>;

function inspectIngressLock(path: string): IngressLockBinding | null {
  if (typeof path !== 'string' || !path.length || path.includes('\0')) return null;
  const lockPath = resolve(path);
  try {
    const stat = lstatSync(lockPath, { bigint: true });
    return stat.isFile() && stat.nlink === 1n && stat.ino > 0n
      ? { lock_path: lockPath, device: stat.dev.toString(), inode: stat.ino.toString() } : null;
  } catch { return null; }
}

function sameBinding(saved: IngressLockBinding, observed: IngressLockBinding | null): boolean {
  return observed !== null && saved.lock_path === observed.lock_path && saved.device === observed.device && saved.inode === observed.inode;
}

export function bindIngressLock(db: Database, path: string, expected?: IngressLockFileIdentity): void {
  const observed = inspectIngressLock(path);
  if (observed === null || (expected !== undefined && (expected === null || observed.device !== expected.device || observed.inode !== expected.inode))) {
    throw new ConfigRepositoryError('invalid_operation', 'ingress lock identity could not be established');
  }
  const controller = readSupervisionState(db);
  if (controller.current_controller_id === null || controller.controller_epoch === 0) {
    throw new ConfigRepositoryError('invalid_operation', 'ingress lock binding requires a claimed controller');
  }
  const saved = sqliteGet<IngressLockBinding, [number]>(db, `SELECT lock_path,device,inode FROM runtime_ingress_locks
    WHERE runtime_epoch=${CURRENT_RUNTIME_EPOCH} AND controller_epoch=?`, controller.controller_epoch);
  if (saved !== null && sameBinding(saved, observed)) return;
  if (expected === undefined && readPublicationOwner(db) !== null) {
    throw new ConfigRepositoryError('invalid_operation', 'ingress lock binding cannot change during publication');
  }
  let bootId: string | null = null;
  if (process.platform === 'linux') {
    try { bootId = processLifetimeHostBootId(); } catch { /* Host proof is optional at binding time. */ }
  }
  const mac = bootId === null || expected === undefined ? null : signIngressHostProof({ ...observed,
    runtime_epoch: readRuntimeEpoch(db), controller_epoch: controller.controller_epoch, host_boot_id: bootId });
  db.run(`INSERT INTO runtime_ingress_locks(runtime_epoch,controller_epoch,lock_path,device,inode,host_boot_id,host_recovery_mac)
    VALUES(${CURRENT_RUNTIME_EPOCH},?,?,?,?,?,?) ON CONFLICT(runtime_epoch,controller_epoch) DO UPDATE
    SET lock_path=excluded.lock_path,device=excluded.device,inode=excluded.inode,
      host_boot_id=excluded.host_boot_id,host_recovery_mac=excluded.host_recovery_mac`,
  [controller.controller_epoch, observed.lock_path, observed.device, observed.inode, bootId, mac?.toString('hex') ?? null]);
}

export function readCheckedIngressLockBinding(db: Database, path: string, mutationId: string, generation: number):
  PublicationIngressLockBinding | 'ingress_lock_unbound' | 'ingress_lock_mismatch' {
  const saved = sqliteGet<PublicationIngressLockBinding, [string, number]>(db, `SELECT runtime_epoch,controller_epoch,lock_path,device,inode,
    host_boot_id,host_recovery_mac FROM runtime_publication_ingress_locks
    WHERE runtime_epoch=${CURRENT_RUNTIME_EPOCH} AND mutation_id=? AND drain_recovery_generation=?`, mutationId, generation);
  if (saved === null) return 'ingress_lock_unbound';
  return sameBinding(saved, inspectIngressLock(path)) ? saved : 'ingress_lock_mismatch';
}

/** Read host continuity for the budget. Publication cutover separately proves that it holds the lock. */
export function authenticatesRestartTicketBoot(db: Database, path: string, ticketBoot: string, currentBoot: string): boolean {
  try {
    if (processLifetimeHostBootId() !== currentBoot || !isLocalLinuxRecoveryFilesystem(path)) return false;
  } catch { return false; }
  const sinceOfflineCutover = `(SELECT max(runtime_epoch) FROM runtime_cutovers WHERE source IN ('initial','stopped_docker'))`;
  const operation = readPublicationOwner(db)?.operation;
  const frozen = operation === undefined ? 'ingress_lock_unbound'
    : readCheckedIngressLockBinding(db, path, operation.mutation_id, operation.drain_recovery_generation);
  if (frozen === 'ingress_lock_mismatch') return false;
  const binding = frozen !== 'ingress_lock_unbound' ? frozen
    : sqliteGet<PublicationIngressLockBinding, []>(db, `SELECT runtime_epoch,controller_epoch,lock_path,device,inode,
      host_boot_id,host_recovery_mac FROM runtime_ingress_locks WHERE runtime_epoch>=${sinceOfflineCutover}
      ORDER BY controller_epoch DESC LIMIT 1`);
  const observed = inspectIngressLock(path);
  if (binding === null || binding.host_boot_id === null || !sameBinding(binding, observed)) return false;
  const bindingProof = { ...binding, host_boot_id: binding.host_boot_id };
  // The publication freezes its own lock proof while a later controller can issue a ticket on the same lock.
  const source = binding.host_boot_id === ticketBoot ? binding
    : sqliteGet<PublicationIngressLockBinding, [string]>(db, `SELECT runtime_epoch,controller_epoch,lock_path,device,inode,
      host_boot_id,host_recovery_mac FROM runtime_ingress_locks WHERE runtime_epoch>=${sinceOfflineCutover}
      AND host_boot_id=? ORDER BY controller_epoch DESC LIMIT 1`, ticketBoot);
  if (source === null || !sameBinding(source, observed)) return false;
  const sourceProof = { ...source, host_boot_id: ticketBoot };
  return verifyIngressHostProof(sourceProof, source === binding ? undefined : bindingProof) === null
    && sameBinding(source, inspectIngressLock(path));
}

/** Confirm this master owns the original SQLite exclusive lock without opening its inode. */
export function holdsIngressLockForHostRecovery(binding: IngressLockBinding): boolean {
  try {
    const { lock_path: path, device, inode } = binding;
    if (!isLocalLinuxRecoveryFilesystem(path)) return false;
    const dev = BigInt(device);
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
    const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
    const exclusive = /^(?:\d+): POSIX\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s+1073741824\s+1073742335\s*$/gm;
    for (const match of readFileSync('/proc/locks', 'utf8').matchAll(exclusive)) {
      if (match[1] === String(process.pid) && match[4] === inode
        && BigInt(`0x${match[2]}`) === major && BigInt(`0x${match[3]}`) === minor) {
        return sameBinding(binding, inspectIngressLock(path));
      }
    }
  } catch { /* Any uncertain lock state blocks recovery. */ }
  return false;
}
