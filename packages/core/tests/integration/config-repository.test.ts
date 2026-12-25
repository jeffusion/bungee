import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import {
  assertCompatibleScopedPluginBindings,
  ConfigRepository,
  ConfigRepositoryError,
  ConfigurationHashError,
  type ConfigRepositoryOptions,
  type ConfigurationCompileOptions,
  hashConfigurationContent,
  hashConfigurationRequest,
  parseNormalizeCompileAggregate,
  validateSnapshotWithPlugins,
} from '../../src/config-storage';
import { isSqliteBusyError } from '../../src/config-storage/sqlite-errors';
import { canonicalJson } from '../../src/config-storage/content-hash';
import { replaceActiveMaterialization } from '../../src/config-storage/materialize';
import { auditConfigurationTables, verifyActiveRequestIdentity } from '../../src/config-storage/cross-table-audit';
import { readActiveAggregate, readRawActiveAggregate } from '../../src/config-storage/read-materialization';
import { readRepositorySnapshot, verifyAndReadRepositorySnapshot, verifyRepositoryIntegrity } from '../../src/config-storage/repository-snapshot';
import { appendServingSnapshot, getServingSnapshot } from '../../src/config-storage/serving-snapshot';
import { claimPublicationTarget } from '../../src/config-storage/active-publication';
import { commitTransaction } from '../../src/config-storage/commit-transaction';
import { finalizeOfflineOperation } from '../../src/config-storage/operation-store';
import { prepareCommitCommand } from '../../src/config-storage/prepared-command';
import { resolveRedactionActions } from '@jeffusion/bungee-types/redaction';
import { CONFIG_MIGRATIONS, migrateConfigurationDatabase, migrateStoppedDockerCutover } from '../../src/config-storage/migrations';
import { verifySchemaFingerprint } from '../../src/config-storage/schema-fingerprint';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../helpers/test-budgets';
import { settleWorkerLaunch } from '../helpers/worker-launch';
import { recordRuntimeCutover } from '../../src/config-storage/runtime-cutover';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const EMPTY_AGGREGATE: ConfigurationAggregate = {
  logical_configuration: { services: [], routes: [], plugins: [] },
  plugin_activations: [],
};

function readHistoricalFixtureSnapshot(db: Database, schema: 17 | 18 | 19) {
  verifySchemaFingerprint(db, schema);
  const audited = auditConfigurationTables(db);
  const { revision, content_hash } = audited.activeRevisionRow;
  const aggregate = readActiveAggregate(db);
  verifyActiveRequestIdentity(audited, aggregate);
  expect(hashConfigurationContent(aggregate)).toBe(content_hash);
  return { revision, content_hash, aggregate };
}

const tempRoots: string[] = [];
const repositories: ConfigRepository[] = [];

const IDS = {
  service: '10000000-0000-4000-8000-000000000001',
  serviceUpstream: '30000000-0000-4000-8000-000000000001',
  serviceRoute: '20000000-0000-4000-8000-000000000001',
  directRoute: '20000000-0000-4000-8000-000000000002',
  routeUpstream: '30000000-0000-4000-8000-000000000002',
  globalBinding: '40000000-0000-4000-8000-000000000001',
  serviceBinding: '40000000-0000-4000-8000-000000000002',
  routeBinding: '40000000-0000-4000-8000-000000000003',
  upstreamBinding: '40000000-0000-4000-8000-000000000004',
} as const;

const COMPILE_OPTIONS: ConfigurationCompileOptions = {
  pluginSchemas: new Map([
    ['audit', [{ name: 'level', type: 'select', label: 'Level', required: true, options: [
      { label: 'Info', value: 'info' },
      { label: 'Debug', value: 'debug' },
    ] }]],
    ['installed-only', []],
  ]),
};

const CONCURRENT_OPEN_CHILD = `
  const { ConfigRepository } = await import('./src/config-storage/index.ts');
  let repository;
  try {
    repository = ConfigRepository.open(process.env.BUNGEE_MIGRATION_DB);
    console.log(JSON.stringify({ ok: true, revision: repository.getSnapshot().revision }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, code: error?.code ?? 'unknown' }));
  } finally {
    repository?.close();
  }
`;

const CONSISTENT_READ_WRITER_CHILD = `
  const { ConfigRepository } = await import('./src/config-storage/index.ts');
  let repository;
  const emit = (value) => console.log(JSON.stringify(value));
  try {
    repository = ConfigRepository.open(process.env.BUNGEE_CONSISTENT_READ_DB);
    emit({ event: 'ready' });
    const { readFileSync } = await import('node:fs');
    let consumed = 0;
    let input = '';
    setInterval(() => {
      const gate = readFileSync(process.env.BUNGEE_TEST_HANDSHAKE, 'utf8');
      input += gate.slice(consumed);
      consumed = gate.length;
      let newline;
      while ((newline = input.indexOf('\\n')) >= 0) {
        const command = input.slice(0, newline).trim();
        input = input.slice(newline + 1);
        if (command !== 'commit') continue;
        emit({ event: 'attempting' });
        const result = repository.commit({ mutation_id: 'consistent-read-writer', expected_revision: 1,
          aggregate: { logical_configuration: { log_level: 'warn', services: [], routes: [], plugins: [] }, plugin_activations: [] },
          kind: 'config', created_at: 1700000000002, target_worker_slots: [] });
        emit({ event: 'done', kind: result.kind });
        repository.close();
        process.exit(0);
      }
    }, 5);
  } catch (error) {
    emit({ event: 'error', code: error?.code ?? 'unknown', message: error?.message ?? 'unknown', cause: error?.cause?.message ?? 'unknown' });
    process.exit(1);
  }
`;

const CONSISTENT_READ_READER_CHILD = `
  const { readFileSync } = await import('node:fs');
  const { Database } = await import('bun:sqlite');
  const { readRepositorySnapshot } = await import('./src/config-storage/repository-snapshot.ts');
  const raw = new Database(process.env.BUNGEE_CONSISTENT_READ_DB, { create: false, readwrite: true, strict: true });
  const emit = (value) => console.log(JSON.stringify(value));
  let consumed = 0;
  const byte = () => {
    const gate = process.env.BUNGEE_TEST_HANDSHAKE;
    while (readFileSync(gate, 'utf8').length <= consumed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    return readFileSync(gate, 'utf8')[consumed++];
  };
  let firstTransaction = true;
  const db = new Proxy(raw, {
    get(target, property, receiver) {
      if (property !== 'transaction') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (callback) => {
        let usedDeferred = false;
        const transaction = target.transaction(() => {
          const result = callback();
          if (firstTransaction) {
            firstTransaction = false;
            emit({ event: 'ready', snapshot: result, deferred: usedDeferred, inTransaction: target.inTransaction });
            if (byte() !== 'p') throw new Error('reader probe handshake missing');
            emit({ event: 'stable', snapshot: readRepositorySnapshot(db), inTransaction: target.inTransaction });
            if (byte() !== 'r') throw new Error('reader release handshake missing');
          }
          return result;
        });
        return {
          deferred: () => { usedDeferred = true; return transaction.deferred(); },
          immediate: () => transaction.immediate(),
        };
      };
    },
  });
  try {
    readRepositorySnapshot(db);
    emit({ event: 'released' });
    raw.close(true);
    process.exit(0);
  } catch (error) {
    emit({ event: 'error', code: error?.code ?? 'unknown', message: error?.message ?? 'unknown', cause: error?.cause?.message ?? 'unknown' });
    raw.close(true);
    process.exit(1);
  }
`;

function richAggregate(): ConfigurationAggregate {
  const result = parseNormalizeCompileAggregate({
    logical_configuration: {
      log_level: 'debug',
      body_parser_limit: '2mb',
      auth: { enabled: true, tokens: ['literal-token'] },
      logging: { body: { enabled: true, max_size: 2048, retention_days: 3 } },
      services: [{
        id: IDS.service,
        position: 4,
        name: 'primary',
        endpoints: [{
          id: IDS.serviceUpstream,
          position: 3,
          target: 'https://service.example.com',
          weight: 80,
          priority: 2,
          is_disabled: false,
          description: 'service owner',
          request: { headers: { add: { authorization: 'secret' } } },
          plugins: [{ id: IDS.upstreamBinding, position: 7, name: 'audit', options: { level: 'info' }, enabled: true }],
        }],
        plugins: [{ id: IDS.serviceBinding, position: 2, name: 'audit', options: { level: 'debug' }, enabled: true }],
      }],
      routes: [{
        id: IDS.serviceRoute,
        position: 5,
        path: '/service',
        service_references: [{ id: '50000000-0000-4000-8000-000000000011', position: 0, service_id: IDS.service, weight: 100, priority: 1, is_disabled: false }],
        retry: { enabled: true, max_retries: 2 },
        plugins: [{ id: IDS.routeBinding, position: 9, name: 'audit', enabled: false, options: { level: 'info' } }],
      }, {
        id: IDS.directRoute,
        position: 8,
        path: '/direct',
        endpoints: [{
          id: IDS.routeUpstream,
          position: 6,
          target: 'https://route.example.com',
          weight: 20,
          priority: 1,
          is_disabled: true,
          condition: '{{ method === "POST" }}',
          plugins: [],
        }],
        plugins: [],
      }],
      plugins: [{ id: IDS.globalBinding, position: 1, name: 'audit', options: { level: 'debug' }, enabled: true }],
    },
    plugin_activations: [{ plugin_name: 'installed-only' }, { plugin_name: 'audit' }],
  }, COMPILE_OPTIONS);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
}

function richAggregateWithLogLevel(logLevel: 'debug' | 'warn'): ConfigurationAggregate {
  const aggregate = richAggregate();
  return {
    ...aggregate,
    logical_configuration: { ...aggregate.logical_configuration, log_level: logLevel },
  };
}

let templateRoot: string | undefined;
let templateDbPath: string;

beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'bungee-config-repository-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
});

afterAll(() => {
  if (templateRoot !== undefined) rmSync(templateRoot, { recursive: true, force: true });
});

function openRepository(options: ConfigRepositoryOptions = {}): { readonly repository: ConfigRepository } {
  const repository = ConfigRepository.open(':memory:', options);
  repositories.push(repository);
  return { repository };
}

function openFileRepository(options: ConfigRepositoryOptions = {}, fromEmpty = false): { readonly repository: ConfigRepository; readonly dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'bungee-config-repository-'));
  tempRoots.push(root);
  const dbPath = join(root, 'nested', 'config.db');
  if (!fromEmpty) {
    mkdirSync(dirname(dbPath));
    copyFileSync(templateDbPath, dbPath);
  }
  const repository = openOfflineConfigurationRepository(dbPath, options);
  repositories.push(repository);
  return { repository, dbPath };
}

function openOfflineConfigurationRepository(dbPath: string, options: ConfigRepositoryOptions = {}): ConfigRepository {
  return ConfigRepository.open(dbPath, options);
}

function command(
  mutationId: string,
  expectedRevision: number,
  aggregate: ConfigurationAggregate,
  kind: 'config' | 'admin_state' = 'config',
  createdAt = 1_700_000_000_000 + expectedRevision,
  targetWorkerSlots: readonly number[] = [0],
) {
  return {
    mutation_id: mutationId,
    expected_revision: expectedRevision,
    aggregate,
    kind,
    created_at: createdAt,
    target_worker_slots: targetWorkerSlots,
  };
}

function countsDb(db: Database) {
  return {
    revisions: db.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_revisions').get()?.count ?? -1,
    operations: db.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operations').get()?.count ?? -1,
    services: db.query<{ count: number }, []>('SELECT count(*) AS count FROM services').get()?.count ?? -1,
  };
}

function withCorruptedSnapshot(db: Database, sql: string, check: () => void): void {
  db.run('PRAGMA foreign_keys=OFF');
  db.run('PRAGMA ignore_check_constraints=ON');
  db.run('SAVEPOINT corrupt_snapshot');
  try {
    db.run(sql);
    check();
  } finally {
    db.run('ROLLBACK TO corrupt_snapshot');
    db.run('RELEASE corrupt_snapshot');
    db.run('PRAGMA ignore_check_constraints=OFF');
    db.run('PRAGMA foreign_keys=ON');
  }
}

function expectRepositoryError(error: unknown, code: ConfigRepositoryError['code']): void {
  expect(error).toBeInstanceOf(ConfigRepositoryError);
  if (!(error instanceof ConfigRepositoryError)) throw error;
  expect(error.code).toBe(code);
}

async function runConcurrentOpenChild(dbPath: string): Promise<{ readonly ok: boolean; readonly revision?: number; readonly code?: string }> {
  const child = Bun.spawn([process.execPath, '-e', CONCURRENT_OPEN_CHILD], {
    cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe',
    env: { BUNGEE_MIGRATION_DB: dbPath },
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const exitCode = await child.exited;
    const [output, errorOutput] = await Promise.all([stdout, stderr]);
    if (exitCode !== 0) throw new Error(`migration child exited ${exitCode}: ${errorOutput.trim() || '(no stderr)'}`);
    const line = output.trim().split('\n').at(-1);
    if (line === undefined || line.length === 0) throw new Error(`migration child produced no JSON: ${errorOutput.trim() || '(no stderr)'}`);
    return JSON.parse(line) as { ok: boolean; revision?: number; code?: string };
  } finally {
    clearTimeout(timer);
  }
}

function createJsonLineReader(stream: ReadableStream<Uint8Array>): () => Promise<Record<string, unknown>> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) return JSON.parse(line) as Record<string, unknown>;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        const line = buffer.trim();
        if (line.length > 0) return JSON.parse(line) as Record<string, unknown>;
        throw new Error('child closed before emitting JSON');
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
}

