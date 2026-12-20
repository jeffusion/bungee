import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { configurationRepositoryFixture } from '../helpers/config-repository';
import { ConfigRepository, hashConfigurationContent, parseNormalizeCompileAggregate } from '../../src/config-storage';
import { reconcilePluginDependencies } from '../../src/master-runtime/reconcile-plugin-dependencies';
import { createCatalogSnapshotCompiler } from '../../src/config-worker/snapshot-compiler';
import { buildPluginManifestCatalog } from '../../src/plugin-manifest-catalog';
import { cleanupCatalogRoots, manifest, tempRoot, writePlugin } from '../helpers/plugin-manifest-catalog';
import { PROCESS_IDENTITY } from '../helpers/config-publication-worker-runtime';
import { AsyncConfigRepository } from '../../src/config-storage/async-config-repository';
import { fenceWorkerLaunch, settleWorkerLaunch } from '../helpers/worker-launch';

afterEach(cleanupCatalogRoots);

const TEST_CATALOG_HASH = `sha256:${'0'.repeat(64)}` as const;

let catalogRoot: string | undefined;
let catalog: Awaited<ReturnType<typeof buildPluginManifestCatalog>>;
let templateDbPath: string;
const seededTemplates = new Map<string, ReturnType<typeof seedTemplate>>();

beforeAll(async () => {
  const root = catalogRoot = mkdtempSync(join(tmpdir(), 'bungee-reconcile-catalog-'));
  writePlugin(root, 'consumer', manifest('consumer', { dependencies: { intermediate: '^1.0.0' } }));
  writePlugin(root, 'intermediate', manifest('intermediate', { dependencies: { provider: '^1.0.0' } }));
  writePlugin(root, 'provider', manifest('provider', { runtimeScope: 'global' }));
  writePlugin(root, 'unrelated', manifest('unrelated'));
  writePlugin(root, 'existing-auth', manifest('existing-auth'));
  catalog = await buildPluginManifestCatalog({ scanDirectories: [root] });
  templateDbPath = join(root, 'config.db');
  ConfigRepository.open(templateDbPath).close();
  expect(['-journal', '-wal', '-shm'].every(suffix => !existsSync(templateDbPath + suffix))).toBe(true);
});

afterAll(() => {
  if (catalogRoot !== undefined) rmSync(catalogRoot, { recursive: true, force: true });
});

function seedRepository(repository: ConfigRepository, existingManagementProvider: boolean, removedPlugin: string | undefined, settled: boolean) {
  // The old catalog did not require providers. Persist a genuine older snapshot
  // without the new compile catalog, using only isolated temporary SQLite data.
  const parsed = parseNormalizeCompileAggregate({
    logical_configuration: { plugins: [{
      id: '40000000-0000-4000-8000-000000000001', position: 1, name: 'provider', enabled: false,
    }, ...(removedPlugin ? [{ id: '40000000-0000-4000-8000-000000000002', position: 2, name: removedPlugin, enabled: true }] : [])] },
    plugin_activations: [{ plugin_name: 'consumer' }, ...(existingManagementProvider ? [{ plugin_name: 'existing-auth' }] : []),
      ...(removedPlugin ? [{ plugin_name: removedPlugin }] : [])],
  });
  if (!parsed.ok) throw new Error('invalid simulation configuration');
  const seeded = repository.commit({ mutation_id: 'old-catalog-config', expected_revision: 1,
    aggregate: parsed.value, kind: 'config', created_at: 100, target_worker_slots: [0, 1] });
  if (seeded.kind !== 'committed') throw new Error('simulation commit failed');
  if (settled) settle(repository, catalog.hash);
  return seeded;
}

function seedTemplate(dbPath: string, removedPlugin: string | undefined, settled: boolean) {
  copyFileSync(templateDbPath, dbPath);
  const repository = ConfigRepository.open(dbPath);
  try { return { dbPath, seeded: seedRepository(repository, false, removedPlugin, settled) }; }
  finally { repository.close(); }
}

function memoryFixture({ existingManagementProvider = false, settled = false, faultInjection }:
  { existingManagementProvider?: boolean; settled?: boolean; faultInjection?: NonNullable<Parameters<typeof ConfigRepository.open>[1]>['faultInjection'] } = {}) {
  const repository = ConfigRepository.open(':memory:', { faultInjection });
  try { return { repository, catalog, seeded: seedRepository(repository, existingManagementProvider, undefined, settled) }; }
  catch (error) { repository.close(); throw error; }
}

