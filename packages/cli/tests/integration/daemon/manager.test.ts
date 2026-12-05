import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { SpawnOptions } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BinaryManager } from '../../../src/binary/manager';
import { ConfigPaths } from '../../../src/config/paths';
import { __testCreateDaemonFileAclError, createLaunchingDaemonMetadataFile, readDaemonMetadataFile, transitionDaemonMetadataFile } from '@jeffusion/bungee-types/daemon-file';
import {
  DAEMON_AUTHORIZATION_HEADER, DAEMON_BOOT_HEADER, DAEMON_INSTANCE_HEADER, DAEMON_PID_HEADER, DAEMON_UPDATES_PATH,
  type DaemonMetadataV1, type UpdateOperation,
} from '@jeffusion/bungee-types';
import { UpdateStore } from '../../../../core/src/updates/installation';
import { createTestManager, makeCanonicalTempDir, optionsFor } from '../../../../../tests/helpers/daemon-fixture';

import type { DaemonManager } from '../../../src/daemon/manager';

const spawnCalls: Array<{ readonly executable: string; readonly options: SpawnOptions }> = [];
const directories: string[] = [];
const originalTestMarker = process.env.BUNGEE_CLI_TEST_MARKER;

type KillCall = { readonly pid: number; readonly signal: NodeJS.Signals | number };

afterEach(async () => {
  spawnCalls.length = 0;
  if (originalTestMarker === undefined) delete process.env.BUNGEE_CLI_TEST_MARKER;
  else process.env.BUNGEE_CLI_TEST_MARKER = originalTestMarker;
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
  mock.restore();
});

async function startManager(
  startupSucceeds = true,
  options: { readonly workers?: string; readonly port?: string } = {},
): Promise<{ readonly output: readonly string[]; readonly logFile: string; readonly dataDirectory: string; readonly logsDirectory: string }> {
  const directory = makeCanonicalTempDir('bungee-daemon-manager');
  directories.push(directory);
  const file = optionsFor(directory);
  const manager = createTestManager((executable, _args, options) => {
    spawnCalls.push({ executable, options });
    if (startupSucceeds) {
      const metadataPath = join(directory, 'daemon.json');
      void readDaemonMetadataFile(metadataPath, file).then(async (launching) => {
        const starting: DaemonMetadataV1 = { ...launching, state: 'starting', pid: 4242,
          instance_id: null, management_host: null, management_port: null };
        await transitionDaemonMetadataFile(metadataPath, {
          expectedBootNonce: launching.boot_nonce, expectedState: 'launching', expectedShutdownSecret: launching.shutdown_secret, next: starting,
        }, file);
        await transitionDaemonMetadataFile(metadataPath, {
          expectedBootNonce: launching.boot_nonce, expectedState: 'starting', expectedShutdownSecret: launching.shutdown_secret,
          next: { ...starting, state: 'armed', instance_id: '11111111-1111-4111-8111-111111111111', management_host: '127.0.0.1', management_port: 8089 },
        }, file);
      });
    }
    return { pid: 4242, unref() {} };
  }, undefined, {
    runtimeDirectory: directory, windowsAcl: file.windowsAcl,
    directLaunch: { executable: process.execPath, entrypoint: null },
    readPluginSecretsKey: async () => Buffer.alloc(32, 17).toString('base64'),
    inheritedEnvironment: { ...process.env, BUNGEE_PLUGIN_SECRETS_KEY: 'external-value-is-ignored' },
    probeProcess: async () => startupSucceeds ? 'exact' : 'dead',
  });
  manager['pidFile'] = join(directory, 'bungee.pid');
  manager['logFile'] = join(directory, 'bungee.log');
  manager['errorLogFile'] = join(directory, 'bungee.error.log');
  spyOn(BinaryManager, 'ensureBinary').mockResolvedValue(process.execPath);
  const output: string[] = [];
  spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
    output.push(values.map(String).join(' '));
  });

  const start = manager.start(options);
  if (startupSucceeds) await start;
  else expect(await start.catch((error: unknown) => error)).toBeInstanceOf(Error);
  expect(await readFile(manager['logFile'], 'utf8')).toBe('');
  expect(await readFile(manager['errorLogFile'], 'utf8')).toBe('');
  return { output, logFile: manager['logFile'], dataDirectory: join(directory, 'data'), logsDirectory: join(directory, 'logs') };
}

