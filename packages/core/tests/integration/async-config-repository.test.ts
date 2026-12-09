import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AsyncConfigRepository, ConfigRepository, ConfigRepositoryError,
  ConfigurationStorageResultUnknownError, hashConfigurationContent } from '../../src/config-storage';
import type { ConfigurationStorageWorker } from '../../src/config-storage/async-config-repository';
import { CONFIG_MIGRATIONS } from '../../src/config-storage/migrations';
import { readRepositorySnapshot } from '../../src/config-storage/repository-snapshot';
import { PluginDependencyGraph } from '../../src/plugin-dependencies';
import { acquireMasterInstanceLock, mintControllerClaimCapability } from '../../src/master-runtime/instance-lock';
import { settleWorkerLaunch } from '../helpers/worker-launch';

const aggregate = { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } as const;
const snapshot = { revision: 1, content_hash: hashConfigurationContent(aggregate), aggregate };
const clients: AsyncConfigRepository[] = [];
const backends: ConfigRepository[] = [];
const roots: string[] = [];
let templateRoot: string | undefined;
let templateDbPath: string;
beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'async-configuration-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
  expect(['-journal', '-wal', '-shm'].every(suffix => !existsSync(templateDbPath + suffix))).toBeTrue();
});
afterAll(() => { if (templateRoot !== undefined) rmSync(templateRoot, { force: true, recursive: true }); });

const path = () => {
  const root = mkdtempSync(join(tmpdir(), 'async-configuration-'));
  roots.push(root);
  const dbPath = join(root, 'config.db');
  copyFileSync(templateDbPath, dbPath);
  return dbPath;
};
const command = (mutationId = 'async-commit') => ({ mutation_id: mutationId, expected_revision: 1,
  aggregate, kind: 'config' as const, created_at: 1, target_worker_slots: [0] });
async function open(dbPath = path()) { const client = await AsyncConfigRepository.open(dbPath); clients.push(client); return client; }

