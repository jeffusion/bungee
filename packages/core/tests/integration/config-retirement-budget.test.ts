import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigRepository } from '../../src/config-storage';
import { CONFIG_MIGRATIONS, migrateConfigurationDatabase } from '../../src/config-storage/migrations';
import { verifySchemaFingerprint } from '../../src/config-storage/schema-fingerprint';
import { CONFIG_SCHEMA_STATEMENTS } from '../../src/config-storage/schema';
import { KERNEL_CLOCK_DOMAIN } from '../../src/master-runtime/kernel-monotonic-clock';
import { settleWorkerLaunch } from '../helpers/worker-launch';

let templateRoot: string;
let templateDbPath: string;
beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'bungee-retirement-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
});
afterAll(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

function fixture(fromEmpty = false) {
  const directory = mkdtempSync(join(tmpdir(), 'bungee-retirement-store-'));
  const path = join(directory, 'config.db');
  if (!fromEmpty) copyFileSync(templateDbPath, path);
  return { directory, path, repository: ConfigRepository.open(path) };
}
const BOOT = 'kernel-monotonic-v1:linux:11111111-1111-4111-8111-111111111111';
const CATALOG = `sha256:${'a'.repeat(64)}` as const;

test('cleanup retry acceptance survives reopen and cannot change attempt identity or deadlines',()=>{
  const {directory,path,repository}=fixture(); const requestId=randomUUID();
  try {
    repository.commit({mutation_id:'cleanup-request',expected_revision:1,kind:'config',created_at:1,target_worker_slots:[],
      aggregate:{logical_configuration:{services:[],routes:[],plugins:[]},plugin_activations:[]}});
    repository.claimPublicationTarget(CATALOG,2);
    repository.beginPublication('cleanup-request',2);repository.markDraining('cleanup-request',3);
    const member={identity:{master_generation:randomUUID(),worker_instance_id:randomUUID(),worker_slot:0},boot_nonce:randomUUID(),pid:123,
      private_port:4567,revision:1,content_hash:repository.getSnapshot().content_hash,plugin_catalog_hash:repository.getSnapshot().content_hash,
      publication:null,guard:null,drain_id:randomUUID(),deadline_boot_id:BOOT,start_deadline_ns:'987654321'};
    repository.freezePublicationRetirement('cleanup-request',0,[member],3);
    repository.stopPublicationRetirement('cleanup-request','exit_unknown',4);
    expect(()=>repository.requestPublicationRetirementRetry(requestId,'cleanup-request',1,5)).toThrow('revision changed');
    const result=repository.requestPublicationRetirementRetry(requestId,'cleanup-request',2,5);
    expect(result).toEqual({request_id:requestId,source_mutation_id:'cleanup-request',target_revision:2,status:'accepted'});
    expect(repository.getPublicationRetirement('cleanup-request')).toMatchObject({state:'pending',members:[{start_deadline_ns:'987654321'}]});
    repository.stopPublicationRetirement('cleanup-request','exit_unknown',6);
    expect(repository.requestPublicationRetirementRetry(requestId,'cleanup-request',2,7)).toEqual(result);
    expect(repository.getPublicationRetirement('cleanup-request')?.state).toBe('stopped');
    expect(repository.getOperation('cleanup-request')?.drain_recovery_generation).toBe(0);
    repository.close();const reopened=ConfigRepository.open(path);
    try {
      expect(reopened.getPublicationRetirementRetry(requestId)).toEqual(result);
      expect(reopened.requestPublicationRetirementRetry(requestId,'cleanup-request',2,8)).toEqual(result);
      expect(()=>reopened.requestPublicationRetirementRetry(requestId,'another-operation',2,8)).toThrow('identity was reused');
    } finally {reopened.close();}
  } finally {try{repository.close();}catch{}rmSync(directory,{recursive:true,force:true});}
});

test('migration 2 rollback and reopen preserve multiple operation, worker and recovery histories', () => {
  const { directory, path, repository } = fixture(true);
  let db: Database | null = null;
  try {
    // Build representative business history through the actual repository API.
    for (let round = 0; round < 2; round += 1) {
      const now = 1_700_000_000_000 + round * 10_000;
      const mutation = `migration-history-${round}`;
      expect(repository.commit({ mutation_id: mutation, expected_revision: round + 1, kind: 'config', created_at: now,
        target_worker_slots: [0, 1], aggregate: { logical_configuration: { services: [], routes: [], plugins: [],
          auth: { enabled: true, tokens: [`fixture-token-${round}`] } }, plugin_activations: [] } }).kind).toBe('committed');
      repository.appendServingSnapshot(repository.getSnapshot(), repository.getSnapshot().content_hash);
      repository.claimPublicationTarget(CATALOG, now + 1);
      repository.beginPublication(mutation, now + 1);
      for (const slot of [0, 1]) {
        repository.beginWorkerAttempt(mutation, slot, 0, 'initial', now + 2);
      }
      for (const slot of [0, 1]) {
        repository.recordWorkerResult(mutation, slot, slot === 0
          ? { kind: 'failed', attempt_no: 1, error: 'fixture rejection' }
          : { kind: 'converged', attempt_no: 1, applied_revision: round + 2 }, now + 3);
        settleWorkerLaunch(repository, mutation, slot, 1, now + 4);
      }
      repository.finalizePublication(mutation, { outcome: 'degraded', error_code: 'replacement_convergence_failed',
        error_detail: 'fixture rejection', recovery_disposition: 'retryable' }, now + 4);
      const automatic = repository.getCurrentRecovery();
      if (automatic === null) throw new Error('automatic recovery missing');
      repository.claimRecoveryAttempt(automatic.recovery_id, 0, now + 1_000);
      repository.scheduleRecoveryRetry(automatic.recovery_id, 1, now + 2_000, now + 1_001);
      repository.claimRecoveryAttempt(automatic.recovery_id, 1, now + 2_000);
      repository.stopRecovery(automatic.recovery_id, 2, 'deterministic_worker_rejection', 'fixture stop', now + 2_001);
      const manual = randomUUID();
      repository.createManualRecovery(manual, mutation, round + 2, now + 2_002);
      repository.claimRecoveryAttempt(manual, 0, now + 2_003);
      repository.succeedRecovery(manual, 1, 'target_serving', 'fixture succeeded', now + 2_004);
    }
    repository.close();
    db = new Database(path, { readwrite: true, strict: true });
    // Remove the later schema additions around unchanged baseline business rows.
    db.transaction((baseline: Database) => {
      baseline.run('ALTER TABLE settings DROP COLUMN websocket_max_message_bytes');
      baseline.run('ALTER TABLE settings DROP COLUMN websocket_max_connections_json');
      baseline.run('DROP TABLE service_references');
      baseline.run('DROP TABLE routes');
      baseline.run(CONFIG_SCHEMA_STATEMENTS.find(statement=>statement.startsWith('CREATE TABLE routes'))!);
      baseline.run('DROP TABLE management_protection');
      baseline.run('DROP TRIGGER configuration_operations_freeze_ingress_lock');
      baseline.run('DROP TRIGGER configuration_retirements_freeze_ingress_lock');
      baseline.run('DROP TRIGGER configuration_in_place_publications_freeze_ingress_lock');
      baseline.run('DROP TABLE runtime_publication_ingress_locks');
      baseline.run('DROP TABLE runtime_ingress_locks');
      const operationColumns = 'mutation_id,request_hash,expected_revision,committed_revision,kind,target_worker_count,state,result_status,error_code,error_detail,drain_recovery_generation,last_drain_recovery_previous_generation,created_at,updated_at';
      baseline.run(`CREATE TABLE operations_v1 AS SELECT ${operationColumns} FROM configuration_operations`);
      baseline.run('DROP TABLE configuration_operations');
      baseline.run(CONFIG_SCHEMA_STATEMENTS.find(statement => statement.startsWith('CREATE TABLE configuration_operations'))!);
      for (const trigger of CONFIG_SCHEMA_STATEMENTS.filter(statement =>
        statement.startsWith('CREATE TRIGGER configuration_operations_terminal'))) baseline.run(trigger);
      baseline.run(`INSERT INTO configuration_operations (${operationColumns}) SELECT ${operationColumns} FROM operations_v1`);
      baseline.run('DROP TABLE operations_v1');
      for (const table of ['configuration_in_place_publications', 'ui_menu_layout', 'configuration_request_logs_default', 'configuration_worker_launch_capacity_reclaims', 'configuration_worker_launch_facts', 'configuration_worker_launch_intents', 'configuration_publication_candidate_evidence', 'configuration_retirement_retry_requests','configuration_retirement_evidence', 'configuration_retirements', 'configuration_publication_serving_sets', 'runtime_recovery_tickets', 'runtime_recovery_budget']) {
        baseline.run(`DROP TABLE ${table}`);
      }
      baseline.run('DROP INDEX configuration_recoveries_active_target_revision');
      baseline.run('ALTER TABLE configuration_recoveries DROP COLUMN runtime_epoch');
      baseline.run(CONFIG_SCHEMA_STATEMENTS.find(statement => statement.startsWith('CREATE UNIQUE INDEX configuration_recoveries_active_target_revision'))!);
      baseline.run('DROP TABLE runtime_cutovers');
      baseline.run('DELETE FROM schema_migrations WHERE version>=2');
    })(db);
    verifySchemaFingerprint(db, 1);
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    const columns = new Map(tables.map(table => [table, db!.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all()
      .map(row => row.name).filter(name=>table!=='routes'||name!=='service_id').join(',')]));
    const snapshot = (database: Database) => Object.fromEntries(tables.map(table => [table,
      database.query(`SELECT ${columns.get(table)} FROM ${table}`).all().map(row => JSON.stringify(row)).sort()]));
    const before = snapshot(db);
    expect(db.query('SELECT * FROM configuration_operations').all()).toHaveLength(2);
    expect(db.query('SELECT * FROM configuration_operation_workers').all()).toHaveLength(4);
    expect(db.query('SELECT * FROM configuration_recoveries').all()).toHaveLength(4);
    const broken = { ...CONFIG_MIGRATIONS[1]!, up(database: Database) {
      CONFIG_MIGRATIONS[1]!.up(database);
      database.run("UPDATE configuration_state SET updated_at=updated_at+1 WHERE id=1");
      throw new Error('injected upgrade failure after business write');
    } };
    expect(() => migrateConfigurationDatabase(db!, [CONFIG_MIGRATIONS[0]!, broken])).toThrow('migration failed');
    expect(snapshot(db)).toEqual(before);
    verifySchemaFingerprint(db, 1);
    db.close(); db = null;
    const upgraded = ConfigRepository.open(path);
    try {
      const actual = snapshot(upgraded.getDatabase());
      // Only the migration ledger gains an entry; all existing business/history rows remain byte-for-byte equivalent.
      expect({ ...actual, schema_migrations: before.schema_migrations } as Record<string, unknown>).toEqual(before as Record<string, unknown>);
      expect(upgraded.getSnapshot().revision).toBe(3);
      upgraded.verify();
    } finally { upgraded.close(); }
    const reopened = ConfigRepository.open(path);
    try { expect({ ...snapshot(reopened.getDatabase()), schema_migrations: before.schema_migrations } as Record<string, unknown>).toEqual(before as Record<string, unknown>); reopened.verify(); expect(reopened.getRuntimeRecoveryBudget().tickets).toBe(0); }
    finally { reopened.close(); }
  } finally { db?.close(); try { repository.close(); } catch {} rmSync(directory, { recursive: true, force: true }); }
});

test('retirement membership and confirmed exit stay immutable across stopped retries and reopen', () => {
  const { directory, path, repository } = fixture();
  try {
    repository.commit({ mutation_id: 'retirement', expected_revision: 1, kind: 'config', created_at: 1, target_worker_slots: [],
      aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
    const instance = randomUUID();
    const member = { identity: { master_generation: randomUUID(), worker_instance_id: instance, worker_slot: 0 },
      boot_nonce: randomUUID(), pid: 123, private_port: 4567, revision: 1, content_hash: repository.getSnapshot().content_hash,
      plugin_catalog_hash: repository.getSnapshot().content_hash, publication: null, guard: null,
      drain_id: randomUUID(), deadline_boot_id: BOOT, start_deadline_ns: '987654321' };
    repository.claimPublicationTarget(CATALOG, 1);
    repository.freezePublicationRetirement('retirement', 0, [member], 1);
    expect(() => repository.freezePublicationRetirement('retirement', 0, [{ ...member, start_deadline_ns: '987654322' }], 2)).toThrow('already frozen');
    repository.recordPublicationRetirementEvidence('retirement', instance, 'unknown', 'unknown', 2);
    repository.stopPublicationRetirement('retirement', 'exit_unknown', 3);
    const resumed = repository.retryPublicationRetirement('retirement', 4);
    expect(resumed.members[0]?.start_deadline_ns).toBe('987654321');
    expect(repository.getOperation('retirement')?.drain_recovery_generation).toBe(0);
    expect(() => repository.markPublicationRetirementReleased('retirement', 5)).toThrow('every durable exit fence');
    repository.recordPublicationRetirementEvidence('retirement', instance, 'confirmed', 'unknown', 5);
    expect(() => repository.recordPublicationRetirementEvidence('retirement', instance, 'live', 'success', 6)).toThrow('cannot be revoked');
    repository.markPublicationRetirementReleased('retirement', 6);
    repository.close();
    const reopened = ConfigRepository.open(path);
    expect(reopened.getRetiredWorkerInstanceIds()).toEqual([instance]);
    expect(reopened.getPublicationRetirement('retirement')).toMatchObject({ state: 'released', evidence: [{ exit_state: 'confirmed', cleanup_state: 'unknown' }] });
    reopened.close();
  } finally { try { repository.close(); } catch {} rmSync(directory, { recursive: true, force: true }); }
});

test('restart budget is durable, idempotent, bounded and independent of config revision', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bungee-restart-budget-')); const path = join(directory, 'config.db');
  let repository = ConfigRepository.open(path);
  const owner = randomUUID(); const sample = (seconds: number) => ({ owner, boot_id: BOOT, monotonic_ns: (BigInt(seconds) * 1_000_000_000n).toString() });
  try {
    const first = randomUUID();
    expect(repository.consumeRuntimeRecoveryRestartTicket(first, sample(0)).tickets).toBe(1);
    expect(repository.consumeRuntimeRecoveryRestartTicket(first, sample(0)).tickets).toBe(1);
    expect(repository.getRuntimeRecoveryStartupGate(sample(1))).toMatchObject({ kind: 'waiting', remaining_ms: 4_000 });
    repository.close(); repository = ConfigRepository.open(path);
    expect(repository.getRuntimeRecoveryBudget().tickets).toBe(1);
    expect(repository.getRuntimeRecoveryStartupGate(sample(5))).toMatchObject({ kind: 'ready' });
    expect(repository.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample(5)).tickets).toBe(2);
    expect(repository.consumeRuntimeRecoveryRestartTicket(first, sample(6)).tickets).toBe(2);
    expect(repository.getRuntimeRecoveryStartupGate(sample(34))).toMatchObject({ kind: 'waiting', remaining_ms: 1_000 });
    expect(repository.getRuntimeRecoveryStartupGate(sample(35))).toMatchObject({ kind: 'ready' });
    repository.close();
    const backend = ConfigRepository.open(path);
    try { expect(() => backend.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample(35))).toThrow('budget is exhausted'); } finally { backend.close(); }
    expect(repository.getSnapshot().revision).toBe(1);
  } finally { repository.close(); rmSync(directory, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== 'linux').each(['idle', 'draining', 'draining-with-rotated-key', 'unattested'] as const)(
  'restart budget checks host identity and preserves ticket history across reboots with %s storage', state => {
    const { directory, path, repository: opened } = fixture();
    let repository = opened;
    const ingressPath = join(directory, 'ingress.lock');
    const mountedKey = '/run/secrets/bungee-recovery-host-key';
    const keyPath = join(directory, 'host-key');
    const key = randomBytes(32);
    const successorKey = state === 'draining-with-rotated-key' ? randomBytes(32) : null;
    const draining = state === 'draining' || state === 'draining-with-rotated-key';
    const priorBoot = '11111111-1111-4111-8111-111111111111';
    const secondBoot = '22222222-2222-4222-8222-222222222222';
    const thirdBoot = '33333333-3333-4333-8333-333333333333';
    let kernelBoot = priorBoot;
    let owner = randomUUID();
    const sample = (monotonic_ns: string, boot = kernelBoot) => ({ owner, boot_id: `${KERNEL_CLOCK_DOMAIN}linux:${boot}`, monotonic_ns });
    const resolveFile = <Args extends unknown[]>(args: Args): Args => {
      if (args[0] === mountedKey) args[0] = keyPath;
      return args;
    };
    const { realpathSync, openSync, lstatSync, readFileSync } = fs;
    const fixtures = [
      spyOn(fs, 'realpathSync').mockImplementation(new Proxy(realpathSync, { apply(target, receiver, args) {
        const isHostKey = args[0] === mountedKey;
        const actual = Reflect.apply(target, receiver, resolveFile(args));
        return isHostKey && actual === keyPath ? mountedKey : actual;
      } })),
      spyOn(fs, 'openSync').mockImplementation(new Proxy(openSync, { apply(target, receiver, args) {
        return Reflect.apply(target, receiver, resolveFile(args));
      } })),
      spyOn(fs, 'lstatSync').mockImplementation(new Proxy(lstatSync, { apply(target, receiver, args) {
        return Reflect.apply(target, receiver, resolveFile(args));
      } })),
      spyOn(fs, 'readFileSync').mockImplementation(new Proxy(readFileSync, { apply(target, receiver, args) {
        return args[0] === '/proc/sys/kernel/random/boot_id' && args[1] === 'utf8'
          ? kernelBoot : Reflect.apply(target, receiver, args);
      } })),
    ];
    const bind = () => {
      const lock = fs.statSync(ingressPath, { bigint: true });
      repository.claimController(randomUUID(), 1);
      repository.bindIngressLock(ingressPath, { device: lock.dev.toString(), inode: lock.ino.toString() });
    };
    const stopped = { kind: 'stopped', reason: 'clock_domain_unknown' };
    try {
      fs.writeFileSync(ingressPath, '');
      if (state !== 'unattested') fs.writeFileSync(keyPath, key, { mode: 0o600 });
      bind();
      if (draining) {
        repository.commit({ mutation_id: 'cross-boot-budget', expected_revision: 1, kind: 'config', created_at: 1,
          target_worker_slots: [], aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
        repository.claimPublicationTarget(CATALOG, 2);
        repository.beginPublication('cross-boot-budget', 2);
        repository.markDraining('cross-boot-budget', 3);
        expect(repository.getDatabase().query('SELECT mutation_id FROM runtime_publication_ingress_locks').get()).toEqual({ mutation_id: 'cross-boot-budget' });
      }
      const ticket = randomUUID();
      const original = repository.consumeRuntimeRecoveryRestartTicket(ticket, sample('1000000000000'));
      repository.close();
      kernelBoot = secondBoot;
      owner = randomUUID();
      repository = ConfigRepository.open(path);
      if (state === 'unattested') {
        fs.writeFileSync(keyPath, key, { mode: 0o600 });
        expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toMatchObject(stopped);
        return;
      }
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'))).toMatchObject(stopped);
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000', thirdBoot), ingressPath)).toMatchObject(stopped);
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), path)).toMatchObject(stopped);
      rmSync(keyPath);
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toMatchObject(stopped);
      fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toMatchObject(stopped);
      fs.writeFileSync(keyPath, key);
      repository.getDatabase().run('UPDATE runtime_recovery_budget SET retry_at_ns=? WHERE id=1', ['1005000000001']);
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toMatchObject(stopped);
      repository.getDatabase().run('UPDATE runtime_recovery_budget SET retry_at_ns=? WHERE id=1', [original.retry_at_ns]);
      expect(repository.getRuntimeRecoveryStartupGate(sample('0'), ingressPath)).toMatchObject({ kind: 'waiting', remaining_ms: 5000, budget: original });
      expect(repository.getRuntimeRecoveryStartupGate(sample('4999999999'), ingressPath)).toMatchObject({ kind: 'waiting', remaining_ms: 1 });
      expect(() => repository.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample('4999999999'), ingressPath)).toThrow('backoff has not elapsed');
      expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toEqual({ kind: 'ready', budget: original });
      expect(repository.getDatabase().query('SELECT ticket_id,boot_id,retry_at_ns FROM runtime_recovery_tickets').all()).toEqual([
        { ticket_id: ticket, boot_id: original.retry_boot_id, retry_at_ns: original.retry_at_ns },
      ]);
      const frozenBinding = () => repository.getDatabase().query('SELECT * FROM runtime_publication_ingress_locks').get();
      const frozen = frozenBinding();
      if (successorKey !== null) fs.writeFileSync(keyPath, successorKey);
      bind();
      if (successorKey !== null) fs.writeFileSync(keyPath, key);
      if (state === 'idle') {
        repository.close();
        kernelBoot = thirdBoot;
        owner = randomUUID();
        repository = ConfigRepository.open(path);
        expect(repository.getRuntimeRecoveryStartupGate(sample('5000000000'), ingressPath)).toEqual({ kind: 'ready', budget: original });
        bind();
      }
      const successor = repository.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample('5000000000'), ingressPath);
      expect(successor.tickets).toBe(2);
      repository.close();
      kernelBoot = state === 'idle' ? '44444444-4444-4444-8444-444444444444' : thirdBoot;
      owner = randomUUID();
      repository = ConfigRepository.open(path);
      if (draining) {
        expect(repository.getOperation('cross-boot-budget')?.state).toBe('draining');
        expect(frozenBinding()).toEqual(frozen);
      }
      if (successorKey !== null) {
        expect(repository.getRuntimeRecoveryStartupGate(sample('30000000000'), ingressPath)).toMatchObject(stopped);
        fs.writeFileSync(keyPath, successorKey);
        expect(repository.getRuntimeRecoveryStartupGate(sample('30000000000'), ingressPath)).toMatchObject(stopped);
        return;
      }
      expect(repository.getRuntimeRecoveryStartupGate(sample('29999999999'), ingressPath)).toEqual({ kind: 'waiting', remaining_ms: 1, budget: successor });
      expect(repository.getRuntimeRecoveryStartupGate(sample('30000000000'), ingressPath)).toEqual({ kind: 'ready', budget: successor });
      expect(() => repository.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample('30000000000'), ingressPath)).toThrow('budget is exhausted');
      fs.renameSync(ingressPath, `${ingressPath}.old`);
      fs.writeFileSync(ingressPath, '');
      expect(repository.getRuntimeRecoveryStartupGate(sample('30000000000'), ingressPath)).toMatchObject(stopped);
    } finally {
      for (const mock of fixtures) mock.mockRestore();
      successorKey?.fill(0);
      key.fill(0);
      repository.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('only continuous healthy samples from one physical owner and kernel clock reset tickets', () => {
  const repository = ConfigRepository.open(':memory:'); const owner = randomUUID();
  const sample = (seconds: number, runtimeOwner = owner, boot = BOOT) => ({ owner: runtimeOwner, boot_id: boot, monotonic_ns: (BigInt(seconds) * 1_000_000_000n).toString() });
  try {
    const first = randomUUID(); const second = randomUUID();
    repository.consumeRuntimeRecoveryRestartTicket(first, sample(0));
    repository.consumeRuntimeRecoveryRestartTicket(second, sample(5));
    expect(repository.consumeRuntimeRecoveryRestartTicket(first, sample(6)).tickets).toBe(2);
    expect(() => repository.consumeRuntimeRecoveryRestartTicket(first, sample(6, randomUUID()))).toThrow('another owner');
    expect(() => repository.consumeRuntimeRecoveryRestartTicket(first, sample(6, owner, 'another-kernel-boot'))).toThrow('kernel boot');
    repository.observeRuntimeRecoveryHealth(sample(5), true);
    repository.observeRuntimeRecoveryHealth(sample(1_805), true); // a gap is not continuous uptime
    expect(repository.getRuntimeRecoveryBudget().tickets).toBe(2);
    for (let second = 1_806; second <= 2_705; second += 60) repository.observeRuntimeRecoveryHealth(sample(second), true);
    repository.observeRuntimeRecoveryHealth(sample(2_706, randomUUID()), true); // normal restart cannot reset
    expect(repository.getRuntimeRecoveryBudget().tickets).toBe(2);
    repository.observeRuntimeRecoveryHealth(sample(10), true); // monotonic rewind begins a fresh window
    expect(repository.getRuntimeRecoveryBudget().tickets).toBe(2);
    for (let second = 70; second <= 1_810; second += 60) repository.observeRuntimeRecoveryHealth(sample(second), true);
    expect(repository.getRuntimeRecoveryBudget().tickets).toBe(0);
    expect(repository.consumeRuntimeRecoveryRestartTicket(first, sample(1_811)).tickets).toBe(0);
    expect(repository.consumeRuntimeRecoveryRestartTicket(second, sample(1_812)).tickets).toBe(0);
    expect(() => repository.consumeRuntimeRecoveryRestartTicket(first, sample(1_813, randomUUID()))).toThrow('another owner');
    expect(repository.consumeRuntimeRecoveryRestartTicket(randomUUID(), sample(1_814)).tickets).toBe(1);
    expect(repository.getDatabase().query('SELECT * FROM runtime_recovery_tickets').all()).toHaveLength(3);
    expect(() => repository.getDatabase().run('DELETE FROM runtime_recovery_tickets WHERE ticket_id=?', [first])).toThrow('immutable');
    expect(() => repository.getDatabase().run('UPDATE runtime_recovery_tickets SET owner=? WHERE ticket_id=?', [randomUUID(), first])).toThrow('immutable');
    expect(repository.getSnapshot().revision).toBe(1);
  } finally { repository.close(); }
});

test('C deadline starts once after handoff and survives stopped retry and reopen',()=>{
  const {directory,path,repository}=fixture();
  try {
    repository.commit({mutation_id:'drain-start',expected_revision:1,kind:'config',created_at:1,target_worker_slots:[],aggregate:{logical_configuration:{services:[],routes:[],plugins:[]},plugin_activations:[]}});
    repository.claimPublicationTarget(CATALOG,2);
    repository.beginPublication('drain-start',2);repository.markDraining('drain-start',3);
    const member={identity:{master_generation:randomUUID(),worker_instance_id:randomUUID(),worker_slot:0},boot_nonce:randomUUID(),pid:123,private_port:4567,revision:1,
      content_hash:repository.getSnapshot().content_hash,plugin_catalog_hash:repository.getSnapshot().content_hash,publication:null,guard:null,
      drain_id:randomUUID(),deadline_boot_id:BOOT,start_deadline_ns:null};
    expect(repository.freezePublicationRetirement('drain-start',0,[member],3).evidence[0]?.start_deadline_ns).toBeNull();
    expect(repository.freezePublicationRetirementDrainStart('drain-start',member.identity.worker_instance_id,BOOT,'123456',4).evidence[0]?.start_deadline_ns).toBe('123456');
    repository.stopPublicationRetirement('drain-start','exit_unknown',5);repository.retryPublicationRetirement('drain-start',6);
    repository.close();const reopened=ConfigRepository.open(path);
    try {
      expect(reopened.freezePublicationRetirementDrainStart('drain-start',member.identity.worker_instance_id,BOOT,'999999',7).evidence[0]).toMatchObject({start_boot_id:BOOT,start_deadline_ns:'123456'});
      expect(()=>reopened.freezePublicationRetirementDrainStart('drain-start',member.identity.worker_instance_id,'foreign-boot','999999',8)).toThrow('drain start is invalid');
    } finally {reopened.close();}
  } finally {try{repository.close();}catch{}rmSync(directory,{recursive:true,force:true});}
});
