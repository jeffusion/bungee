import { afterEach, describe, expect, mock, test } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { chmod, lstat, link, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  DaemonFileError,
  createLaunchingDaemonMetadataFile,
  deleteDaemonMetadataForMaster,
  deleteDaemonMetadataAfterOwnerExit,
  deleteDaemonMetadataForLauncher,
  readDaemonMetadataFile,
  transitionDaemonMetadataFile,
} from '../../src/daemon-file.js';
import type { DaemonMetadataV1 } from '@jeffusion/bungee-types';
import { encodeDaemonMetadataV1 } from '../../src/daemon-control.js';
import type { DaemonFileErrorCode, DaemonFileTestStage } from '../../src/daemon-file.js';
import { makeCanonicalTempDir } from '../../../../tests/helpers/canonical-temp';

const nativeLstat = fsPromises.lstat;
const nativeRealpath = fsPromises.realpath;

const dirs: string[] = [];
const BOOT = 'abcdef12-3456-7890-abcd-ef1234567890';
const SECRET = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(): Promise<{ dir: string; path: string; launching: DaemonMetadataV1 }> {
  const dir = makeCanonicalTempDir('bungee-daemon-file');
  dirs.push(dir);
  const path = join(dir, 'daemon.json');
  const launching = {
    schema: 'bungee-daemon-metadata-v1', launcher_pid: 1, state: 'launching', boot_nonce: BOOT,
    shutdown_secret: SECRET, executable: process.execPath, entrypoint: null,
    pid: null, instance_id: null, management_host: null, management_port: null,
  } as const satisfies DaemonMetadataV1;
  return { dir, path, launching };
}

const options = (runtimeDirectory: string) => ({ runtimeDirectory });

const ALLOWLISTED_DAEMON_FILE_CODES = new Set<DaemonFileErrorCode>([
  'race', 'path', 'symlink', 'containment', 'directory', 'owner', 'permissions',
  'file', 'limit', 'invalid', 'state', 'secret', 'transition',
]);

const CREATE_LAUNCHING_OPERATIONS = new Set(['create_launching'] as const);
type CreateLaunchingOperation = typeof CREATE_LAUNCHING_OPERATIONS extends Set<infer T> ? T : never;

const ALLOWLISTED_NODE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EACCES', 'EBADF', 'EBUSY', 'EDQUOT', 'EEXIST', 'EINTR', 'EINVAL', 'EIO', 'EISDIR',
  'ELOOP', 'EMFILE', 'ENAMETOOLONG', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTEMPTY',
  'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EROFS', 'EXDEV', 'ENOSYS',
] as const);

const ALLOWLISTED_DAEMON_FILE_STAGES: ReadonlySet<DaemonFileTestStage> = new Set([
  'runtime_components', 'runtime_lstat', 'runtime_mkdir', 'runtime_created_lstat', 'runtime_realpath',
  'target_components', 'target_lstat', 'target_realpath', 'create_open', 'descriptor_stat', 'verify_lstat',
  'file_write', 'file_sync', 'file_close',
]);

function sanitizedNodeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'unknown';
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && ALLOWLISTED_NODE_ERROR_CODES.has(code) ? code : 'unknown';
}

function daemonFileDiagnostic(error: unknown): string {
  const code = error instanceof DaemonFileError && ALLOWLISTED_DAEMON_FILE_CODES.has(error.code)
    ? error.code : 'unknown';
  return `daemon_file_error_code=${code}`;
}

function sanitizedDaemonFileStage(stage: unknown): DaemonFileTestStage | 'unknown' {
  return typeof stage === 'string' && ALLOWLISTED_DAEMON_FILE_STAGES.has(stage as DaemonFileTestStage)
    ? stage as DaemonFileTestStage : 'unknown';
}

function createLaunchingDiagnostic(error: unknown, operation: CreateLaunchingOperation = 'create_launching', stage?: unknown): string {
  if (error instanceof DaemonFileError) return daemonFileDiagnostic(error);
  const safeOperation = CREATE_LAUNCHING_OPERATIONS.has(operation) ? operation : 'create_launching';
  return `daemon_file_error_code=unknown operation=${safeOperation} stage=${sanitizedDaemonFileStage(stage)} node_error_code=${sanitizedNodeErrorCode(error)}`;
}