class FakeWorker implements ConfigurationStorageWorker {
  readonly requests: any[] = [];
  private readonly listeners = new Map<string, Array<(event: any) => void>>();
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }
  emit(type: string, event: any = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  postMessage(request: any): void {
    this.requests.push(request);
    if (request.method === 'open') queueMicrotask(() => this.emit('message', { data: { id: request.id, ok: true,
      result: { snapshot, managementProtection: {required:false,selectedProvider:null,generation:0}, supervision: { instance_id: '10000000-0000-4000-8000-000000000001',
        controller_epoch: 0, current_controller_id: null, updated_at: 0 } } } }));
    if (request.method === 'close') queueMicrotask(() => this.emit('message', { data: { id: request.id, ok: true, result: null } }));
  }
  terminate() { this.emit('close'); }
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const backend of backends.splice(0)) backend.close();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe('configuration storage execution boundary', () => {
  test('repeated backend snapshots execute zero SQL and are deeply immutable', () => {
    const backend = ConfigRepository.open(path()); backends.push(backend);
    const projection = backend.getSnapshot();
    const prepare = spyOn(backend.getDatabase(), 'prepare');
    const run = spyOn(backend.getDatabase(), 'run');
    for (let index = 0; index < 100; index++) expect(backend.getSnapshot()).toBe(projection);
    expect(prepare).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
    expect(Object.isFrozen(projection.aggregate.logical_configuration.routes)).toBe(true);
    expect(() => (projection.aggregate.logical_configuration.routes as unknown[]).push({})).toThrow();
    prepare.mockRestore(); run.mockRestore();
  });

  test('failed SQL commit rolls back without replacing the backend snapshot', () => {
    const backend = ConfigRepository.open(path(), { faultInjection(stage) {
      if (stage === 'after_targets') throw new Error('injected transaction failure');
    } }); backends.push(backend);
    const before = backend.getSnapshot();
    expect(() => backend.commit(command())).toThrow(ConfigRepositoryError);
    expect(backend.getSnapshot()).toBe(before);
    expect(backend.getOperation('async-commit')).toBeNull();
  });

  test('reads operation and recovery by ID/current revision without schema or history scans', () => {
    const backend = ConfigRepository.open(path()); backends.push(backend);
    const prepared = backend.getDatabase().prepare.bind(backend.getDatabase());
    const sql: string[] = [];
    const intercept = spyOn(backend.getDatabase(), 'prepare').mockImplementation((query: string, ...args: any[]) => {
      sql.push(query); return prepared(query, ...args);
    });
    backend.getOperation('missing'); backend.getOperationState('missing'); backend.getRecovery('missing');
    backend.getCurrentOperationState(); backend.getCurrentRecovery(); backend.getActivePublication();
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.some(query => /PRAGMA|sqlite_schema|FROM configuration_revisions|FROM services/i.test(query))).toBe(false);
    for (const query of sql.filter(query => /FROM configuration_operations/.test(query))) {
      expect(query).toMatch(/WHERE (mutation_id|committed_revision)=\?|WHERE state IN/);
    }
    intercept.mockRestore();
  });

  test('commit, publication and recovery mutations audit only schema and affected rows', () => {
    const backend = ConfigRepository.open(path()); backends.push(backend);
    const db = backend.getDatabase(); const prepared = db.prepare.bind(db);
    const sql: string[] = [];
    const intercept = spyOn(db, 'prepare').mockImplementation((query: string, ...args: any[]) => {
      sql.push(query); return prepared(query, ...args);
    });
    try {
      expect(backend.commit(command('bounded-mutations')).kind).toBe('committed');
      backend.claimPublicationTarget(`sha256:${'1'.repeat(64)}`, 2);
      backend.beginPublication('bounded-mutations', 2);
      backend.beginWorkerAttempt('bounded-mutations', 0, 0, 'initial', 3);
      backend.recordWorkerResult('bounded-mutations', 0, { kind: 'failed', attempt_no: 1, error: 'unavailable' }, 4);
      settleWorkerLaunch(backend, 'bounded-mutations', 0, 1, 5);
      backend.finalizePublication('bounded-mutations', { outcome: 'degraded',
        error_code: 'replacement_convergence_failed', error_detail: 'unavailable', recovery_disposition: 'retryable' }, 5);
      const recovery = backend.getCurrentRecovery(); if (!recovery) throw new Error('recovery missing');
      backend.stopRecovery(recovery.recovery_id, 0, 'deterministic_worker_rejection', null, 6);
      expect(backend.commit({ ...command('bounded-next'), expected_revision: 2, created_at: 7 }).kind).toBe('committed');
      expect(sql.some(query => /PRAGMA|pragma_|FROM configuration_state ORDER|FROM configuration_revisions ORDER/i.test(query))).toBe(false);
      for (const query of sql.filter(query => /FROM configuration_(operations|operation_workers|revisions|recoveries)\b/i.test(query))) {
        expect(query).toMatch(/WHERE\s+(?:[a-z_]+\.)?(?:mutation_id|revision|committed_revision|recovery_id|target_revision)=\?|WHERE state\s*(?:=|IN)|ORDER BY (?:CASE WHEN state IN|recovery_sequence DESC LIMIT 1)/);
      }
      expect(sql.some(query => /FROM sqlite_schema/.test(query))).toBe(true);
    } finally { intercept.mockRestore(); }
  });

  test('worker owns storage, snapshots stay immutable, and restart recovers committed state', async () => {
    const dbPath = path(); const client = await open(dbPath);
    const before = client.getSnapshot();
    const committed = await client.commit(command()); expect(committed.kind).toBe('committed');
    const after = client.getSnapshot(); expect(after.revision).toBe(2); expect(after).not.toBe(before);
    expect(Object.isFrozen(after.aggregate.logical_configuration)).toBe(true);
    for (let index = 0; index < 100; index++) expect(client.getSnapshot()).toBe(after);
    const rejected = await client.commit(command('stale')); expect(rejected.kind).toBe('stale_revision');
    expect(client.getSnapshot()).toBe(after);
    expect((await client.getOperation('async-commit'))?.committed_revision).toBe(2);
    await client.close(); clients.splice(clients.indexOf(client), 1);
    const restarted = await open(dbPath); expect(restarted.getSnapshot()).toEqual(after);
  });

  test('slow SQLite lock waiting leaves the master timer responsive', async () => {
    const dbPath = path(); const client = await open(dbPath);
    const blocker = new Database(dbPath, { readwrite: true, strict: true });
    blocker.run('BEGIN EXCLUSIVE');
    let ticks = 0; const interval = setInterval(() => ticks++, 10);
    const release = setTimeout(() => blocker.run('ROLLBACK'), 140);
    const startedAt = performance.now();
    try {
      expect(await client.getOperation('missing')).toBeNull();
      expect(performance.now() - startedAt).toBeGreaterThan(100);
      expect(ticks).toBeGreaterThanOrEqual(5);
    } finally {
      clearInterval(interval); clearTimeout(release);
      if (blocker.inTransaction) blocker.run('ROLLBACK'); blocker.close();
    }
  });

  test('worker exit rejects a pending commit as unknown and preserves its mutation ID/projection', async () => {
    const worker = new FakeWorker();
    const client = await AsyncConfigRepository.open('fixture', { workerFactory: () => worker }); clients.push(client);
    const before = client.getSnapshot(); const pending = client.commit(command('original-mutation'));
    const settled = pending.catch(error => error); worker.emit('close');
    const error = await settled; expect(error).toBeInstanceOf(ConfigurationStorageResultUnknownError);
    expect(error.mutationId).toBe('original-mutation'); expect(client.getSnapshot()).toBe(before);
    expect(worker.requests.filter(request => request.method === 'commitPrepared')).toHaveLength(1);
    await expect(client.getOperation('original-mutation')).rejects.toMatchObject({ code: 'repository_failure' });
  });

  test('real worker exit after durable commit requires querying the original mutation ID on restart', async () => {
    const dbPath = path();
    const client = await AsyncConfigRepository.open(dbPath,
      { workerUrl: new URL('../fixtures/config-storage-exit-worker.ts', import.meta.url) }); clients.push(client);
    const before = client.getSnapshot();
    await expect(client.commit(command('lost-acknowledgement'))).rejects.toMatchObject({
      code: 'result_unknown', mutationId: 'lost-acknowledgement',
    });
    expect(client.getSnapshot()).toBe(before);
    const restarted = await open(dbPath);
    expect(restarted.getSnapshot().revision).toBe(2);
    expect((await restarted.getOperation('lost-acknowledgement'))?.committed_revision).toBe(2);
  });

  test('prepared CAS rolls back incomplete evidence and preserves its serving and retirement authority after a lost ACK', async () => {
    const dbPath = path();
    const identity = { worker_instance_id: crypto.randomUUID(), master_generation: crypto.randomUUID(), worker_slot: 0 };
    const boot = `linux:${crypto.randomUUID()}`;
    const guard = { schema: 'bungee-process-lifetime-guard-v1' as const, identity: crypto.randomUUID(),
      process_instance_id: identity.worker_instance_id, path: join(dirname(dbPath), 'guard'), device: '1', inode: '42',
      host_boot_id: boot, domain: 'bungee-local-flock' as const };
    const input = command('prepared-lost-ack');
    const client = await open(dbPath);
    await client.registerWorkerLaunch(identity, guard, null, input.created_at);
    const pluginCatalogHash = snapshot.content_hash;
    const worker = { identity, guard, boot_nonce: crypto.randomUUID(), kernel_boot_id: boot, pid: 1, private_port: 1,
      revision: 2, content_hash: snapshot.content_hash, plugin_catalog_hash: pluginCatalogHash,
      publication: { mutation_id: input.mutation_id, attempt_no: 1, drain_recovery_generation: 0 } };
    const publication = { pluginCatalogHash, workers: [worker], retired: [] };
    const rejection = await client.commit(input, {
      ...publication, workers: [{ ...worker, guard: { ...guard, inode: '43' } }],
    }).catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'invalid_operation' });
    expect(client.getSnapshot().revision).toBe(1);
    expect(await client.getOperation(input.mutation_id)).toBeNull();
    expect(await client.getWorkerLaunch(identity.worker_instance_id)).toMatchObject({ allocation: null });
    await client.close();

    const losingClient = await AsyncConfigRepository.open(dbPath,
      { workerUrl: new URL('../fixtures/config-storage-exit-worker.ts', import.meta.url) });
    clients.push(losingClient);
    await expect(losingClient.commit(input, publication)).rejects.toMatchObject({
      code: 'result_unknown', mutationId: input.mutation_id,
    });
    const restarted = ConfigRepository.open(dbPath); backends.push(restarted);
    expect(restarted.getSnapshot().revision).toBe(2);
    expect(restarted.getActivePublication()).toMatchObject({ operation: {
      mutation_id: input.mutation_id, prepare_started: true, state: 'publishing',
    } });
    expect(restarted.getPublicationServingSet(input.mutation_id, 0)).toMatchObject({ workers: [worker] });
    expect(restarted.getPublicationRetirement(input.mutation_id)).toMatchObject({ state: 'pending', members: [] });
    expect(restarted.getWorkerLaunch(identity.worker_instance_id)).toMatchObject({ allocation: {
      mutation_id: input.mutation_id, worker_slot: 0, attempt_no: 1,
    } });
  });

  test('plugin dependency graph compiles on the client and only prepared JSON crosses the worker boundary', async () => {
    const graph = new PluginDependencyGraph([
      { name: 'consumer', version: '1.0.0', dependencies: { provider: '^1.0.0' } },
      { name: 'provider', version: '1.0.0' },
    ]);
    const client = await AsyncConfigRepository.open(path(), { compileOptions: {
      pluginDependencies: graph, pluginSchemas: new Map([['consumer', []], ['provider', []]]),
      availablePlugins: new Set(['consumer', 'provider']),
    } }); clients.push(client);
    const result = await client.commit({ ...command('dependency-json'), aggregate: {
      ...aggregate, plugin_activations: [{ plugin_name: 'consumer' }],
    } });
    expect(result.kind).toBe('committed');
    expect(client.getSnapshot().aggregate.plugin_activations.map(value => value.plugin_name)).toEqual(['consumer', 'provider']);
  });

  test('bounded queue rejects overflow, close rejects pending work, and subsequent calls fail', async () => {
    const worker = new FakeWorker();
    const client = await AsyncConfigRepository.open('fixture', { workerFactory: () => worker, maxPendingRequests: 1, maxPendingBytes: 256 }); clients.push(client);
    await expect(client.commit(command('x'.repeat(127)))).rejects.toMatchObject({code:'queue_full'});
    expect(worker.requests.map(request => request.method)).toEqual(['open']);
    expect(client.getSnapshot().revision).toBe(1);
    const pending = client.getOperation('missing').catch(error => error);
    await expect(client.getCurrentRecovery()).rejects.toMatchObject({ code: 'queue_full' });
    await client.close(); expect(await pending).toMatchObject({ code: 'repository_failure' });
    await expect(client.getCurrentRecovery()).rejects.toMatchObject({ code: 'repository_failure' });
  });

  test('controller claim consumes the authentic main-thread capability before worker SQL', async () => {
    const dbPath = path(); const client = await open(dbPath);
    const configLock = await acquireMasterInstanceLock(`${dbPath}.config-lock`);
    const pluginLock = await acquireMasterInstanceLock(`${dbPath}.plugin-lock`);
    try {
      const id = '10000000-0000-4000-8000-000000000099';
      await expect(client.claimControllerWithCapability({}, id, 1)).rejects.toMatchObject({ code: 'held' });
      expect(client.getSupervisionState().controller_epoch).toBe(0);
      const capability = mintControllerClaimCapability(configLock, pluginLock);
      const claimed = await client.claimControllerWithCapability(capability, id, 1);
      expect(claimed.controller_epoch).toBe(1); expect(claimed.current_controller_id).toBe(id);
      expect(client.getSupervisionState()).toBe(claimed); expect(Object.isFrozen(claimed)).toBe(true);
      await expect(client.claimControllerWithCapability(capability, id, 2)).rejects.toMatchObject({ code: 'held' });
      const inspector = new Database(dbPath, { readonly: true, strict: true });
      expect(inspector.query('SELECT controller_epoch,current_controller_id FROM supervision_state WHERE id=1').get())
        .toEqual({ controller_epoch: 1, current_controller_id: id }); inspector.close();
    } finally { await pluginLock.release(); await configLock.release(); }
  });
});