function fixture({ removedPlugin, settled = false }:
  { removedPlugin?: string; settled?: boolean } = {}) {
  const key = JSON.stringify([removedPlugin, settled]);
  let template = seededTemplates.get(key);
  if (template === undefined) {
    const root = mkdtempSync(join(dirname(templateDbPath), 'seed-'));
    const seeded = seedTemplate(join(root, 'config.db'), removedPlugin, settled);
    expect(['-journal', '-wal', '-shm'].every(suffix => !existsSync(seeded.dbPath + suffix))).toBe(true);
    seededTemplates.set(key, seeded);
    template = seeded;
  }
  const dbPath = join(tempRoot(), 'config.db');
  copyFileSync(template.dbPath, dbPath);
  return { repository: ConfigRepository.open(dbPath), dbPath, catalog, seeded: template.seeded };
}

function settle(repository: ConfigRepository, pluginCatalogHash: Parameters<ConfigRepository['claimPublicationTarget']>[0]): void {
  let now = 100;
  const active = repository.claimPublicationTarget(pluginCatalogHash, ++now);
  if (!active) throw new Error('missing simulation publication');
  const id = active.operation.mutation_id;
  repository.beginPublication(id, ++now);
  for (const target of active.targets) {
    repository.beginWorkerAttempt(id, target.worker_slot, 0, 'initial', ++now);
    settleWorkerLaunch(repository, id, target.worker_slot, 1, ++now);
    repository.recordWorkerResult(id, target.worker_slot, {
      kind: 'converged', attempt_no: 1, applied_revision: active.snapshot.revision,
    }, ++now);
  }
  repository.markDraining(id, ++now);
  repository.finalizePublication(id, { outcome: 'converged', old_workers_exited: true }, ++now);
}