const handshakes = new WeakMap<Bun.Subprocess<'pipe', 'pipe', 'pipe'>, string>();
let handshakeSequence = 0;
async function sendChildCommand(child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, command: string): Promise<void> {
  appendFileSync(handshakes.get(child)!, `${command}\n`);
}

async function sendChildByte(child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, value: string): Promise<void> {
  appendFileSync(handshakes.get(child)!, value);
}

function openProtocolChild(script: string, dbPath: string, migration = false): Bun.Subprocess<'pipe', 'pipe', 'pipe'> {
  const handshake = join(dirname(dbPath), `test-handshake-${++handshakeSequence}`);
  writeFileSync(handshake, '');
  const child = Bun.spawn([process.execPath, '-e', script], {
    cwd: join(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe', stdin: 'pipe',
    env: { BUNGEE_TEST_HANDSHAKE: handshake, ...(migration
      ? { BUNGEE_MIGRATION_DB: dbPath } : { BUNGEE_CONSISTENT_READ_DB: dbPath }) },
  });
  handshakes.set(child, handshake);
  return child;
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('RFC 8785 configuration hashing', () => {
  test('produces stable hashes for canonical number, string, and UTF-16 key ordering vectors', () => {
    // Given
    const vectors = [
      {
        input: { numbers: [333333333.3333333, 1e30, 4.5, 0.002, 1e-27], minusZero: -0 },
        hash: 'sha256:28b12546ad0bf59867c0d6960ad712900ba199dc094be9da8a86bd78aae68ab7',
      },
      {
        input: {
          '\r': 'Carriage Return',
          '1': 'One',
          '\u0080': 'Control',
          ö: 'Latin Small Letter O With Diaeresis',
          '€': 'Euro Sign',
          '😀': 'Emoji: Grinning Face',
        },
        hash: 'sha256:9044f6b34e92c276de1aebc14fb1fcffa77bee065f936a90baa026a76d68d43f',
      },
      {
        input: { string: '€$\u000f\nA’B"\\"/' },
        hash: 'sha256:d7a98197da63d4cf829be0fd484f1d4e298443abb42f7f2d0321e42ebb5fcb60',
      },
    ] as const;

    // When / Then
    for (const vector of vectors) expect(hashConfigurationContent(vector.input)).toBe(vector.hash);
  });

  test('hashes equivalent object insertion orders identically', () => {
    // Given
    const first = { z: 1, ä: 3, a: 2 };
    const second = { a: 2, z: 1, ä: 3 };

    // When
    const firstHash = hashConfigurationContent(first);
    const secondHash = hashConfigurationContent(second);

    // Then
    expect(firstHash).toBe('sha256:07b4458b098bc3c88a87d9bdc024e1d7b326f13eb2238a687fd694dc040d8fcc');
    expect(secondHash).toBe(firstHash);
  });

  test('throws a typed error when RFC 8785 canonicalization fails', () => {
    // Given
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    // When / Then
    expect(() => hashConfigurationContent(cyclic)).toThrow(ConfigurationHashError);
  });

  test('binds request identity to kind, expected revision, and the complete normalized aggregate', () => {
    // Given
    const aggregate = richAggregate();
    const reordered = {
      plugin_activations: aggregate.plugin_activations,
      logical_configuration: aggregate.logical_configuration,
    };
    const baseline = hashConfigurationRequest({ kind: 'config', expected_revision: 1, aggregate, target_worker_slots: [3, 1] });

    // When / Then
    expect(hashConfigurationRequest({ aggregate: reordered, expected_revision: 1, kind: 'config', target_worker_slots: [1, 3] })).toBe(baseline);
    expect(hashConfigurationRequest({ kind: 'admin_state', expected_revision: 1, aggregate, target_worker_slots: [1, 3] })).not.toBe(baseline);
    expect(hashConfigurationRequest({ kind: 'config', expected_revision: 2, aggregate, target_worker_slots: [1, 3] })).not.toBe(baseline);
    expect(hashConfigurationRequest({ kind: 'config', expected_revision: 1, aggregate, target_worker_slots: [1] })).not.toBe(baseline);
    expect(hashConfigurationRequest({
      kind: 'config', expected_revision: 1, aggregate: richAggregateWithLogLevel('warn'), target_worker_slots: [1, 3],
    })).not.toBe(baseline);
  });
});

describe('ConfigRepository initialization and migration', () => {
  const requestLogsOptions = { compileOptions: {
    availablePlugins: new Set(['request-logs']), pluginSchemas: new Map([['request-logs', []]]),
  } };

  test('upgrades a catalog-eligible database atomically and preserves its serving history and explicit activations', () => {
    const root = mkdtempSync(join(tmpdir(), 'bungee-request-logs-upgrade-'));
    tempRoots.push(root);
    const dbPath = join(root, 'config.db');
    const original = { revision: 1, content_hash: hashConfigurationContent(EMPTY_AGGREGATE), aggregate: EMPTY_AGGREGATE };
    const catalogHash = `sha256:${'c'.repeat(64)}` as const;
    const old = new Database(dbPath, { create: true, strict: true });
    try {
      migrateConfigurationDatabase(old, CONFIG_MIGRATIONS.slice(0, 8));
      appendServingSnapshot(old, original, catalogHash);
      expect(() => ConfigRepository.open(dbPath, { ...requestLogsOptions,
        faultInjection(stage) { if (stage === 'after_targets') throw new Error('activation interrupted'); },
      })).toThrow('configuration migration failed');
      expect(old.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 8 });
      expect(old.query('SELECT active_revision FROM configuration_state').get()).toEqual({ active_revision: 1 });
      expect(old.query('SELECT plugin_name FROM plugin_activations').all()).toEqual([]);
    } finally { old.close(); }

    for (const options of [{}, { compileOptions: { availablePlugins: new Set<string>(), pluginSchemas: new Map() } }]) {
      const bootstrap = ConfigRepository.open(dbPath, options);
      try { expect(bootstrap.getSnapshot()).toEqual(original); } finally { bootstrap.close(); }
    }
    const upgraded = ConfigRepository.open(dbPath, requestLogsOptions);
    try {
      expect(upgraded.getSnapshot()).toMatchObject({ revision: 2, aggregate: { plugin_activations: [{ plugin_name: 'request-logs' }] } });
      expect(upgraded.getCurrentOperationState()?.operation).toMatchObject({ committed_revision: 2, state: 'converged' });
      expect(upgraded.getServingSnapshot({ revision: 1, content_hash: original.content_hash, plugin_catalog_hash: catalogHash })).toEqual(original);
      expect(upgraded.commit(command('explicit-activations', 2, EMPTY_AGGREGATE)).kind).toBe('committed');
    } finally { upgraded.close(); }

    const restarted = ConfigRepository.open(dbPath, requestLogsOptions);
    try {
      expect(restarted.getSnapshot()).toEqual({ ...original, revision: 3 });
      restarted.verify();
    } finally { restarted.close(); }
  });

  test.each([false, true])('defers the request logs default during publication (explicit save: %p)', (explicitSave) => {
    const { dbPath, repository } = openFileRepository();
    const catalogHash = `sha256:${'d'.repeat(64)}` as const;
    const result = repository.commit(command('publishing-before-default', 1, EMPTY_AGGREGATE, 'config', 1, []));
    if (result.kind !== 'committed') throw new Error('expected configuration commit');
    const publication = repository.claimPublicationTarget(catalogHash, 2);
    const deferred = ConfigRepository.open(dbPath, requestLogsOptions);
    try {
      expect(deferred.getSnapshot()).toEqual(result.snapshot);
      expect(deferred.getActivePublication()).toEqual(publication);
      expect(deferred.applyPendingRequestLogsDefault([0, 1])).toBeNull();
      if (explicitSave) {
        expect(deferred.commit(command('explicit-while-deferred', 2, EMPTY_AGGREGATE, 'config', 2, [])).kind).toBe('committed');
      }

      deferred.beginPublication('publishing-before-default', 2);
      deferred.markDraining('publishing-before-default', 3);
      deferred.finalizePublication('publishing-before-default', { outcome: 'converged', old_workers_exited: true }, 4);
      if (explicitSave) {
        expect(deferred.applyPendingRequestLogsDefault([0, 1])).toBeNull();
        deferred.claimPublicationTarget(catalogHash, 5);
        deferred.beginPublication('explicit-while-deferred', 6);
        deferred.markDraining('explicit-while-deferred', 7);
        deferred.finalizePublication('explicit-while-deferred', { outcome: 'converged', old_workers_exited: true }, 8);
      } else {
        expect(deferred.applyPendingRequestLogsDefault([0, 1])).not.toBeNull();
        expect(deferred.getCurrentOperationState()?.operation).toMatchObject({ committed_revision: 3, state: 'pending' });
        expect(deferred.claimPublicationTarget(catalogHash, Date.now())).not.toBeNull();
        expect(deferred.applyPendingRequestLogsDefault([0, 1])).toBeNull();
      }
    } finally { deferred.close(); }
    const settled = ConfigRepository.open(dbPath, requestLogsOptions);
    try {
      expect(settled.getSnapshot().revision).toBe(3);
      expect(settled.getSnapshot().aggregate.plugin_activations).toEqual(explicitSave ? [] : [{ plugin_name: 'request-logs' }]);
    } finally { settled.close(); }
  });

  const REDACTION_CATALOG_HASH = `sha256:${'e'.repeat(64)}` as const;
  const PENDING_ROUTE_ENDPOINT = '30000000-0000-4000-8000-000000000003';
  interface InlineRule { type: 'literal' | 'regex'; pattern: string; replacement?: string }
  interface BoundAction { ruleId: string; replacement?: string }
  const inlineRule = (type: InlineRule['type'], pattern: string, replacement?: string): InlineRule =>
    (replacement === undefined ? { type, pattern } : { type, pattern, replacement });
  // Every occurrence is its own object: a configuration graph may not alias values.
  const account = (): InlineRule => inlineRule('regex', 'acct-[0-9]+', '[ACCOUNT]');
  const secret = (): InlineRule => inlineRule('literal', '内部项目代号');
  const ACCOUNT: InlineRule = account();
  const SECRET: InlineRule = secret();
  const effective = (rule: InlineRule): InlineRule => ({ ...rule, replacement: rule.replacement ?? '[REDACTED]' });
  const actionsOf = (binding: { readonly options?: Record<string, unknown> }): BoundAction[] =>
    (binding.options as { actions: BoundAction[] }).actions;

  /**
   * A schema 17 database. Inline rule bindings are still the persisted format; `owner` leaves a claimed
   * publication behind: `current` froze a revision without inline rules, `historical` one that still had them.
   */
  function inlineRedactionFixture(state: { routeOptions?: Record<string, unknown> | null; routeEnabled?: boolean;
    owner?: 'current' | 'historical' } = {}) {
    const db = new Database(':memory:', { strict: true });
    try {
      db.run('PRAGMA foreign_keys=ON');
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 17));
      const compile = (input: unknown) => {
        const parsed = parseNormalizeCompileAggregate(input);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
        return parsed.value;
      };
      const commit = (input: unknown, mutationId: string, targetSlots: readonly number[], offline = false) => {
        const current = readHistoricalFixtureSnapshot(db, 17);
        const prepared = prepareCommitCommand({ mutation_id: mutationId, expected_revision: current.revision,
          aggregate: compile(input), kind: 'config', created_at: current.revision, target_worker_slots: targetSlots });
        // An offline commit records its offline identity beside the request hash.
        const command = offline ? { ...prepared, managementProvider: null,
          requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
            aggregate: prepared.aggregate, target_worker_slots: prepared.targetSlots, offline_management: true }) } : prepared;
        db.transaction(() => {
          commitTransaction(db, command, {}, current, offline);
          if (targetSlots.length === 0) finalizeOfflineOperation(db, mutationId, current.revision);
        }).immediate();
      };
      const binding = (n: number, position: number, options?: Record<string, unknown>, enabled = true) => ({
        id: `41000000-0000-4000-8000-${String(n).padStart(12, '0')}`, position, name: 'request-body-redaction',
        ...(options === undefined ? {} : { options }), enabled,
      });
      const logging = { body: { enabled: true, max_size: 2048, retention_days: 3 } };
      const inlineInput = {
        plugin_activations: [{ plugin_name: 'request-body-redaction' }],
        logical_configuration: {
          logging,
          services: [{ id: IDS.service, position: 0, name: 'primary',
            endpoints: [{ id: IDS.serviceUpstream, position: 0, target: 'https://service.example.com', plugins: [binding(1, 0, { rules: [secret(), account()] })] }],
            plugins: [{ id: IDS.serviceBinding, position: 0, name: 'audit', options: { level: 'info' }, enabled: true },
              binding(2, 1, { rules: [account(), secret(), secret()] }, false)] }],
          routes: [
            { id: IDS.serviceRoute, position: 0, path: '/service',
              endpoints: [{ id: IDS.routeUpstream, position: 0, target: 'https://route.example.com',
                plugins: [binding(4, 0, { rules: [inlineRule('regex', 'x+', '')] })] }],
              plugins: [binding(3, 0, state.routeOptions === null ? undefined : state.routeOptions ?? { rules: [secret()] }, state.routeEnabled ?? true)] },
            // Attached but disabled without rules: a route that is still pending setup.
            { id: IDS.directRoute, position: 1, path: '/pending',
              endpoints: [{ id: PENDING_ROUTE_ENDPOINT, position: 0, target: 'https://pending.example.com' }],
              plugins: [binding(5, 0, undefined, false)] },
          ],
          plugins: [],
        },
      };
      const pendingInput = {
        plugin_activations: [{ plugin_name: 'request-body-redaction' }],
        logical_configuration: {
          logging,
          services: [{ id: IDS.service, position: 0, name: 'primary',
            endpoints: [{ id: IDS.serviceUpstream, position: 0, target: 'https://service.example.com' }],
            plugins: [{ id: IDS.serviceBinding, position: 0, name: 'audit', options: { level: 'info' }, enabled: true },
              binding(2, 1, undefined, false)] }],
          routes: [
            { id: IDS.serviceRoute, position: 0, path: '/service',
              endpoints: [{ id: IDS.routeUpstream, position: 0, target: 'https://route.example.com' }],
              plugins: [binding(3, 0, undefined, false)] },
            { id: IDS.directRoute, position: 1, path: '/pending',
              endpoints: [{ id: PENDING_ROUTE_ENDPOINT, position: 0, target: 'https://pending.example.com' }],
              plugins: [binding(5, 0, undefined, false)] },
          ],
          plugins: [],
        },
      };
      if (state.owner === 'current') {
        commit(pendingInput, 'claimed-before', [0]);
        claimPublicationTarget(db, readHistoricalFixtureSnapshot(db, 17), REDACTION_CATALOG_HASH, 2);
        commit(inlineInput, 'inline-after', []);
      } else if (state.owner === 'historical') {
        commit(inlineInput, 'inline-redaction', [0]);
        // The claim persists its ledger rows and only refuses to hand a historical snapshot out; this is the
        // state an executable that still loaded the old format leaves behind.
        expect(() => claimPublicationTarget(db, readHistoricalFixtureSnapshot(db, 17), REDACTION_CATALOG_HASH, 1))
          .toThrow('current configuration schema');
        commit(pendingInput, 'pending-after', [], true);
      } else {
        commit(inlineInput, 'inline-redaction', []);
      }
      const beforeUpgrade = readHistoricalFixtureSnapshot(db, 17);
      appendServingSnapshot(db, beforeUpgrade, REDACTION_CATALOG_HASH);
      return { db, beforeUpgrade };
    } catch (error) {
      db.close(true);
      throw error;
    }
  }

  test('lifts inline redaction rules into the rule catalog once and keeps bindings, history and identities', () => {
    const { db, beforeUpgrade } = inlineRedactionFixture();
    try {
      const history = db.query('SELECT * FROM configuration_revisions ORDER BY revision').all();
      const snapshots = db.query('SELECT * FROM configuration_serving_snapshots').all();
      migrateConfigurationDatabase(db);
      const upgraded = readRepositorySnapshot(db);
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 21 });
      expect(upgraded.revision).toBe(3);
      expect(upgraded.content_hash).toBe(hashConfigurationContent(upgraded.aggregate));
      const { services, routes, logging } = upgraded.aggregate.logical_configuration;
      const catalog = logging!.redaction!;
      const definitions = (binding: { readonly options?: Record<string, unknown> }): InlineRule[] =>
        resolveRedactionActions(catalog, actionsOf(binding))!
          .map(({ type, pattern, replacement }) => ({ type, pattern, replacement: replacement ?? '[REDACTED]' }));

      // Each binding keeps its own order, repeats and replacements; equal definitions stay independent entries.
      expect(definitions(services[0]!.endpoints[0]!.plugins[0]!)).toEqual([effective(SECRET), effective(ACCOUNT)]);
      expect(definitions(services[0]!.plugins[1]!)).toEqual([effective(ACCOUNT), effective(SECRET), effective(SECRET)]);
      expect(definitions(routes[0]!.plugins[0]!)).toEqual([effective(SECRET)]);
      expect(definitions(routes[0]!.endpoints![0]!.plugins[0]!)).toEqual([effective(inlineRule('regex', 'x+', ''))]);
      expect(actionsOf(services[0]!.endpoints[0]!.plugins[0]!)).toEqual([
        { ruleId: expect.any(String) },
        { ruleId: expect.any(String), replacement: '[ACCOUNT]' },
      ]);
      expect(actionsOf(routes[0]!.plugins[0]!)).toEqual([{ ruleId: expect.any(String) }]);
      expect(actionsOf(routes[0]!.endpoints![0]!.plugins[0]!)).toEqual([{ ruleId: expect.any(String), replacement: '' }]);
      expect(routes[1]!.plugins).toEqual([{ id: '41000000-0000-4000-8000-000000000005', position: 0, name: 'request-body-redaction', enabled: false }]);
      expect(services[0]!.plugins).toEqual([
        { id: IDS.serviceBinding, position: 0, name: 'audit', options: { level: 'info' }, enabled: true },
        { id: '41000000-0000-4000-8000-000000000002', position: 1, name: 'request-body-redaction', enabled: false,
          options: { actions: [
            { ruleId: expect.any(String), replacement: '[ACCOUNT]' },
            { ruleId: expect.any(String) },
            { ruleId: expect.any(String) },
          ] } },
      ]);
      const actionIds = [services[0]!.endpoints[0]!.plugins[0]!, services[0]!.plugins[1]!, routes[0]!.plugins[0]!, routes[0]!.endpoints![0]!.plugins[0]!]
        .flatMap(binding => actionsOf(binding).map(({ ruleId }) => ruleId));
      // Bindings never borrow each other's entries.
      expect(actionIds).toHaveLength(7);
      expect(new Set(actionIds)).toEqual(new Set(catalog.rules.map(({ id }) => id)));
      expect(logging).toEqual({ body: { enabled: true, max_size: 2048, retention_days: 3 }, redaction: catalog });
      expect(catalog.logRuleIds).toEqual([]);
      expect(catalog.rules).toHaveLength(7);
      expect(new Set(catalog.rules.map(({ id }) => id)).size).toBe(7);
      expect(catalog.rules.every(({ id }) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))).toBe(true);
      expect(catalog.rules.map(({ name }) => name)).toEqual(['Rule 1', 'Rule 2', 'Rule 3', 'Rule 4', 'Rule 5', 'Rule 6', 'Rule 7']);
      expect(catalog.rules[0]).toMatchObject({ name: 'Rule 1', type: 'regex', pattern: 'acct-[0-9]+' });
      expect(catalog.rules.every(rule => Object.keys(rule).every(key => ['id', 'name', 'type', 'pattern'].includes(key)))).toBe(true);

      // Earlier revisions stay auditable bytes and never load as the current configuration.
      expect(db.query('SELECT * FROM configuration_revisions WHERE revision<=2 ORDER BY revision').all()).toEqual(history);
      expect(db.query('SELECT * FROM configuration_serving_snapshots').all()).toEqual(snapshots);
      expect(() => getServingSnapshot(db, { revision: 2, content_hash: beforeUpgrade.content_hash, plugin_catalog_hash: REDACTION_CATALOG_HASH }))
        .toThrow('current configuration schema');
      migrateConfigurationDatabase(db);
      expect(readRepositorySnapshot(db)).toEqual(upgraded);
      expect(db.query('SELECT count(*) AS count FROM configuration_operations').get()).toEqual({ count: 2 });
      verifyRepositoryIntegrity(db);
    } finally { db.close(true); }
  });

  test('keeps a binding that is pending setup and its revision, even while a publication is unfinished', () => {
    const db = new Database(':memory:', { strict: true });
    try {
      db.run('PRAGMA foreign_keys=ON');
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 17));
      const before = readHistoricalFixtureSnapshot(db, 17);
      const prepared = prepareCommitCommand({ mutation_id: 'pending-setup', expected_revision: before.revision, kind: 'config',
        created_at: 1, target_worker_slots: [0], aggregate: { ...EMPTY_AGGREGATE, plugin_activations: [{ plugin_name: 'request-body-redaction' }],
          logical_configuration: { services: [], plugins: [], routes: [{ id: IDS.serviceRoute, position: 0, path: '/service',
            endpoints: [{ id: IDS.routeUpstream, position: 0, target: 'https://route.example.com' }],
            plugins: [{ id: IDS.routeBinding, position: 0, name: 'request-body-redaction', enabled: false }] }] } } });
      db.transaction(() => commitTransaction(db, prepared, {}, before)).immediate();
      const claimed = claimPublicationTarget(db, readHistoricalFixtureSnapshot(db, 17), REDACTION_CATALOG_HASH, 2);

      // A disabled binding without rules is pending setup in every format, never a historical one.
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 21 });
      expect(readRepositorySnapshot(db)).toEqual(claimed!.snapshot);
      expect(getServingSnapshot(db, { revision: 2, content_hash: claimed!.snapshot.content_hash, plugin_catalog_hash: REDACTION_CATALOG_HASH })!.aggregate)
        .toEqual(claimed!.snapshot.aggregate);
    } finally { db.close(true); }
  });

  test('clears a disabled binding with empty inline rules and commits that change without a catalog', () => {
    const db = new Database(':memory:', { strict: true });
    try {
      db.run('PRAGMA foreign_keys=ON');
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 17));
      const before = readHistoricalFixtureSnapshot(db, 17);
      const aggregate = parseNormalizeCompileAggregate({ plugin_activations: [], logical_configuration: {
        logging: { body: { enabled: true, max_size: 2048, retention_days: 3 } },
        services: [{ id: IDS.service, position: 0, name: 'primary',
          endpoints: [{ id: IDS.serviceUpstream, position: 0, target: 'https://service.example.com' }],
          plugins: [{ id: IDS.serviceBinding, position: 0, name: 'request-body-redaction', enabled: false, options: { rules: [] } }] }],
        plugins: [],
        routes: [{ id: IDS.serviceRoute, position: 0, path: '/service',
          endpoints: [{ id: IDS.routeUpstream, position: 0, target: 'https://route.example.com' }],
          plugins: [{ id: IDS.routeBinding, position: 0, name: 'request-body-redaction', enabled: false, options: { rules: [], note: 'kept' } }] }] } });
      if (!aggregate.ok) throw new Error(JSON.stringify(aggregate.errors));
      const prepared = prepareCommitCommand({ mutation_id: 'cleared-inline', expected_revision: before.revision,
        aggregate: aggregate.value, kind: 'config', created_at: 1, target_worker_slots: [] });
      db.transaction(() => {
        commitTransaction(db, prepared, {}, before);
        finalizeOfflineOperation(db, 'cleared-inline', 1);
      }).immediate();

      // Only `rules` leaves the bindings: they stay attached, disabled and pending setup, so this is still a new revision.
      migrateConfigurationDatabase(db);
      const upgraded = readRepositorySnapshot(db);
      expect(upgraded.revision).toBe(3);
      const logical = upgraded.aggregate.logical_configuration;
      expect(logical.logging).toEqual({ body: { enabled: true, max_size: 2048, retention_days: 3 } });
      expect(logical.routes[0]!.plugins).toEqual([{ id: IDS.routeBinding, position: 0, name: 'request-body-redaction', enabled: false, options: { note: 'kept' } }]);
      expect(logical.services[0]!.plugins).toEqual([{ id: IDS.serviceBinding, position: 0, name: 'request-body-redaction', enabled: false }]);
      migrateConfigurationDatabase(db);
      expect(readRepositorySnapshot(db)).toEqual(upgraded);
      expect(db.query('SELECT count(*) AS count FROM configuration_operations').get()).toEqual({ count: 2 });
    } finally { db.close(true); }
  });

  test('rolls back the rule catalog conversion, bindings and migration marker together', () => {
    const { db, beforeUpgrade } = inlineRedactionFixture();
    try {
      expect(() => migrateConfigurationDatabase(db, undefined, { faultInjection(stage) { if (stage === 'after_targets') throw new Error('conversion interrupted'); } }))
        .toThrow('configuration migration failed');
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 17 });
      expect(readHistoricalFixtureSnapshot(db, 17)).toEqual(beforeUpgrade);
      const options = db.query<{ options_json: string }, []>("SELECT options_json FROM plugin_bindings WHERE plugin_name='request-body-redaction' AND options_json IS NOT NULL").all();
      expect(options).toHaveLength(4);
      expect(options.every(row => row.options_json.includes('"rules"'))).toBe(true);
      expect(db.query('SELECT count(*) AS count FROM configuration_operations').get()).toEqual({ count: 1 });
      migrateConfigurationDatabase(db);
      expect(readRepositorySnapshot(db).revision).toBe(3);
    } finally { db.close(true); }
  });

  test('refuses unusable inline rules and an unfinished publication without changing the old schema', () => {
    // An enabled binding has nothing to run without inline rules, whatever else its options hold.
    for (const routeOptions of [{ rules: [] }, {}, null,
      { rules: [secret()], ruleIds: ['cb4eacc4-06c6-43e0-ad86-f445ee29d0cc'] },
      { rules: [inlineRule('regex', '(acct-)', '$2')] }]) {
      const unusable = inlineRedactionFixture({ routeOptions });
      try {
        expect(() => migrateConfigurationDatabase(unusable.db)).toThrow('binding 41000000-0000-4000-8000-000000000003');
        expect(unusable.db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 17 });
        expect(readHistoricalFixtureSnapshot(unusable.db, 17)).toEqual(unusable.beforeUpgrade);
      } finally { unusable.db.close(true); }
    }
    const claimed = inlineRedactionFixture({ owner: 'current' });
    try {
      expect(() => migrateConfigurationDatabase(claimed.db)).toThrow('publication claimed-before (committed)');
      expect(claimed.db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 17 });
      expect(readHistoricalFixtureSnapshot(claimed.db, 17)).toEqual(claimed.beforeUpgrade);
    } finally { claimed.db.close(true); }
  });

  test('refuses to resume a publication whose frozen snapshot predates the rule catalog', () => {
    const { db } = inlineRedactionFixture({ owner: 'historical' });
    try {
      expect(readHistoricalFixtureSnapshot(db, 17).revision).toBe(3);
      expect(() => migrateConfigurationDatabase(db)).toThrow('publication inline-redaction (committed)');
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 17 });
      expect(readHistoricalFixtureSnapshot(db, 17).revision).toBe(3);
    } finally { db.close(true); }
  });

  test('ignores frozen unfinished operations from prior runtime epochs during rule catalog upgrade', () => {
    // A stopped Docker cutover freezes the unfinished publication and retirement of the previous
    // runtime as audit history; they must never block the catalog upgrade of the current runtime.
    const { db, beforeUpgrade } = inlineRedactionFixture({ owner: 'current' });
    try {
      // The cutover froze rev 2 mid-drain: its workers had converged, the retirement stayed pending.
      db.run("UPDATE configuration_operation_workers SET state='converged',applied_revision=2,attempt_no=1,last_begin_previous_attempt_no=0,last_begin_reason='initial' WHERE mutation_id='claimed-before'");
      db.run("UPDATE configuration_operations SET state='draining' WHERE mutation_id='claimed-before'");
      db.run(`INSERT INTO configuration_retirements(mutation_id,generation,members_json,state,updated_at)
        VALUES ('claimed-before',0,'[]','pending',?)`, [beforeUpgrade.revision]);
      const cutover = db.transaction(() => recordRuntimeCutover(db, 'a'.repeat(64), 10)).immediate();
      expect(cutover.runtime_epoch).toBe(1);
      const frozen = db.query(`SELECT state,runtime_epoch FROM configuration_operations WHERE mutation_id='claimed-before'`).get();
      const retirement = db.query(`SELECT state FROM configuration_retirements WHERE mutation_id='claimed-before'`).get();
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 21 });
      const upgraded = readRepositorySnapshot(db);
      expect(upgraded.revision).toBe(beforeUpgrade.revision + 1);
      expect(upgraded.aggregate.logical_configuration.logging!.redaction!.rules).toHaveLength(7);
      // Prior-epoch records stay untouched as audit history.
      expect(db.query(`SELECT state,runtime_epoch FROM configuration_operations WHERE mutation_id='claimed-before'`).get()).toEqual(frozen);
      expect(db.query(`SELECT state FROM configuration_retirements WHERE mutation_id='claimed-before'`).get()).toEqual(retirement);
      expect(frozen).toEqual({ state: 'draining', runtime_epoch: 0 });
      verifyRepositoryIntegrity(db);
    } finally { db.close(true); }
  });

  test('upgrades route-scoped LLM TPS once, preserving activation, other bindings and revision history', () => {
    const scopes = { globalPlugins: new Set(['llm-tps']) };
    for (const active of [true, false]) {
      const db = new Database(':memory:', { strict: true });
      try {
        migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 19));
        const base = richAggregate();
        const expected = { ...base, plugin_activations: active
          ? [...base.plugin_activations, { plugin_name: 'llm-tps' }] : base.plugin_activations };
        const logical = base.logical_configuration;
        const routes = logical.routes.map((route, i) => ({ ...route, plugins: [
          { id: `40000000-0000-4000-8000-00000000002${i}`, name: 'llm-tps', position: 0, enabled: i === 0 },
          ...route.plugins,
        ] }));
        const initial = readHistoricalFixtureSnapshot(db, 19);
        const prepared = prepareCommitCommand({ mutation_id: 'route-tps', expected_revision: initial.revision,
          aggregate: { ...expected, logical_configuration: { ...logical, routes } },
          kind: 'config', created_at: 1, target_worker_slots: [] });
        db.transaction(() => {
          commitTransaction(db, prepared, {}, initial);
          finalizeOfflineOperation(db, 'route-tps', 1);
        }).immediate();
        const before = readHistoricalFixtureSnapshot(db, 19);
        expect(() => assertCompatibleScopedPluginBindings(before.aggregate.logical_configuration, scopes)).toThrow('llm-tps');
        const history = db.query('SELECT * FROM configuration_revisions ORDER BY revision').all();
        if (active) {
          expect(() => migrateConfigurationDatabase(db, undefined, { faultInjection(stage) {
            if (stage === 'after_targets') throw new Error('interrupted');
          } })).toThrow('configuration migration failed');
          expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 19 });
          expect(readHistoricalFixtureSnapshot(db, 19)).toEqual(before);
        }
        migrateConfigurationDatabase(db);
        const after = verifyAndReadRepositorySnapshot(db);
        expect(after.revision).toBe(before.revision + 1);
        expect(after.aggregate).toEqual(expected);
        assertCompatibleScopedPluginBindings(after.aggregate.logical_configuration, scopes);
        expect(db.query('SELECT * FROM configuration_revisions WHERE revision<=? ORDER BY revision').all(before.revision)).toEqual(history);
        migrateConfigurationDatabase(db);
        expect(readRepositorySnapshot(db)).toEqual(after);
      } finally { db.close(true); }
    }
  });

  test('requires a stopped cutover when a publication still owns route-scoped LLM TPS', () => {
    const db = new Database(':memory:', { strict: true });
    try {
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 19));
      const initial = readHistoricalFixtureSnapshot(db, 19);
      const pending = prepareCommitCommand({ mutation_id: 'publishing-tps', expected_revision: initial.revision,
        kind: 'config', created_at: 1, target_worker_slots: [0], aggregate: {
          plugin_activations: [{ plugin_name: 'llm-tps' }],
          logical_configuration: { services: [], plugins: [], routes: [{ id: IDS.directRoute, position: 0, path: '/direct',
            endpoints: [{ id: IDS.routeUpstream, position: 0, target: 'https://route.example.com' }],
            plugins: [{ id: IDS.routeBinding, position: 0, name: 'llm-tps', enabled: true }] }] },
        } });
      db.transaction(() => commitTransaction(db, pending, {}, initial)).immediate();
      const frozen = readHistoricalFixtureSnapshot(db, 19);
      claimPublicationTarget(db, frozen, REDACTION_CATALOG_HASH, 2);
      expect(() => migrateConfigurationDatabase(db)).toThrow('cannot resume publication');
      const stopped = Database.deserialize(db.serialize());
      try {
        const container = 'a'.repeat(64);
        const cutover = migrateStoppedDockerCutover(stopped, container, 3);
        expect(cutover).toMatchObject({ saved_revision: frozen.revision, runtime_epoch: 1 });
        const after = readRepositorySnapshot(stopped);
        expect(after.revision).toBe(frozen.revision + 1);
        expect(after.aggregate.logical_configuration.routes[0]!.plugins).toEqual([]);
        expect(stopped.query("SELECT runtime_epoch,state FROM configuration_operations WHERE mutation_id='publishing-tps'").get())
          .toEqual({ runtime_epoch: 0, state: 'committed' });
        expect(migrateStoppedDockerCutover(stopped, container, 4)).toEqual(cutover);
        expect(readRepositorySnapshot(stopped)).toEqual(after);
      } finally { stopped.close(true); }
      const next = prepareCommitCommand({ mutation_id: 'removed-tps', expected_revision: frozen.revision,
        kind: 'config', created_at: 3, target_worker_slots: [0], aggregate: EMPTY_AGGREGATE });
      db.transaction(() => commitTransaction(db, next, {}, frozen)).immediate();
      expect(() => migrateConfigurationDatabase(db)).toThrow('cannot resume publication');
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 19 });
      expect(readHistoricalFixtureSnapshot(db, 19).aggregate).toEqual(EMPTY_AGGREGATE);
      migrateStoppedDockerCutover(db, 'b'.repeat(64), 4);
      expect(readRepositorySnapshot(db).revision).toBe(frozen.revision + 1);
    } finally { db.close(true); }
  });

  // Legacy format of the endpoint provider upgrade: `managedBy` points at an endpoint-scoped binding of the
  // same plugin whose `options.accountRef` names the account. Everything else is the current schema.
  type LegacyManagedBy = { readonly plugin: string; readonly contributionId: string; readonly bindingId: string };
  const PROVIDER_IDS = {
    codexUpstream: '30000000-0000-4000-8000-000000000011',
    siwcUpstream: '30000000-0000-4000-8000-000000000012',
    upstreamCodex: '30000000-0000-4000-8000-000000000013',
    customUpstream: '30000000-0000-4000-8000-000000000014',
    codexBinding: '40000000-0000-4000-8000-000000000011',
    siwcBinding: '40000000-0000-4000-8000-000000000012',
    upstreamBinding: '40000000-0000-4000-8000-000000000013',
    customBinding: '40000000-0000-4000-8000-000000000014',
    auditBinding: '40000000-0000-4000-8000-000000000015',
  } as const;
  const managedBy = (plugin: string, contributionId: string, bindingId: string): LegacyManagedBy => ({ plugin, contributionId, bindingId });
  const managedBinding = (id: string, position: number, accountRef?: string) => ({
    id, position, name: 'chatgpt-oauth',
    ...(accountRef === undefined ? {} : { options: { accountRef } }), enabled: true,
  });

  /** A schema 18 database whose active revision still stores managed endpoints. */
  function endpointProviderFixture(mutation: { kind: 'none' } | { kind: 'missing-binding' | 'empty-account' | 'unknown-contribution' }
    | { kind: 'unfinished' } = { kind: 'none' }) {
    const db = new Database(':memory:', { strict: true });
    try {
      db.run('PRAGMA foreign_keys=ON');
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 18));
      // The current compiler rejects `managedBy`; the legacy revision is written through the materialization
      // layer directly so hashes, request identity and relation rows stay exactly as an older build left them.
      // The current schema cannot compile the legacy revision; the raw projection is its only readable form.
      const legacyState = () => {
        const audited = auditConfigurationTables(db);
        const raw = readRawActiveAggregate(db);
        return { revision: audited.activeRevision, raw, hash: hashConfigurationContent(raw),
          managedBefore: db.query<{ count: number }, []>("SELECT count(*) AS count FROM upstreams WHERE json_extract(policy_json,'$.managedBy') IS NOT NULL").get()!.count };
      };
      const commitRaw = (aggregate: unknown, mutationId: string, targetSlots: readonly number[] = []) => {
        const current = readHistoricalFixtureSnapshot(db, 18);
        const typed = aggregate as ConfigurationAggregate;
        const prepared = {
          managementProvider: null, mutationId, expectedRevision: current.revision, aggregate: typed,
          kind: 'config' as const, createdAt: current.revision, targetSlots,
          contentHash: hashConfigurationContent(typed),
          requestHash: hashConfigurationRequest({ kind: 'config', expected_revision: current.revision,
            aggregate: typed, target_worker_slots: targetSlots, management_provider: null }),
        };
        db.transaction(() => {
          commitTransaction(db, prepared, {}, current, false);
          if (targetSlots.length === 0) finalizeOfflineOperation(db, mutationId, current.revision);
        }).immediate();
      };
      const codexUpstream = (overrides: Partial<Record<string, unknown>> = {}) => ({
        id: PROVIDER_IDS.codexUpstream, position: 0, target: 'https://chatgpt.com', weight: 100, priority: 1, is_disabled: false,
        description: 'team account',
        managedBy: managedBy('chatgpt-oauth', 'chatgpt', PROVIDER_IDS.codexBinding),
        plugins: [managedBinding(PROVIDER_IDS.codexBinding, 0, 'acct-codex'),
          { id: PROVIDER_IDS.auditBinding, position: 1, name: 'audit', options: { level: 'info' }, enabled: true }],
        ...overrides,
      });
      const siwcUpstream = (overrides: Partial<Record<string, unknown>> = {}) => ({
        id: PROVIDER_IDS.siwcUpstream, position: 1, target: 'https://api.openai.com', weight: 100, priority: 1, is_disabled: false,
        managedBy: managedBy('chatgpt-oauth', 'chatgpt-siwc', PROVIDER_IDS.siwcBinding),
        plugins: [managedBinding(PROVIDER_IDS.siwcBinding, 0, 'acct-siwc')], ...overrides,
      });
      const upstreamCodex = () => ({
        id: PROVIDER_IDS.upstreamCodex, position: 2, target: 'https://chatgpt.com', weight: 50, priority: 1, is_disabled: false,
        managedBy: managedBy('chatgpt-oauth', 'upstream', PROVIDER_IDS.upstreamBinding),
        plugins: [managedBinding(PROVIDER_IDS.upstreamBinding, 0, 'acct-upstream')],
      });
      const customUpstream = (overrides: Partial<Record<string, unknown>> = {}) => ({
        id: PROVIDER_IDS.customUpstream, position: 0, target: 'https://pool.example.com', weight: 100, priority: 1, is_disabled: true,
        managedBy: managedBy('custom-provider', 'pool', PROVIDER_IDS.customBinding),
        plugins: [{ id: PROVIDER_IDS.customBinding, position: 0, name: 'custom-provider', options: { accountRef: 'pool-a' }, enabled: true }],
        ...overrides,
      });
      // Activations are stored and read back sorted by plugin name, exactly as the previous compiler normalized them.
      const base = {
        plugin_activations: [{ plugin_name: 'audit' }, { plugin_name: 'chatgpt-oauth' }, { plugin_name: 'custom-provider' }],
        logical_configuration: {
          services: [{ id: IDS.service, position: 0, name: 'primary',
            endpoints: [codexUpstream(), siwcUpstream(), upstreamCodex()], plugins: [] }],
          routes: [{ id: IDS.directRoute, position: 0, path: '/pool', endpoints: [customUpstream()], plugins: [] }],
          plugins: [],
        },
      };
      let legacy: unknown = base;
      if (mutation.kind === 'missing-binding') {
        legacy = { ...base, logical_configuration: { ...base.logical_configuration,
          services: [{ ...base.logical_configuration.services[0], endpoints: [codexUpstream({ plugins: [] })] }] } };
      } else if (mutation.kind === 'empty-account') {
        legacy = { ...base, logical_configuration: { ...base.logical_configuration,
          services: [{ ...base.logical_configuration.services[0], endpoints: [siwcUpstream({
            plugins: [managedBinding(PROVIDER_IDS.siwcBinding, 0, '')] })] }] } };
      } else if (mutation.kind === 'unknown-contribution') {
        legacy = { ...base, logical_configuration: { ...base.logical_configuration,
          services: [{ ...base.logical_configuration.services[0], endpoints: [upstreamCodex()] }],
          routes: [{ ...base.logical_configuration.routes[0],
            endpoints: [customUpstream({ managedBy: managedBy('chatgpt-oauth', 'chatgpt-other', PROVIDER_IDS.customBinding),
              plugins: [{ id: PROVIDER_IDS.customBinding, position: 0, name: 'chatgpt-oauth', options: { accountRef: 'pool-a' }, enabled: true }] })] }] } };
      }
      if (mutation.kind === 'unfinished') {
        // A publication frozen by the previous runtime for the current epoch owns the latest revision.
        commitRaw(base, 'legacy-pending', [0]);
        db.run("UPDATE configuration_operations SET state='committed',plugin_catalog_hash=? WHERE mutation_id='legacy-pending'",
          [REDACTION_CATALOG_HASH]);
      } else {
        commitRaw(legacy, 'legacy-managed', []);
      }
      return { db, beforeUpgrade: legacyState() };
    } catch (error) {
      db.close(true);
      throw error;
    }
  }

  test('lifts managed endpoints into provider references once and keeps bindings, policies and identities', () => {
    const { db, beforeUpgrade } = endpointProviderFixture();
    try {
      expect(beforeUpgrade.managedBefore).toBe(4);
      const history = db.query('SELECT * FROM configuration_revisions ORDER BY revision').all();
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 21 });
      const upgraded = readRepositorySnapshot(db);
      expect(upgraded.revision).toBe(beforeUpgrade.revision + 1);
      expect(upgraded.content_hash).toBe(hashConfigurationContent(upgraded.aggregate));
      const { services, routes } = upgraded.aggregate.logical_configuration;
      const endpoints = services[0]!.endpoints;
      expect(endpoints).toHaveLength(3);
      expect(endpoints[0]).toMatchObject({ id: PROVIDER_IDS.codexUpstream, target: 'https://chatgpt.com', weight: 100, priority: 1,
        description: 'team account', provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-codex' },
        plugins: [{ id: PROVIDER_IDS.auditBinding, position: 0, name: 'audit', options: { level: 'info' }, enabled: true }] });
      expect(endpoints[0]).not.toHaveProperty('managedBy');
      expect(endpoints[1]).toMatchObject({ id: PROVIDER_IDS.siwcUpstream, target: 'https://api.openai.com',
        provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'siwc', ref: 'acct-siwc' }, plugins: [] });
      expect(endpoints[2]).toMatchObject({ id: PROVIDER_IDS.upstreamCodex, target: 'https://chatgpt.com', weight: 50,
        provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-upstream' }, plugins: [] });
      const routeEndpoint = 'endpoints' in routes[0]! ? routes[0]!.endpoints![0]! : undefined;
      expect(routeEndpoint).toMatchObject({ id: PROVIDER_IDS.customUpstream, target: 'https://pool.example.com', is_disabled: true,
        provider: { plugin: 'custom-provider', provider: 'pool', profile: 'default', ref: 'pool-a' }, plugins: [] });
      expect(db.query("SELECT count(*) AS count FROM upstreams WHERE json_extract(policy_json,'$.managedBy') IS NOT NULL").get())
        .toEqual({ count: 0 });
      expect(db.query('SELECT count(*) AS count FROM plugin_bindings WHERE plugin_name=?', ['chatgpt-oauth']).get())
        .toEqual({ count: 0 });
      expect(db.query('SELECT count(*) AS count FROM plugin_bindings WHERE plugin_name=?', ['custom-provider']).get())
        .toEqual({ count: 0 });
      // Earlier revisions stay auditable bytes and never load as the current configuration.
      expect(db.query('SELECT * FROM configuration_revisions WHERE revision<=? ORDER BY revision').all(beforeUpgrade.revision))
        .toEqual(history);
      const again = readRepositorySnapshot(db);
      migrateConfigurationDatabase(db);
      expect(readRepositorySnapshot(db)).toEqual(again);
      expect(db.query('SELECT count(*) AS count FROM configuration_operations').get()).toEqual({ count: 2 });
      verifyRepositoryIntegrity(db);
    } finally { db.close(true); }
  });

  test('upgrades a schema 18 file in place and reopens it without another revision', () => {
    const source = endpointProviderFixture();
    const root = mkdtempSync(join(tmpdir(), 'bungee-endpoint-provider-upgrade-'));
    tempRoots.push(root);
    const dbPath = join(root, 'config.db');
    try {
      const serialized = source.db.serialize();
      writeFileSync(dbPath, serialized);
    } finally { source.db.close(true); }
    const upgraded = ConfigRepository.open(dbPath);
    let expected: ReturnType<ConfigRepository['getSnapshot']>;
    try {
      expect(upgraded.getDatabase().query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 21 });
      const { services } = upgraded.getSnapshot().aggregate.logical_configuration;
      expect(services[0]!.endpoints.map(({ provider }) => provider?.profile)).toEqual(['codex', 'siwc', 'codex']);
      expected = upgraded.getSnapshot();
    } finally { upgraded.close(); }
    const reopened = ConfigRepository.open(dbPath);
    try {
      expect(reopened.getSnapshot()).toEqual(expected);
      expect(reopened.getDatabase().query('SELECT count(*) AS count FROM configuration_operations').get()).toEqual({ count: 2 });
    } finally { reopened.close(); }
  });

  test('refuses unusable managed endpoints and an unfinished publication without changing schema 18', () => {
    for (const kind of ['missing-binding', 'empty-account', 'unknown-contribution', 'unfinished'] as const) {
      const legacy = endpointProviderFixture({ kind });
      try {
        expect(() => migrateConfigurationDatabase(legacy.db)).toThrow(expect.objectContaining({ code: 'migration_failed' }));
        expect(legacy.db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 18 });
        // The refused upgrade leaves the legacy revision, its raw projection and every marker untouched.
        expect(auditConfigurationTables(legacy.db).activeRevision).toBe(legacy.beforeUpgrade.revision);
        expect(hashConfigurationContent(readRawActiveAggregate(legacy.db))).toBe(legacy.beforeUpgrade.hash);
        expect(readRawActiveAggregate(legacy.db)).toEqual(legacy.beforeUpgrade.raw);
        expect(legacy.db.query('SELECT count(*) AS count FROM upstreams WHERE json_extract(policy_json,\'$.managedBy\') IS NOT NULL').get())
          .toEqual({ count: legacy.beforeUpgrade.managedBefore });
      } finally { legacy.db.close(true); }
    }
  });

  test.each([1, 16 * 1024 * 1024, 100 * 1024 * 1024])('persists WS message bytes %p through export snapshots and reopening', (limit) => {
    const { repository, dbPath } = openFileRepository();
    const aggregate = { ...EMPTY_AGGREGATE, logical_configuration: {
      ...EMPTY_AGGREGATE.logical_configuration, websocket_max_message_bytes: limit,
    } };
    expect(repository.commit(command('ws-message-limit', 1, aggregate)).kind).toBe('committed');
    const expected = { revision: 2, content_hash: hashConfigurationContent(aggregate), aggregate };
    expect(repository.getSnapshot()).toEqual(expected);
    const reopened = ConfigRepository.open(dbPath);
    try { expect(reopened.getSnapshot()).toEqual(expected); } finally { reopened.close(); }
  });

  test('upgrades schema 6 without rewriting revisions and rejects invalid stored WS message sizes', () => {
    const db = new Database(':memory:', { strict: true });
    try {
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.filter(migration => migration.version <= 6));
      const before = db.query('SELECT * FROM configuration_revisions').all();
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT * FROM configuration_revisions').all()).toEqual(before);
      expect(readRepositorySnapshot(db).aggregate).toEqual(EMPTY_AGGREGATE);
      expect(db.query('SELECT websocket_max_message_bytes FROM settings').get()).toEqual({ websocket_max_message_bytes: null });
      for (const value of [0, -1, 1.5, 2147483648, 'invalid']) {
        expect(() => db.run('UPDATE settings SET websocket_max_message_bytes=?', [value])).toThrow();
      }
      migrateConfigurationDatabase(db);
    } finally { db.close(); }
  });


  test.each([512, 1024, null])('persists WebSocket admission %p through revision snapshots and reopening', (limit) => {
    const { repository, dbPath } = openFileRepository();
    const aggregate = { ...EMPTY_AGGREGATE, logical_configuration: {
      ...EMPTY_AGGREGATE.logical_configuration, websocket_max_connections: limit,
    } };
    expect(repository.commit(command('ws-limit', 1, aggregate)).kind).toBe('committed');
    const expected = { revision: 2, content_hash: hashConfigurationContent(aggregate), aggregate };
    expect(repository.getSnapshot()).toEqual(expected);
    const reopened = ConfigRepository.open(dbPath);
    try { expect(reopened.getSnapshot()).toEqual(expected); } finally { reopened.close(); }
  });

  test('upgrades the prior schema without rewriting its active snapshot and rejects illegal stored WS limits', () => {
    const db = new Database(':memory:', { strict: true });
    try {
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.filter(migration => migration.version <= 5));
      const before = db.query('SELECT * FROM configuration_revisions').all();
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT * FROM configuration_revisions').all()).toEqual(before);
      expect(readRepositorySnapshot(db).aggregate).toEqual(EMPTY_AGGREGATE);
      expect(db.query('SELECT websocket_max_connections_json FROM settings').get()).toEqual({ websocket_max_connections_json: null });
      for (const value of ['0', '-1', '1.5', '2147483648', '"512"', 'true', '{}', ' 512', '1e2']) {
        expect(() => db.run('UPDATE settings SET websocket_max_connections_json=?', [value])).toThrow();
      }
      migrateConfigurationDatabase(db);
    } finally { db.close(); }
  });

  test('persists publication policy as part of the revision and content hash', () => {
    const { repository } = openRepository();
    const aggregate: ConfigurationAggregate = {
      logical_configuration: {
        publication: {
          drain_start_timeout_ms: 300_000,
          drain_timeout_ms: 5_000,
          worker_exit_timeout_ms: 600_000,
        },
        services: [], routes: [], plugins: [],
      },
      plugin_activations: [],
    };

    const result = repository.commit(command('publication-policy', 1, aggregate));

    expect(result.kind).toBe('committed');
    expect(repository.getSnapshot()).toEqual({
      revision: 2,
      content_hash: hashConfigurationContent(aggregate),
      aggregate,
    });
    expect(repository['db'].query<{ publication_json: string | null }, []>(
      'SELECT publication_json FROM settings WHERE id=1',
    ).get()?.publication_json).toBe(canonicalJson(aggregate.logical_configuration.publication));
    const roundTripped = parseNormalizeCompileAggregate(JSON.parse(JSON.stringify(aggregate)));
    expect(roundTripped).toEqual({ ok: true, value: aggregate });
    if (roundTripped.ok) expect(hashConfigurationContent(roundTripped.value)).toBe(hashConfigurationContent(aggregate));
  });

  test('opens a real file with verified connection invariants and an anonymous empty revision', () => {
    // Given / When
    const { repository, dbPath } = openFileRepository({}, true);
    const snapshot = repository.getSnapshot();
    const inspector = new Database(dbPath, { readonly: true, strict: true });
    const connection = repository['db'];
    const readPragma = <Row>(sql: string): Row | null => {
      const statement = connection.prepare<Row, []>(sql);
      try {
        return statement.get();
      } finally {
        statement.finalize();
      }
    };
    const pragmas = {
      journalMode: readPragma<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode,
      synchronous: readPragma<{ synchronous: number }>('PRAGMA synchronous')?.synchronous,
      foreignKeys: readPragma<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys,
      busyTimeout: readPragma<{ timeout: number }>('PRAGMA busy_timeout')?.timeout,
      revisions: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_revisions').get()?.count,
      migrations: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM schema_migrations').get()?.count,
      stateColumns: inspector.query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('configuration_state') ORDER BY cid",
      ).all().map(({ name }) => name),
    };
    inspector.close(true);

    // Then
    expect(snapshot).toEqual({
      revision: 1,
      content_hash: 'sha256:940d0b92023c44d9446da69bcd50f522cccd62a4e6dae6e0b1cc582ea2fa03e1',
      aggregate: EMPTY_AGGREGATE,
    });
    expect(pragmas).toEqual({
      journalMode: 'delete',
      synchronous: 2,
      foreignKeys: 1,
      busyTimeout: 5000,
      revisions: 1,
      migrations: CONFIG_MIGRATIONS.length,
      stateColumns: ['id', 'schema_version', 'active_revision', 'created_at', 'updated_at'],
    });
  });

  test('reopens an initialized database without creating another revision', () => {
    // Given
    const { repository, dbPath } = openFileRepository();
    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);

    // When
    const reopened = openOfflineConfigurationRepository(dbPath);
    repositories.push(reopened);

    // Then
    expect(reopened.getSnapshot().revision).toBe(1);
  });
});