async function stopManager(
  kill: (pid: number, signal: NodeJS.Signals | number) => void,
  options: { readonly responseStatus?: number; readonly forceStop?: (metadata: DaemonMetadataV1) => Promise<void>; readonly now?: () => number; readonly sleep?: (milliseconds: number) => Promise<void> } = {},
): Promise<{ readonly manager: DaemonManager; readonly pidFile: string; readonly calls: KillCall[] }> {
  const directory = makeCanonicalTempDir('bungee-daemon-stop');
  directories.push(directory);
  const file = optionsFor(directory);
  const pidFile = join(directory, 'bungee.pid');
  const calls: KillCall[] = [];
  let alive = true;
  const manager = createTestManager(
    () => ({ pid: 4242, unref() {} }),
    { kill: (pid, signal) => { calls.push({ pid, signal }); kill(pid, signal); } },
    { runtimeDirectory: directory, windowsAcl: file.windowsAcl, now: options.now, sleep: options.sleep, probeProcess: async () => alive ? 'exact' : 'dead',
      findProcess: async () => 'none',
      httpRequest: async () => {
        if ((options.responseStatus ?? 202) === 202) alive = false;
        return new Response((options.responseStatus ?? 202) === 202 ? JSON.stringify({
          status: 'accepted', boot_nonce: '11111111-1111-4111-8111-111111111111',
          instance_id: '22222222-2222-4222-8222-222222222222', pid: 4242,
        }) : 'not found', { status: options.responseStatus ?? 202 });
      }, forceStop: options.forceStop },
  );
  manager['pidFile'] = pidFile;
  await writeFile(pidFile, '4242');
  const metadataPath = join(directory, 'daemon.json');
  const launching: DaemonMetadataV1 = {
    schema: 'bungee-daemon-metadata-v1', state: 'launching', launcher_pid: process.pid,
    boot_nonce: '11111111-1111-4111-8111-111111111111', executable: process.execPath,
    shutdown_secret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8', entrypoint: null,
    pid: null, instance_id: null, management_host: null, management_port: null,
  };
  await createLaunchingDaemonMetadataFile(metadataPath, launching, file);
  const starting: DaemonMetadataV1 = { ...launching, state: 'starting', pid: 4242,
    instance_id: null, management_host: null, management_port: null };
  await transitionDaemonMetadataFile(metadataPath, {
    expectedBootNonce: launching.boot_nonce, expectedState: 'launching', expectedShutdownSecret: launching.shutdown_secret, next: starting,
  }, file);
  await transitionDaemonMetadataFile(metadataPath, {
    expectedBootNonce: launching.boot_nonce, expectedState: 'starting', expectedShutdownSecret: launching.shutdown_secret,
    next: { ...starting, state: 'armed', instance_id: '22222222-2222-4222-8222-222222222222', management_host: '127.0.0.1', management_port: 8089 },
  }, file);
  return { manager, pidFile, calls };
}