describe('master startup dependency reconciliation', () => {
  test('removes absent plugin records once before dependency reconciliation', async () => {
    const { repository, dbPath, catalog, seeded } = fixture({ removedPlugin: 'removed-plugin', settled: true });
    repository.appendServingSnapshot(seeded.snapshot, catalog.hash);
    const oldOperation = repository.getOperationState('old-catalog-config');
    repository.close();
    const reopened = ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
    try {
      const cleaned = reopened.getSnapshot();
      expect(cleaned.revision).toBe(seeded.snapshot.revision + 1);
      expect(cleaned.aggregate.plugin_activations).toEqual([{ plugin_name: 'consumer' }]);
      expect(cleaned.aggregate.logical_configuration.plugins).toEqual([seeded.snapshot.aggregate.logical_configuration.plugins[0]!]);
      expect(reopened.getOperationState('old-catalog-config')).toEqual(oldOperation);
      expect(reopened.getCurrentOperationState()?.operation).toMatchObject({ state: 'converged', target_worker_count: 0 });
      expect(reopened.getServingSnapshot({ revision: seeded.snapshot.revision,
        content_hash: seeded.snapshot.content_hash, plugin_catalog_hash: catalog.hash })).toEqual(seeded.snapshot);
      const next = await reconcilePluginDependencies(configurationRepositoryFixture(reopened), catalog.toCompileOptions(), 2, Date.now(), new Set());
      expect(next.aggregate.plugin_activations.map(value => value.plugin_name)).toEqual(['consumer', 'intermediate', 'provider']);
      const command = { command: 'start-current-config-worker' as const, ...PROCESS_IDENTITY,
        ...next, plugin_catalog_hash: catalog.hash, publication: null,
        activated_plugin_names: next.aggregate.plugin_activations.map(value => value.plugin_name) };
      expect((await createCatalogSnapshotCompiler(async () => catalog)(next, command)).revision).toBe(next.revision);
      const again = ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
      try { expect(again.getSnapshot()).toEqual(next); again.verify(); } finally { again.close(); }
    } finally { reopened.close(); }
  });

  test('the real storage worker clears a removed selected provider before returning its startup projection', async () => {
    const { repository, dbPath, catalog } = fixture({ settled: true });
    repository.close();
    const prior = ConfigRepository.open(dbPath, { offline: true, compileOptions: {
      pluginSchemas: new Map(), managementProviders: new Set(['removed-auth']),
    } });
    const old = prior.setManagementProviderOffline('removed-auth', 'select-removed-auth', Date.now());
    prior.close();
    const client = await AsyncConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
    try {
      expect(client.getSnapshot().revision).toBe(old.snapshot.revision + 1);
      expect(client.getSnapshot().aggregate.plugin_activations).toEqual([{ plugin_name: 'consumer' }]);
      expect(client.getManagementProtection()).toEqual({ required: false, selectedProvider: null, generation: 2 });
      await client.verify();
    } finally { await client.close(); }
    const again = ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
    try { expect(again.getSnapshot().revision).toBe(old.snapshot.revision + 1); } finally { again.close(); }
  });

  test('missing plugin cleanup does not overwrite an unfinished publication', async () => {
    const { repository, dbPath, catalog, seeded } = fixture({ removedPlugin: 'removed-plugin' });
    repository.claimPublicationTarget(catalog.hash, 101);
    const operation = repository.getOperationState('old-catalog-config');
    repository.close();
    const checked = ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
    try {
      // Cleanup persists a separate target-free revision; the claimed owner and its
      // frozen snapshot remain the active publication.
      expect(checked.getSnapshot().revision).toBe(seeded.snapshot.revision + 1);
      expect(checked.getOperationState('old-catalog-config')).toEqual(operation);
      expect(checked.getActivePublication()?.operation.mutation_id).toBe('old-catalog-config');
      expect(checked.getServingSnapshot({ revision: seeded.snapshot.revision,
        content_hash: seeded.snapshot.content_hash, plugin_catalog_hash: catalog.hash })).toEqual(seeded.snapshot);
    } finally { checked.close(); }
  });

  test('removes missing bindings in every scope while retaining routes, services, targets and installed bindings', () => {
    const root = tempRoot(), dbPath = join(root, 'config.db');
    let id = 0;
    const binding = (name = 'removed-plugin', enabled = true) => ({
      id: `40000000-0000-4000-8000-${String(++id).padStart(12, '0')}`, position: id, name, enabled,
    });
    const global = binding(), service = binding(), upstream = binding(), route = binding(), direct = binding();
    const present = binding('present-plugin', false);
    copyFileSync(templateDbPath, dbPath);
    const repository = ConfigRepository.open(dbPath);
    const seeded = repository.commit({ mutation_id: 'scoped-config', expected_revision: 1, kind: 'config',
      created_at: 100, target_worker_slots: [], aggregate: {
        plugin_activations: [{ plugin_name: 'removed-plugin' }, { plugin_name: 'present-plugin' }],
        logical_configuration: { log_level: 'warn', plugins: [global, present], services: [{
          id: '50000000-0000-4000-8000-000000000001', position: 1, name: 'service', plugins: [service],
          endpoints: [{ id: '60000000-0000-4000-8000-000000000001', position: 1,
            target: 'https://example.test', weight: 100, priority: 1, is_disabled: false, plugins: [],
            provider: { plugin: 'removed-plugin', provider: 'source', profile: 'default', ref: 'resource-1' } }],
        }], routes: [{ id: '70000000-0000-4000-8000-000000000001', position: 1, path: '/direct', plugins: [route],
          endpoints: [{ id: '60000000-0000-4000-8000-000000000002', position: 1, target: 'https://direct.test', weight: 100, priority: 1, is_disabled: false, plugins: [direct] }] },
        { id: '70000000-0000-4000-8000-000000000002', position: 2, path: '/service',
          service_references: [{ id: '80000000-0000-4000-8000-000000000001', position: 0,
            service_id: '50000000-0000-4000-8000-000000000001', weight: 100, priority: 1, is_disabled: false }], plugins: [] }],
        },
      } });
    expect(seeded.kind).toBe('committed'); settle(repository, TEST_CATALOG_HASH); repository.close();
    const checked = ConfigRepository.open(dbPath, { compileOptions: {
      availablePlugins: new Set(['present-plugin']), pluginSchemas: new Map([['present-plugin', []]]),
    } });
    try {
      const logical = checked.getSnapshot().aggregate.logical_configuration;
      expect(logical.log_level).toBe('warn');
      expect(logical.plugins).toEqual([present]);
      expect(logical.services[0]).toMatchObject({ id:'50000000-0000-4000-8000-000000000001', name: 'service', plugins: [], endpoints: [{ target: 'https://example.test', plugins: [], is_disabled: true }] });
      expect(logical.services[0]!.endpoints[0]!.provider).toBeUndefined();
      expect(logical.routes[0]).toMatchObject({ path: '/direct', plugins: [], endpoints: [{ target: 'https://direct.test', plugins: [] }] });
      expect(logical.routes[1]).toMatchObject({ service_references: [{ id: '80000000-0000-4000-8000-000000000001',
        service_id: '50000000-0000-4000-8000-000000000001' }] });
      expect(checked.getSnapshot().aggregate.plugin_activations).toEqual([{ plugin_name: 'present-plugin' }]);
      checked.verify();
    } finally { checked.close(); }
  });

  test('a cleanup failure rolls back the revision and removed records together', async () => {
    const { repository, dbPath, catalog, seeded } = fixture({ removedPlugin: 'removed-plugin', settled: true });
    const operation = repository.getCurrentOperationState(); repository.close();
    expect(() => ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions(),
      faultInjection(stage) { if (stage === 'after_targets') throw new Error('cleanup failed'); },
    })).toThrow();
    const checked = ConfigRepository.open(dbPath);
    try {
      expect(checked.getSnapshot()).toEqual(seeded.snapshot);
      expect(checked.getCurrentOperationState()).toEqual(operation);
      checked.verify();
    } finally { checked.close(); }
  });

  test.each([false, true])('rejects a new management dependency before committing (existing provider: %s)', async existingProvider => {
    const { repository, catalog, seeded } = memoryFixture({ existingManagementProvider: existingProvider, settled: true });
    try {
      const oldOperation = repository.getCurrentOperationState();
      await expect(reconcilePluginDependencies(configurationRepositoryFixture(repository), catalog.toCompileOptions(), 2, 200,
        new Set(['provider', 'existing-auth']))).rejects.toThrow('enable the provider through management setup');
      expect(repository.getSnapshot()).toEqual(seeded.snapshot);
      expect(repository.getCurrentOperationState()).toEqual(oldOperation);
    } finally { repository.close(); }
  });
  test('upgrades old activations once, preserves history and bindings, and compiles identical worker metadata', async () => {
    const { repository, dbPath, catalog, seeded } = fixture({ settled: true });
    try {
      repository.appendServingSnapshot(seeded.snapshot, catalog.hash);
      const oldOperation = repository.getOperationState('old-catalog-config');
      const next = await reconcilePluginDependencies(configurationRepositoryFixture(repository), catalog.toCompileOptions(), 2, 200, new Set());
      expect(next.revision).toBe(seeded.snapshot.revision + 1);
      expect(next.aggregate.plugin_activations).toEqual([
        { plugin_name: 'consumer' }, { plugin_name: 'intermediate' }, { plugin_name: 'provider' },
      ]);
      expect(next.aggregate.logical_configuration).toEqual(seeded.snapshot.aggregate.logical_configuration);
      expect(next.aggregate.logical_configuration.plugins[0]!.enabled).toBe(false);
      expect(next.content_hash).toBe(hashConfigurationContent(next.aggregate));
      expect(repository.getOperationState('old-catalog-config')).toEqual(oldOperation);
      expect(repository.getServingSnapshot({ revision: seeded.snapshot.revision,
        content_hash: seeded.snapshot.content_hash, plugin_catalog_hash: catalog.hash })).toEqual(seeded.snapshot);
      expect(repository.getCurrentOperationState()?.workers.map(value => value.worker_slot)).toEqual([0, 1]);
      // Repeated startup while this new revision is pending does not write again.
      expect(await reconcilePluginDependencies(configurationRepositoryFixture(repository), catalog.toCompileOptions(), 2, 201, new Set())).toEqual(next);
      const command = { command: 'start-current-config-worker' as const, ...PROCESS_IDENTITY,
        ...next, plugin_catalog_hash: catalog.hash, publication: null,
        activated_plugin_names: next.aggregate.plugin_activations.map(value => value.plugin_name) };
      const compiled = await createCatalogSnapshotCompiler(async () => catalog)(next, command);
      expect(compiled.revision).toBe(next.revision);
      expect(compiled.content_hash).toBe(next.content_hash);
      // Opening a second repository reads persisted truth without performing a
      // startup rewrite or touching old revision hashes.
      const reopened = ConfigRepository.open(dbPath, { compileOptions: catalog.toCompileOptions() });
      try { expect(reopened.getSnapshot()).toEqual(next); } finally { reopened.close(); }
    } finally { repository.close(); }
  });

  test.each(['committed', 'publishing', 'draining'] as const)('does not overwrite an unfinished %s publication', async state => {
    const { repository, catalog, seeded } = memoryFixture();
    try {
      let now = 100;
      repository.claimPublicationTarget(catalog.hash, ++now);
      if (state !== 'committed') repository.beginPublication('old-catalog-config', ++now);
      if (state === 'draining') {
        for (const slot of [0, 1]) {
          repository.beginWorkerAttempt('old-catalog-config', slot, 0, 'initial', ++now);
          settleWorkerLaunch(repository, 'old-catalog-config', slot, 1, ++now);
          repository.recordWorkerResult('old-catalog-config', slot, {
            kind: 'converged', attempt_no: 1, applied_revision: seeded.snapshot.revision,
          }, ++now);
        }
        repository.markDraining('old-catalog-config', ++now);
      }
      const oldOperation = repository.getOperationState('old-catalog-config');
      const oldOwner = repository.getActivePublication();
      const next = await reconcilePluginDependencies(configurationRepositoryFixture(repository), catalog.toCompileOptions(), 2, 200, new Set());
      expect(next.revision).toBe(seeded.snapshot.revision + 1);
      expect(repository.getActivePublication()?.operation).toEqual(oldOwner?.operation);
      expect(repository.getOperationState('old-catalog-config')).toEqual(oldOperation);
      expect(repository.getSnapshot()).toEqual(next);
    } finally { repository.close(); }
  });

  test('does not change the revision when the catalog has no dependency changes', async () => {
    const { repository, seeded } = memoryFixture();
    try {
      const options = { pluginSchemas: new Map() };
      expect(await reconcilePluginDependencies(configurationRepositoryFixture(repository), options, 2, 200, new Set())).toEqual(seeded.snapshot);
    } finally { repository.close(); }
  });

  test('does not supersede an active recovery', async () => {
    const { repository, catalog, seeded } = memoryFixture();
    try {
      let now = 100;
      repository.claimPublicationTarget(catalog.hash, ++now);
      repository.beginPublication('old-catalog-config', ++now);
      for (const slot of [0, 1]) {
        repository.beginWorkerAttempt('old-catalog-config', slot, 0, 'initial', ++now);
        repository.recordWorkerResult('old-catalog-config', slot, {
          kind: 'failed', attempt_no: 1, error: 'simulated temporary failure',
        }, ++now);
        fenceWorkerLaunch(repository, 'old-catalog-config', slot, 1, ++now);
      }
      repository.finalizePublication('old-catalog-config', { outcome: 'degraded',
        error_code: 'replacement_convergence_failed', error_detail: 'simulated temporary failure',
        recovery_disposition: 'retryable' }, ++now);
      const recovery = repository.getCurrentRecovery();
      expect(recovery?.state).toBe('scheduled');
      const oldOperation = repository.getOperationState('old-catalog-config');
      const next = await reconcilePluginDependencies(configurationRepositoryFixture(repository), catalog.toCompileOptions(), 2, 200, new Set());
      expect(next.revision).toBe(seeded.snapshot.revision + 1);
      expect(repository.getOperationState('old-catalog-config')).toEqual(oldOperation);
      expect(repository.getCurrentRecovery()).toEqual(recovery);
      expect(repository.getSnapshot()).toEqual(next);
    } finally { repository.close(); }
  });

  test('rolls back every new revision row if reconciliation materialization fails', async () => {
    let injectFailure = false;
    const { repository: failing, catalog, seeded } = memoryFixture({ settled: true,
      faultInjection(stage) { if (injectFailure && stage === 'after_materialization') throw new Error('simulated transaction failure'); } });
    injectFailure = true;
    try {
      await expect(reconcilePluginDependencies(configurationRepositoryFixture(failing), catalog.toCompileOptions(), 2, 200, new Set())).rejects.toThrow('configuration commit transaction failed');
      expect(failing.getSnapshot()).toEqual(seeded.snapshot);
      expect(failing.getCurrentOperationState()?.operation.state).toBe('converged');
    } finally { failing.close(); }
  });
});
