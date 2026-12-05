import {withRecoveryTerminal, identityRecoveryAnswers} from '../../../../tests/helpers/recovery-terminal';
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFile, cp, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as stopped from '../../src/master-runtime/stopped-instance-lock';
import { acquireMasterInstanceLock, type MasterInstanceLock } from '../../src/master-runtime/instance-lock';
import { initializeConfigurationDatabase } from '../../src/master-runtime/initialize-configuration';
import { recoverOfflineAction } from '../../src/master-runtime/offline-recovery';
import { withOfflineStorageSession } from '../../src/master-runtime/offline-storage-session';
import { PluginStateClient } from '../../src/plugin-state/client';
import { AsyncConfigRepository } from '../../src/config-storage/async-config-repository';

const originalPluginsDir = process.env.PLUGINS_DIR;
const originalIncludeSystemPlugins = process.env.BUNGEE_INCLUDE_SYSTEM_PLUGINS;
let tempPluginsDir: string | undefined;
let storageTemplateDir: string | undefined;
beforeAll(async () => {
  tempPluginsDir = await mkdtemp(join(tmpdir(), 'bungee-offline-close-plugins-'));
  const builtPlugin = fileURLToPath(new URL('../../dist/plugins/user-auth', import.meta.url));
  await cp(builtPlugin, join(tempPluginsDir, 'user-auth'), { recursive: true });
  process.env.PLUGINS_DIR = tempPluginsDir;
  process.env.BUNGEE_INCLUDE_SYSTEM_PLUGINS = 'false';
  storageTemplateDir = await mkdtemp(join(tmpdir(), 'bungee-offline-close-storage-'));
  await initializeConfigurationDatabase({ configDbPath: join(storageTemplateDir, 'bungee.db') });
  const statePath = join(storageTemplateDir, 'plugin-state.db');
  const sealedPath = join(storageTemplateDir, 'plugin-state.sealed.db');
  const stateDb = new Database(statePath);
  try { stateDb.query('VACUUM INTO ?').run(sealedPath); }
  finally { stateDb.close(); }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(statePath + suffix, { force: true });
  }
  await rename(sealedPath, statePath);
  expect((await readdir(storageTemplateDir)).filter(file => /-(wal|shm|journal)$/.test(file))).toEqual([]);
});
afterAll(async () => {
  if (originalPluginsDir === undefined) delete process.env.PLUGINS_DIR;
  else process.env.PLUGINS_DIR = originalPluginsDir;
  if (originalIncludeSystemPlugins === undefined) delete process.env.BUNGEE_INCLUDE_SYSTEM_PLUGINS;
  else process.env.BUNGEE_INCLUDE_SYSTEM_PLUGINS = originalIncludeSystemPlugins;
  if (tempPluginsDir) await rm(tempPluginsDir, { recursive: true, force: true });
  if (storageTemplateDir) await rm(storageTemplateDir, { recursive: true, force: true });
});

const nativeHash = Bun.password.hash.bind(Bun.password);
let restoreHash: (() => void) | undefined;
beforeEach(() => {
  const hash = spyOn(Bun.password, 'hash').mockImplementation(plain =>
    nativeHash(plain, { algorithm: 'argon2id', memoryCost: 1024, timeCost: 1 }));
  restoreHash = () => hash.mockRestore();
});
afterEach(() => { restoreHash?.(); restoreHash = undefined; });

async function copyInitializedStorage(path: string): Promise<void> {
  if (!storageTemplateDir) throw new Error('missing offline storage template');
  await copyFile(join(storageTemplateDir, 'bungee.db'), path);
  await copyFile(join(storageTemplateDir, 'plugin-state.db'), join(path, '..', 'plugin-state.db'));
}

async function fixture(operation: (path: string, locks: MasterInstanceLock[]) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-offline-close-'));
  const path = join(directory, 'bungee.db');
  const locks: MasterInstanceLock[] = [];
  const acquire = stopped.acquireStoppedInstanceLock;
  const capture = spyOn(stopped, 'acquireStoppedInstanceLock').mockImplementation(async (...args) => {
    const lock = await acquire(...args); locks.push(lock); return lock;
  });
  try { await operation(path, locks); }
  finally {
    capture.mockRestore();
    for (const lock of locks) await lock.release();
    await rm(directory, { recursive: true, force: true });
  }
}