describe('DaemonManager start', () => {
  test('does not expose ACL process output when metadata inspection fails', async () => {
    const directory = makeCanonicalTempDir('bungee-daemon-acl-diagnostic');
    directories.push(directory);
    const aclError = __testCreateDaemonFileAclError({
      operation: 'read', outcome: 'exit', last_phase: null, exit_code: 17,
      spawn_event: true, exit_event: true, close_event: true,
    });
    const manager = createTestManager(undefined, undefined, {
      runtimeDirectory: directory, filePlatform: 'win32',
      windowsAcl: { read: async () => { throw aclError; }, set: async () => {} },
      directLaunch: { executable: process.execPath, entrypoint: null },
    });
    const previousProfile = process.env.USERPROFILE;
    process.env.USERPROFILE = dirname(directory);
    try {
      const error = await manager.start().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('Cannot safely inspect daemon metadata: acl_operation=read outcome=exit last_phase=null kill_returned_true=false spawn_event=true exit_event=true close_event=true target_kind=unknown exit_code=17');
      expect((error as Error).cause).toBeUndefined();
      expect((error as Error).message).not.toContain(directory);
      expect((error as Error).message).not.toContain('path=/tmp');
      expect((error as Error).message).not.toContain('secret=hidden');
    } finally {
      if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile;
    }
  });

  test('reports only fixed ACL validation evidence during metadata inspection', async () => {
    const directory = makeCanonicalTempDir('bungee-daemon-acl-reason');
    directories.push(directory);
    const manager = createTestManager(undefined, undefined, {
      runtimeDirectory: directory, filePlatform: 'win32',
      windowsAcl: { read: async () => ({ currentSid: 'S-1-5-21-1', entries: [] }), set: async () => {} },
      directLaunch: { executable: process.execPath, entrypoint: null },
    });
    const previousProfile = process.env.USERPROFILE;
    process.env.USERPROFILE = dirname(directory);
    try {
      const error = await manager.start().catch((caught: unknown) => caught);
      expect((error as Error).message).toBe('Cannot safely inspect daemon metadata: acl_reason=missing_sid target_kind=directory entries_count=0 unexpected_count=0 inherited_count=0 missing_count=3');
      expect((error as Error).message).not.toContain('S-1-5-21-1');
    } finally {
      if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile;
    }
  });

  test('starts a detached daemon with isolated logs, explicit options and inherited environment', async () => {
    process.env.BUNGEE_CLI_TEST_MARKER = 'inherited';

    const { output, logFile, dataDirectory } = await startManager(true, { workers: '4', port: '9091' });
    const call = spawnCalls[0];
    expect(call).toBeDefined();
    if (call === undefined) throw new Error('expected daemon spawn');

    expect(call.options.cwd).toBe(dataDirectory);
    expect(call.options.detached).toBe(true);
    expect(call.options.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)]);
    expect(call.options.env?.BUNGEE_CLI_TEST_MARKER).toBe('inherited');
    expect(call.options.env?.BUNGEE_PLUGIN_SECRETS_KEY).toBe(Buffer.alloc(32, 17).toString('base64'));
    expect(call.options.env?.WORKER_COUNT).toBe('4');
    expect(call.options.env?.PORT).toBe('9091');
    expect(call.options.env?.DAEMON_MODE).toBe('true');
    expect(output.join('\n')).toContain('PID: 4242');
    expect(output.join('\n')).toContain(dataDirectory);
    expect(output.join('\n')).toContain(logFile);
  });

  test('does not print success output when startup fails', async () => {
    const { output, dataDirectory, logsDirectory } = await startManager(false);
    const call = spawnCalls[0];
    expect(call).toBeDefined();
    if (call === undefined) throw new Error('expected daemon spawn');

    expect(output).toEqual([]);
    expect(call.options.env?.BUNGEE_CONFIG_DB_PATH).toBe(join(dataDirectory, 'bungee.db'));
    expect(call.options.env?.BUNGEE_ACCESS_DB_PATH).toBe(join(logsDirectory, 'access.db'));
  });
});

