import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { DaemonMetadataState, DaemonMetadataV1 } from './daemon-control.js';
import { decodeDaemonMetadataV1, encodeDaemonMetadataV1 } from './daemon-control.js';

const MAX_BYTES = 4 * 1024;
const METADATA_FILENAME = 'daemon.json';
export type DaemonFileErrorCode = 'race' | 'path' | 'symlink' | 'containment' | 'directory' | 'owner' | 'permissions'
  | 'file' | 'limit' | 'invalid' | 'state' | 'secret' | 'transition';

export class DaemonFileError extends Error {
  readonly name = 'DaemonFileError';
  constructor(readonly code: DaemonFileErrorCode, message: string = code, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

/** Test-only evidence points for the create-launching primitive. */
export type DaemonFileTestStage =
  | 'runtime_components' | 'runtime_lstat' | 'runtime_mkdir' | 'runtime_created_lstat'
  | 'runtime_realpath'
  | 'target_components' | 'target_lstat' | 'target_realpath' | 'create_open'
  | 'descriptor_stat' | 'verify_lstat' | 'file_write' | 'file_sync' | 'file_close';

export type DaemonFileOptions = {
  /** The trusted, canonical runtime root. The only accepted target is root/daemon.json. */
  readonly runtimeDirectory: string;
  /** Test-only platform injection; production leaves this unset. */
  readonly platform?: NodeJS.Platform;
  /** Deterministic race injection for the metadata primitive tests. */
  readonly testHooks?: {
    readonly onStage?: (stage: DaemonFileTestStage) => void;
    readonly afterOpen?: (target: string) => void | Promise<void>;
    readonly afterInitialStat?: (target: string) => void | Promise<void>;
    readonly rename?: (from: string, to: string) => Promise<void>;
  };
};

type FileIdentity = { readonly dev: string; readonly ino: string };
type ReadEvidence = {
  readonly target: string;
  readonly root: string;
  readonly bytes: Uint8Array;
  readonly identity: FileIdentity;
  readonly metadata: DaemonMetadataV1;
};

const POSIX_UNSUPPORTED_FSYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

function fail(code: DaemonFileErrorCode, message: string, cause?: unknown): never {
  throw new DaemonFileError(code, message, cause);
}
function currentPlatform(options: DaemonFileOptions): NodeJS.Platform { return options.platform ?? process.platform; }
function testStage(options: DaemonFileOptions | undefined, stage: DaemonFileTestStage): void {
  options?.testHooks?.onStage?.(stage);
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function identity(stat: { readonly dev: bigint | number; readonly ino: bigint | number }): FileIdentity {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function mode(stat: { readonly mode: number }): number { return stat.mode & 0o777; }

async function rejectSymlinkComponents(path: string, options: DaemonFileOptions, stage: 'runtime_components' | 'target_components'): Promise<void> {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split('/').filter(Boolean)) {
    current = resolve(current, part);
    testStage(options, stage);
    try {
      if ((await lstat(current)).isSymbolicLink()) fail('symlink', 'daemon runtime path contains a symlink');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

async function secureRuntimeDirectory(options: DaemonFileOptions, allowCreate: boolean): Promise<string> {
  const platform = currentPlatform(options);
  if (platform !== 'linux' && platform !== 'darwin') fail('permissions', 'daemon runtime files require Linux or macOS');
  const runtimePath = options.runtimeDirectory;
  if (!isAbsolute(runtimePath) || runtimePath.includes('\0')) fail('path', 'runtime directory must be absolute and NUL-free');
  await rejectSymlinkComponents(runtimePath, options, 'runtime_components');
  let before;
  testStage(options, 'runtime_lstat');
  try { before = await lstat(runtimePath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowCreate) throw error;
    testStage(options, 'runtime_mkdir');
    await mkdir(runtimePath, { recursive: true, mode: 0o700 });
    testStage(options, 'runtime_created_lstat');
    before = await lstat(runtimePath);
  }
  if (!before.isDirectory() || before.isSymbolicLink()) fail('directory', 'runtime directory is not a real directory');
  testStage(options, 'runtime_realpath');
  const root = await realpath(runtimePath);
  if (typeof process.geteuid === 'function' && before.uid !== process.geteuid()) fail('owner', 'runtime directory owner is invalid');
  if (mode(before) !== 0o700) await chmod(runtimePath, 0o700);
  const after = await lstat(runtimePath);
  if (!after.isDirectory() || after.uid !== before.uid || mode(after) !== 0o700) fail('permissions', 'runtime directory permissions are not 0700');
  return root;
}

async function secureTarget(
  targetPath: string, options: DaemonFileOptions, mustExist: boolean,
): Promise<{ readonly root: string; readonly target: string; readonly initial?: ReturnType<typeof identity> }> {
  if (!isAbsolute(targetPath) || targetPath.includes('\0')) fail('path', 'metadata target must be absolute and NUL-free');
  const requestedTarget = resolve(targetPath);
  const requestedExpected = resolve(options.runtimeDirectory, METADATA_FILENAME);
  if (requestedTarget !== requestedExpected) {
    // Reject an untrusted target before touching the runtime root.
    fail('containment', 'metadata target is not the fixed runtime target');
  }
  const canonicalRoot = await secureRuntimeDirectory(options, !mustExist);
  await rejectSymlinkComponents(targetPath, options, 'target_components');
  const target = resolve(canonicalRoot, METADATA_FILENAME);
  testStage(options, 'target_lstat');
  try {
    const item = await lstat(target);
    if (item.isSymbolicLink()) fail('symlink', 'metadata file must not be a symlink');
    if (!item.isFile() || item.nlink > 1) fail('file', 'metadata file must be a single regular file');
    // nlink === 0 is a transient metadata state (e.g. APFS lstat racing an atomic rename),
    // not a hardlink: classify it as a retryable race so the read retry loop re-verifies.
    if (item.nlink === 0) fail('race', 'metadata file was detached by rename');
    if (typeof process.geteuid === 'function' && item.uid !== process.geteuid()) fail('owner', 'metadata owner is invalid');
    const initial = identity(item);
    testStage(options, 'target_realpath');
    const canonical = await realpath(target);
    const relativeTarget = relative(canonicalRoot, canonical);
    if (relativeTarget !== METADATA_FILENAME) {
      if (currentPlatform(options) === 'linux' && relativeTarget === `${METADATA_FILENAME} (deleted)`) {
        let current;
        try { current = await lstat(target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('race', 'metadata file was detached by rename');
          throw error;
        }
        if (current.isSymbolicLink()) fail('symlink', 'metadata file must not be a symlink');
        if (!current.isFile() || current.nlink > 1) fail('file', 'metadata file must be a single regular file');
        if (current.nlink === 0 || !sameIdentity(identity(current), initial)) fail('race', 'metadata file was detached by rename');
      }
      fail('containment', 'metadata file escaped the fixed runtime target');
    }
    return { root: canonicalRoot, target, initial };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || mustExist) throw error;
    return { root: canonicalRoot, target };
  }
}

function assertDescriptor(item: { isFile(): boolean; readonly nlink: number; readonly size: number; readonly uid: number; readonly mode: number; readonly dev: number | bigint; readonly ino: number | bigint }, expected: FileIdentity | undefined): void {
  if (!item.isFile() || item.nlink > 1) fail('file', 'opened metadata descriptor is not a single regular file');
  if (item.nlink === 0) fail('race', 'opened metadata descriptor was detached by rename');
  if (expected !== undefined && !sameIdentity(identity(item), expected)) fail('race', 'metadata file identity changed');
  if (typeof process.geteuid === 'function' && item.uid !== process.geteuid()) fail('owner', 'metadata owner changed');
}

async function verifyLstat(target: string, expected: FileIdentity, expectedMode: number | undefined, options?: DaemonFileOptions): Promise<ReturnType<typeof identity>> {
  testStage(options, 'verify_lstat');
  const item = await lstat(target);
  if (!item.isFile() || item.isSymbolicLink() || item.nlink > 1) fail('file', 'metadata file is not a single regular file');
  if (item.nlink === 0 || !sameIdentity(identity(item), expected)) fail('race', 'metadata file changed');
  if (typeof process.geteuid === 'function' && item.uid !== process.geteuid()) fail('owner', 'metadata owner changed');
  if (expectedMode !== undefined && mode(item) !== expectedMode) fail('permissions', 'metadata file permissions are not exact');
  return identity(item);
}

async function removeOwnedFile(path: string, expected: FileIdentity): Promise<void> {
  try {
    const item = await lstat(path);
    if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1 || !sameIdentity(identity(item), expected)) return;
    await unlink(path);
  } catch { /* fail closed: never unlink an unproven replacement */ }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

async function readEvidence(path: string, options: DaemonFileOptions): Promise<ReadEvidence> {
  const safe = await secureTarget(path, options, true);
  if (safe.initial === undefined) fail('file', 'metadata file disappeared');
  const handle = await open(safe.target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    await options.testHooks?.afterOpen?.(safe.target);
    testStage(options, 'descriptor_stat');
    const opened = await handle.stat();
    assertDescriptor(opened, safe.initial);
    if (opened.size > MAX_BYTES) fail('limit', 'daemon metadata file exceeds 4 KiB');
    if (mode(opened) !== 0o600) await handle.chmod(0o600);
    testStage(options, 'descriptor_stat');
    const secured = await handle.stat();
    assertDescriptor(secured, safe.initial);
    if (mode(secured) !== 0o600) fail('permissions', 'metadata file permissions are not exact');
    await verifyLstat(safe.target, safe.initial, 0o600, options);
    await options.testHooks?.afterInitialStat?.(safe.target);

    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const chunk = new Uint8Array(MAX_BYTES + 1);
      const result = await handle.read(chunk, 0, chunk.byteLength, null);
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
      if (total > MAX_BYTES) fail('race', 'daemon metadata file grew while reading');
      chunks.push(chunk.slice(0, result.bytesRead));
    }
    testStage(options, 'descriptor_stat');
    const finalStat = await handle.stat();
    assertDescriptor(finalStat, safe.initial);
    if (finalStat.size !== total || finalStat.size !== opened.size) fail('race', 'metadata file size changed while reading');
    await verifyLstat(safe.target, safe.initial, 0o600, options);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const metadata = decodeDaemonMetadataV1(bytes);
    const canonical = new TextEncoder().encode(encodeDaemonMetadataV1(metadata));
    if (!bytesEqual(bytes, canonical)) fail('invalid', 'metadata bytes are not canonical');
    return { target: safe.target, root: safe.root, bytes: canonical, identity: safe.initial, metadata };
  } finally {
    testStage(options, 'file_close');
    await handle.close();
  }
}

async function fsyncDirectory(root: string, options?: DaemonFileOptions): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  testStage(options, 'file_sync');
  try {
    handle = await open(root, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    await handle.sync();
  } catch (error) {
    if (!POSIX_UNSUPPORTED_FSYNC.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally {
    if (handle !== undefined) {
      testStage(options, 'file_close');
      try {
        await handle.close();
      }
      catch (error) { if (!POSIX_UNSUPPORTED_FSYNC.has((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    }
  }
}

async function writeAndVerify(handle: Awaited<ReturnType<typeof open>>, target: string, bytes: Uint8Array, options: DaemonFileOptions, expected?: FileIdentity): Promise<FileIdentity> {
  testStage(options, 'descriptor_stat');
  const before = await handle.stat();
  assertDescriptor(before, expected);
  await handle.chmod(0o600);
  testStage(options, 'descriptor_stat');
  const secured = await handle.stat();
  assertDescriptor(secured, expected);
  if (mode(secured) !== 0o600) fail('permissions', 'temporary metadata file is not 0600');
  await verifyLstat(target, identity(secured), 0o600, options);
  testStage(options, 'file_write');
  await handle.writeFile(bytes);
  testStage(options, 'file_sync');
  await handle.sync();
  testStage(options, 'descriptor_stat');
  const after = await handle.stat();
  assertDescriptor(after, identity(secured));
  if (after.size !== bytes.byteLength || mode(after) !== 0o600) fail('race', 'temporary metadata file changed while writing');
  await verifyLstat(target, identity(after), 0o600, options);
  return identity(after);
}

async function atomicReplace(target: string, root: string, bytes: Uint8Array, options: DaemonFileOptions): Promise<void> {
  const temporary = join(root, `.${METADATA_FILENAME}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`);
  const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  let temporaryIdentity: FileIdentity | undefined;
  try {
    testStage(options, 'descriptor_stat');
    const opened = await handle.stat();
    assertDescriptor(opened, undefined);
    temporaryIdentity = identity(opened);
    const writtenIdentity = await writeAndVerify(handle, temporary, bytes, options);
    if (!sameIdentity(temporaryIdentity, writtenIdentity)) fail('race', 'temporary metadata identity changed');
    testStage(options, 'file_close');
    await handle.close();
    await (options.testHooks?.rename ?? rename)(temporary, target);
    await verifyLstat(target, temporaryIdentity, 0o600, options);
    await fsyncDirectory(root, options);
  } catch (error) {
    try { await handle.close(); } catch { /* best effort */ }
    if (temporaryIdentity !== undefined) await removeOwnedFile(temporary, temporaryIdentity);
    throw error;
  }
}

export async function readDaemonMetadataFile(path: string, options: DaemonFileOptions): Promise<DaemonMetadataV1> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try { return (await readEvidence(path, options)).metadata; }
    catch (error) {
      if (!(error instanceof DaemonFileError) || error.code !== 'race' || attempt === 3) throw error;
    }
  }
  fail('race', 'metadata read retries were exhausted');
}

const LEGAL_TRANSITIONS: Readonly<Record<DaemonMetadataState, readonly DaemonMetadataState[]>> = {
  launching: ['starting'], starting: ['armed'], armed: ['stopping'], stopping: [],
};

export type DaemonMetadataTransition = {
  readonly expectedBootNonce: string;
  readonly expectedState: DaemonMetadataState;
  readonly expectedShutdownSecret: string;
  readonly next: DaemonMetadataV1;
};

function sameImmutable(left: DaemonMetadataV1, right: DaemonMetadataV1): boolean {
  return left.schema === right.schema && left.launcher_pid === right.launcher_pid && left.boot_nonce === right.boot_nonce
    && left.shutdown_secret === right.shutdown_secret && left.executable === right.executable && left.entrypoint === right.entrypoint;
}

function validTransition(current: DaemonMetadataV1, next: DaemonMetadataV1): boolean {
  if (!LEGAL_TRANSITIONS[current.state].includes(next.state) || !sameImmutable(current, next)) return false;
  if (current.state === 'starting' && (next.state !== 'armed' || next.pid !== current.pid)) return false;
  if (current.state === 'armed' && (next.state !== 'stopping' || next.pid !== current.pid
    || next.instance_id !== current.instance_id || next.management_host !== current.management_host
    || next.management_port !== current.management_port)) return false;
  return true;
}

export async function transitionDaemonMetadataFile(path: string, transition: DaemonMetadataTransition, options: DaemonFileOptions): Promise<DaemonMetadataV1> {
  const first = await readEvidence(path, options);
  if (first.metadata.boot_nonce !== transition.expectedBootNonce || first.metadata.state !== transition.expectedState) fail('state', 'metadata owner or state does not match');
  if (first.metadata.shutdown_secret !== transition.expectedShutdownSecret) fail('secret', 'metadata secret does not match');
  if (!validTransition(first.metadata, transition.next)) fail('transition', 'metadata state transition is illegal or mutates ownership');
  const second = await readEvidence(path, options);
  if (!sameIdentity(first.identity, second.identity) || !bytesEqual(first.bytes, second.bytes)) fail('race', 'metadata changed before transition');
  await atomicReplace(first.target, first.root, new TextEncoder().encode(encodeDaemonMetadataV1(transition.next)), options);
  return transition.next;
}

export type DaemonMetadataDeleteExpectation = {
  readonly bootNonce: string;
  readonly state: DaemonMetadataState;
  readonly shutdownSecret: string;
};

export type DaemonMetadataMasterDeleteExpectation = {
  readonly bootNonce: string;
  readonly shutdownSecret: string;
  readonly pid: number;
};

/**
 * Deletes metadata only after the caller has independently proven the owner is dead.
 * This is a guarded delete, not a cross-process CAS primitive.
 */
export async function deleteDaemonMetadataAfterOwnerExit(path: string, expected: DaemonMetadataDeleteExpectation, options: DaemonFileOptions): Promise<boolean> {
  let first: ReadEvidence;
  try { first = await readEvidence(path, options); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (first.metadata.boot_nonce !== expected.bootNonce || first.metadata.state !== expected.state
    || first.metadata.shutdown_secret !== expected.shutdownSecret) return false;
  let second: ReadEvidence;
  try { second = await readEvidence(path, options); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (!sameIdentity(first.identity, second.identity) || !bytesEqual(first.bytes, second.bytes)) fail('race', 'metadata changed before delete');
  await verifyLstat(second.target, second.identity, 0o600, options);
  await unlink(second.target);
  await fsyncDirectory(second.root, options);
  return true;
}

export type DaemonMetadataLauncherDeleteExpectation = {
  readonly bootNonce: string;
  readonly shutdownSecret: string;
};

/** Deletes a launch record owned by the current CLI process. */
export async function deleteDaemonMetadataForLauncher(
  path: string,
  expected: DaemonMetadataLauncherDeleteExpectation,
  options: DaemonFileOptions,
): Promise<boolean> {
  if (process.pid <= 0) fail('owner', 'current process pid is invalid');
  const first = await readEvidence(path, options);
  if (first.metadata.state !== 'launching' || first.metadata.launcher_pid !== process.pid
    || first.metadata.boot_nonce !== expected.bootNonce
    || first.metadata.shutdown_secret !== expected.shutdownSecret) return false;
  const second = await readEvidence(path, options);
  if (!sameIdentity(first.identity, second.identity) || !bytesEqual(first.bytes, second.bytes)) {
    fail('race', 'metadata changed before launcher delete');
  }
  await verifyLstat(second.target, second.identity, 0o600, options);
  await unlink(second.target);
  await fsyncDirectory(second.root, options);
  return true;
}

/** Deletes the current master's stopping record after runtime cleanup succeeds. */
export async function deleteDaemonMetadataForMaster(
  path: string,
  expected: DaemonMetadataMasterDeleteExpectation,
  options: DaemonFileOptions,
): Promise<boolean> {
  if (expected.pid !== process.pid) fail('owner', 'metadata pid is not the current process');
  const first = await readEvidence(path, options);
  if (first.metadata.state !== 'stopping' || first.metadata.boot_nonce !== expected.bootNonce
    || first.metadata.shutdown_secret !== expected.shutdownSecret || first.metadata.pid !== expected.pid) {
    fail('state', 'metadata is not the expected stopping record for this master');
  }
  const second = await readEvidence(path, options);
  if (!sameIdentity(first.identity, second.identity) || !bytesEqual(first.bytes, second.bytes)) {
    fail('race', 'metadata changed before master delete');
  }
  await verifyLstat(second.target, second.identity, 0o600, options);
  await unlink(second.target);
  await fsyncDirectory(second.root, options);
  return true;
}

export async function createLaunchingDaemonMetadataFile(path: string, metadata: DaemonMetadataV1, options: DaemonFileOptions): Promise<void> {
  if (metadata.state !== 'launching') fail('state', 'launch metadata must be launching');
  const safe = await secureTarget(path, options, false);
  const bytes = new TextEncoder().encode(encodeDaemonMetadataV1(metadata));
  testStage(options, 'create_open');
  const handle = await open(safe.target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  let createdIdentity: FileIdentity | undefined;
  try {
    testStage(options, 'descriptor_stat');
    const opened = await handle.stat();
    assertDescriptor(opened, undefined);
    createdIdentity = identity(opened);
    await writeAndVerify(handle, safe.target, bytes, options, createdIdentity);
    testStage(options, 'file_close');
    await handle.close();
    await fsyncDirectory(safe.root, options);
  } catch (error) {
    try { await handle.close(); } catch { /* best effort */ }
    if (createdIdentity !== undefined) await removeOwnedFile(safe.target, createdIdentity);
    throw error;
  }
}