test('initialization retains all locks after a plugin close failure and still closes config storage', async () => {
  await fixture(async path => {
    const openPlugin = PluginStateClient.open;
    const openConfig = AsyncConfigRepository.open;
    let configClosed = false;
    const plugin = spyOn(PluginStateClient, 'open').mockImplementation(async (...args) => {
      const client = await openPlugin(...args); const close = client.close.bind(client);
      client.close = async () => { await close(); throw new Error('injected plugin close failure'); };
      return client;
    });
    const config = spyOn(AsyncConfigRepository, 'open').mockImplementation(async (...args) => {
      const client = await openConfig(...args); const close = client.close.bind(client);
      client.close = async () => { await close(); configClosed = true; }; return client;
    });
    try {
      const failure = await initializeConfigurationDatabase({ configDbPath: path }).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(configClosed).toBe(true);
      for (const lockPath of [path + '.lock', join(path, '..', 'plugin-state.db.lock'), join(path, '..', 'ingress.instance.lock'), join(process.cwd(), 'logs/access.db.lock')]) {
        await expect(acquireMasterInstanceLock(lockPath)).rejects.toThrow('held');
      }
    } finally { plugin.mockRestore(); config.mockRestore(); }
  });
});

test('offline recovery preserves its original error and the locks when config close is unconfirmed', async () => {
  await fixture(async path => {
    await copyInitializedStorage(path);
    const openConfig = AsyncConfigRepository.open;
    const config = spyOn(AsyncConfigRepository, 'open').mockImplementation(async (...args) => {
      const client = await openConfig(...args); const close = client.close.bind(client);
      client.close = async () => { await close(); throw new Error('injected config close failure'); }; return client;
    });
    try {
      const failure = await withRecoveryTerminal(() => recoverOfflineAction(path, {plugin:'user-auth',action:'reset'}), identityRecoveryAnswers('admin','tiny','Operator recovery')).catch(error => error);
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw failure;
      expect(failure.cause).toHaveProperty('message', 'invalid_password');
      expect(failure.errors.some((error: Error) => error.message === 'injected config close failure')).toBe(true);
      await expect(acquireMasterInstanceLock(path + '.lock')).rejects.toThrow('held');
    } finally { config.mockRestore(); }
  });
});

test('invalid secret material opens no plugin Worker and permits corrected offline calls in the same process', async () => {
  await fixture(async path => {
    const previous = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    try {
      process.env.BUNGEE_PLUGIN_SECRETS_KEY = 'invalid-key';
      await expect(initializeConfigurationDatabase({ configDbPath: path })).rejects.toThrow();
      await expect(withRecoveryTerminal(() => recoverOfflineAction(path, {plugin:'user-auth',action:'reset'}), identityRecoveryAnswers('admin','tiny','Operator recovery'))).rejects.toThrow();
      if (previous === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previous;
      await copyInitializedStorage(path);
      await expect(withRecoveryTerminal(() => recoverOfflineAction(path, {plugin:'user-auth',action:'reset'}), identityRecoveryAnswers('admin','tiny','Operator recovery'))).rejects.toThrow('invalid_password');
      const lock = await acquireMasterInstanceLock(path + '.lock');
      await lock.release();
    } finally {
      if (previous === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previous;
    }
  });
});

test('rejected storage open keeps the locks and independently cleans up every acquired resource', async () => {
  await fixture(async path => {
    const closed: number[] = [];
    const primary = new Error('open failed without closure proof');
    const failure = await withOfflineStorageSession(path, async session => {
      await session.open(async () => ({ close: async () => { closed.push(1); throw new Error('close failed'); } }));
      await session.open(async () => ({ close: async () => { closed.push(2); } }));
      await session.open(async () => { throw primary; });
    }).catch(error => error);
    expect(failure.cause).toBe(primary);
    expect(closed).toEqual([2, 1]);
    expect(failure.errors.at(-1).resourceUnreleased).toBe(true);
    await expect(acquireMasterInstanceLock(path + '.lock')).rejects.toThrow('held');
  });
});


test('identity action waits for every storage close ACK before returning and releasing locks',async()=>{
 await fixture(async path=>{
  await copyInitializedStorage(path);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const openPlugin=PluginStateClient.open,openConfig=AsyncConfigRepository.open;
  let configClosed=false,returned=false;
  const plugin=spyOn(PluginStateClient,'open').mockImplementation(async(...args)=>{
   const client=await openPlugin(...args),close=client.close.bind(client);
   client.close=async()=>{entered.resolve();await release.promise;await close();};return client;
  });
  const config=spyOn(AsyncConfigRepository,'open').mockImplementation(async(...args)=>{
   const client=await openConfig(...args),close=client.close.bind(client);
   client.close=async()=>{await close();configClosed=true;};return client;
  });
  const pending=withRecoveryTerminal(()=>recoverOfflineAction(path,{plugin:'user-auth',action:'reset'}),identityRecoveryAnswers('owner','Owner password 123!','Verified recovery')).then(value=>{returned=true;return value;});
  try{
   await entered.promise;
   expect(returned).toBe(false);expect(configClosed).toBe(false);
   await expect(acquireMasterInstanceLock(path+'.lock')).rejects.toThrow('held');
   release.resolve();
   expect((await pending).result).toMatchObject({username:'owner'});expect(configClosed).toBe(true);
   const lock=await acquireMasterInstanceLock(path+'.lock');await lock.release();
  }finally{release.resolve();try{await pending;}finally{plugin.mockRestore();config.mockRestore();}}
 });
});