describe('DaemonManager stop and status', () => {
  test('stops through the authenticated RPC without signaling the root PID', async () => {
    const { manager, pidFile, calls } = await stopManager(() => {});
    await manager.stop();
    expect(calls).toEqual([]);
    expect(await Bun.file(pidFile).exists()).toBe(false);
    expect(await manager.isRunning()).toBe(false);
  });

  test('retries failed graceful RPCs and invokes force only after the deadline', async () => {
    let forcedAt = -1; let clock = 0;
    const { manager, pidFile, calls } = await stopManager(() => {}, {
      responseStatus: 404,
      now: () => clock, sleep: async (milliseconds) => { clock += milliseconds; },
      forceStop: async () => { forcedAt = clock; },
    });
    manager['stopTimeoutMs'] = 300;
    await expect(manager.stop()).rejects.toThrow('Forced daemon stop did not prove process exit');
    expect(forcedAt).toBeGreaterThanOrEqual(300);
    expect(calls).toEqual([]);
    expect(await Bun.file(pidFile).exists()).toBe(true);
  });

  test('restart awaits stop before starting and does not sleep between them', async () => {
    const sleep = mock(async (_milliseconds: number) => {});
    const manager = createTestManager(undefined, undefined, { sleep });
    const timers = spyOn(globalThis, 'setTimeout');
    const bunSleep = spyOn(Bun, 'sleep');
    const order: string[] = [];
    let finishStop!: () => void;
    const stopped = new Promise<void>((resolve) => { finishStop = resolve; });
    spyOn(manager, 'stop').mockImplementation(async () => {
      order.push('stop');
      await stopped;
      order.push('stopped');
    });
    const start = spyOn(manager, 'start').mockImplementation(async () => { order.push('start'); });
    const options = { workers: '4', port: '9091' };

    const restarting = manager.restart(options);
    await Promise.resolve();
    expect(order).toEqual(['stop']);
    finishStop();
    await restarting;

    expect(order).toEqual(['stop', 'stopped', 'start']);
    expect(start).toHaveBeenCalledWith(options);
    expect(sleep).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
    expect(bunSleep).not.toHaveBeenCalled();
  });
});