async function daemonFileFailure(operation: () => Promise<unknown>, expectedCode: DaemonFileErrorCode): Promise<void> {
  try {
    await operation();
    throw new Error('daemon_file_error_code=unknown');
  } catch (error) {
    const diagnostic = daemonFileDiagnostic(error);
    const expected = `daemon_file_error_code=${expectedCode}`;
    if (diagnostic !== expected) throw new Error(diagnostic);
  }
}

describe('daemon metadata file primitive', () => {
  test('keeps create-launching EPERM evidence at a fixed allowlisted stage', async () => {
    const stages: readonly DaemonFileTestStage[] = [
      'runtime_components', 'runtime_lstat', 'runtime_mkdir', 'runtime_created_lstat', 'runtime_realpath',
      'target_components', 'target_lstat', 'target_realpath', 'create_open', 'descriptor_stat', 'verify_lstat',
      'file_write', 'file_sync', 'file_close',
    ];
    for (const expectedStage of stages) {
      const { dir, path, launching } = await fixture();
      if (expectedStage === 'runtime_mkdir' || expectedStage === 'runtime_created_lstat') await rm(dir, { recursive: true });
      if (expectedStage === 'target_realpath') await writeFile(path, '{}');
      const evidence: { stage?: DaemonFileTestStage } = {};
      let failed = false;
      const nodeError = Object.assign(new Error(`path=${path} message=hidden`), { code: 'EPERM' });
      const daemonOptions = {
        runtimeDirectory: dir,
        testHooks: { onStage: (stage: DaemonFileTestStage) => {
          if (failed) return;
          evidence.stage = stage;
          if (stage === expectedStage) { failed = true; throw nodeError; }
        } },
      };
      let error: unknown;
      try { await createLaunchingDaemonMetadataFile(path, launching, daemonOptions); }
      catch (caught) { error = caught; }
      expect(error).toBe(nodeError);
      const diagnostic = createLaunchingDiagnostic(error, 'create_launching', evidence.stage);
      expect(diagnostic).toBe(`daemon_file_error_code=unknown operation=create_launching stage=${expectedStage} node_error_code=EPERM`);
      expect(diagnostic).not.toContain(path);
      expect(diagnostic).not.toContain('path=');
      expect(diagnostic).not.toContain('message=');
    }
    expect(createLaunchingDiagnostic(Object.assign(new Error('hidden'), { code: 'EPERM' }), 'create_launching', 'runtime_unknown')).toContain('stage=unknown');
  });

  test('creates, reads, tightens permissions, and transitions atomically', async () => {
    const { dir, path, launching } = await fixture();
    const daemonOptions = options(dir);
    await createLaunchingDaemonMetadataFile(path, launching, daemonOptions);
    await chmod(path, 0o644);
    expect((await lstat(path)).mode & 0o777).toBe(0o644);
    const starting: DaemonMetadataV1 = { ...launching, state: 'starting', pid: process.pid,
      instance_id: null, management_host: null, management_port: null };
    await transitionDaemonMetadataFile(path, {
      expectedBootNonce: BOOT, expectedState: 'launching', expectedShutdownSecret: SECRET, next: starting,
    }, daemonOptions);
    expect(await readDaemonMetadataFile(path, daemonOptions)).toEqual(starting);
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
  });

  test('rejects symlinks and oversized content without truncating the target', async () => {
    const { dir, path, launching } = await fixture();
    const target = join(dir, 'target');
    await writeFile(target, 'keep');
    await symlink(target, path);
    await expect(readDaemonMetadataFile(path, options(dir))).rejects.toThrow();
    await rm(path);
    await writeFile(path, 'x'.repeat(4097));
    await expect(readDaemonMetadataFile(path, options(dir))).rejects.toThrow();
    expect((await readFile(path, 'utf8')).length).toBe(4097);
    await expect(transitionDaemonMetadataFile(path, {
      expectedBootNonce: BOOT, expectedState: 'launching', expectedShutdownSecret: SECRET, next: launching,
    }, options(dir))).rejects.toThrow();
  });

  test('does not replace an existing launching record', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    await expect(createLaunchingDaemonMetadataFile(path, launching, options(dir))).rejects.toThrow();
  });

  test('rejects an unsupported platform before creating metadata', async () => {
    const { dir, path, launching } = await fixture();
    await rm(dir, { recursive: true });
    await expect(createLaunchingDaemonMetadataFile(path, launching, { runtimeDirectory: dir, platform: 'win32' }))
      .rejects.toThrow('daemon runtime files require Linux or macOS');
    await expect(lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('preserves the current record when POSIX rename is denied', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    const denied = Object.assign(new Error('rename denied'), { code: 'EPERM' });
    const starting: DaemonMetadataV1 = { ...launching, state: 'starting', pid: process.pid,
      instance_id: null, management_host: null, management_port: null };
    await expect(transitionDaemonMetadataFile(path, {
      expectedBootNonce: BOOT, expectedState: 'launching', expectedShutdownSecret: SECRET, next: starting,
    }, { ...options(dir), testHooks: { rename: async () => { throw denied; } } })).rejects.toBe(denied);
    expect(await readDaemonMetadataFile(path, options(dir))).toEqual(launching);
    expect(await readdir(dir)).toEqual(['daemon.json']);
  });

  test('rejects hardlinks and targets outside the trusted root', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    await link(path, join(dir, 'hardlink'));
    await expect(readDaemonMetadataFile(path, options(dir))).rejects.toThrow();
    await expect(readDaemonMetadataFile(join(dir, '..', 'outside', 'daemon.json'), options(dir))).rejects.toThrow();
  });

  test('retries detached inode and size races, but bounds observer retries at four', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    const original = await readFile(path);
    let detachedReads = 0;
    await expect(readDaemonMetadataFile(path, {
      ...options(dir), testHooks: { afterOpen: async (target) => {
        detachedReads += 1;
        if (detachedReads > 1) return;
        await rm(target);
        await writeFile(target, original);
      } },
    })).resolves.toEqual(launching);
    expect(detachedReads).toBe(2);

    let exhaustedReads = 0;
    await expect(readDaemonMetadataFile(path, {
      ...options(dir), testHooks: { afterOpen: async (target) => {
        exhaustedReads += 1;
        await rm(target);
        await writeFile(target, original);
      } },
    })).rejects.toMatchObject({ code: 'race' });
    expect(exhaustedReads).toBe(4);

    await expect(readDaemonMetadataFile(path, {
      ...options(dir), testHooks: { afterInitialStat: async (target) => { await writeFile(target, `${await readFile(target, 'utf8')} `); } },
    })).rejects.toMatchObject({ code: 'race' });
  });

  test('retries a transient zero-nlink target lstat race and permanently rejects nlink>1', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    const canonicalTarget = await nativeRealpath(path);
    const withNlink = (stats: Awaited<ReturnType<typeof nativeLstat>>, nlink: number): typeof stats =>
      Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { nlink });
    let injectedNlink = 0;
    let armed = false;
    let injections = 0;
    mock.module('node:fs/promises', () => ({
      ...fsPromises,
      lstat: async (...args: Parameters<typeof fsPromises.lstat>) => {
        const stats = await nativeLstat(...args);
        if (armed && resolve(String(args[0])) === canonicalTarget && stats.isFile()) {
          armed = false;
          injections += 1;
          return withNlink(stats, injectedNlink);
        }
        return stats;
      },
    }));
    try {
      // First target lstat reports nlink=0 (metadata race), then recovers: the read retry loop must succeed.
      const raceStages: DaemonFileTestStage[] = [];
      injectedNlink = 0;
      await expect(readDaemonMetadataFile(path, {
        ...options(dir), testHooks: { onStage: (stage: DaemonFileTestStage) => {
          raceStages.push(stage);
          if (stage === 'target_lstat' && injections === 0) armed = true;
        } },
      })).resolves.toEqual(launching);
      expect(injections).toBe(1);
      expect(raceStages.filter((stage) => stage === 'target_lstat')).toHaveLength(2);

      // nlink>1 stays a permanent 'file' rejection: exactly one attempt, no retry, no success.
      injectedNlink = 2;
      await daemonFileFailure(() => readDaemonMetadataFile(path, {
        ...options(dir), testHooks: { onStage: (stage: DaemonFileTestStage) => {
          if (stage === 'target_lstat' && injections === 1) armed = true;
        } },
      }), 'file');
      expect(injections).toBe(2);
    } finally {
      mock.restore();
    }
  });

  test('retries a Linux deleted-realpath rename race and rejects containment escapes', async () => {
    const { dir, path, launching } = await fixture();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    const canonicalTarget = await nativeRealpath(path);
    let mockedRealpath: typeof fsPromises.realpath = nativeRealpath;
    let armed = false;
    let injections = 0;
    mock.module('node:fs/promises', () => ({
      ...fsPromises,
      realpath: async (...args: Parameters<typeof fsPromises.realpath>) => {
        if (!armed) return nativeRealpath(...args);
        armed = false;
        injections += 1;
        return mockedRealpath(String(args[0])) as ReturnType<typeof fsPromises.realpath>;
      },
    }));
    try {
      let targetRealpaths = 0;
      const replaceAndReportDeleted = async (target: string) => {
        const replacement = `${target}.replacement`;
        await writeFile(replacement, await readFile(target), { mode: 0o600 });
        await fsPromises.rename(replacement, target);
        return `${canonicalTarget} (deleted)`;
      };
      mockedRealpath = replaceAndReportDeleted;
      const firstRead = readDaemonMetadataFile(path, {
        ...options(dir), platform: 'linux', testHooks: { onStage: (stage) => {
          if (stage === 'target_realpath') { targetRealpaths += 1; if (injections === 0) armed = true; }
        } },
      });
      await expect(firstRead).resolves.toEqual(launching);
      expect(injections).toBe(1);
      expect(targetRealpaths).toBe(2);

      const rejectsContainment = async (platform: NodeJS.Platform, realpath: (target: string) => Promise<string>) => {
        mockedRealpath = realpath;
        const before = injections;
        armed = false;
        await expect(readDaemonMetadataFile(path, {
          ...options(dir), platform, testHooks: { onStage: (stage) => { if (stage === 'target_realpath') armed = true; } },
        })).rejects.toMatchObject({ code: 'containment' });
        expect(injections - before).toBe(1);
      };
      await rejectsContainment('linux', async (target) => `${target} (deleted)`);
      await rejectsContainment('darwin', replaceAndReportDeleted);
      await rejectsContainment('linux', async () => join(dir, 'escaped.json'));
    } finally {
      mock.restore();
    }
  });

  test('conditional owner-death delete treats absent and mismatched records as no-op', async () => {
    const { dir, path, launching } = await fixture();
    const expected = { bootNonce: BOOT, state: 'launching' as const, shutdownSecret: SECRET };
    expect(await deleteDaemonMetadataAfterOwnerExit(path, expected, options(dir))).toBeFalse();
    await createLaunchingDaemonMetadataFile(path, launching, options(dir));
    expect(await deleteDaemonMetadataAfterOwnerExit(path, { ...expected, bootNonce: '00000000-0000-0000-0000-000000000000' }, options(dir))).toBeFalse();
    expect(await deleteDaemonMetadataAfterOwnerExit(path, expected, options(dir))).toBeTrue();
  });

  test('launcher delete requires the current launcher and exact secret', async () => {
    const { dir, path, launching } = await fixture();
    const owned = { ...launching, launcher_pid: process.pid };
    await createLaunchingDaemonMetadataFile(path, owned, options(dir));
    expect(await deleteDaemonMetadataForLauncher(path, {
      bootNonce: BOOT, shutdownSecret: SECRET,
    }, options(dir))).toBeTrue();
    expect(await Bun.file(path).exists()).toBeFalse();
  });

  test('master delete requires the exact stopping record and current pid', async () => {
    const { dir, path, launching } = await fixture();
    const daemonOptions = options(dir);
    const stopping: DaemonMetadataV1 = {
      ...launching, state: 'stopping', pid: process.pid,
      instance_id: '11111111-1111-4111-8111-111111111111',
      management_host: '127.0.0.1', management_port: 8089,
    } satisfies DaemonMetadataV1;
    await writeFile(path, encodeDaemonMetadataV1(stopping), { flag: 'wx', mode: 0o600 });
    await chmod(path, 0o600);
    await daemonFileFailure(() => deleteDaemonMetadataForMaster(path, {
      bootNonce: BOOT, shutdownSecret: SECRET, pid: process.pid + 1,
    }, daemonOptions), 'owner');
    expect(await deleteDaemonMetadataForMaster(path, {
      bootNonce: BOOT, shutdownSecret: SECRET, pid: process.pid,
    }, daemonOptions)).toBeTrue();
    expect(await Bun.file(path).exists()).toBeFalse();
  });
});