describe('ConfigRepository normalized commits', () => {
  test('terminalizes control readiness from every active phase without changing worker rows', () => {
    for (const phase of ['committed', 'publishing', 'draining'] as const) {
      const disk = phase === 'draining' ? openFileRepository() : undefined;
      const { repository } = disk ?? openRepository();
      const mutationId = `control-readiness-${phase}`;
      const committed = repository.commit(command(mutationId, 1, EMPTY_AGGREGATE, 'config', 1_700_000_000_001, [0]));
      expect(committed.kind).toBe('committed');
      if (committed.kind !== 'committed') continue;
      repository.claimPublicationTarget(`sha256:${'d'.repeat(64)}`, 1_700_000_000_001);
      if (phase !== 'committed') repository.beginPublication(mutationId, 1_700_000_000_002);
      if (phase === 'draining') {
        repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', 1_700_000_000_003);
        repository.recordWorkerResult(mutationId, 0, {
          kind: 'converged', attempt_no: 1, applied_revision: 2,
        }, 1_700_000_000_004);
        settleWorkerLaunch(repository, mutationId, 0, 1, 1_700_000_000_005);
        repository.markDraining(mutationId, 1_700_000_000_005);
        repository.beginDrainingRecovery(mutationId, 0, 1_700_000_000_006);
        settleWorkerLaunch(repository, mutationId, 0, 2, 1_700_000_000_006);
      }
      const before = repository.getOperationState(mutationId);
      const terminal = repository.finalizePublication(mutationId, {
        outcome: 'degraded', error_code: 'control_readiness_failed', error_detail: 'control plane unavailable', recovery_disposition: 'retryable',
      }, 1_700_000_000_007);

      expect(terminal).toMatchObject({
        state: 'degraded', result_status: 202,
        error_code: 'control_readiness_failed', error_detail: 'control plane unavailable',
      });
      expect(repository.getOperationState(mutationId)?.workers).toEqual(before?.workers);
      expect(repository.getCurrentOperationState()?.operation).toEqual(terminal);
      const recoveryId = repository['db'].query<{ readonly recovery_id: string }, [string]>(
        'SELECT recovery_id FROM configuration_recoveries WHERE source_mutation_id=?',
      ).get(mutationId)?.recovery_id;
      if (recoveryId !== undefined) repository.stopRecovery(
        recoveryId, 0, 'deterministic_control_failure', 'stopped', 1_700_000_000_008,
      );
      expect(repository.finalizePublication(mutationId, {
        outcome: 'degraded', error_code: 'control_readiness_failed', error_detail: 'control plane unavailable', recovery_disposition: 'retryable',
      }, 1_700_000_000_008)).toEqual(terminal);
      expect(() => repository.finalizePublication(mutationId, {
        outcome: 'degraded', error_code: 'control_readiness_failed', error_detail: 'different detail', recovery_disposition: 'retryable',
      }, 1_700_000_000_008)).toThrow(ConfigRepositoryError);
      if (disk) {
        repository.close();
        repositories.splice(repositories.indexOf(repository), 1);
        const reopened = openOfflineConfigurationRepository(disk.dbPath);
        repositories.push(reopened);
        expect(reopened.getOperationState(mutationId)?.workers).toEqual(before?.workers);
        expect(reopened.getCurrentOperationState()?.operation).toEqual(terminal);
        expect(() => verifySchemaFingerprint(reopened['db'])).not.toThrow();
        expect(reopened['db'].query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        expect(reopened['db'].query<Record<string, unknown>, []>('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(reopened.commit(command(`${mutationId}-next`, 2, EMPTY_AGGREGATE, 'config', 1_700_000_000_009, [0])).kind)
          .toBe('committed');
      } else {
        expect(repository.commit(command(`${mutationId}-next`, 2, EMPTY_AGGREGATE, 'config', 1_700_000_000_009, [0])).kind)
          .toBe('committed');
      }
    }
  });

  test('round-trips a rich aggregate and stores only deterministic normalized rows', () => {
    // Given
    const aggregate = richAggregateWithLogLevel('debug');
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });

    // When
    const result = repository.commit(command('rich-commit', 1, aggregate));
    const inspector = repository.getDatabase();
    const servicePolicy = inspector.query<{ policy_json: string }, []>('SELECT policy_json FROM services').get()?.policy_json;
    const upstreamPolicy = inspector.query<{ policy_json: string }, [string]>(
      'SELECT policy_json FROM upstreams WHERE id=?',
    ).get(IDS.serviceUpstream)?.policy_json;
    const tableColumns = inspector.query<{ name: string }, []>(`SELECT p.name FROM sqlite_master AS m,
      pragma_table_info(m.name) AS p WHERE m.type='table'`).all().map(({ name }) => name);
    const rows = {
      services: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM services').get()?.count,
      routes: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM routes').get()?.count,
      upstreams: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM upstreams').get()?.count,
      bindings: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM plugin_bindings').get()?.count,
      activations: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM plugin_activations').get()?.count,
    };

    // Then
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(result.snapshot).toEqual({
      revision: 2,
      content_hash: hashConfigurationContent(aggregate),
      aggregate,
    });
    expect(result.operation).toMatchObject({
      mutation_id: 'rich-commit', expected_revision: 1, committed_revision: 2,
      request_hash: hashConfigurationRequest({ kind: 'config', expected_revision: 1, aggregate, target_worker_slots: [0] }),
      state: 'pending', result_status: null, error_code: null,
    });
    expect(rows).toEqual({ services: 1, routes: 2, upstreams: 2, bindings: 4, activations: 2 });
    expect(servicePolicy).toBe('{}');
    expect(upstreamPolicy).toBe('{"description":"service owner","request":{"headers":{"add":{"authorization":"secret"}}}}');
    expect(tableColumns).not.toContain('aggregate');
    expect(tableColumns).not.toContain('config_json');
  });

  test('commits the exact empty configuration snapshot and pending worker state', () => {
    // Given
    const { repository } = openRepository();

    // When
    const result = repository.commit(command('empty-config', 1, EMPTY_AGGREGATE));

    // Then
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(result.snapshot).toEqual({
      revision: 2, content_hash: hashConfigurationContent(EMPTY_AGGREGATE), aggregate: EMPTY_AGGREGATE,
    });
    expect(result.operation).toMatchObject({ mutation_id: 'empty-config', committed_revision: 2, target_worker_count: 1 });
    expect(repository.getOperationState('empty-config')?.workers).toEqual([
      expect.objectContaining({ worker_slot: 0, target_revision: 2, state: 'pending' }),
    ]);
    expect(countsDb(repository.getDatabase())).toEqual({ revisions: 2, operations: 1, services: 0 });
  });

  test('returns stale without reserving the mutation id and lets invalid reuse beat stale', () => {
    // Given
    const aggregate = richAggregate();
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    expect(repository.commit(command('first', 1, aggregate)).kind).toBe('committed');

    // When
    const stale = repository.commit(command('stale', 1, aggregate));
    const reused = repository.commit(command('first', 1, richAggregateWithLogLevel('warn')));

    // Then
    expect(stale).toEqual({ kind: 'stale_revision', expected_revision: 1, active_revision: 2 });
    expect(reused).toEqual({ kind: 'idempotency_key_reused', mutation_id: 'first' });
    expect(countsDb(repository.getDatabase())).toEqual({ revisions: 2, operations: 1, services: 1 });
  });

  test('returns the original operation for duplicate retries before and after a later commit', () => {
    // Given
    const aggregate = richAggregate();
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    const firstCommand = command('duplicate', 1, aggregate);
    const committed = repository.commit(firstCommand);

    // When
    const before = repository.commit({ ...firstCommand, created_at: firstCommand.created_at + 10_000 });
    repository.claimPublicationTarget(`sha256:${'d'.repeat(64)}`, firstCommand.created_at);
    repository.beginPublication('duplicate', firstCommand.created_at + 1);
    repository.beginWorkerAttempt('duplicate', 0, 0, 'initial', firstCommand.created_at + 2);
    repository.recordWorkerResult('duplicate', 0, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, firstCommand.created_at + 3);
    settleWorkerLaunch(repository, 'duplicate', 0, 1, firstCommand.created_at + 4);
    repository.finalizePublication('duplicate', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'failed', recovery_disposition: 'retryable',
    }, firstCommand.created_at + 4);
    const duplicateRecoveryId = repository['db'].query<{ readonly recovery_id: string }, [string]>(
      'SELECT recovery_id FROM configuration_recoveries WHERE source_mutation_id=?',
    ).get('duplicate')?.recovery_id;
    if (duplicateRecoveryId !== undefined) repository.stopRecovery(
      duplicateRecoveryId, 0, 'deterministic_worker_rejection', 'stopped', firstCommand.created_at + 5,
    );
    const later = repository.commit(command('later', 2, richAggregateWithLogLevel('warn')));
    const after = repository.commit({ ...firstCommand, created_at: firstCommand.created_at + 20_000 });

    // Then
    expect(committed.kind).toBe('committed');
    expect(before.kind).toBe('duplicate');
    expect(later.kind).toBe('committed');
    expect(after.kind).toBe('duplicate');
    if (before.kind === 'duplicate' && after.kind === 'duplicate') {
      expect(before.operation.committed_revision).toBe(2);
      expect(before.operation.state).toBe('pending');
      expect(after.operation).toMatchObject({
        mutation_id: before.operation.mutation_id,
        committed_revision: before.operation.committed_revision,
        state: 'degraded',
      });
      expect(Object.hasOwn(before, 'snapshot')).toBe(false);
      expect(Object.hasOwn(after, 'snapshot')).toBe(false);
    }
  });

  test('treats aggregate, kind, and expected revision changes as idempotency key reuse', () => {
    // Given
    const aggregate = richAggregate();
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    expect(repository.commit(command('identity', 1, aggregate)).kind).toBe('committed');

    // When / Then
    expect(repository.commit(command('identity', 1, richAggregateWithLogLevel('warn')))).toEqual({
      kind: 'idempotency_key_reused', mutation_id: 'identity',
    });
    expect(repository.commit(command('identity', 1, aggregate, 'admin_state'))).toEqual({
      kind: 'idempotency_key_reused', mutation_id: 'identity',
    });
    expect(repository.commit(command('identity', 2, aggregate))).toEqual({
      kind: 'idempotency_key_reused', mutation_id: 'identity',
    });
  });

  test('builds a committed result without rereading active state after its transaction', () => {
    // Given
    const aggregate = richAggregate();
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    Object.defineProperty(repository, 'getSnapshot', { value: () => { throw new Error('post-commit reread'); } });

    // When
    const result = repository.commit(command('prepared-result', 1, aggregate));

    // Then
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(result.snapshot).toEqual({
      revision: 2,
      content_hash: hashConfigurationContent(aggregate),
      aggregate,
    });
  });

  test('keeps a later commit valid when it omits global auth', () => {
    // Given
    const initial = richAggregate();
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    expect(repository.commit(command('initial-auth', 1, initial)).kind).toBe('committed');
    repository.claimPublicationTarget(`sha256:${'d'.repeat(64)}`, 1_700_000_000_000);
    repository.beginPublication('initial-auth', 1_700_000_000_001);
    repository.beginWorkerAttempt('initial-auth', 0, 0, 'initial', 1_700_000_000_002);
    repository.recordWorkerResult('initial-auth', 0, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, 1_700_000_000_003);
    settleWorkerLaunch(repository, 'initial-auth', 0, 1, 1_700_000_000_004);
    repository.finalizePublication('initial-auth', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'failed', recovery_disposition: 'retryable',
    }, 1_700_000_000_004);
    const authRecoveryId = repository['db'].query<{ readonly recovery_id: string }, [string]>(
      'SELECT recovery_id FROM configuration_recoveries WHERE source_mutation_id=?',
    ).get('initial-auth')?.recovery_id;
    if (authRecoveryId !== undefined) repository.stopRecovery(
      authRecoveryId, 0, 'deterministic_worker_rejection', 'stopped', 1_700_000_000_005,
    );
    const { auth, ...withoutAuth } = initial.logical_configuration;
    const later = { ...initial, logical_configuration: withoutAuth };

    // When
    const result = repository.commit(command('without-auth', 2, later));

    // Then
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(Object.hasOwn(result.snapshot.aggregate.logical_configuration, 'auth')).toBe(false);
  });

  test('reopens plugin-bound materialization structurally without a schema catalog', () => {
    // Given
    const aggregate = richAggregate();
    const { repository, dbPath } = openFileRepository({ compileOptions: COMPILE_OPTIONS });
    const committed = repository.commit(command('catalog', 1, aggregate));
    expect(committed.kind).toBe('committed');
    expect(repository.getSnapshot().aggregate).toEqual(aggregate);
    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);

    // When
    const reopened = openOfflineConfigurationRepository(dbPath);
    repositories.push(reopened);

    // Then
    const snapshot = reopened.getSnapshot();
    expect(snapshot.aggregate).toEqual(aggregate);
    expect(validateSnapshotWithPlugins(snapshot, COMPILE_OPTIONS)).toEqual(snapshot);
    expect(() => validateSnapshotWithPlugins(snapshot, {
      pluginSchemas: new Map([['audit', []], ['installed-only', []]]),
    })).toThrow(ConfigRepositoryError);
  });

  test('rejects a Service timeout field before writing a new configuration', () => {
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    const current = repository.getSnapshot();
    const invalid = structuredClone(richAggregate()) as unknown as {
      logical_configuration: { services: Array<Record<string, unknown>> };
    };
    invalid.logical_configuration.services[0]!.timeouts = { connect_ms: 100, send_ms: 200, read_ms: 300 };

    expect(() => repository.commit(command('reject-service-timeouts', 1, invalid as unknown as ConfigurationAggregate)))
      .toThrow(ConfigRepositoryError);
    expect(repository.getSnapshot()).toEqual(current);
    expect(countsDb(repository.getDatabase())).toEqual({ revisions: 1, operations: 0, services: 0 });
  });

  test('commits the Route first-response timeout contract', () => {
    const aggregate = richAggregate();
    const logical = structuredClone(aggregate.logical_configuration);
    const serviceRoute = logical.routes.find((route) => route.id === IDS.serviceRoute);
    if (!serviceRoute) throw new Error('service route fixture missing');
    Object.assign(serviceRoute, { timeouts: { request_ms: 2000, first_response_ms: 1000 } });
    const next: ConfigurationAggregate = { ...aggregate, logical_configuration: logical };
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });

    const invalid = structuredClone(next);
    const invalidRoute = invalid.logical_configuration.routes.find((route) => route.id === IDS.serviceRoute);
    if (!invalidRoute) throw new Error('service route fixture missing');
    Object.assign(invalidRoute, { timeouts: { request_ms: 2000, first_response_ms: 2001 } });
    expect(() => repository.commit(command('route-first-response-invalid', 1, invalid))).toThrow(ConfigRepositoryError);
    expect(repository.getSnapshot().revision).toBe(1);

    const result = repository.commit(command('route-first-response', 1, next));
    expect(result.kind).toBe('committed');
    if (result.kind === 'committed') {
      expect(result.snapshot.aggregate.logical_configuration.routes.find((route) => route.id === IDS.serviceRoute)?.timeouts)
        .toEqual({ request_ms: 2000, first_response_ms: 1000 });
    }
  });

  test('structurally commits plugin bindings without a catalog but applies one when configured', () => {
    // Given
    const aggregate = richAggregate();
    const { repository: structural } = openRepository();
    const { repository: catalogValidated } = openRepository({ compileOptions: COMPILE_OPTIONS });
    const invalidOptions = {
      ...aggregate,
      logical_configuration: {
        ...aggregate.logical_configuration,
        plugins: [{ ...aggregate.logical_configuration.plugins[0], options: { level: 'verbose' } }],
      },
    };

    // When / Then
    expect(structural.commit(command('structural-plugin', 1, aggregate)).kind).toBe('committed');
    expect(() => catalogValidated.commit(command('catalog-plugin', 1, invalidOptions))).toThrow(ConfigRepositoryError);
    expect(countsDb(catalogValidated.getDatabase()).operations).toBe(0);
  });

  test('rolls back deletes, revision, operation, and state when the injected transaction seam fails', () => {
    // Given
    const aggregate = richAggregate();
    const failure = new Error('injected transaction failure');
    let reachedTransactionStage = false;
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS, faultInjection: (stage) => {
      if (stage !== 'after_materialization') return;
      reachedTransactionStage = true;
      throw failure;
    } });
    expect(repository.getDatabase().query<{ version: number; name: string }, []>(
      'SELECT version,name FROM schema_migrations WHERE version=1',
    ).get()).toEqual({ version: 1, name: 'current_storage_baseline' });
    expect(repository.getDatabase().query<{ name: string }, []>("PRAGMA table_info('settings')")
      .all().map(({ name }) => name)).toContain('publication_json');

    // When
    let thrown: unknown;
    try {
      repository.commit(command('rollback', 1, aggregate));
    } catch (error) {
      thrown = error;
    }

    // Then
    expect(reachedTransactionStage).toBe(true);
    expectRepositoryError(thrown, 'repository_failure');
    if (!(thrown instanceof ConfigRepositoryError)) return;
    expect(thrown.cause).toBe(failure);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(countsDb(repository.getDatabase())).toEqual({ revisions: 1, operations: 0, services: 0 });
  });

  test('rejects malformed commands and invalid aggregates before writing', () => {
    // Given
    const { repository } = openRepository();
    const malformed = command(' bad', 1, EMPTY_AGGREGATE);
    const invalidAggregate = {
      ...command('invalid-aggregate', 1, EMPTY_AGGREGATE),
      aggregate: { ...EMPTY_AGGREGATE, logical_configuration: { services: 'bad', routes: [], plugins: [] } },
    };

    // When / Then
    expect(() => Reflect.apply(repository.commit, repository, [malformed])).toThrow(ConfigRepositoryError);
    expect(() => Reflect.apply(repository.commit, repository, [invalidAggregate])).toThrow(ConfigRepositoryError);
    expect(countsDb(repository.getDatabase())).toEqual({ revisions: 1, operations: 0, services: 0 });
  });

  test('two repository connections observe commits and enforce sequential CAS', () => {
    // Given
    const aggregate = richAggregate();
    const { repository: first, dbPath } = openFileRepository({ compileOptions: COMPILE_OPTIONS });
    const second = openOfflineConfigurationRepository(dbPath, { compileOptions: COMPILE_OPTIONS });
    repositories.push(second);

    // When
    const committed = first.commit(command('writer-one', 1, aggregate));
    const stale = second.commit(command('writer-two', 1, aggregate));

    // Then
    expect(committed.kind).toBe('committed');
    expect(second.getSnapshot().revision).toBe(1);
    expect(stale).toEqual({ kind: 'stale_revision', expected_revision: 1, active_revision: 2 });
  });

  test('classifies SQLite base, extended, and unrelated error codes', () => {
    const withCode = (code: string): Error => Object.assign(new Error(code), { code });
    const withErrno = (errno: number): Error => Object.assign(new Error(String(errno)), { errno });

    expect(isSqliteBusyError(withCode('SQLITE_BUSY'))).toBe(true);
    expect(isSqliteBusyError(withCode('SQLITE_LOCKED'))).toBe(true);
    expect(isSqliteBusyError(withCode('SQLITE_BUSY_RECOVERY'))).toBe(true);
    expect(isSqliteBusyError(withCode('SQLITE_LOCKED_SHAREDCACHE'))).toBe(true);
    expect(isSqliteBusyError(withErrno(261))).toBe(true);
    expect(isSqliteBusyError(withErrno(262))).toBe(true);
    expect(isSqliteBusyError(withErrno(19))).toBe(false);
    expect(isSqliteBusyError(withCode('SQLITE_CONSTRAINT'))).toBe(false);
  });

  test('keeps DELETE-journal reader snapshots stable while a writer waits', async () => {
    const { repository, dbPath } = openFileRepository();
    const oldSnapshot = repository.getSnapshot();
    const writer = openProtocolChild(CONSISTENT_READ_WRITER_CHILD, dbPath);
    const writerLines = createJsonLineReader(writer.stdout);
    const writerStderr = new Response(writer.stderr).text();
    let reader: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
    try {
      expect(await writerLines()).toEqual({ event: 'ready' });
      reader = openProtocolChild(CONSISTENT_READ_READER_CHILD, dbPath);
      const readerLines = createJsonLineReader(reader.stdout);
      const readerStderr = new Response(reader.stderr).text();
      expect(await readerLines()).toMatchObject({ event: 'ready', snapshot: oldSnapshot, deferred: true, inTransaction: true });

      await sendChildCommand(writer, 'commit');
      expect(await writerLines()).toEqual({ event: 'attempting' });
      await sendChildByte(reader, 'p');
      expect(await readerLines()).toMatchObject({ event: 'stable', snapshot: oldSnapshot, inTransaction: true });
      expect(writer.exitCode).toBeNull();

      await sendChildByte(reader, 'r');
      expect(await readerLines()).toEqual({ event: 'released' });
      expect(await writerLines()).toEqual({ event: 'done', kind: 'committed' });
      expect(await writer.exited).toBe(0);
      expect(await reader.exited).toBe(0);
      expect(await writerStderr).toBe('');
      expect(await readerStderr).toBe('');
    } finally {
      if (writer.exitCode === null) writer.kill();
      if (reader?.exitCode === null) reader.kill();
    }

    const reopened = openOfflineConfigurationRepository(dbPath); repositories.push(reopened);
    const fresh = reopened.getSnapshot();
    expect(fresh.revision).toBe(2);
    expect(fresh.aggregate.logical_configuration.log_level).toBe('warn');
    expect(repository['db'].inTransaction).toBe(false);
  }, { timeout: 30_000 });

  test('returns repository_failure for a blocked consistent read and recovers the same connection', () => {
    const { repository, dbPath } = openFileRepository();
    const blocker = new Database(dbPath, { create: false, readwrite: true, strict: true });
    repository['db'].run('PRAGMA busy_timeout = 1');
    blocker.run('BEGIN EXCLUSIVE');

    let thrown: unknown;
    try {
      repository.getOperation('missing');
    } catch (error) {
      thrown = error;
    }
    expectRepositoryError(thrown, 'repository_failure');
    if (thrown instanceof ConfigRepositoryError) {
      expect(isSqliteBusyError(thrown.cause)).toBe(true);
      expect(thrown.cause).toMatchObject({ code: expect.stringMatching(/^SQLITE_(BUSY|LOCKED)/) });
    }
    expect(repository['db'].inTransaction).toBe(false);

    blocker.run('ROLLBACK');
    blocker.close(true);
    repository['db'].run('PRAGMA busy_timeout = 5000');
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.commit(command('after-read-busy', 1, EMPTY_AGGREGATE)).kind).toBe('committed');
    expect(repository['db'].inTransaction).toBe(false);
  });

  test('serializes concurrent initial opens and migrations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bungee-concurrent-migration-'));
    tempRoots.push(root);
    const dbPath = join(root, 'config.db');
    const outcomes = await Promise.all([runConcurrentOpenChild(dbPath), runConcurrentOpenChild(dbPath)]);

    expect(outcomes).toEqual([{ ok: true, revision: 1 }, { ok: true, revision: 1 }]);
    const repository = openOfflineConfigurationRepository(dbPath);
    repositories.push(repository);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository['db'].inTransaction).toBe(false);
  }, { timeout: 30_000 });

  test('classifies SQLite busy errors and keeps the repository usable after release', () => {
    const { repository, dbPath } = openFileRepository();
    const blocker = new Database(dbPath, { create: false, readwrite: true, strict: true });
    repository['db'].run('PRAGMA busy_timeout = 1');
    blocker.run('BEGIN IMMEDIATE');

    let thrown: unknown;
    try {
      repository.commit(command('busy', 1, EMPTY_AGGREGATE));
    } catch (error) {
      thrown = error;
    }
    expectRepositoryError(thrown, 'repository_failure');
    expect(thrown).toMatchObject({ cause: expect.any(Error) });
    expect(repository['db'].inTransaction).toBe(false);

    blocker.run('ROLLBACK');
    blocker.close(true);
    repository['db'].run('PRAGMA busy_timeout = 5000');
    expect(repository.commit(command('after-busy', 1, EMPTY_AGGREGATE)).kind).toBe('committed');
    expect(repository['db'].inTransaction).toBe(false);
  });

});

