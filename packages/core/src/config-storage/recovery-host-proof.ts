import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statfsSync } from 'node:fs';
import { canonicalJson } from './content-hash';
import { isLowercaseUuid } from './validation';

const RECOVERY_HOST_KEY_PATH = '/run/secrets/bungee-recovery-host-key';

type IngressHostProofBody = Readonly<{
  runtime_epoch: number;
  controller_epoch: number;
  lock_path: string;
  device: string;
  inode: string;
  host_boot_id: string;
}>;

export function isLocalLinuxRecoveryFilesystem(path: string): boolean {
  // ext, XFS, Btrfs, tmpfs and overlayfs support local process fencing.
  return process.platform === 'linux' && [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630].includes(Number(statfsSync(path).type));
}

function readRecoveryHostKey(): Buffer | null {
  if (process.platform !== 'linux') return null;
  let fd: number | undefined;
  const key = Buffer.alloc(32);
  let valid = false;
  try {
    if (realpathSync(RECOVERY_HOST_KEY_PATH) !== RECOVERY_HOST_KEY_PATH) return null;
    fd = openSync(RECOVERY_HOST_KEY_PATH, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    const mode = stat.mode & 0o7777n;
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(key.length) || stat.uid !== BigInt(process.geteuid!())
      || (mode !== 0o400n && mode !== 0o600n) || !isLocalLinuxRecoveryFilesystem(`/proc/self/fd/${fd}`)
      || readSync(fd, key, 0, key.length, 0) !== key.length) return null;
    const current = lstatSync(RECOVERY_HOST_KEY_PATH, { bigint: true });
    valid = current.dev === stat.dev && current.ino === stat.ino && current.ctimeNs === stat.ctimeNs;
    return valid ? key : null;
  } catch { return null; }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (!valid) key.fill(0);
  }
}

function ingressHostProofMac(key: Buffer, { runtime_epoch, controller_epoch, lock_path, device, inode, host_boot_id }: IngressHostProofBody): Buffer {
  return createHmac('sha256', key).update(canonicalJson({ purpose: 'bungee-publication-host-recovery',
    runtime_epoch, controller_epoch, lock_path, device, inode, host_boot_id })).digest();
}

export function signIngressHostProof(binding: IngressHostProofBody): Buffer | null {
  const key = readRecoveryHostKey();
  if (key === null) return null;
  try { return ingressHostProofMac(key, binding); }
  finally { key.fill(0); }
}

type HostRecoveryProofFailure = 'host_recovery_proof_missing' | 'host_recovery_proof_invalid' | 'host_recovery_key_unavailable';
type SignedIngressHostBinding = IngressHostProofBody & { host_recovery_mac: string | null };

export function verifyIngressHostProof(binding: SignedIngressHostBinding, related?: SignedIngressHostBinding): HostRecoveryProofFailure | null {
  const bindings = related === undefined ? [binding] : [binding, related];
  for (const item of bindings) {
    if (item.host_recovery_mac === null) return 'host_recovery_proof_missing';
    if (!item.host_boot_id.startsWith('linux:') || !isLowercaseUuid(item.host_boot_id.slice(6))
      || !/^[0-9a-f]{64}$/.test(item.host_recovery_mac)) return 'host_recovery_proof_invalid';
  }
  const key = readRecoveryHostKey();
  if (key === null) return 'host_recovery_key_unavailable';
  try {
    return bindings.every(item => timingSafeEqual(ingressHostProofMac(key, item), Buffer.from(item.host_recovery_mac!, 'hex')))
      ? null : 'host_recovery_proof_invalid';
  } finally { key.fill(0); }
}

/** A foreign boot is eligible for inspection only after the original binding authenticates locally. */
export class VerifiedPublicationHostReboot {
  readonly #priorBootId: string;
  readonly #currentBootId: string;

  private constructor(priorBootId: string, currentBootId: string) {
    this.#priorBootId = priorBootId;
    this.#currentBootId = currentBootId;
  }

  static verify(binding: SignedIngressHostBinding, currentBootId: string):
    | { proof: VerifiedPublicationHostReboot }
    | { reason: HostRecoveryProofFailure } {
    if (binding.host_recovery_mac === null) return { reason: 'host_recovery_proof_missing' };
    const originalBootId = binding.host_boot_id;
    if (originalBootId === currentBootId || !currentBootId.startsWith('linux:') || !isLowercaseUuid(currentBootId.slice(6))) {
      return { reason: 'host_recovery_proof_invalid' };
    }
    const reason = verifyIngressHostProof(binding);
    return reason === null ? { proof: new VerifiedPublicationHostReboot(originalBootId, currentBootId) } : { reason };
  }

  covers(originalBootId: string, currentBootId: string): boolean {
    return this.#priorBootId === originalBootId && this.#currentBootId === currentBootId;
  }
}