describe('DaemonManager online upgrade', () => {
  test.each(['succeeded', 'failed', 'cancelled', 'wrong-version', 'inexact-owner'] as const)(
    'handles %s without resubmitting the operation', async outcome => {
      const directory = makeCanonicalTempDir('bungee-daemon-upgrade', { daemonSafe: true });
      directories.push(directory);
      const file = optionsFor(directory);
      const path = join(directory, 'daemon.json');
      const updates = new UpdateStore(directory);
      const requests: string[] = [];
      const polledBootNonces = new Set<string>();
      const fixtureErrors: unknown[] = [];
      let operation: UpdateOperation | null = null;
      let now = 1_000;
      const pid = 4242;
      const source = '6.6.0';
      const target = '6.6.1';
      const release = { version: target, published_at: '2026-10-26T00:00:00Z', url: 'https://example.test/release', asset_ready: true };
      let owner: DaemonMetadataV1;
      let initial: DaemonMetadataV1;
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        try {
          const url = new URL(request.url);
          const action = `${request.method} ${url.pathname}`;
          requests.push(action);
          expect(url.search).toBe('');
          // Compare booleans so failed assertions cannot print the daemon secret.
          expect(request.headers.get(DAEMON_AUTHORIZATION_HEADER) === `Bearer ${owner.shutdown_secret}`).toBe(true);
          expect(request.headers.get(DAEMON_BOOT_HEADER)).toBe(owner.boot_nonce);
          expect(request.headers.get(DAEMON_INSTANCE_HEADER)).toBe(owner.instance_id);
          expect(request.headers.get(DAEMON_PID_HEADER)).toBe(String(pid));
          const status = (running_version: string) => Response.json({ running_version, latest: release, operation });
          if (action === `POST ${DAEMON_UPDATES_PATH}/check`) {
            expect(await request.json()).toEqual({});
            return status(source);
          }
          if (action === `POST ${DAEMON_UPDATES_PATH}`) {
            const body = await request.json();
            expect(operation).toBeNull();
            expect(body).toEqual({ operation_id: expect.stringMatching(/^[0-9a-f-]{36}$/), current_version: source, target_version: target });
            operation = { id: body.operation_id, source_version: source, target_version: target, phase: 'restarting', error: null, started_at: now, updated_at: now };
            if (outcome === 'failed' || outcome === 'cancelled') {
              updates.write({ ...operation, phase: outcome, error: outcome === 'failed' ? 'startup_failed' : 'update_cancelled' });
              return status(source);
            }
            // The daemon accepted the request, but its JSON acknowledgement did not arrive.
            return new Response(null, { status: 202 });
          }
          if (action === `GET ${DAEMON_UPDATES_PATH}` && operation) {
            polledBootNonces.add(request.headers.get(DAEMON_BOOT_HEADER)!);
            if (owner.boot_nonce === initial.boot_nonce) return status(source);
            expect(operation.phase).toBe('succeeded');
            return status(outcome === 'wrong-version' ? source : target);
          }
          throw new Error(`Unexpected fixture request: ${action}`);
        } catch (error) {
          fixtureErrors.push(error);
          return Response.json({ error: 'unexpected_fixture_request' }, { status: 500 });
        }
      } });
      async function arm(): Promise<DaemonMetadataV1> {
        const launching: DaemonMetadataV1 = {
          schema: 'bungee-daemon-metadata-v1', state: 'launching', launcher_pid: process.pid,
          boot_nonce: crypto.randomUUID(), executable: process.execPath,
          shutdown_secret: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'), entrypoint: null,
          pid: null, instance_id: null, management_host: null, management_port: null,
        };
        await createLaunchingDaemonMetadataFile(path, launching, file);
        const starting = await transitionDaemonMetadataFile(path, {
          expectedBootNonce: launching.boot_nonce, expectedState: 'launching', expectedShutdownSecret: launching.shutdown_secret,
          next: { ...launching, state: 'starting', pid },
        }, file);
        return transitionDaemonMetadataFile(path, {
          expectedBootNonce: starting.boot_nonce, expectedState: 'starting', expectedShutdownSecret: starting.shutdown_secret,
          next: { ...starting, state: 'armed', instance_id: crypto.randomUUID(), management_host: '127.0.0.1', management_port: server.port! },
        }, file);
      }
      try {
        owner = initial = await arm();
        const probeProcess = mock(async () => outcome === 'inexact-owner' ? 'unknown' as const : 'exact' as const);
        const manager = createTestManager(undefined, undefined, {
          configDirectory: directory, runtimeDirectory: directory, windowsAcl: file.windowsAcl,
          probeProcess, probeCurrentUser: async () => 'same', now: () => now,
          sleep: async milliseconds => {
            if (owner.boot_nonce === initial.boot_nonce && operation) {
              await rm(path);
              owner = await arm();
              operation = { ...operation, phase: 'succeeded', updated_at: now };
              now += milliseconds;
            } else {
              now += 600_000;
            }
          },
        });
        if (outcome === 'succeeded') await manager.upgrade();
        else await expect(manager.upgrade()).rejects.toThrow({
          failed: 'startup_failed', cancelled: 'update_cancelled',
          'wrong-version': 'Upgrade result is unknown', 'inexact-owner': 'Cannot safely identify the running daemon',
        }[outcome]);
        expect(probeProcess).toHaveBeenCalledTimes(1);
        expect(probeProcess).toHaveBeenCalledWith(pid, { executable: initial.executable, entrypoint: null }, initial.boot_nonce);
        const submission = [`POST ${DAEMON_UPDATES_PATH}/check`, `POST ${DAEMON_UPDATES_PATH}`];
        expect(requests.filter(request => request.startsWith('POST '))).toEqual(outcome === 'inexact-owner' ? [] : submission);
        if (outcome === 'succeeded' || outcome === 'wrong-version') {
          expect(owner.boot_nonce).not.toBe(initial.boot_nonce);
          expect(polledBootNonces).toEqual(new Set([initial.boot_nonce, owner.boot_nonce]));
        } else {
          expect(requests).toEqual(outcome === 'inexact-owner' ? [] : submission);
        }
        expect(fixtureErrors).toEqual([]);
      } finally { await server.stop(true); }
    },
  );
});