describe('ConfigRepository schema enforcement and corruption handling', () => {
  function expectCorruptMaterializations(mutations: readonly string[],
    { disableForeignKeys = false, ignoreChecks = false }: { disableForeignKeys?: boolean; ignoreChecks?: boolean } = {},
  ): void {
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    expect(repository.commit(command('corrupt-materialization', 1, richAggregate())).kind).toBe('committed');
    const connection = repository.getDatabase();
    if (disableForeignKeys) connection.run('PRAGMA foreign_keys=OFF');
    for (const sql of mutations) {
      connection.run('SAVEPOINT corruption');
      try {
        if (ignoreChecks) connection.run('PRAGMA ignore_check_constraints=ON');
        connection.run(sql);
        if (ignoreChecks) connection.run('PRAGMA ignore_check_constraints=OFF');
        expect(() => repository.verify()).toThrow(ConfigRepositoryError);
      } finally {
        connection.exec('ROLLBACK TO corruption; RELEASE corruption');
      }
    }
    if (disableForeignKeys) connection.run('PRAGMA foreign_keys=ON');
    expect(() => repository.verify()).not.toThrow();
  }

  test('routine reads avoid database page scans while explicit integrity checks still run them', () => {
    const { repository } = openRepository();
    const db = repository.getDatabase();
    const prepare = db.prepare.bind(db);
    const scanFailure = new Error('database page scan unavailable');
    const intercept = spyOn(db, 'prepare').mockImplementation((sql: string, ...args: any[]) => {
      if (sql === 'PRAGMA integrity_check') throw scanFailure;
      return prepare(sql, ...args);
    });
    try {
      expect(repository.getSnapshot().revision).toBe(1);
      expect(repository.getCurrentRecovery()).toBeNull();
      expect(() => verifyRepositoryIntegrity(db)).toThrow(scanFailure.message);
    } finally {
      intercept.mockRestore();
    }
  });

  test('creates STRICT tables whose checks and concrete foreign keys reject invalid writes', () => {
    // Given
    const { repository } = openRepository();
    const inspector = repository.getDatabase();
    inspector.run('PRAGMA foreign_keys = ON');
    inspector.run('PRAGMA busy_timeout = 5000');
    const tables = inspector.query<{ name: string; strict: number }, []>(`SELECT name,strict FROM pragma_table_list
      WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'`).all();

    // When / Then
    expect(tables).toContainEqual({ name: 'runtime_cutovers', strict: 1 });
    expect(tables.every(({ strict }) => strict === 1)).toBe(true);
    expect(() => inspector.run(`INSERT INTO services (id,position,name,policy_json)
      VALUES ('10000000-0000-4000-8000-000000000099','wrong','bad','{}')`)).toThrow();
    expect(() => inspector.run(`INSERT INTO configuration_revisions
      (revision,content_hash,kind,created_at) VALUES (2,'sha256:ABC','config',1)`)).toThrow();
    expect(() => inspector.run('INSERT INTO configuration_request_logs_default (id,settled_revision) VALUES (1,2)')).toThrow();
    expect(() => inspector.run(`INSERT INTO service_references
      (id,owner_kind,owner_service_id,route_id,position,service_id,weight,priority,is_disabled)
      VALUES ('50000000-0000-4000-8000-000000000099','route',NULL,'20000000-0000-4000-8000-000000000099',0,
        '10000000-0000-4000-8000-000000000099',100,1,0)`)).toThrow();
    expect(() => inspector.run(`INSERT INTO upstreams
      (id,owner_kind,service_id,route_id,position,target,weight,priority,is_disabled,policy_json)
      VALUES ('30000000-0000-4000-8000-000000000099','service',NULL,NULL,0,'https://bad',1,1,0,'{}')`)).toThrow();
    expect(() => inspector.run(`INSERT INTO plugin_bindings
      (id,scope_kind,scope_owner,service_id,route_id,upstream_id,position,plugin_name,options_json,enabled)
      VALUES ('40000000-0000-4000-8000-000000000099','service','missing',NULL,NULL,NULL,0,'audit',NULL,1)`)).toThrow();
    expect(() => inspector.run(`INSERT INTO plugin_activations (plugin_name) VALUES ('Bad Name')`)).toThrow();
    expect(() => inspector.run(`INSERT INTO plugin_activations (plugin_name) VALUES ('bad/name')`)).toThrow();
    expect(() => inspector.run(`INSERT INTO configuration_revisions
      (revision,content_hash,kind,created_at) VALUES (9007199254740992,
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','config',1)`)).toThrow();
    expect(() => inspector.run(`INSERT INTO services (id,position,name,policy_json)
      VALUES ('10000000-0000-4000-8000-000000000098',9007199254740992,'unsafe','{}')`)).toThrow();
    expect(() => inspector.run(`INSERT INTO configuration_publication_candidate_evidence
      (mutation_id,worker_slot,attempt_no,exit_kind,cleanup,updated_at)
      VALUES ('missing-owner',0,0,'exited','released',1)`)).toThrow();

  });

  test('enforces safe integer bounds on every persisted repository integer contract', () => {
    // Given
    const { repository } = openRepository({ compileOptions: COMPILE_OPTIONS });
    repository.commit(command('integer-checks', 1, richAggregate()));
    const inspector = repository.getDatabase();
    inspector.run('PRAGMA foreign_keys=ON');
    inspector.run(`INSERT INTO configuration_operation_workers
      (mutation_id,worker_slot,target_revision,attempt_no,last_begin_previous_attempt_no,last_begin_reason,
       state,applied_revision,last_error,updated_at)
      VALUES ('integer-checks',9,2,0,NULL,NULL,'pending',NULL,NULL,1700000000001)`);
    const unsafe = '9007199254740992';
    const mutations = [
      `UPDATE configuration_state SET active_revision=${unsafe}`,
      `UPDATE configuration_revisions SET revision=${unsafe} WHERE revision=2`,
      `UPDATE configuration_revisions SET created_at=${unsafe} WHERE revision=2`,
      `UPDATE configuration_operations SET expected_revision=${unsafe}`,
      `UPDATE configuration_operations SET committed_revision=${unsafe}`,
      `UPDATE configuration_operations SET created_at=${unsafe},updated_at=${unsafe}`,
      `UPDATE configuration_operation_workers SET worker_slot=${unsafe}`,
      `UPDATE configuration_operation_workers SET attempt_no=${unsafe}`,
      `UPDATE services SET position=${unsafe}`,
      `UPDATE routes SET position=${unsafe}`,
      `UPDATE upstreams SET position=${unsafe}`,
      `UPDATE plugin_bindings SET position=${unsafe}`,
    ] as const;

    // When / Then
    for (const sql of mutations) expect(() => inspector.run(sql)).toThrow();
    expect(() => inspector.run(`INSERT INTO configuration_operation_workers
      (mutation_id,worker_slot,target_revision,attempt_no,last_begin_previous_attempt_no,last_begin_reason,
       state,applied_revision,last_error,updated_at)
      VALUES ('integer-checks',10,${unsafe},0,NULL,NULL,'pending',NULL,NULL,1700000000001)`)).toThrow();

  });

  test('fails closed when persisted positions and operation metadata are not safe integers', () => {
    // Given
    const corruptions = [
      'UPDATE services SET position=9007199254740992',
      'UPDATE configuration_operations SET expected_revision=9007199254740992',
      'UPDATE configuration_operations SET created_at=9007199254740992,updated_at=9007199254740992',
    ] as const;
    const { repository, dbPath } = openFileRepository({ compileOptions: COMPILE_OPTIONS });
    expect(repository.commit(command('safe-integers', 1, richAggregate())).kind).toBe('committed');
    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);

    const corruptor = new Database(dbPath, { readwrite: true, strict: true });
    try {
      corruptor.run('PRAGMA ignore_check_constraints=ON');
      corruptor.run(corruptions[0]);
    } finally { corruptor.close(true); }
    expect(() => openOfflineConfigurationRepository(dbPath, { compileOptions: COMPILE_OPTIONS })).toThrow(ConfigRepositoryError);

    const { repository: memory } = openRepository({ compileOptions: COMPILE_OPTIONS });
    expect(memory.commit(command('safe-integers', 1, richAggregate())).kind).toBe('committed');
    const db = memory.getDatabase();
    for (const sql of corruptions.slice(1)) {
      withCorruptedSnapshot(db, sql, () => expect(() => verifyAndReadRepositorySnapshot(db)).toThrow(ConfigRepositoryError));
    }
  });

  test('fails closed when constrained normalized row values are corrupted', () => {
    // Given
    const corruptions = [
      "UPDATE upstreams SET owner_kind='other'",
      'UPDATE upstreams SET is_disabled=2',
      'UPDATE upstreams SET weight=1e999',
      "UPDATE plugin_bindings SET scope_kind='other'",
      'UPDATE plugin_bindings SET enabled=2',
      "UPDATE plugin_bindings SET plugin_name='Invalid Name'",
      "UPDATE services SET id='not-a-uuid'",
    ] as const;

    // When / Then
    expectCorruptMaterializations(corruptions, { disableForeignKeys: true, ignoreChecks: true });
  });

  test('fails closed on unconsumed relation rows at every owner scope', () => {
    // Given
    const mutations = [
      `INSERT INTO upstreams
        (id,owner_kind,service_id,route_id,position,target,weight,priority,is_disabled,policy_json)
        VALUES ('30000000-0000-4000-8000-000000000099','route',NULL,'${IDS.serviceRoute}',99,'https://ignored.example.com',1,1,0,'{}')`,
      `INSERT INTO plugin_bindings
        (id,scope_kind,scope_owner,service_id,route_id,upstream_id,position,plugin_name,options_json,enabled)
        VALUES ('40000000-0000-4000-8000-000000000091','service','10000000-0000-4000-8000-000000000099','10000000-0000-4000-8000-000000000099',NULL,NULL,1,'audit',NULL,1)`,
      `INSERT INTO plugin_bindings
        (id,scope_kind,scope_owner,service_id,route_id,upstream_id,position,plugin_name,options_json,enabled)
        VALUES ('40000000-0000-4000-8000-000000000092','route','20000000-0000-4000-8000-000000000099',NULL,'20000000-0000-4000-8000-000000000099',NULL,1,'audit',NULL,1)`,
      `INSERT INTO plugin_bindings
        (id,scope_kind,scope_owner,service_id,route_id,upstream_id,position,plugin_name,options_json,enabled)
        VALUES ('40000000-0000-4000-8000-000000000093','upstream','30000000-0000-4000-8000-000000000099',NULL,NULL,'30000000-0000-4000-8000-000000000099',1,'audit',NULL,1)`,
    ] as const;

    // When / Then
    expectCorruptMaterializations(mutations, { disableForeignKeys: true });
  });

  test('fails closed when policy JSON contains materialized reserved keys', () => {
    // Given
    const mutations = [
      `UPDATE services SET policy_json='{"endpoints":[],"id":"shadow"}'`,
      `UPDATE routes SET policy_json='{"path":"/shadow","plugins":[]}'`,
      `UPDATE upstreams SET policy_json='{"target":"https://shadow.example.com","weight":9}'`,
    ] as const;

    // When / Then
    expectCorruptMaterializations(mutations);
  });

  test('fails closed when any persisted JSON text is not exactly canonical', () => {
    // Given
    const mutations = [
      `UPDATE settings SET auth_json='{ "tokens": ["literal-token"], "enabled": true }'`,
      `UPDATE settings SET logging_json='{"body":{"retention_days":3,"max_size":2048,"enabled":true}}'`,
      `UPDATE services SET policy_json='{"health_check": {"enabled":true}}'`,
      `UPDATE routes SET policy_json='{"retry":{"max_retries":2,"enabled":true}}' WHERE id='${IDS.serviceRoute}'`,
      `UPDATE upstreams SET policy_json='{"headers":{"add":{"authorization":"secret"}},"description":"service owner"}' WHERE id='${IDS.serviceUpstream}'`,
      `UPDATE plugin_bindings SET options_json='{ "level": "info" }' WHERE options_json IS NOT NULL`,
    ] as const;

    // When / Then
    expectCorruptMaterializations(mutations);
  });

  test('rejects revision increment beyond the JavaScript safe integer range without writes', () => {
    // Given
    const { repository } = openRepository();
    const corruptor = repository.getDatabase();
    corruptor.run(`INSERT INTO configuration_revisions (revision,content_hash,kind,created_at)
      VALUES (9007199254740991,'sha256:940d0b92023c44d9446da69bcd50f522cccd62a4e6dae6e0b1cc582ea2fa03e1','config',1)`);
    corruptor.run('UPDATE configuration_state SET active_revision=9007199254740991 WHERE id=1');

    // When / Then
    expect(() => repository.commit(command('revision-overflow', Number.MAX_SAFE_INTEGER, EMPTY_AGGREGATE))).toThrow(ConfigRepositoryError);
    expect(countsDb(repository.getDatabase()).revisions).toBe(2);
  });

  test('fails closed when normalized JSON no longer matches its committed hash', () => {
    // Given
    const { repository, dbPath } = openFileRepository({ compileOptions: COMPILE_OPTIONS });
    repository.commit(command('corrupt-policy-source', 1, richAggregate()));
    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);
    const corruptor = new Database(dbPath, { readwrite: true, strict: true });
    corruptor.run(`UPDATE services SET policy_json='{"health_check":{"enabled":true}}'`);
    corruptor.close(true);

    // When / Then
    expect(() => openOfflineConfigurationRepository(dbPath, { compileOptions: COMPILE_OPTIONS })).toThrow(ConfigRepositoryError);
  });

  test('fails closed for malformed JSON, FK mismatch, and invalid migration history', () => {
    // Given
    const corruptions = [
      "PRAGMA ignore_check_constraints=ON; UPDATE settings SET auth_json='{' WHERE id=1",
      'UPDATE configuration_state SET active_revision=99 WHERE id=1',
      "UPDATE configuration_revisions SET content_hash='sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE revision=1",
      "INSERT INTO configuration_revisions(revision,content_hash,kind,created_at) VALUES (2,'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','config',1)",
      `UPDATE schema_migrations SET version=${CONFIG_MIGRATIONS.length + 1} WHERE version=2`,
      `INSERT INTO schema_migrations(version,name) VALUES (${CONFIG_MIGRATIONS.length + 1},'future')`,
      "UPDATE schema_migrations SET name='wrong-prefix' WHERE version=1",
    ] as const;
    const root = mkdtempSync(join(tmpdir(), 'bungee-config-repository-corrupt-'));
    tempRoots.push(root);
    const dbPath = join(root, 'config.db');

    // When / Then
    for (const sql of [corruptions[0], ...corruptions.slice(4)]) {
      copyFileSync(templateDbPath, dbPath);
      const corruptor = new Database(dbPath, { readwrite: true, strict: true });
      try { corruptor.run(sql); } finally { corruptor.close(true); }
      try {
        openOfflineConfigurationRepository(dbPath);
        throw new Error('corrupt database unexpectedly opened');
      } catch (error) {
        expectRepositoryError(error, 'schema_corrupt');
      }
    }

    const { repository } = openRepository();
    const db = repository.getDatabase();
    for (const sql of corruptions.slice(1, 4)) {
      withCorruptedSnapshot(db, sql, () => {
        expect(() => verifyAndReadRepositorySnapshot(db)).toThrow(expect.objectContaining({ code: 'schema_corrupt' }));
      });
    }
  });
});
