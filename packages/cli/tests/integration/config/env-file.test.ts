import { afterEach, expect, test } from 'bun:test';
import { chmod, link, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadInstallEnvFile } from '../../../src/config/env-file';
import { DaemonManager } from '../../../src/daemon/manager';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/daemon-fixture';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
function fixture() {
  const root = makeCanonicalTempDir('bungee-cli-env');
  roots.push(root);
  return { root, file: join(root, '.env') };
}

test('reads an optional owner-controlled file and rejects unsafe file shapes', async () => {
  const { root, file } = fixture();
  expect(loadInstallEnvFile(file)).toEqual({});
  const target = join(root, 'settings');
  await writeFile(target, 'PORT=9188\n', { mode: 0o600 });
  await symlink(target, file);
  expect(() => loadInstallEnvFile(file)).toThrow('symbolic link');
  await rm(file);
  await link(target, file);
  expect(() => loadInstallEnvFile(file)).toThrow('one link');
  await rm(file);
  await writeFile(file, 'WORKER_COUNT=3\n', { mode: 0o600 });
  expect(loadInstallEnvFile(file)).toEqual({ WORKER_COUNT: '3' });
  await chmod(file, 0o620);
  expect(() => loadInstallEnvFile(file)).toThrow('owner-controlled');
  await chmod(file, 0o600);
  await writeFile(file, '#'.repeat(65_537));
  expect(() => loadInstallEnvFile(file)).toThrow('exceeds 64 KiB');
});

test('does not read invalid launch settings for stop or status', async () => {
  const { root, file } = fixture();
  await writeFile(file, 'BUNGEE_UPDATE_TOKEN=not-a-secret\n', { mode: 0o600 });
  const manager = new DaemonManager(undefined, undefined, {
    configDirectory: root, dataDirectory: join(root, 'data'), logsDirectory: join(root, 'logs'),
    runtimeDirectory: join(root, 'run'), logFile: join(root, 'stdout'), errorLogFile: join(root, 'stderr'),
  });
  await expect(manager.start()).rejects.toThrow('Unsupported installation .env key');
  await expect(manager.stop()).resolves.toBeUndefined();
  expect(await manager.getStatus()).toMatchObject({ running: false, health: null });
});