describe('real configuration storage deadline and close failure evidence',()=>{
  const silentUrl=new URL('../fixtures/config-storage-silent-worker.ts',import.meta.url);

  test('open uses its own bounded deadline and terminates a silent Worker', async () => {
    const dbPath = path();
    await expect(AsyncConfigRepository.open(dbPath, { openTimeoutMs: 0 })).rejects.toMatchObject({ code: 'invalid_command' });

    class SilentOpenWorker extends FakeWorker {
      terminated = false;
      override postMessage(request: { method: string }): void {
        if (request.method !== 'open') super.postMessage(request);
      }
      override terminate(): void {
        this.terminated = true;
        super.terminate();
      }
    }
    const worker = new SilentOpenWorker();
    const expirations = new Map<number, Array<() => void>>();
    const originalSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalSetTimeout, {
      apply(target, thisArg, args) {
        const handle = Reflect.apply(target, thisArg, args);
        const [callback, delay, ...callbackArgs] = args;
        if (typeof callback === 'function' && (delay === 4321 || delay === 25)) {
          clearTimeout(handle);
          const callbacks = expirations.get(delay) ?? [];
          callbacks.push(() => callback(...callbackArgs));
          expirations.set(delay, callbacks);
        }
        return handle;
      },
    }));
    try {
      const result = AsyncConfigRepository.open(dbPath, {
        workerFactory: () => worker, openTimeoutMs: 4321, requestTimeoutMs: 25,
      }).catch(error => error);
      const openDeadlines = expirations.get(4321);
      for (const callbacks of expirations.values()) for (const expire of callbacks) expire();
      expect(openDeadlines).toHaveLength(1);
      expect(expirations.has(25)).toBe(false);
      expect(await result).toMatchObject({
        code: 'repository_failure', message: 'configuration storage open deadline exceeded',
      });
      expect(worker.terminated).toBe(true);
    } finally {
      timer.mockRestore();
    }
  });

  test('silence bounds the production queue and expires reads before failing on unsettled debt without reporting database release',async()=>{
    let notifications=0;
    const readDeadlines: Array<() => void> = [];
    const debtDeadlines: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    // Worker startup and SQLite audits must finish before the silent-read deadline is exercised.
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalSetTimeout, {
      apply(target, thisArg, args) {
        const handle = Reflect.apply(target, thisArg, args);
        const [callback, delay, ...callbackArgs] = args;
        if (delay === 250 && typeof callback === 'function') {
          clearTimeout(handle);
          readDeadlines.push(() => callback(...callbackArgs));
        } else if (delay === 120 && typeof callback === 'function') {
          clearTimeout(handle);
          debtDeadlines.push(() => callback(...callbackArgs));
        }
        return handle;
      },
    }));
    try {
      const client=await AsyncConfigRepository.open(path(),{workerUrl:silentUrl,requestTimeoutMs:250,cleanupTimeoutMs:120,maxPendingRequests:1,
        onWorkerFailure:()=>{notifications++;}});clients.push(client);
      let settled = false;
      const read=client.getOperation('silent').catch(error=>error).finally(() => { settled = true; });
      await expect(client.getCurrentRecovery()).rejects.toMatchObject({code:'queue_full'});
      expect(settled).toBe(false);expect(notifications).toBe(0);
      expect(readDeadlines).toHaveLength(1);readDeadlines[0]!();
      // Read expiry rejects only the caller and keeps queue capacity charged until physical settlement or debt expiry.
      expect(await read).toMatchObject({code:'repository_failure'});expect(notifications).toBe(0);
      await expect(client.getCurrentRecovery()).rejects.toMatchObject({code:'queue_full'});
      expect(debtDeadlines).toHaveLength(1);debtDeadlines[0]!();
      expect(notifications).toBe(1);
      await expect(client.close()).rejects.toMatchObject({code:'repository_failure'});
      await expect(client.close()).rejects.toMatchObject({code:'repository_failure'});
    } finally { timer.mockRestore(); }
  });
  test('transient read timeout keeps a healthy worker alive once the delayed read and probe settle', async () => {
    class DelayedReadWorker extends FakeWorker {
      delayedReadId: number | null = null;
      override postMessage(request: any): void {
        super.postMessage(request);
        if (request.method === 'getOperation') {
          if (this.delayedReadId === null) this.delayedReadId = request.id;
          else queueMicrotask(() => this.emit('message', { data: { id: request.id, ok: true, result: null } }));
        }
        if (request.method === 'probe') {
          queueMicrotask(() => this.emit('message', { data: { id: request.id, ok: true, result: null } }));
        }
      }
      settleDelayedRead(): void {
        if (this.delayedReadId === null) throw new Error('missing delayed read');
        const id = this.delayedReadId;
        this.emit('message', { data: { id, ok: true, result: null } });
      }
    }
    const worker = new DelayedReadWorker();
    let notifications = 0;
    const readDeadlines: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalSetTimeout, {
      apply(target, thisArg, args) {
        const handle = Reflect.apply(target, thisArg, args);
        const [callback, delay, ...callbackArgs] = args;
        if (delay === 250 && typeof callback === 'function') {
          clearTimeout(handle);
          readDeadlines.push(() => callback(...callbackArgs));
        }
        return handle;
      },
    }));
    try {
      const client = await AsyncConfigRepository.open('fixture', {
        workerFactory: () => worker,
        requestTimeoutMs: 250,
        cleanupTimeoutMs: 5_000,
        maxPendingRequests: 1,
        onWorkerFailure: () => { notifications++; },
      });
      clients.push(client);
      const slowRead = client.getOperation('slow').catch(error => error);
      expect(readDeadlines).toHaveLength(1);
      readDeadlines[0]!();
      expect(await slowRead).toMatchObject({ code: 'repository_failure' });
      expect(notifications).toBe(0);
      await expect(client.getOperation('blocked-by-debt')).rejects.toMatchObject({ code: 'queue_full' });
      worker.settleDelayedRead();
      await Promise.resolve();
      expect(notifications).toBe(0);
      expect(await client.getOperation('after-recovery')).toBeNull();
      expect(notifications).toBe(0);
    } finally { timer.mockRestore(); }
  });
  test('unresponsive worker fails once consecutive probes fail after a read timeout', async () => {
    class WedgedWorker extends FakeWorker {
      terminated = false;
      override terminate(): void { this.terminated = true; super.terminate(); }
    }
    const worker = new WedgedWorker();
    let notifications = 0;
    const client = await AsyncConfigRepository.open('fixture', {
      workerFactory: () => worker,
      requestTimeoutMs: 25,
      probeTimeoutMs: 20,
      probeIntervalMs: 10,
      cleanupTimeoutMs: 5_000,
      onWorkerFailure: () => { notifications++; },
    });
    clients.push(client);
    await expect(client.getOperation('wedged')).rejects.toMatchObject({ code: 'repository_failure' });
    const deadline = Date.now() + 2_000;
    while (notifications === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(notifications).toBe(1);
    expect(worker.terminated).toBe(true);
    await expect(client.close()).rejects.toMatchObject({ code: 'repository_failure' });
  });
  test('close shares one request, refuses new work and expires without false release',async()=>{
    let notifications=0;
    const client=await AsyncConfigRepository.open(path(),{workerUrl:silentUrl,closeTimeoutMs:60,onWorkerFailure:()=>{notifications++;}});clients.push(client);
    const deadlines: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalSetTimeout, {
      apply(target, thisArg, args) {
        const handle = Reflect.apply(target, thisArg, args);
        const [callback, delay, ...callbackArgs] = args;
        if (delay === 60 && typeof callback === 'function') {
          clearTimeout(handle);
          deadlines.push(() => callback(...callbackArgs));
        }
        return handle;
      },
    }));
    let close: Promise<void>;
    try { close=client.close(); } finally { timer.mockRestore(); }
    expect(client.close()).toBe(close);
    await expect(client.getOperation('late')).rejects.toMatchObject({code:'repository_failure'});
    expect(notifications).toBe(0);
    expect(deadlines).toHaveLength(1);deadlines[0]!();
    await expect(close).rejects.toMatchObject({code:'repository_failure'});expect(notifications).toBe(1);
    expect(client.close()).toBe(close);await expect(client.close()).rejects.toMatchObject({code:'repository_failure'});
  });
  test('real write blocked in SQLite times out as unknown while control timers continue',async()=>{
    const dbPath=path();let notifications=0;
    const client=await AsyncConfigRepository.open(dbPath,{requestTimeoutMs:250,onWorkerFailure:()=>{notifications++;}});clients.push(client);
    const blocker=new Database(dbPath);blocker.exec('BEGIN EXCLUSIVE');
    let ticks=0;const timer=setInterval(()=>ticks++,5);
    try{
      await expect(client.commit(command('blocked-original-id'))).rejects.toMatchObject({code:'result_unknown',mutationId:'blocked-original-id'});
      expect(notifications).toBe(1);expect(ticks).toBeGreaterThan(5);
      await expect(client.close()).rejects.toMatchObject({code:'repository_failure'});
    }finally{clearInterval(timer);blocker.exec('ROLLBACK');blocker.close();}
  });
});


test('acknowledged commit with an unreadable projection stays unknown under the original mutation ID', async () => {
  class ProjectionFailureWorker extends FakeWorker {
    override postMessage(request: any) {
      super.postMessage(request);
      if (request.method === 'commitPrepared') queueMicrotask(() => this.emit('message', {data:{id:request.id,ok:true,result:{kind:'committed',snapshot:{...snapshot,revision:2},operation:{mutation_id:'ack-refresh-failed',committed_revision:2}}}}));
      if (request.method === 'getControlProjection') queueMicrotask(() => this.emit('message', {data:{id:request.id,ok:false,error:{code:'repository_failure',message:'projection unavailable'}}}));
    }
  }
  const worker = new ProjectionFailureWorker();
  const client = await AsyncConfigRepository.open('fixture', {workerFactory:()=>worker}); clients.push(client);
  const before = client.getControlProjection();
  await expect(client.commit(command('ack-refresh-failed'))).rejects.toMatchObject({code:'result_unknown',mutationId:'ack-refresh-failed'});
  expect(client.getControlProjection()).toEqual(before);
});
