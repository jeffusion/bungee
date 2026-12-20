import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ConfigurationAggregate, Sha256Digest } from '@jeffusion/bungee-types';
import { DEFAULT_PUBLICATION_POLICY } from '@jeffusion/bungee-types';
import {
  AsyncConfigRepository,
  CONFIG_MIGRATIONS,
  ConfigRepository,
  ConfigRepositoryError,
  hashConfigurationContent,
  hashConfigurationRequest,
} from '../../src/config-storage';
import { migrateConfigurationDatabase } from '../../src/config-storage/migrations';
import { prepareCommitCommand } from '../../src/config-storage/prepared-command';
import { prepareConfigurationRuntimeCutover } from '../../src/config-storage/config-repository';
import { verifySchemaFingerprint } from '../../src/config-storage/schema-fingerprint';
import { replaceActiveMaterialization } from '../../src/config-storage/materialize';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../helpers/test-budgets';
import { settleWorkerLaunch } from '../helpers/worker-launch';
import { acquireMasterInstanceLock, mintControllerClaimCapability } from '../../src/master-runtime/instance-lock';
import { KERNEL_CLOCK_DOMAIN, readKernelDeadlineClockId } from '../../src/master-runtime/kernel-monotonic-clock';
import { prepareStoppedDockerCutover } from '../../src/master-runtime/runtime-upgrade';
import { armProcessLifetimeGuard, PROCESS_LIFETIME_GUARD_ENV } from '../../src/supervision/process-lifetime-guard';
import { deriveWorkerSupervisionCredential, deriveWorkerSupervisionSeed } from '../../src/supervision/protocol';
import { writeWorkerDescriptor, type WorkerDescriptorBody } from '../../src/supervision/worker-descriptor';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const CREATED_AT = 1_700_000_000_000;
const CATALOG: Sha256Digest = `sha256:${'e'.repeat(64)}`;
const OTHER_CATALOG: Sha256Digest = `sha256:${'f'.repeat(64)}`;
const EMPTY: ConfigurationAggregate = {
  logical_configuration: { services: [], routes: [], plugins: [] },
  plugin_activations: [],
};
const VALUE: ConfigurationAggregate = {
  logical_configuration: { ...EMPTY.logical_configuration, log_level: 'warn' },
  plugin_activations: [],
};

const roots: string[] = [];
const repositories: ConfigRepository[] = [];

function databasePath(): string {
  // The offline cutover uses SQLITE_OPEN_NOFOLLOW, including for parent directories.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'bungee-publication-targets-'));
  roots.push(root);
  return join(root, 'config.db');
}

let templateRoot: string | undefined;
let templateDbPath: string;

beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'bungee-publication-targets-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
});

afterAll(() => {
  if (templateRoot !== undefined) rmSync(templateRoot, { recursive: true, force: true });
});

function open(): { readonly repository: ConfigRepository } {
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  return { repository };
}

function openFileRepository(): { readonly repository: ConfigRepository; readonly dbPath: string } {
  const dbPath = databasePath();
  copyFileSync(templateDbPath, dbPath);
  const repository = ConfigRepository.open(dbPath);
  repositories.push(repository);
  return { repository, dbPath };
}

async function claimFileController(repository: ConfigRepository | AsyncConfigRepository, dbPath: string, id: string) {
  const configLock = await acquireMasterInstanceLock(`${dbPath}.lock`);
  try {
    const accessLock = await acquireMasterInstanceLock(join(dbPath, '..', 'access.db.lock'));
    try {
      return await repository.claimControllerWithCapability(mintControllerClaimCapability(configLock, accessLock), id, CREATED_AT);
    } finally { await accessLock.release(); }
  } finally { await configLock.release(); }
}

function commit(
  repository: ConfigRepository, mutationId: string, expectedRevision: number,
  now = CREATED_AT, slots: readonly number[] = [0],
) {
  return repository.commit({
    mutation_id: mutationId, expected_revision: expectedRevision, aggregate: VALUE,
    kind: 'config', created_at: now, target_worker_slots: slots,
  });
}

function claim(repository: ConfigRepository, now = CREATED_AT) {
  const publication = repository.claimPublicationTarget(CATALOG, now);
  if (publication === null) throw new Error('expected a claimed publication target');
  return publication;
}

function uuid(seed: string): string {
  return `00000000-0000-4000-8000-${seed.padStart(12, '0')}`;
}

function identity(seed: string, slot = 0) {
  return { master_generation: uuid('1'), worker_instance_id: uuid(seed), worker_slot: slot } as const;
}

function guard(workerInstanceId: string, seed: string) {
  return {
    schema: 'bungee-process-lifetime-guard-v1' as const,
    identity: uuid(seed),
    process_instance_id: workerInstanceId,
    path: resolve(`/tmp/guard-${seed}`),
    device: '2049',
    inode: '42',
    host_boot_id: `linux:${uuid('2')}`,
    domain: 'bungee-local-flock' as const,
  };
}

function allocation(mutationId: string, slot = 0, attemptNo = 1) {
  return { mutation_id: mutationId, worker_slot: slot, attempt_no: attemptNo } as const;
}

function signWorker(directory: string, descriptor: WorkerDescriptorBody, rootKey: Uint8Array) {
  const { master_generation, worker_instance_id, worker_slot, boot_nonce } = descriptor;
  const seed = deriveWorkerSupervisionSeed(rootKey, master_generation, worker_instance_id, worker_slot);
  return writeWorkerDescriptor(join(directory, `${worker_instance_id}.json`), descriptor,
    deriveWorkerSupervisionCredential(seed, boot_nonce).process_key);
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('persisted publication targets', () => {
  test('keeps the owner snapshot frozen while newer expectations persist', () => {
    // Given
    const { repository } = open();
    expect(commit(repository, 'owner-r2', 1).kind).toBe('committed');
    const owner = claim(repository);
    repository.beginPublication('owner-r2', CREATED_AT + 1);

    // When
    expect(commit(repository, 'pending-r3', 2, CREATED_AT + 2).kind).toBe('committed');
    expect(commit(repository, 'pending-r4', 3, CREATED_AT + 3).kind).toBe('committed');
    const again = claim(repository, CREATED_AT + 4);

    // Then
    expect(owner.snapshot).toEqual({ revision: 2, content_hash: hashConfigurationContent(VALUE), aggregate: VALUE });
    expect(again.operation).toMatchObject({ mutation_id: 'owner-r2', committed_revision: 2, state: 'publishing' });
    expect(again.snapshot).toEqual(owner.snapshot);
    expect(repository.getSnapshot().revision).toBe(4);
    expect(repository.getOperation('pending-r3')).toMatchObject({ state: 'pending' });
    expect(repository.getOperation('pending-r4')).toMatchObject({ state: 'pending' });
  });

  test('supersedes unclaimed targets at the claim boundary and keeps duplicate identity', () => {
    // Given
    const { repository } = open();
    commit(repository, 'first-r2', 1);
    commit(repository, 'middle-r3', 2, CREATED_AT + 1);

    // When
    const owner = claim(repository, CREATED_AT + 2);
    const duplicate = commit(repository, 'middle-r3', 2, CREATED_AT + 3);

    // Then
    expect(owner.operation).toMatchObject({ mutation_id: 'middle-r3', committed_revision: 3, state: 'committed' });
    expect(repository.getOperation('first-r2')).toMatchObject({
      state: 'superseded', result_status: 409, error_code: 'revision_superseded',
    });
    expect(duplicate).toMatchObject({
      kind: 'duplicate', operation: { mutation_id: 'middle-r3', committed_revision: 3, state: 'committed' },
    });
    expect(repository.getSnapshot().revision).toBe(3);
  });

  test('lets admission preparation win the race against cancellation', () => {
    // Given
    const { repository } = open();
    commit(repository, 'race-r2', 1);
    claim(repository);
    repository.beginPublication('race-r2', CREATED_AT + 1);

    // When
    const decision = repository.enterPublicationPrepare('race-r2', 2, CREATED_AT + 2);

    // Then
    expect(decision).toMatchObject({ kind: 'granted', operation: { prepare_started: true } });
    let captured: unknown;
    try {
      repository.requestPublicationCancellation('race-r2', 2, CREATED_AT + 3);
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(ConfigRepositoryError);
    if (captured instanceof ConfigRepositoryError) expect(captured.code).toBe('cancellation_not_permitted');
    expect(repository.getActivePublication()?.operation).toMatchObject({
      mutation_id: 'race-r2', prepare_started: true, cancel_requested: false,
    });
  });

  test('supersedes a started candidate only after per-attempt exit evidence and then claims the newest target', () => {
    // Given
    const { repository } = open();
    commit(repository, 'cancelled-r2', 1);
    claim(repository);
    repository.beginPublication('cancelled-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('cancelled-r2', 0, 0, 'initial', CREATED_AT + 2);
    commit(repository, 'newest-r3', 2, CREATED_AT + 3);

    // When
    expect(() => repository.confirmPublicationCandidateExited('cancelled-r2', 2, CREATED_AT + 4))
      .toThrow(ConfigRepositoryError);
    const requested = repository.requestPublicationCancellation('cancelled-r2', 2, CREATED_AT + 5);
    const decision = repository.enterPublicationPrepare('cancelled-r2', 2, CREATED_AT + 6);

    // Then
    expect(requested.cancel_requested).toBe(true);
    expect(decision).toEqual({ kind: 'cancelled' });
    expect(repository.getActivePublication()?.operation.mutation_id).toBe('cancelled-r2');
    expect(() => repository.confirmPublicationCandidateExited('cancelled-r2', 2, CREATED_AT + 7))
      .toThrow(ConfigRepositoryError);
    expect(repository.getOutstandingPublicationCandidates()).toEqual([
      expect.objectContaining({ mutation_id: 'cancelled-r2', worker_slot: 0, attempt_no: 1 }),
    ]);
    repository.recordPublicationCandidateExit('cancelled-r2', 2, 0, 1,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 8);
    const terminal = repository.confirmPublicationCandidateExited('cancelled-r2', 2, CREATED_AT + 9);
    expect(terminal).toMatchObject({
      mutation_id: 'cancelled-r2', state: 'superseded', result_status: 409, error_code: 'revision_superseded',
    });
    expect(repository.getOutstandingPublicationCandidates()).toEqual([]);
    expect(repository.getActivePublication()).toBeNull();
    const next = claim(repository, CREATED_AT + 10);
    expect(next.operation).toMatchObject({ mutation_id: 'newest-r3', committed_revision: 3, state: 'committed' });
  });

  test('requires exit evidence for every started attempt and keeps the owner on incomplete proof', () => {
    // Given
    const { repository } = open();
    commit(repository, 'evidence-r2', 1, CREATED_AT, [0, 1]);
    claim(repository);
    repository.beginPublication('evidence-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('evidence-r2', 0, 0, 'initial', CREATED_AT + 2);
    repository.beginWorkerAttempt('evidence-r2', 1, 0, 'initial', CREATED_AT + 2);
    repository.requestPublicationCancellation('evidence-r2', 2, CREATED_AT + 3);

    // When / Then
    expect(() => repository.recordPublicationCandidateExit('evidence-r2', 2, 0, 2,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    expect(() => repository.recordPublicationCandidateExit('evidence-r2', 2, 0, 0,
      { kind: 'not_started' }, CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    repository.recordPublicationCandidateExit('evidence-r2', 2, 0, 1,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 4);
    expect(() => repository.confirmPublicationCandidateExited('evidence-r2', 2, CREATED_AT + 5))
      .toThrow(ConfigRepositoryError);
    expect(repository.getActivePublication()?.operation).toMatchObject({
      mutation_id: 'evidence-r2', state: 'publishing', cancel_requested: true,
    });

    repository.recordPublicationCandidateExit('evidence-r2', 2, 1, 1,
      { kind: 'not_started' }, CREATED_AT + 5);
    expect(repository.confirmPublicationCandidateExited('evidence-r2', 2, CREATED_AT + 6))
      .toMatchObject({ state: 'superseded', result_status: 409 });
  });

  test('re-checks the durable latest target inside the prepare transaction', () => {
    // Given
    const { repository } = open();
    commit(repository, 'stale-r2', 1);
    claim(repository);
    repository.beginPublication('stale-r2', CREATED_AT + 1);
    commit(repository, 'newest-r3', 2, CREATED_AT + 2);

    // When
    const decision = repository.enterPublicationPrepare('stale-r2', 2, CREATED_AT + 3);

    // Then
    expect(decision).toEqual({ kind: 'cancelled' });
    expect(repository.getOperation('stale-r2')).toMatchObject({
      state: 'publishing', prepare_started: false, cancel_requested: true,
    });
    expect(repository.confirmPublicationCandidateExited('stale-r2', 2, CREATED_AT + 4))
      .toMatchObject({ state: 'superseded' });
  });

  test('blocks claims after a stopped safety-unknown recovery', () => {
    // Given
    const { repository } = open();
    commit(repository, 'unknown-r2', 1);
    claim(repository);
    repository.beginPublication('unknown-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('unknown-r2', 0, 0, 'initial', CREATED_AT + 2);
    repository.fenceWorkerLaunchNotStarted('unknown-r2', 0, 1, CREATED_AT + 2);
    repository.recordWorkerResult('unknown-r2', 0, {
      kind: 'failed', attempt_no: 1, error: 'outcome unknown',
    }, CREATED_AT + 3);
    repository.finalizePublication('unknown-r2', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed',
      error_detail: 'outcome unknown', recovery_disposition: 'retryable',
    }, CREATED_AT + 4);
    const recoveryId = repository['db'].query<{ readonly recovery_id: string }, [string]>(
      'SELECT recovery_id FROM configuration_recoveries WHERE source_mutation_id=?',
    ).get('unknown-r2')?.recovery_id;
    if (recoveryId === undefined) throw new Error('automatic recovery missing');
    repository.claimRecoveryAttempt(recoveryId, 0, CREATED_AT + 300);
    repository.stopRecovery(recoveryId, 1, 'safety_outcome_unknown', 'exit state unknown', CREATED_AT + 301);
    commit(repository, 'newest-r3', 2, CREATED_AT + 302);

    // When / Then
    let captured: unknown;
    try {
      claim(repository, CREATED_AT + 303);
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(ConfigRepositoryError);
    if (captured instanceof ConfigRepositoryError) expect(captured.code).toBe('recovery_in_progress');
    expect(repository.getActivePublication()).toBeNull();
  });

  test('keeps the claimed catalog identity immutable', () => {
    // Given
    const { repository } = open();
    commit(repository, 'catalog-r2', 1);
    claim(repository);

    // When / Then
    expect(() => repository.claimPublicationTarget(OTHER_CATALOG, CREATED_AT + 1)).toThrow(ConfigRepositoryError);
    expect(repository.getActivePublication()?.plugin_catalog_hash).toBe(CATALOG);
    expect(repository.getServingSnapshot({
      revision: 2, content_hash: hashConfigurationContent(VALUE), plugin_catalog_hash: OTHER_CATALOG,
    })).toBeNull();
  });
});

describe('publication target migration', () => {
  function versionSevenDatabase(): Database {
    const db = new Database(':memory:', { strict: true });
    migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.filter(migration => migration.version <= 7));
    replaceActiveMaterialization(db, VALUE);
    db.run(`INSERT INTO configuration_revisions(revision,content_hash,kind,created_at) VALUES (2,?,'config',?)`,
      [hashConfigurationContent(VALUE), CREATED_AT]);
    // A real owner row carries the hash of the request that produced its revision.
    db.run(`INSERT INTO configuration_operations
      (mutation_id,request_hash,expected_revision,committed_revision,kind,target_worker_count,state,
       drain_recovery_generation,last_drain_recovery_previous_generation,created_at,updated_at)
      VALUES ('prior-owner',?,1,2,'config',1,'committed',0,NULL,?,?)`,
    [hashConfigurationRequest({ kind: 'config', expected_revision: 1, aggregate: VALUE, target_worker_slots: [0] }), CREATED_AT, CREATED_AT]);
    db.run(`INSERT INTO configuration_operation_workers
      (mutation_id,worker_slot,target_revision,drain_recovery_generation,attempt_no,last_begin_previous_attempt_no,
       last_begin_reason,state,applied_revision,last_error,updated_at)
      VALUES ('prior-owner',0,2,0,0,NULL,NULL,'pending',NULL,NULL,?)`, [CREATED_AT]);
    db.run('UPDATE configuration_state SET active_revision=2,updated_at=?', [CREATED_AT]);
    return db;
  }

  test('refuses to upgrade a database with an unfinished publication', () => {
    // Given
    const db = versionSevenDatabase();
    try {
      // When
      let captured: unknown;
      try {
        migrateConfigurationDatabase(db, CONFIG_MIGRATIONS);
      } catch (error) {
        captured = error;
      }

      // Then
      expect(captured).toBeInstanceOf(ConfigRepositoryError);
      if (captured instanceof ConfigRepositoryError) expect(captured.code).toBe('migration_failed');
      expect(db.query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual(CONFIG_MIGRATIONS.slice(0, 7).map(({ version }) => ({ version })));
    } finally {
      db.close(true);
    }
  });

  test('upgrades terminal history without fabricating a catalog identity', () => {
    // Given
    const db = versionSevenDatabase();
    try {
      db.run(`UPDATE configuration_operations
        SET state='converged',result_status=200,updated_at=? WHERE mutation_id='prior-owner'`, [CREATED_AT]);
      db.run(`UPDATE configuration_operation_workers SET attempt_no=1,last_begin_previous_attempt_no=0,
        last_begin_reason='initial',state='converged',applied_revision=2,updated_at=? WHERE mutation_id='prior-owner'`,
      [CREATED_AT]);

      // When
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS);

      // Then
      expect(db.query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual(CONFIG_MIGRATIONS.map(({ version }) => ({ version })));
      expect(db.query<{ plugin_catalog_hash: string | null }, [string]>(
        'SELECT plugin_catalog_hash FROM configuration_operations WHERE mutation_id=?',
      ).get('prior-owner')).toEqual({ plugin_catalog_hash: null });
    } finally {
      db.close(true);
    }
  });
});

describe('worker launch storage', () => {
  test('registers an immutable intent idempotently and rejects allocation or instance reuse', () => {
    // Given
    const { repository } = open();
    commit(repository, 'launch-r2', 1);
    claim(repository);
    repository.beginPublication('launch-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('launch-r2', 0, 0, 'initial', CREATED_AT + 2);
    const first = identity('10');
    const firstGuard = guard(first.worker_instance_id, '11');

    // When
    const registered = repository.registerWorkerLaunch(first, firstGuard, allocation('launch-r2'), CREATED_AT + 3);
    const repeated = repository.registerWorkerLaunch(first, firstGuard, allocation('launch-r2'), CREATED_AT + 3);

    // Then
    expect(registered).toMatchObject({
      identity: first, allocation: allocation('launch-r2'), registered_at: CREATED_AT + 3,
      admitted: false, not_started: false, exited: false, cleanup_released: false,
    });
    expect(repeated).toEqual(registered);
    expect(repository.getWorkerLaunch(first.worker_instance_id)).toEqual(registered);
    expect(repository.getUnsettledWorkerLaunches()).toEqual([{ kind: 'launch', launch: registered }]);

    const other = identity('12');
    expect(() => repository.registerWorkerLaunch(other, guard(other.worker_instance_id, '13'),
      allocation('launch-r2'), CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    expect(() => repository.registerWorkerLaunch(first, firstGuard, null, CREATED_AT + 5))
      .toThrow(ConfigRepositoryError);
    expect(() => repository.fenceWorkerLaunchNotStarted('launch-r2', 0, 1, CREATED_AT + 6))
      .toThrow(ConfigRepositoryError);
  });

  test('rejects registration for a cancelled, historical or terminal allocation', () => {
    // Given / When / Then
    const cancelled = open().repository;
    commit(cancelled, 'cancelled-launch-r2', 1);
    claim(cancelled);
    cancelled.beginPublication('cancelled-launch-r2', CREATED_AT + 1);
    cancelled.beginWorkerAttempt('cancelled-launch-r2', 0, 0, 'initial', CREATED_AT + 2);
    cancelled.requestPublicationCancellation('cancelled-launch-r2', 2, CREATED_AT + 3);
    const afterCancel = identity('90');
    expect(() => cancelled.registerWorkerLaunch(afterCancel, guard(afterCancel.worker_instance_id, '91'),
      allocation('cancelled-launch-r2'), CREATED_AT + 4)).toThrow(ConfigRepositoryError);

    const historical = open().repository;
    commit(historical, 'historical-launch-r2', 1);
    claim(historical);
    historical.beginPublication('historical-launch-r2', CREATED_AT + 1);
    historical.beginWorkerAttempt('historical-launch-r2', 0, 0, 'initial', CREATED_AT + 2);
    historical.recordWorkerResult('historical-launch-r2', 0, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, CREATED_AT + 3);
    settleWorkerLaunch(historical, 'historical-launch-r2', 0, 1, CREATED_AT + 4);
    historical.beginWorkerAttempt('historical-launch-r2', 0, 1, 'retry', CREATED_AT + 5);
    const historicalIdentity = identity('92');
    expect(() => historical.registerWorkerLaunch(historicalIdentity, guard(historicalIdentity.worker_instance_id, '93'),
      allocation('historical-launch-r2', 0, 1), CREATED_AT + 6)).toThrow(ConfigRepositoryError);
    expect(historical.registerWorkerLaunch(historicalIdentity, guard(historicalIdentity.worker_instance_id, '93'),
      allocation('historical-launch-r2', 0, 2), CREATED_AT + 6)).toMatchObject({ allocation: allocation('historical-launch-r2', 0, 2) });

    const terminal = open().repository;
    commit(terminal, 'terminal-launch-r2', 1);
    claim(terminal);
    terminal.beginPublication('terminal-launch-r2', CREATED_AT + 1);
    terminal.beginWorkerAttempt('terminal-launch-r2', 0, 0, 'initial', CREATED_AT + 2);
    const terminalIdentity = identity('94');
    terminal.registerWorkerLaunch(terminalIdentity, guard(terminalIdentity.worker_instance_id, '95'),
      allocation('terminal-launch-r2'), CREATED_AT + 3);
    terminal['db'].run(`UPDATE configuration_operations
      SET state='superseded',result_status=409,error_code='revision_superseded',
        error_detail='forced terminal',updated_at=? WHERE mutation_id='terminal-launch-r2'`, [CREATED_AT + 4]);
    const late = identity('96');
    expect(() => terminal.registerWorkerLaunch(late, guard(late.worker_instance_id, '97'),
      allocation('terminal-launch-r2'), CREATED_AT + 5)).toThrow(ConfigRepositoryError);
  });

  test('does not block a new claim on an admitted current serving launch', () => {
    // Given
    const { repository } = open();
    commit(repository, 'admitted-r2', 1);
    claim(repository);
    repository.beginPublication('admitted-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('admitted-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('98');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '99'),
      allocation('admitted-r2'), CREATED_AT + 3);
    repository.recordWorkerLaunchAdmitted(worker.worker_instance_id, CREATED_AT + 4);
    repository.recordWorkerResult('admitted-r2', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 5);
    repository.markDraining('admitted-r2', CREATED_AT + 6);
    repository.finalizePublication('admitted-r2', { outcome: 'converged', old_workers_exited: true }, CREATED_AT + 7);
    expect(commit(repository, 'after-admitted-r3', 2, CREATED_AT + 8).kind).toBe('committed');

    // When
    const next = claim(repository, CREATED_AT + 9);

    // Then
    expect(next.operation).toMatchObject({ mutation_id: 'after-admitted-r3', committed_revision: 3 });
    const launch = repository.getWorkerLaunch(worker.worker_instance_id);
    if (launch === null) throw new Error('admitted launch missing');
    expect(launch).toMatchObject({ admitted: true, exited: false });
    // The claimed view leaves admitted serving occupancy to the runtime; the full inventory
    // still accounts for it until explicit exit and cleanup.
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
    expect(repository.getWorkerLaunchInventory()).toEqual([{ kind: 'launch', launch }]);
  });

  test('inventory retains admitted publication-less launches until explicit exit and cleanup', () => {
    // Given
    const { repository } = open();
    const worker = identity('c0');
    const registered = repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'c1'), null, CREATED_AT);
    const admitted = repository.recordWorkerLaunchAdmitted(worker.worker_instance_id, CREATED_AT + 1);

    // When / Then
    expect(registered.allocation).toBeNull();
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
    expect(repository.getWorkerLaunchInventory()).toEqual([{ kind: 'launch', launch: admitted }]);

    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'exited', cleanup: 'unknown' }, CREATED_AT + 2);
    expect(repository.getWorkerLaunchInventory()).toHaveLength(1);

    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'exited', cleanup: 'released' }, CREATED_AT + 3);
    expect(repository.getWorkerLaunchInventory()).toEqual([]);
  });

  test('blocks draining recovery until the old launch has exit and cleanup proof', () => {
    // Given
    const { repository } = open();
    commit(repository, 'drain-launch-r2', 1);
    claim(repository);
    repository.beginPublication('drain-launch-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('drain-launch-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('a0');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'a1'),
      allocation('drain-launch-r2'), CREATED_AT + 3);
    repository.recordWorkerResult('drain-launch-r2', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 4);
    repository.markDraining('drain-launch-r2', CREATED_AT + 5);

    // When / Then
    expect(() => repository.beginDrainingRecovery('drain-launch-r2', 0, CREATED_AT + 6))
      .toThrow(ConfigRepositoryError);
    repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 7);
    expect(repository.beginDrainingRecovery('drain-launch-r2', 0, CREATED_AT + 8))
      .toMatchObject({ state: 'draining', drain_recovery_generation: 1 });
  });

  test('confirms candidate supersession from exact allocation launch proof without duplicated evidence', () => {
    // Given
    const { repository } = open();
    commit(repository, 'launch-proof-r2', 1);
    claim(repository);
    repository.beginPublication('launch-proof-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('launch-proof-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('b0');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'b1'),
      allocation('launch-proof-r2'), CREATED_AT + 3);
    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'not_started' }, CREATED_AT + 4);
    repository.requestPublicationCancellation('launch-proof-r2', 2, CREATED_AT + 5);

    // When
    const facts = repository.getWorkerLaunchAllocationFacts(allocation('launch-proof-r2'));
    const terminal = repository.confirmPublicationCandidateExited('launch-proof-r2', 2, CREATED_AT + 6);

    // Then
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
    expect(facts).toMatchObject({
      allocation: allocation('launch-proof-r2'), settled: true,
      not_started_at: CREATED_AT + 4, exited_at: null,
    });
    expect(terminal).toMatchObject({ state: 'superseded', result_status: 409, error_code: 'revision_superseded' });
  });

  test('confirms candidate supersession from launch exit plus cleanup proof', () => {
    // Given
    const { repository } = open();
    commit(repository, 'launch-exit-r2', 1);
    claim(repository);
    repository.beginPublication('launch-exit-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('launch-exit-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('b2');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'b3'),
      allocation('launch-exit-r2'), CREATED_AT + 3);
    repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 4);
    repository.requestPublicationCancellation('launch-exit-r2', 2, CREATED_AT + 5);

    // When / Then
    expect(repository.getWorkerLaunchAllocationFacts(allocation('launch-exit-r2'))).toMatchObject({
      settled: true, exited_at: CREATED_AT + 4, cleanup_released_at: CREATED_AT + 4,
    });
    expect(repository.confirmPublicationCandidateExited('launch-exit-r2', 2, CREATED_AT + 6))
      .toMatchObject({ state: 'superseded', result_status: 409 });
  });

  test('does not treat an unregistered reservation as settled and rejects conflicting proofs', () => {
    // Given
    const { repository } = open();
    commit(repository, 'proof-conflict-r2', 1);
    claim(repository);
    repository.beginPublication('proof-conflict-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('proof-conflict-r2', 0, 0, 'initial', CREATED_AT + 2);
    expect(repository.getWorkerLaunchAllocationFacts(allocation('proof-conflict-r2'))).toMatchObject({
      settled: false, launch: null, reserved_at: CREATED_AT + 2, not_started_at: null,
    });
    expect(repository.getWorkerLaunchAllocationFacts(allocation('absent', 0, 1))).toBeNull();
    const worker = identity('b4');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'b5'),
      allocation('proof-conflict-r2'), CREATED_AT + 3);
    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'not_started' }, CREATED_AT + 4);

    // When / Then
    expect(() => repository.recordPublicationCandidateExit('proof-conflict-r2', 2, 0, 1,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 5)).toThrow(ConfigRepositoryError);

    const reverse = open().repository;
    commit(reverse, 'reverse-conflict-r2', 1);
    claim(reverse);
    reverse.beginPublication('reverse-conflict-r2', CREATED_AT + 1);
    reverse.beginWorkerAttempt('reverse-conflict-r2', 0, 0, 'initial', CREATED_AT + 2);
    const reverseWorker = identity('b6');
    reverse.registerWorkerLaunch(reverseWorker, guard(reverseWorker.worker_instance_id, 'b7'),
      allocation('reverse-conflict-r2'), CREATED_AT + 3);
    reverse.recordPublicationCandidateExit('reverse-conflict-r2', 2, 0, 1,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 4);
    expect(() => reverse.recordWorkerLaunchExit(reverseWorker.worker_instance_id,
      { kind: 'not_started' }, CREATED_AT + 5)).toThrow(ConfigRepositoryError);
  });

  test('closes the begin-to-register window with an irreversible not_started fence', () => {
    // Given
    const { repository } = open();
    commit(repository, 'fence-r2', 1);
    claim(repository);
    repository.beginPublication('fence-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('fence-r2', 0, 0, 'initial', CREATED_AT + 2);
    expect(repository.getUnsettledWorkerLaunches()).toEqual([
      { kind: 'reservation', allocation: allocation('fence-r2') },
    ]);

    // When
    repository.fenceWorkerLaunchNotStarted('fence-r2', 0, 1, CREATED_AT + 3);
    repository.fenceWorkerLaunchNotStarted('fence-r2', 0, 1, CREATED_AT + 4);

    // Then
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
    expect(() => repository.registerWorkerLaunch(
      identity('20'), guard(uuid('20'), '21'), allocation('fence-r2'), CREATED_AT + 5,
    )).toThrow(ConfigRepositoryError);
    expect(repository.getWorkerLaunch(uuid('20'))).toBeNull();
  });

  test('requires explicit exit plus cleanup proof and never treats an unknown cleanup as settled', () => {
    // Given
    const { repository } = open();
    commit(repository, 'exit-r2', 1);
    claim(repository);
    repository.beginPublication('exit-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('exit-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('30');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '31'),
      allocation('exit-r2'), CREATED_AT + 3);

    // When
    const exitedOnly = repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'unknown' }, CREATED_AT + 4);

    // Then
    expect(exitedOnly).toMatchObject({ exited: true, cleanup_released: false });
    expect(repository.getUnsettledWorkerLaunches()).toHaveLength(1);
    const released = repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 5);
    expect(released).toMatchObject({ exited: true, cleanup_released: true });
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
  });

  test('records a publication-less currentStartup intent without fabricating an owner', () => {
    // Given
    const { repository } = open();
    const worker = identity('40');

    // When
    const registered = repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '41'), null, CREATED_AT);
    const unsettled = repository.getUnsettledWorkerLaunches();

    // Then
    expect(registered).toMatchObject({ allocation: null, admitted: false });
    expect(unsettled).toEqual([{ kind: 'launch', launch: registered }]);
    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'not_started' }, CREATED_AT + 1);
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
  });

  test('keeps a terminal owner from hiding an unsettled allocation and blocks the next claim', () => {
    // Given
    const { repository } = open();
    commit(repository, 'old-r2', 1);
    claim(repository);
    repository.beginPublication('old-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('old-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('50');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '51'),
      allocation('old-r2'), CREATED_AT + 3);
    repository['db'].run(`UPDATE configuration_operations
      SET state='superseded',result_status=409,error_code='revision_superseded',
        error_detail='forced terminal',updated_at=? WHERE mutation_id='old-r2'`, [CREATED_AT + 4]);
    expect(commit(repository, 'new-r3', 2, CREATED_AT + 5).kind).toBe('committed');

    // When / Then
    expect(() => claim(repository, CREATED_AT + 6)).toThrow(ConfigRepositoryError);
    expect(repository.getUnsettledWorkerLaunches()).toHaveLength(1);
    repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 7);
    expect(claim(repository, CREATED_AT + 8).operation).toMatchObject({
      mutation_id: 'new-r3', committed_revision: 3, state: 'committed',
    });
  });

  test('blocks replacing an old attempt until its launch has exit and cleanup proof', () => {
    // Given
    const { repository } = open();
    commit(repository, 'retry-r2', 1);
    claim(repository);
    repository.beginPublication('retry-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('retry-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('60');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '61'),
      allocation('retry-r2'), CREATED_AT + 3);
    repository.recordWorkerResult('retry-r2', 0, {
      kind: 'failed', attempt_no: 1, error: 'startup failed',
    }, CREATED_AT + 4);

    // When / Then
    expect(() => repository.beginWorkerAttempt('retry-r2', 0, 1, 'retry', CREATED_AT + 5))
      .toThrow(ConfigRepositoryError);
    repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 6);
    expect(repository.beginWorkerAttempt('retry-r2', 0, 1, 'retry', CREATED_AT + 7))
      .toMatchObject({ attempt_no: 2 });
    expect(repository.getUnsettledWorkerLaunches()).toEqual([
      { kind: 'reservation', allocation: allocation('retry-r2', 0, 2) },
    ]);
    repository.fenceWorkerLaunchNotStarted('retry-r2', 0, 2, CREATED_AT + 8);
  });

  test('refuses degraded finalization while an unadmitted launch has no exit proof', () => {
    // Given
    const { repository } = open();
    commit(repository, 'degraded-r2', 1);
    claim(repository);
    repository.beginPublication('degraded-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('degraded-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('70');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '71'),
      allocation('degraded-r2'), CREATED_AT + 3);
    repository.recordWorkerResult('degraded-r2', 0, {
      kind: 'failed', attempt_no: 1, error: 'startup failed',
    }, CREATED_AT + 4);
    const outcome = {
      outcome: 'degraded' as const, error_code: 'replacement_convergence_failed' as const,
      error_detail: 'startup failed', recovery_disposition: 'retryable' as const,
    };

    // When / Then
    expect(() => repository.finalizePublication('degraded-r2', outcome, CREATED_AT + 5))
      .toThrow(ConfigRepositoryError);
    repository.recordWorkerLaunchExit(worker.worker_instance_id,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 6);
    expect(repository.finalizePublication('degraded-r2', outcome, CREATED_AT + 7))
      .toMatchObject({ state: 'degraded', result_status: 202 });
  });

  test('accepts candidate cleanup evidence after prepare was granted, but not terminal cancellation', () => {
    // Given
    const { repository } = open();
    commit(repository, 'cleanup-r2', 1);
    claim(repository);
    repository.beginPublication('cleanup-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('cleanup-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('a2');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, 'a3'),
      allocation('cleanup-r2'), CREATED_AT + 2);
    expect(repository.enterPublicationPrepare('cleanup-r2', 2, CREATED_AT + 3).kind).toBe('granted');

    // When / Then
    repository.recordPublicationCandidateExit('cleanup-r2', 2, 0, 1,
      { kind: 'exited', cleanup: 'released' }, CREATED_AT + 4);
    expect(() => repository.confirmPublicationCandidateExited('cleanup-r2', 2, CREATED_AT + 5))
      .toThrow(ConfigRepositoryError);
    expect(repository.getOutstandingPublicationCandidates()).toHaveLength(1);
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
  });

  test('rejects update, delete and duplicate launch facts at the database boundary', () => {
    // Given
    const { repository } = open();
    const worker = identity('80');
    repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, '81'), null, CREATED_AT);
    repository.recordWorkerLaunchExit(worker.worker_instance_id, { kind: 'not_started' }, CREATED_AT + 1);
    const db = repository['db'];

    // When / Then
    expect(() => db.run('UPDATE configuration_worker_launch_intents SET worker_slot=1')).toThrow();
    expect(() => db.run('DELETE FROM configuration_worker_launch_intents')).toThrow();
    expect(() => db.run(`UPDATE configuration_worker_launch_facts SET recorded_at=recorded_at+1`)).toThrow();
    expect(() => db.run('DELETE FROM configuration_worker_launch_facts')).toThrow();
  });

  test('capacity reclaim requires an admitted exit and remains distinct from attempt settlement', () => {
    const { repository } = open();
    commit(repository, 'capacity-r2', 1);
    claim(repository);
    repository.beginPublication('capacity-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('capacity-r2', 0, 0, 'initial', CREATED_AT + 2);
    const worker = identity('a4');
    const workerId = worker.worker_instance_id;
    const originalGuard = guard(workerId, 'a5');
    const attempt = allocation('capacity-r2');
    repository.registerWorkerLaunch(worker, originalGuard, attempt, CREATED_AT + 3);
    const db = repository.getDatabase();
    const save = (when: number) => repository.recordWorkerLaunchCapacityReclaimed(workerId, originalGuard, when);
    expect(() => save(CREATED_AT + 3)).toThrow(ConfigRepositoryError);
    repository.recordWorkerLaunchAdmitted(workerId, CREATED_AT + 4);
    expect(() => save(CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    expect(() => db.run('INSERT INTO configuration_worker_launch_capacity_reclaims VALUES (?,?)', [workerId, CREATED_AT + 4])).toThrow();
    repository.recordWorkerLaunchExit(workerId, { kind: 'exited', cleanup: 'unknown' }, CREATED_AT + 5);
    expect(() => save(CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    expect(() => repository.recordWorkerLaunchCapacityReclaimed(workerId, guard(workerId, 'a6'), CREATED_AT + 5)).toThrow(ConfigRepositoryError);

    save(CREATED_AT + 6);
    save(CREATED_AT + 7);
    expect(repository.getWorkerLaunchInventory()).toMatchObject([{ kind: 'launch', launch: { capacity_reclaimed: true, cleanup_released: false } }]);
    expect(repository.getWorkerLaunchAllocationFacts(attempt)).toMatchObject({ settled: false, cleanup_released_at: null });
    expect(() => repository.beginWorkerAttempt('capacity-r2', 0, 1, 'master_recovery', CREATED_AT + 8))
      .toThrow('previous worker launch attempt has no exit and cleanup proof');
    expect(() => db.run('UPDATE configuration_worker_launch_capacity_reclaims SET recorded_at=recorded_at+1')).toThrow();
    expect(() => db.run('DELETE FROM configuration_worker_launch_capacity_reclaims')).toThrow();
    expect(() => db.run('INSERT OR REPLACE INTO configuration_worker_launch_capacity_reclaims VALUES (?,?)', [workerId, CREATED_AT + 7])).toThrow();
    expect(db.query('SELECT recorded_at FROM configuration_worker_launch_capacity_reclaims').get()).toEqual({ recorded_at: CREATED_AT + 6 });
    expect(() => migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 9))).toThrow('configuration migration history is not an exact baseline prefix');
  });
});

describe('publication safety barriers', () => {
  test.skipIf(process.platform !== 'linux').each(['publishing', 'draining'] as const)(
    'cold recovery during %s requires original worker locks and preserves the interrupted publication', async (state) => {
    const { repository, dbPath } = openFileRepository();
    const mutationId = 'cold-start-r2';
    const candidate = identity('1050');
    const retired = identity('1051');
    const settled = identity('1052', 1);
    const workersDirectory = join(dbPath, '..', 'runtime', 'workers');
    const directory = join(workersDirectory, 'guards');
    const candidateGuard = armProcessLifetimeGuard({ directory, processInstanceId: candidate.worker_instance_id });
    const retiredGuard = armProcessLifetimeGuard({ directory, processInstanceId: retired.worker_instance_id });
    const settledGuard = armProcessLifetimeGuard({ directory, processInstanceId: settled.worker_instance_id });
    const child = Bun.spawn([process.execPath, new URL('../fixtures/process-lifetime-child.ts', import.meta.url).pathname], {
      stdio: ['ignore', 'pipe', 'inherit', candidateGuard.fd],
      env: { ...process.env, [PROCESS_LIFETIME_GUARD_ENV]: JSON.stringify(candidateGuard.facts),
        BUNGEE_TEST_PROCESS_INSTANCE_ID: candidate.worker_instance_id },
    });
    const ingressPath = join(dbPath, '..', 'ingress.lock');
    const ingressLock = await acquireMasterInstanceLock(ingressPath);
    const otherIngressLock = await acquireMasterInstanceLock(join(dbPath, '..', 'other-ingress.lock'));
    const originalKey = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    const rootKey = randomBytes(32);
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = rootKey.toString('base64');
    let client: AsyncConfigRepository | undefined;
    try {
      client = await AsyncConfigRepository.open(dbPath);
      repository.assertIngressLockForStartup(otherIngressLock.path);
      const stats = statSync(ingressPath, { bigint: true });
      const ingressIdentity = { device: stats.dev.toString(), inode: stats.ino.toString() };
      const initialController = await claimFileController(client, dbPath, uuid('1048'));
      await client.bindIngressLock(ingressPath, ingressIdentity);
      const publishingController = await claimFileController(client, dbPath, uuid('1049'));
      await client.bindIngressLock(ingressPath, ingressIdentity);
      expect(repository.getDatabase().query('SELECT controller_epoch FROM runtime_ingress_locks ORDER BY controller_epoch').all()).toEqual([
        { controller_epoch: initialController.controller_epoch }, { controller_epoch: publishingController.controller_epoch },
      ]);
      const reader = child.stdout.getReader();
      let output = '';
      while (!output.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('worker exited before its lifetime guard acknowledgement');
        output += Buffer.from(chunk.value).toString('utf8');
      }
      reader.releaseLock();
      candidateGuard.closeAfterHeldAck(JSON.parse(output).held);
      retiredGuard.closeAfterChildExit();
      settledGuard.closeAfterChildExit();
      const bootId = await readKernelDeadlineClockId();
      const previous = repository.getSnapshot();
      repository.registerWorkerLaunch(retired, retiredGuard.facts, null, CREATED_AT);
      repository.recordWorkerLaunchAdmitted(retired.worker_instance_id, CREATED_AT);
      repository.registerWorkerLaunch(settled, settledGuard.facts, null, CREATED_AT);
      repository.recordWorkerLaunchAdmitted(settled.worker_instance_id, CREATED_AT);
      repository.recordWorkerLaunchExit(settled.worker_instance_id, { kind: 'exited', cleanup: 'released' }, CREATED_AT);
      rmSync(settledGuard.facts.path);

      expect(await client.recoverInterruptedPublication(ingressPath)).toMatchObject({
        status: 'skipped', reason_code: 'no_current_interrupted_publication', runtime_epoch: 0,
      });
      const candidateMember = { identity: candidate, boot_nonce: uuid('1053'), pid: child.pid, private_port: 3010,
        revision: 2, content_hash: hashConfigurationContent(VALUE) as Sha256Digest, plugin_catalog_hash: CATALOG,
        publication: { mutation_id: mutationId, attempt_no: 1, drain_recovery_generation: 0 }, guard: candidateGuard.facts,
        kernel_boot_id: bootId };
      const retiredMembers = [retired, settled].map((worker, index) => ({
        identity: worker, boot_nonce: uuid(String(1054 + index)), pid: child.pid + index + 1, private_port: 3011 + index,
        revision: 1, content_hash: previous.content_hash, plugin_catalog_hash: CATALOG, publication: null,
        guard: [retiredGuard, settledGuard][index]!.facts, drain_id: uuid(String(1056 + index)),
        deadline_boot_id: bootId, start_deadline_ns: null,
      }));
      if (state === 'publishing') {
        repository.registerWorkerLaunch(candidate, candidateGuard.facts, null, CREATED_AT);
        expect(repository.commitPrepared(prepareCommitCommand({
          mutation_id: mutationId, expected_revision: 1, aggregate: VALUE, kind: 'config',
          created_at: CREATED_AT, target_worker_slots: [0],
        }), { pluginCatalogHash: CATALOG, workers: [candidateMember], retired: retiredMembers }).kind).toBe('committed');
      } else {
        expect(commit(repository, mutationId, 1).kind).toBe('committed');
        claim(repository);
        repository.beginPublication(mutationId, CREATED_AT + 1);
        repository.assertIngressLockForStartup(otherIngressLock.path);
        repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', CREATED_AT + 1);
        repository.registerWorkerLaunch(candidate, candidateGuard.facts, allocation(mutationId), CREATED_AT + 1);
        repository.recordWorkerResult(mutationId, 0, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 1);
        repository.enterPublicationPrepare(mutationId, 2, CREATED_AT + 1);
        repository.freezePublicationServingSet(mutationId, 0, [candidateMember]);
        repository.freezePublicationRetirement(mutationId, 0, retiredMembers, CREATED_AT + 1);
        repository.markDraining(mutationId, CREATED_AT + 1);
      }
      const active = repository.getActivePublication()!;
      const serving = repository.getPublicationServingSet(mutationId, 0)!;
      const exitDeadlineNs = '1000000000';
      const retirement = repository.recordPublicationRetirementEvidence(mutationId, retired.worker_instance_id,
        'unknown', 'unknown', CREATED_AT + 2, { boot_id: bootId, exit_deadline_ns: exitDeadlineNs });
      const history = repository.getOperationState(mutationId);
      expect(() => repository.assertIngressLockForStartup(otherIngressLock.path)).toThrow('startup ingress lock does not match');
      repository.assertIngressLockForStartup(ingressPath);
      const budget = repository.consumeRuntimeRecoveryRestartTicket(uuid('1058'),
        { owner: candidate.master_generation, boot_id: bootId, monotonic_ns: '0' });
      const rebindFailure = await client.bindIngressLock(otherIngressLock.path).then(() => null, (error: unknown) => error);
      expect(rebindFailure).toMatchObject({ code: 'invalid_operation' });
      await client.bindIngressLock(ingressPath, ingressIdentity);
      const recover = () => client!.recoverInterruptedPublication(ingressPath);
      expect(await client.recoverInterruptedPublication(otherIngressLock.path)).toMatchObject({ status: 'blocked', reason_code: 'ingress_lock_mismatch' });
      renameSync(ingressPath, `${ingressPath}.original`);
      writeFileSync(ingressPath, 'replacement');
      expect(() => repository.assertIngressLockForStartup(ingressPath)).toThrow('startup ingress lock does not match');
      expect(await recover()).toMatchObject({ status: 'blocked', reason_code: 'ingress_lock_mismatch' });
      renameSync(`${ingressPath}.original`, ingressPath);
      repository.assertIngressLockForStartup(ingressPath);
      const blocked = { status: 'blocked', revision: 2, runtime_epoch: 0, worker_count: 3 } as const;
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_guard_live' });
      await claimFileController(client, dbPath, uuid('1059'));
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_guard_live' });
      await claimFileController(client, dbPath, uuid('1060'));
      child.kill('SIGKILL');
      await child.exited;
      expect(child.signalCode).toBe('SIGKILL');

      const originalPath = `${retiredGuard.facts.path}.original`;
      renameSync(retiredGuard.facts.path, originalPath);
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_guard_missing' });
      writeFileSync(retiredGuard.facts.path, 'replacement');
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_guard_replaced' });
      renameSync(originalPath, retiredGuard.facts.path);
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_descriptor_missing' });
      const readyDescriptor = (member: typeof serving.workers[number] | typeof retirement.members[number]): WorkerDescriptorBody => {
        const { identity, guard, boot_nonce, pid, private_port, revision, content_hash, plugin_catalog_hash, publication } = member;
        return { schema: 'bungee-worker-descriptor-v1', role: 'worker', ...identity, boot_nonce, pid, private_port,
          revision, content_hash, plugin_catalog_hash, lifetime_guard: { ...guard!, held: true }, control_port: 6010,
          phase: 'serving', frozen: false, started_at: CREATED_AT, evidence: { kind: 'ready', message: { status: 'config-ready',
            ...identity, boot_nonce, pid, private_port, revision, content_hash, plugin_catalog_hash, publication,
            plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [] } } };
      };
      const sign = (descriptor: WorkerDescriptorBody, key = rootKey) => signWorker(workersDirectory, descriptor, key);
      const servingDescriptor = readyDescriptor(serving.workers[0]!);
      const retiredMember = retirement.members[0]!;
      const retiredDescriptor = readyDescriptor(retiredMember);
      await sign(servingDescriptor, randomBytes(32));
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_descriptor_invalid' });
      await sign(servingDescriptor);
      await sign({ ...retiredDescriptor, pid: retiredDescriptor.pid + 1 });
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_descriptor_conflict' });
      const ready = retiredDescriptor.evidence.message!;
      const worker = retiredMember.identity;
      const forcedDrain = {
        status: 'worker-drain-failed', ...worker, boot_nonce: ready.boot_nonce, pid: ready.pid, revision: retiredMember.revision,
        content_hash: retiredMember.content_hash, plugin_catalog_hash: retiredMember.plugin_catalog_hash,
        drain_id: retiredMember.drain_id, publication: null, policy: DEFAULT_PUBLICATION_POLICY, http_stopped: true,
        error_code: state === 'publishing' ? 'timeout' : 'drain_failed', boot_id: bootId, exit_deadline_ns: exitDeadlineNs,
        exit_remaining_ms: state === 'publishing' ? 0 : 1, cleanup_state: 'success',
      } as const;
      const stopped = { ...retiredDescriptor, phase: 'stopped', frozen: true, evidence: { kind: 'drain-failed', message: forcedDrain } } as const;
      await sign({ ...stopped, cleanup: { cleanup_state: 'failed', revision: retiredMember.revision,
        content_hash: retiredMember.content_hash, plugin_catalog_hash: retiredMember.plugin_catalog_hash, publication: null } });
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_cleanup_failed' });
      await sign({ ...stopped, evidence: { ...stopped.evidence, message: { ...forcedDrain, cleanup_state: 'failed' } } });
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_cleanup_failed' });
      for (const evidence of [{ cleanup_state: 'pending' }, { exit_deadline_ns: '1000000001' }, { drain_id: uuid('1061') }] as const) {
        await sign({ ...stopped, evidence: { ...stopped.evidence, message: { ...forcedDrain, ...evidence } } });
        expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_descriptor_conflict' });
      }
      await sign({ ...stopped, phase: 'draining' });
      expect(await recover()).toEqual({ ...blocked, reason_code: 'worker_descriptor_conflict' });
      expect(await client.getActivePublication()).toEqual(active);
      await sign(stopped);

      expect(await recover()).toEqual({ status: 'recovered', reason_code: null, revision: 2,
        runtime_epoch: 1, worker_count: 3 });
      expect(await recover()).toEqual({ status: 'skipped', reason_code: 'no_current_interrupted_publication',
        revision: 2, runtime_epoch: 1, worker_count: 0 });
      expect(await client.getActivePublication()).toBeNull();
      expect(await client.getCurrentOperationState()).toBeNull();
      expect(await client.getWorkerLaunchInventory()).toEqual([]);
      expect(await client.getOperationState(mutationId)).toEqual(history);
      expect(await client.getPublicationServingSet(mutationId, 0)).toEqual(serving);
      expect(await client.getPublicationRetirement(mutationId)).toEqual(retirement);
      expect(await client.getWorkerLaunch(candidate.worker_instance_id)).toMatchObject({ admitted: false, exited: false });
      expect(await client.getWorkerLaunch(retired.worker_instance_id)).toMatchObject({ exited: false, cleanup_released: false });
      expect(await client.getRuntimeRecoveryBudget()).toEqual(budget);
      expect((await client.refreshControlProjection()).snapshot).toEqual(active.snapshot);
      await client.verify();
      expect(repository.getDatabase().query(`SELECT mutation_id,drain_recovery_generation,controller_epoch
        FROM runtime_publication_ingress_locks`).all()).toEqual([
        { mutation_id: mutationId, drain_recovery_generation: 0, controller_epoch: publishingController.controller_epoch },
      ]);
      const cutovers = repository.getDatabase().query(`SELECT source,stopped_container_id,source_mutation_id,host_boot_id,saved_revision
        FROM runtime_cutovers ORDER BY runtime_epoch`).all();
      expect(cutovers).toEqual([
        { source: 'initial', stopped_container_id: null, source_mutation_id: null, host_boot_id: null, saved_revision: 1 },
        { source: 'interrupted_publication', stopped_container_id: null, source_mutation_id: mutationId,
          host_boot_id: candidateGuard.facts.host_boot_id, saved_revision: 2 },
      ]);
    } finally {
      candidateGuard.closeAfterChildExit();
      retiredGuard.closeAfterChildExit();
      settledGuard.closeAfterChildExit();
      child.kill('SIGKILL');
      await child.exited;
      await client?.close();
      await otherIngressLock.release();
      await ingressLock.release();
      if (originalKey === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = originalKey;
    }
  });

  test.skipIf(process.platform !== 'linux').each(['publishing', 'draining'] as const)(
    'an unbound controller preserves the saved publication and cannot reuse a preceding controller ingress lock in %s', async (state) => {
    const { repository, dbPath } = openFileRepository();
    const precedingLock = await acquireMasterInstanceLock(join(dbPath, '..', 'preceding-ingress.lock'));
    const publishingLock = await acquireMasterInstanceLock(join(dbPath, '..', 'publishing-ingress.lock'));
    const mutationId = 'draining-without-lock';
    const aggregate = { ...VALUE, plugin_activations: [{ plugin_name: 'missing-plugin' }] };
    try {
      const preceding = await claimFileController(repository, dbPath, uuid('1100'));
      repository.bindIngressLock(precedingLock.path);
      const publishing = await claimFileController(repository, dbPath, uuid('1101'));
      expect(publishing.controller_epoch).toBe(preceding.controller_epoch + 1);
      expect(repository.commit({ kind: 'config', mutation_id: mutationId, expected_revision: 1, aggregate,
        target_worker_slots: [], created_at: CREATED_AT }).kind).toBe('committed');
      claim(repository);
      repository.beginPublication(mutationId, CREATED_AT);
      repository.enterPublicationPrepare(mutationId, 2, CREATED_AT);
      if (state === 'draining') repository.markDraining(mutationId, CREATED_AT);
      const saved = repository.getSnapshot();
      const owner = repository.getActivePublication();
      expect(owner?.operation).toMatchObject({ mutation_id: mutationId, state, prepare_started: true });
      await claimFileController(repository, dbPath, uuid('1102'));
      const reopened = ConfigRepository.open(dbPath, { compileOptions: { availablePlugins: new Set(), pluginSchemas: new Map() } });
      try {
        expect(() => reopened.assertIngressLockForStartup(publishingLock.path)).not.toThrow();
        expect(reopened.recoverInterruptedPublication(precedingLock.path)).toMatchObject({ status: 'blocked',
          reason_code: 'ingress_lock_unbound', runtime_epoch: 0 });
        expect(() => reopened.bindIngressLock(publishingLock.path)).toThrow('ingress lock binding cannot change during publication');
        expect(reopened.getSnapshot()).toEqual(saved);
        expect(reopened.getActivePublication()).toEqual(owner);
      } finally { reopened.close(); }
    } finally {
      await publishingLock.release();
      await precedingLock.release();
    }
  });

  test.skipIf(process.platform !== 'linux')('freezes ingress authority per publication generation and runtime epoch', async () => {
    const { repository, dbPath } = openFileRepository();
    const lock = await acquireMasterInstanceLock(join(dbPath, '..', 'ingress.lock'));
    const drain = (id: string, expectedRevision: number) => {
      expect(commit(repository, id, expectedRevision, CREATED_AT, []).kind).toBe('committed');
      claim(repository);
      repository.beginPublication(id, CREATED_AT);
      repository.enterPublicationPrepare(id, expectedRevision + 1, CREATED_AT);
      repository.markDraining(id, CREATED_AT);
    };
    try {
      const first = await claimFileController(repository, dbPath, uuid('1110'));
      repository.bindIngressLock(lock.path);
      drain('first-lifecycle', 1);
      repository.finalizePublication('first-lifecycle', { outcome: 'converged', old_workers_exited: true }, CREATED_AT);
      drain('retried-lifecycle', 2);
      repository.beginDrainingRecovery('retried-lifecycle', 0, CREATED_AT);
      await claimFileController(repository, dbPath, uuid('1111'));
      repository.beginDrainingRecovery('retried-lifecycle', 1, CREATED_AT);
      repository.markDraining('retried-lifecycle', CREATED_AT);
      expect(repository.recoverInterruptedPublication(lock.path)).toMatchObject({ status: 'blocked',
        reason_code: 'ingress_lock_unbound', revision: 3, runtime_epoch: 0 });

      const db = repository.getDatabase();
      expect(prepareConfigurationRuntimeCutover(db, 'f'.repeat(64), CREATED_AT)).toMatchObject({ runtime_epoch: 1 });
      const third = await claimFileController(repository, dbPath, uuid('1112'));
      repository.bindIngressLock(lock.path);
      drain('after-manual-cutover', 3);
      expect(db.query(`SELECT mutation_id,drain_recovery_generation,runtime_epoch,controller_epoch
        FROM runtime_publication_ingress_locks ORDER BY runtime_epoch,mutation_id,drain_recovery_generation`).all()).toEqual([
        { mutation_id: 'first-lifecycle', drain_recovery_generation: 0, runtime_epoch: 0, controller_epoch: first.controller_epoch },
        { mutation_id: 'retried-lifecycle', drain_recovery_generation: 0, runtime_epoch: 0, controller_epoch: first.controller_epoch },
        { mutation_id: 'retried-lifecycle', drain_recovery_generation: 1, runtime_epoch: 0, controller_epoch: first.controller_epoch },
        { mutation_id: 'after-manual-cutover', drain_recovery_generation: 0, runtime_epoch: 1, controller_epoch: third.controller_epoch },
      ]);
      expect(() => db.run(`UPDATE runtime_publication_ingress_locks SET lock_path='elsewhere'`)).toThrow('history is immutable');
      repository.verify();
    } finally { await lock.release(); }
  });

  test('migrations preserve stopped Docker history and replay protection through version 17', () => {
    const db = new Database(databasePath(), { create: true, readwrite: true, strict: true });
    try {
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 13));
      const stoppedContainerId = 'e'.repeat(64);
      db.run(`INSERT INTO runtime_cutovers(runtime_epoch,stopped_container_id,saved_revision,confirmed_at,recovery_budget_json)
        VALUES (1,?,1,?,'{"tickets":1}')`, [stoppedContainerId, CREATED_AT]);
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 14));
      expect(db.query('SELECT * FROM runtime_ingress_locks').all()).toEqual([]);
      expect(db.query('SELECT * FROM runtime_publication_ingress_locks').all()).toEqual([]);
      const before = db.query('SELECT * FROM runtime_cutovers WHERE runtime_epoch=1').get();
      expect(before).toEqual({ runtime_epoch: 1, source: 'stopped_docker', stopped_container_id: stoppedContainerId,
        source_mutation_id: null, host_boot_id: null, saved_revision: 1, confirmed_at: CREATED_AT, recovery_budget_json: '{"tickets":1}' });
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 15));
      migrateConfigurationDatabase(db);
      expect(db.query('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 19 });
      expect(prepareConfigurationRuntimeCutover(db, stoppedContainerId, CREATED_AT + 1)).toEqual({ runtime_epoch: 1,
        stopped_container_id: stoppedContainerId, saved_revision: 1, confirmed_at: CREATED_AT });
      expect(() => db.run('UPDATE runtime_cutovers SET confirmed_at=confirmed_at+1 WHERE runtime_epoch=1')).toThrow('history is immutable');
      expect(() => db.run('DELETE FROM runtime_cutovers WHERE runtime_epoch=1')).toThrow('history is immutable');
      expect(() => db.run(`INSERT OR REPLACE INTO runtime_cutovers
        SELECT 2,source,stopped_container_id,source_mutation_id,host_boot_id,saved_revision,confirmed_at,recovery_budget_json
        FROM runtime_cutovers WHERE runtime_epoch=1`)).toThrow('history is immutable');
      expect(db.query('SELECT * FROM runtime_cutovers WHERE runtime_epoch=1').get()).toEqual(before);
    } finally { db.close(); }
  });

  test('a stopped Docker cutover preserves draining history and lets the new catalog claim revision 9', async () => {
    const { repository, dbPath } = openFileRepository();
    for (let expected = 1; expected < 5; expected += 1) commit(repository, `saved-${expected + 1}`, expected, CREATED_AT, []);
    commit(repository, 'owner-6', 5, CREATED_AT, [0, 1]);
    claim(repository);
    repository.beginPublication('owner-6', CREATED_AT + 1);
    const serving = [identity('1060', 0), identity('1061', 1)];
    for (const { worker_slot: slot } of serving) repository.beginWorkerAttempt('owner-6', slot, 0, 'initial', CREATED_AT + 2);
    for (const worker of serving) {
      const slot = worker.worker_slot;
      repository.registerWorkerLaunch(worker, guard(worker.worker_instance_id, String(1062 + slot)),
        allocation('owner-6', slot), CREATED_AT + 3);
      repository.recordWorkerResult('owner-6', slot, { kind: 'converged', attempt_no: 1, applied_revision: 6 }, CREATED_AT + 4);
      repository.recordWorkerLaunchAdmitted(worker.worker_instance_id, CREATED_AT + 4);
    }
    expect(repository.enterPublicationPrepare('owner-6', 6, CREATED_AT + 5).kind).toBe('granted');
    repository.markDraining('owner-6', CREATED_AT + 5);
    const members = [0, 1].map(slot => ({
      identity: identity(String(1050 + slot), slot), boot_nonce: uuid(String(1052 + slot)), pid: 20 + slot,
      private_port: 3_010 + slot, revision: 5, content_hash: repository.getSnapshot().content_hash,
      plugin_catalog_hash: CATALOG, publication: null, guard: null, drain_id: uuid(String(1054 + slot)),
      deadline_boot_id: 'fixture-kernel', start_deadline_ns: null,
    }));
    repository.freezePublicationRetirement('owner-6', 0, members, CREATED_AT + 5);
    repository.stopPublicationRetirement('owner-6', 'exit_unknown', CREATED_AT + 6);
    const unconfirmed = identity('1064');
    repository.registerWorkerLaunch(unconfirmed, guard(unconfirmed.worker_instance_id, '1065'), null, CREATED_AT + 6);
    for (let expected = 6; expected < 9; expected += 1) commit(repository, `saved-${expected + 1}`, expected, CREATED_AT + 7, [0, 1]);
    const saved = repository.getSnapshot();
    const history = repository.getOperationState('owner-6');
    const retirement = repository.getPublicationRetirement('owner-6');
    repository.consumeRuntimeRecoveryRestartTicket(uuid('1066'), { owner: uuid('1'), boot_id: 'fixture-kernel', monotonic_ns: '0' });
    expect(() => repository.claimPublicationTarget(OTHER_CATALOG, CREATED_AT + 8)).toThrow('catalog identity is immutable');
    const stoppedContainerId = '1'.repeat(64);
    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);
    const accessLockPath = process.env.BUNGEE_ACCESS_DB_PATH;
    process.env.BUNGEE_ACCESS_DB_PATH = join(dbPath, '..', 'access.db');
    try {
      const activeLock = await acquireMasterInstanceLock(`${dbPath}.lock`);
      try { await expect(prepareStoppedDockerCutover(dbPath, stoppedContainerId)).rejects.toThrow('instance lock'); }
      finally { await activeLock.release(); }

      const cutover = await prepareStoppedDockerCutover(dbPath, stoppedContainerId);
      expect(cutover).toMatchObject({ runtime_epoch: 1, saved_revision: 9, stopped_container_id: stoppedContainerId });
      const restarted = ConfigRepository.open(dbPath);
      try {
        expect(restarted.getSnapshot()).toEqual(saved);
        expect(restarted.getActivePublication()).toBeNull();
        expect(restarted.getOutstandingPublicationCandidates()).toEqual([]);
        expect(restarted.getWorkerLaunchInventory()).toEqual([]);
        expect(restarted.getRuntimeRecoveryBudget().tickets).toBe(0);
        expect(restarted.getDatabase().query('SELECT ticket_id FROM runtime_recovery_tickets').all()).toEqual([{ ticket_id: uuid('1066') }]);
        expect(restarted.getOperationState('owner-6')).toEqual(history);
        expect(restarted.getPublicationRetirement('owner-6')).toEqual(retirement);
        expect(restarted.getPublicationRetirement('owner-6')?.evidence).toEqual(members.map(({ identity: worker }) =>
          expect.objectContaining({ member_id: worker.worker_instance_id, exit_state: 'unknown', cleanup_state: 'unknown' })));
        expect(restarted.getWorkerLaunch(unconfirmed.worker_instance_id)).toMatchObject({ exited: false, cleanup_released: false });
        expect(() => restarted.recordWorkerLaunchExit(unconfirmed.worker_instance_id, { kind: 'exited', cleanup: 'released' }, CREATED_AT + 9)).toThrow(ConfigRepositoryError);
        expect(() => restarted.markPublicationRetirementReleased('owner-6', CREATED_AT + 9)).toThrow(ConfigRepositoryError);
        expect(commit(restarted, 'owner-6', 5, CREATED_AT, [0, 1])).toEqual({ kind: 'duplicate', operation: history?.operation });
        expect(restarted.claimPublicationTarget(OTHER_CATALOG, CREATED_AT + 10)).toMatchObject({
          operation: { mutation_id: 'saved-9', state: 'committed' }, snapshot: saved, plugin_catalog_hash: OTHER_CATALOG,
        });
        expect(restarted.getOperation('saved-7')?.state).toBe('superseded');
        expect(restarted.getOperation('saved-8')?.state).toBe('superseded');
        restarted.verify();
      } finally { restarted.close(); }

      expect(await prepareStoppedDockerCutover(dbPath, stoppedContainerId)).toEqual(cutover);
      const reopened = ConfigRepository.open(dbPath);
      try {
        expect(reopened.getRuntimeEpoch()).toBe(1);
        expect(reopened.getActivePublication()?.operation.mutation_id).toBe('saved-9');
      } finally { reopened.close(); }
    } finally {
      if (accessLockPath === undefined) delete process.env.BUNGEE_ACCESS_DB_PATH;
      else process.env.BUNGEE_ACCESS_DB_PATH = accessLockPath;
    }
  });

  test('cutover failure on a version 10 database rolls back the entire migration', () => {
    const dbPath = databasePath();
    const db = new Database(dbPath, { create: true, readwrite: true, strict: true });
    try {
      migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.slice(0, 10));
      db.run(`CREATE TEMP TRIGGER fail_cutover BEFORE UPDATE ON runtime_recovery_budget
        BEGIN SELECT RAISE(ABORT,'fixture budget update failed'); END`);
      let failure: unknown;
      try { prepareConfigurationRuntimeCutover(db, 'a'.repeat(64), CREATED_AT); }
      catch (error) { failure = error; }
      expect(failure).toMatchObject({ code: 'migration_failed', cause: { message: 'fixture budget update failed' } });
    } finally { db.close(); }

    const reopened = new Database(dbPath, { readwrite: true, strict: true });
    try {
      verifySchemaFingerprint(reopened, 10);
      expect(reopened.query('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual(CONFIG_MIGRATIONS.slice(0, 10).map(({ version }) => ({ version })));
      expect(reopened.query("SELECT name FROM sqlite_schema WHERE name='runtime_cutovers'").get()).toBeNull();
      expect(prepareConfigurationRuntimeCutover(reopened, 'a'.repeat(64), CREATED_AT)).toMatchObject({ runtime_epoch: 1, saved_revision: 1 });
    } finally { reopened.close(); }
  });

  test('cutover rejects a nonempty SQLite file without configuration schema', async () => {
    const dbPath = databasePath();
    const db = new Database(dbPath, { create: true, readwrite: true, strict: true });
    try { db.run('PRAGMA user_version=7'); }
    finally { db.close(); }
    expect(statSync(dbPath).size).toBeGreaterThan(0);
    const accessDbPath = process.env.BUNGEE_ACCESS_DB_PATH;
    process.env.BUNGEE_ACCESS_DB_PATH = join(dbPath, '..', 'access.db');
    try {
      await expect(prepareStoppedDockerCutover(dbPath, 'b'.repeat(64))).rejects.toThrow('requires an existing configuration database');
    } finally {
      if (accessDbPath === undefined) delete process.env.BUNGEE_ACCESS_DB_PATH;
      else process.env.BUNGEE_ACCESS_DB_PATH = accessDbPath;
    }
    const reopened = new Database(dbPath, { readonly: true, strict: true });
    try {
      expect(reopened.query('PRAGMA user_version').get()).toEqual({ user_version: 7 });
      expect(reopened.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
    } finally { reopened.close(); }
  });

  test('cutover preserves existing serving authority replay and rejects new archived authority', () => {
    const { repository } = openFileRepository();
    commit(repository, 'frozen-r2', 1, CREATED_AT, []);
    claim(repository);
    repository.beginPublication('frozen-r2', CREATED_AT + 1);
    const frozen = repository.freezePublicationServingSet('frozen-r2', 0, []);
    prepareConfigurationRuntimeCutover(repository.getDatabase(), 'c'.repeat(64), CREATED_AT + 2);

    commit(repository, 'unfrozen-r3', 2, CREATED_AT + 3, []);
    claim(repository, CREATED_AT + 4);
    repository.beginPublication('unfrozen-r3', CREATED_AT + 4);
    expect(repository.getPublicationServingSet('unfrozen-r3', 0)).toBeNull();
    prepareConfigurationRuntimeCutover(repository.getDatabase(), 'd'.repeat(64), CREATED_AT + 5);

    expect(repository.freezePublicationServingSet('frozen-r2', 0, [])).toEqual(frozen);
    expect(() => repository.freezePublicationServingSet('unfrozen-r3', 0, [])).toThrow('does not belong to the current runtime');
    expect(repository.getPublicationServingSet('unfrozen-r3', 0)).toBeNull();
  });

  test('cutover rolls back atomically and permits startup at the saved revision with an archived recovery', () => {
    const dbPath = databasePath();
    copyFileSync(templateDbPath, dbPath);
    const offline = ConfigRepository.open(dbPath, { offline: true });
    repositories.push(offline);
    commit(offline, 'recovery-source', 1, CREATED_AT, []);
    claim(offline);
    offline.beginPublication('recovery-source', CREATED_AT + 1);
    offline.finalizePublication('recovery-source', { outcome: 'degraded', error_code: 'control_readiness_failed',
      error_detail: 'fixture control is unavailable', recovery_disposition: 'deterministic_control_failure' }, CREATED_AT + 2);
    const originalRecovery = offline.createManualRecovery(uuid('2100'), 'recovery-source', 2, CREATED_AT + 3);
    offline.claimRecoveryAttempt(originalRecovery.recovery_id, 0, CREATED_AT + 4);
    const running = offline.getRecovery(originalRecovery.recovery_id);
    const oldOperation = offline.getCurrentOperationState();
    const db = offline.getDatabase();
    db.run(`CREATE TEMP TRIGGER fail_cutover BEFORE UPDATE ON runtime_recovery_budget
      BEGIN SELECT RAISE(ABORT,'fixture budget update failed'); END`);
    const stoppedContainerId = '2'.repeat(64);
    expect(() => prepareConfigurationRuntimeCutover(db, stoppedContainerId, CREATED_AT + 5)).toThrow(ConfigRepositoryError);
    expect(offline.getRuntimeEpoch()).toBe(0);
    expect(offline.getPublicationRecoveryBarrier()).toEqual(running);
    db.run('DROP TRIGGER fail_cutover');

    expect(prepareConfigurationRuntimeCutover(db, stoppedContainerId, CREATED_AT + 5)).toMatchObject({ runtime_epoch: 1, saved_revision: 2 });
    expect(offline.getCurrentRecovery()).toBeNull();
    expect(offline.getPublicationRecoveryBarrier()).toBeNull();
    expect(offline.getCurrentOperationState()).toBeNull();
    expect(offline.getOperationState('recovery-source')).toEqual(oldOperation);
    expect(offline.claimPublicationTarget(OTHER_CATALOG, CREATED_AT + 6)).toBeNull();
    expect(offline.getSnapshot()).toMatchObject({ revision: 2, content_hash: hashConfigurationContent(VALUE) });
    expect(offline.getRecovery(originalRecovery.recovery_id)).toEqual(running);
    expect(offline.createManualRecovery(originalRecovery.recovery_id, 'recovery-source', 2, CREATED_AT + 6)).toEqual(running);
    expect(() => offline.claimRecoveryAttempt(originalRecovery.recovery_id, 0, CREATED_AT + 6)).toThrow(ConfigRepositoryError);
    expect(offline.createManualRecovery(uuid('2101'), 'recovery-source', 2, CREATED_AT + 6)).toMatchObject({ state: 'scheduled' });
    offline.verify();
  });

  test('blocks a new claim while an older batch retirement is unresolved', () => {
    // Given
    const { repository } = open();
    commit(repository, 'old-r2', 1);
    commit(repository, 'new-r3', 2, CREATED_AT + 1);
    repository['db'].run(`INSERT INTO configuration_retirements
      (mutation_id,generation,members_json,state,reason_code,updated_at)
      VALUES ('old-r2',0,'[]','stopped','exit_unknown',?)`, [CREATED_AT + 2]);

    // When / Then
    let captured: unknown;
    try {
      claim(repository);
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(ConfigRepositoryError);
    if (captured instanceof ConfigRepositoryError) expect(captured.code).toBe('invalid_operation');
    expect(repository.getActivePublication()).toBeNull();

    repository['db'].run("UPDATE configuration_retirements SET state='released',reason_code=NULL WHERE mutation_id='old-r2'");
    const owner = claim(repository, CREATED_AT + 3);
    expect(owner.operation).toMatchObject({ mutation_id: 'new-r3', committed_revision: 3 });
    expect(repository.getOperation('old-r2')).toMatchObject({ state: 'superseded' });
  });
});

describe('in-place publication ledger and commit binding', () => {
  const CANDIDATE = { ...VALUE, logical_configuration: { ...VALUE.logical_configuration, log_level: 'debug' } };
  const MASTER_GENERATION = uuid('1');
  const INGRESS_INSTANCE = uuid('3');
  const INGRESS_BOOT = uuid('4');
  const PREVIOUS_HASH = hashConfigurationContent(VALUE) as Sha256Digest;
  const CANDIDATE_HASH = hashConfigurationContent(CANDIDATE) as Sha256Digest;

  function admission(revision: number, contentHash: Sha256Digest, slot: number, sequence: number) {
    return {
      websocket_max_connections: 128,
      websocket_max_message_bytes: 1_048_576,
      master_generation: MASTER_GENERATION,
      admission_sequence: sequence,
      revision,
      content_hash: contentHash,
      plugin_catalog_hash: CATALOG,
      workers: [{
        master_generation: MASTER_GENERATION,
        worker_instance_id: uuid(String(20 + slot)),
        boot_nonce: uuid(String(30 + slot)),
        worker_slot: slot,
        private_port: 4_100 + slot,
      }],
    };
  }

  function publication(revision: number, contentHash: Sha256Digest, slot = 0) {
    const previous = admission(revision - 1, PREVIOUS_HASH, slot, Number(revision) * 10 - 1);
    const candidate = admission(revision, contentHash, slot, Number(revision) * 10);
    return {
      mode: 'in_place' as const,
      pluginCatalogHash: CATALOG,
      previousRevision: revision - 1,
      previousContentHash: PREVIOUS_HASH,
      ingressInstanceId: INGRESS_INSTANCE,
      ingressBootNonce: INGRESS_BOOT,
      previousAdmission: previous,
      candidateAdmission: candidate,
      workerProofs: candidate.workers.map(worker => ({
        identity: { master_generation: worker.master_generation, worker_instance_id: worker.worker_instance_id,
          worker_slot: worker.worker_slot },
        boot_nonce: worker.boot_nonce, pid: 500 + worker.worker_slot, private_port: worker.private_port,
        kernel_boot_id: 'linux:22222222-2222-4222-8222-222222222222',
        prepared_revision: revision, prepared_content_hash: contentHash, prepared_plugin_catalog_hash: CATALOG,
      })),
    };
  }

  function inPlaceCommit(repository: ConfigRepository, mutationId: string, expectedRevision: number,
    aggregate = CANDIDATE, slots: readonly number[] = [0]) {
    return repository.commitPrepared(prepareCommitCommand({
      mutation_id: mutationId, expected_revision: expectedRevision, aggregate,
      kind: 'config', created_at: CREATED_AT, target_worker_slots: slots,
    }), publication(expectedRevision + 1, hashConfigurationContent(aggregate) as Sha256Digest, slots[0]!));
  }

  test('opening with an incomplete catalog preserves a prepared in-place publication', () => {
    const { repository, dbPath } = openFileRepository();
    const mutationId = 'restore-in-place-catalog';
    const aggregate = { ...CANDIDATE, plugin_activations: [{ plugin_name: 'missing-plugin' }] };
    expect(inPlaceCommit(repository, mutationId, 1, aggregate).kind).toBe('committed');
    const saved = repository.getSnapshot();
    const active = repository.getActivePublication();
    const ledger = repository.getActiveInPlacePublication();
    expect(active?.operation).toMatchObject({ mutation_id: mutationId, state: 'publishing', prepare_started: true });
    expect(ledger).toMatchObject({ mutation_id: mutationId, state: 'cutover_pending' });

    const reopened = ConfigRepository.open(dbPath, { compileOptions: { availablePlugins: new Set(), pluginSchemas: new Map() } });
    try {
      expect(reopened.getSnapshot()).toEqual(saved);
      expect(reopened.getActivePublication()).toEqual(active);
      expect(reopened.getActiveInPlacePublication()).toEqual(ledger);
    } finally { reopened.close(); }
  });

  test.skipIf(process.platform !== 'linux').each([
    'cutover_pending', 'sealed', 'foreign_boot', 'reboot', 'reboot_without_proof', 'mixed_boot',
  ] as const)(
    'cold recovery preserves in-place ledger and fences the physical batch at %s', async (stage) => {
      const { repository, dbPath } = openFileRepository();
      const mutationId = 'in-place-cold-r2';
      const originalKey = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      const key = randomBytes(32);
      process.env.BUNGEE_PLUGIN_SECRETS_KEY = key.toString('base64');
      const ingressPath = join(dbPath, '..', 'ingress.lock');
      let ingress = await acquireMasterInstanceLock(ingressPath);
      const directory = join(dbPath, '..', 'runtime', 'workers');
      const previous = repository.getSnapshot();
      const proposed = publication(2, CANDIDATE_HASH);
      const proof = proposed.workerProofs[0]!;
      const guard = armProcessLifetimeGuard({ directory: join(directory, 'guards'), processInstanceId: proof.identity.worker_instance_id });
      const mountPath = '/run/secrets/bungee-recovery-host-key';
      const temporaryKey = join(dbPath, '..', 'recovery-host-key');
      const physicalKey = randomBytes(32);
      const simulateReboot = stage === 'reboot' || stage === 'reboot_without_proof' || stage === 'mixed_boot';
      let simulatedBootId: string | undefined;
      let keyReads = 0;
      let suspendKeyAfterRead: number | undefined;
      const realOpen = fs.openSync;
      const realLstat = fs.lstatSync;
      const realRead = fs.readFileSync;
      const realCanonical = fs.realpathSync;
      const keyPath = spyOn(fs, 'realpathSync').mockImplementation(new Proxy(realCanonical, { apply(target, receiver, args) {
        if (args[0] !== mountPath) return Reflect.apply(target, receiver, args);
        return realCanonical(temporaryKey) === temporaryKey ? mountPath : temporaryKey;
      } }));
      const keyOpen = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
        if (path !== mountPath) return realOpen(path, flags, mode);
        if (++keyReads === suspendKeyAfterRead) return realOpen(`${temporaryKey}.missing`, flags, mode);
        return realOpen(temporaryKey, flags, mode);
      });
      const keyStat = spyOn(fs, 'lstatSync').mockImplementation(new Proxy(realLstat, { apply(target, receiver, args) {
        if (args[0] === mountPath) args[0] = temporaryKey;
        return Reflect.apply(target, receiver, args);
      } }));
      const boot = spyOn(fs, 'readFileSync').mockImplementation(new Proxy(realRead, { apply(target, receiver, args) {
        if (args[0] === '/proc/sys/kernel/random/boot_id' && args[1] === 'utf8' && simulatedBootId !== undefined) return simulatedBootId;
        return Reflect.apply(target, receiver, args);
      } }));
      try {
        if (simulateReboot && stage !== 'reboot_without_proof') writeFileSync(temporaryKey, physicalKey, { mode: 0o600 });
        const controller = await claimFileController(repository, dbPath, uuid('1065'));
        const lockStat = statSync(ingress.path, { bigint: true });
        repository.bindIngressLock(ingress.path, { device: lockStat.dev.toString(), inode: lockStat.ino.toString() });
        const differentWorkerBoot = stage === 'foreign_boot' || stage === 'mixed_boot';
        const hostBootId = differentWorkerBoot ? `linux:${uuid('1066')}` : guard.facts.host_boot_id;
        const recordedGuard = { ...guard.facts, host_boot_id: hostBootId };
        repository.registerWorkerLaunch(proof.identity, recordedGuard, null, CREATED_AT);
        repository.recordWorkerLaunchAdmitted(proof.identity.worker_instance_id, CREATED_AT);
        expect(repository.commitPrepared(prepareCommitCommand({
          mutation_id: mutationId, expected_revision: 1, aggregate: CANDIDATE, kind: 'config',
          created_at: CREATED_AT, target_worker_slots: [0],
        }), { ...proposed, previousContentHash: previous.content_hash,
          previousAdmission: { ...proposed.previousAdmission, content_hash: previous.content_hash },
          workerProofs: [{ ...proof, kernel_boot_id: KERNEL_CLOCK_DOMAIN + hostBootId }],
        }).kind).toBe('committed');
        const binding = repository.getDatabase().query('SELECT mutation_id,controller_epoch FROM runtime_publication_ingress_locks').get();
        expect(binding).toEqual({ mutation_id: mutationId, controller_epoch: controller.controller_epoch });
        if (stage === 'sealed') {
          repository.markInPlacePublicationCutoverConfirmed(mutationId, CREATED_AT + 1);
          repository.markDraining(mutationId, CREATED_AT + 1);
          repository.markInPlacePublicationSealed(mutationId, CREATED_AT + 2);
        }
        const ledger = repository.getInPlacePublication(mutationId);
        const blocked = { status: 'blocked', revision: 2, runtime_epoch: 0, worker_count: 1 } as const;
        const earlyBlocked = { ...blocked, worker_count: 0 };
        if (simulateReboot) simulatedBootId = uuid('1067');
        if (stage === 'reboot_without_proof') {
          writeFileSync(temporaryKey, physicalKey, { mode: 0o600 });
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...earlyBlocked, reason_code: 'host_recovery_proof_missing' });
          expect(repository.getActivePublication()).toMatchObject({ operation: { mutation_id: mutationId } });
          return;
        }
        if (stage === 'reboot') {
          await ingress.release();
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...earlyBlocked, reason_code: 'ingress_lock_not_held' });
          ingress = await acquireMasterInstanceLock(ingressPath);
          rmSync(temporaryKey);
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...earlyBlocked, reason_code: 'host_recovery_key_unavailable' });
          writeFileSync(temporaryKey, randomBytes(32), { mode: 0o600 });
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...earlyBlocked, reason_code: 'host_recovery_proof_invalid' });
          writeFileSync(temporaryKey, physicalKey);
          fs.chmodSync(temporaryKey, 0o644);
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...earlyBlocked, reason_code: 'host_recovery_key_unavailable' });
          fs.chmodSync(temporaryKey, 0o600);
        }
        expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({
          ...blocked, reason_code: differentWorkerBoot ? 'worker_guard_domain' : 'worker_guard_live',
        });
        guard.closeAfterChildExit();
        const version = stage === 'sealed' ? repository.getSnapshot() : previous;
        const descriptor: WorkerDescriptorBody = { schema: 'bungee-worker-descriptor-v1', role: 'worker', ...proof.identity,
          pid: proof.pid, boot_nonce: proof.boot_nonce, control_port: 6_010, started_at: CREATED_AT,
          phase: 'serving', frozen: false, lifetime_guard: { ...recordedGuard, held: true },
          private_port: proof.private_port, revision: version.revision, content_hash: version.content_hash, plugin_catalog_hash: CATALOG,
          evidence: { kind: 'ready', message: { status: 'config-ready', ...proof.identity,
            pid: proof.pid, boot_nonce: proof.boot_nonce, private_port: proof.private_port,
            revision: version.revision, content_hash: version.content_hash, plugin_catalog_hash: CATALOG, publication: null,
            plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [],
          } },
        };
        if (!differentWorkerBoot) {
          await signWorker(directory, { ...descriptor, content_hash: OTHER_CATALOG }, key);
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...blocked, reason_code: 'worker_descriptor_conflict' });
        }
        await signWorker(directory, descriptor, key);
        if (stage === 'reboot') {
          suspendKeyAfterRead = keyReads + 2;
          expect(repository.recoverInterruptedPublication(ingress.path)).toEqual({ ...blocked, reason_code: 'host_recovery_key_unavailable' });
          expect(repository.getRuntimeEpoch()).toBe(0);
        }
        expect(repository.recoverInterruptedPublication(ingress.path)).toEqual(differentWorkerBoot
          ? { ...blocked, reason_code: 'worker_guard_domain' }
          : { status: 'recovered', reason_code: null, revision: 2, runtime_epoch: 1, worker_count: 1 });
        expect(repository.getInPlacePublication(mutationId)).toEqual(ledger);
        expect(repository.getSnapshot()).toMatchObject({ revision: 2, content_hash: CANDIDATE_HASH });
        if (differentWorkerBoot) {
          expect(repository.getActivePublication()).toMatchObject({ operation: { mutation_id: mutationId, state: 'publishing' } });
        } else {
          expect(repository.getActivePublication()).toBeNull();
          expect(repository.getWorkerLaunchInventory()).toEqual([]);
        }
        repository.verify();
      } finally {
        boot.mockRestore();
        keyStat.mockRestore();
        keyOpen.mockRestore();
        keyPath.mockRestore();
        guard.closeAfterChildExit();
        await ingress.release();
        if (originalKey === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
        else process.env.BUNGEE_PLUGIN_SECRETS_KEY = originalKey;
      }
    },
  );

  test('upgrades from v12 and keeps the ledger row immutable once terminal', () => {
    const db = new Database(':memory:');
    migrateConfigurationDatabase(db, CONFIG_MIGRATIONS.filter(migration => migration.version <= 12));
    expect(db.query<{ v: number }, []>('SELECT max(version) AS v FROM schema_migrations').get()!.v).toBe(12);
    migrateConfigurationDatabase(db);
    expect(verifySchemaFingerprint(db, CONFIG_MIGRATIONS.at(-1)!.version, CONFIG_MIGRATIONS)).toBeUndefined();
    db.close();

    const { repository } = open();
    inPlaceCommit(repository, 'ledger-r2', 1);
    expect(repository.getInPlacePublication('ledger-r2')).toMatchObject({ state: 'cutover_pending' });
    const sql = repository.getDatabase();

    expect(() => sql.run('DELETE FROM configuration_in_place_publications')).toThrow('history is immutable');
    expect(() => sql.run("UPDATE configuration_in_place_publications SET previous_revision=previous_revision+1")).toThrow('identity is immutable');
    expect(() => sql.run("UPDATE configuration_in_place_publications SET worker_proofs_json='[]'")).toThrow('identity is immutable');
    repository.markInPlacePublicationCutoverConfirmed('ledger-r2', CREATED_AT + 1);
    repository.markInPlacePublicationSealed('ledger-r2', CREATED_AT + 2);
    repository.markInPlacePublicationReleased('ledger-r2', CREATED_AT + 3);
    expect(() => sql.run("UPDATE configuration_in_place_publications SET updated_at=updated_at+1")).toThrow('terminal in-place publication is immutable');
    // The owner must be released before another publication may bind.
    repository.markDraining('ledger-r2', CREATED_AT + 3);
    repository.finalizePublication('ledger-r2', { outcome: 'converged', in_place_released: true }, CREATED_AT + 4);

    inPlaceCommit(repository, 'ledger-r3', 2, CANDIDATE, [0]);
    repository.markInPlacePublicationAborted('ledger-r3', CREATED_AT + 5);
    expect(repository.getInPlacePublication('ledger-r3')).toMatchObject({ state: 'aborted' });
    expect(() => repository.getDatabase().run("UPDATE configuration_in_place_publications SET state='sealed' WHERE mutation_id='ledger-r3'"))
      .toThrow('terminal in-place publication is immutable');
  });

  test('binds operation, worker attempts and the ledger in one transaction without retirement or launch records', () => {
    const { repository } = open();
    expect(inPlaceCommit(repository, 'bind-r2', 1).kind).toBe('committed');

    expect(repository.getSnapshot().revision).toBe(2);
    expect(repository.getOperationState('bind-r2')).toMatchObject({
      operation: { state: 'publishing', prepare_started: true, committed_revision: 2 },
      workers: [{ worker_slot: 0, state: 'converged', attempt_no: 1, applied_revision: 2 }],
    });
    expect(repository.getInPlacePublication('bind-r2')).toMatchObject({
      state: 'cutover_pending', previous_revision: 1, previous_content_hash: PREVIOUS_HASH,
      plugin_catalog_hash: CATALOG, ingress_instance_id: INGRESS_INSTANCE, ingress_boot_nonce: INGRESS_BOOT,
    });
    expect(repository.getActiveInPlacePublication()?.mutation_id).toBe('bind-r2');
    expect(repository.getPublicationRetirement('bind-r2')).toBeNull();
    expect(repository.getPublicationServingSet('bind-r2', 0)).toBeNull();
    expect(repository.getUnsettledWorkerLaunches()).toEqual([]);
    expect(repository.getWorkerLaunchInventory()).toEqual([]);
  });

  test('rolls the whole commit back when the in-place evidence does not match', () => {
    const { repository } = open();
    const base = {
      mutation_id: 'rollback-r2', expected_revision: 1, aggregate: CANDIDATE,
      kind: 'config' as const, created_at: CREATED_AT, target_worker_slots: [0],
    };
    const valid = publication(2, CANDIDATE_HASH);
    const prepared = prepareCommitCommand(base);

    expect(() => repository.commitPrepared(prepared, { ...valid, previousRevision: 5 })).toThrow('does not match configuration commit');
    expect(() => repository.commitPrepared(prepared, { ...valid,
      candidateAdmission: { ...valid.candidateAdmission, content_hash: OTHER_CATALOG } })).toThrow('does not match configuration commit');
    expect(() => repository.commitPrepared(prepared, { ...valid,
      candidateAdmission: { ...valid.candidateAdmission, admission_sequence: valid.previousAdmission.admission_sequence } }))
      .toThrow('admission sequence must advance');
    expect(() => repository.commitPrepared(prepared, { ...valid,
      workerProofs: [{ ...valid.workerProofs[0]!, prepared_revision: 9 }] })).toThrow('does not match configuration commit');
    expect(() => repository.commitPrepared(prepared, { ...valid,
      workerProofs: [{ ...valid.workerProofs[0]!, identity: { ...valid.workerProofs[0]!.identity, worker_slot: 3 } }] }))
      .toThrow('does not match configuration commit');

    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.getOperation('rollback-r2')).toBeNull();
    expect(repository.getInPlacePublication('rollback-r2')).toBeNull();
    expect(repository.getActiveInPlacePublication()).toBeNull();
  });

  test('blocks a newer target until the in-place ledger is terminal', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'block-r2', 1);
    commit(repository, 'block-r3', 2);

    // While the owner is live, claim answers with the owner and never reaches the newer target.
    expect(claim(repository, CREATED_AT + 1).operation.mutation_id).toBe('block-r2');
    repository.markInPlacePublicationCutoverConfirmed('block-r2', CREATED_AT + 1);
    expect(claim(repository, CREATED_AT + 2).operation.mutation_id).toBe('block-r2');
    repository.markInPlacePublicationSealed('block-r2', CREATED_AT + 2);
    expect(claim(repository, CREATED_AT + 3).operation.mutation_id).toBe('block-r2');

    repository.markDraining('block-r2', CREATED_AT + 3);
    repository.markInPlacePublicationReleased('block-r2', CREATED_AT + 4);
    repository.finalizePublication('block-r2', { outcome: 'converged', in_place_released: true }, CREATED_AT + 5);
    expect(claim(repository, CREATED_AT + 6).operation.mutation_id).toBe('block-r3');
  });

  test('blocks a claim while an in-place ledger stays open without a publication owner', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'block-barrier-r2', 1);
    commit(repository, 'block-barrier-r3', 2);
    // Simulate a master that lost its owner (e.g. after a restart) while the ledger was never closed.
    repository.getDatabase().run("UPDATE configuration_operations SET state='degraded',result_status=202,error_code='control_readiness_failed',error_detail='simulated' WHERE mutation_id='block-barrier-r2'");

    expect(() => claim(repository, CREATED_AT + 1)).toThrow('blocked by an active in-place publication');
    repository.markInPlacePublicationCutoverConfirmed('block-barrier-r2', CREATED_AT + 1);
    expect(() => claim(repository, CREATED_AT + 2)).toThrow('blocked by an active in-place publication');
    repository.markInPlacePublicationSealed('block-barrier-r2', CREATED_AT + 2);
    expect(() => claim(repository, CREATED_AT + 3)).toThrow('blocked by an active in-place publication');
    expect(repository.getActivePublication()).toBeNull();

    repository.markInPlacePublicationReleased('block-barrier-r2', CREATED_AT + 3);
    expect(claim(repository, CREATED_AT + 4).operation.mutation_id).toBe('block-barrier-r3');
  });

  test('enforces strict transitions and keeps terminal ledgers idempotent', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'chain-r2', 1);

    expect(() => repository.markInPlacePublicationSealed('chain-r2', CREATED_AT + 1)).toThrow('cannot move from cutover_pending to sealed');
    expect(() => repository.markInPlacePublicationReleased('chain-r2', CREATED_AT + 1)).toThrow('cannot move from cutover_pending to released');
    const confirmed = repository.markInPlacePublicationCutoverConfirmed('chain-r2', CREATED_AT + 1);
    expect(repository.markInPlacePublicationCutoverConfirmed('chain-r2', CREATED_AT + 2)).toEqual(confirmed);
    expect(() => repository.markInPlacePublicationReleased('chain-r2', CREATED_AT + 2)).toThrow('cannot move from cutover_confirmed to released');
    expect(() => repository.markInPlacePublicationAborted('chain-r2', CREATED_AT + 2)).toThrow('cannot be aborted');
    expect(() => repository.markInPlacePublicationCutoverConfirmed('chain-r2', CREATED_AT)).toThrow('timestamp regressed');

    repository.markInPlacePublicationSealed('chain-r2', CREATED_AT + 3);
    repository.markInPlacePublicationReleased('chain-r2', CREATED_AT + 4);
    expect(repository.markInPlacePublicationReleased('chain-r2', CREATED_AT + 5)).toMatchObject({ state: 'released' });
    expect(repository.markInPlacePublicationSealed('chain-r2', CREATED_AT + 5)).toMatchObject({ state: 'released' });
    expect(() => repository.markInPlacePublicationAborted('chain-r2', CREATED_AT + 5)).toThrow(ConfigRepositoryError);
  });

  test('aborted ledgers never confirm and only a pending ledger may abort', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'abort-r2', 1);
    expect(repository.markInPlacePublicationAborted('abort-r2', CREATED_AT + 1)).toMatchObject({ state: 'aborted' });
    expect(repository.markInPlacePublicationAborted('abort-r2', CREATED_AT + 2)).toMatchObject({ state: 'aborted' });
    expect(() => repository.markInPlacePublicationCutoverConfirmed('abort-r2', CREATED_AT + 2)).toThrow(ConfigRepositoryError);
    expect(() => repository.markInPlacePublicationSealed('abort-r2', CREATED_AT + 2)).toThrow(ConfigRepositoryError);
    expect(() => repository.markInPlacePublicationReleased('abort-r2', CREATED_AT + 2)).toThrow(ConfigRepositoryError);
    expect(() => repository.getDatabase().run("UPDATE configuration_in_place_publications SET state='cutover_pending' WHERE mutation_id='abort-r2'"))
      .toThrow('terminal in-place publication is immutable');
  });

  test('requires a released ledger for convergence and an aborted ledger for failure', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'guard-r2', 1);
    const released = { outcome: 'converged', in_place_released: true } as const;
    const replacementFailed = { outcome: 'degraded', error_code: 'replacement_convergence_failed',
      error_detail: 'replacement failed', recovery_disposition: 'retryable' } as const;

    expect(() => repository.finalizePublication('guard-r2', released, CREATED_AT + 1)).toThrow('ledger is not released');
    expect(() => repository.finalizePublication('guard-r2', { outcome: 'converged', old_workers_exited: true }, CREATED_AT + 1))
      .toThrow('convergence requires a released ledger');
    expect(() => repository.finalizePublication('guard-r2', replacementFailed, CREATED_AT + 1))
      .toThrow('in-place failure prerequisites are not met');
    expect(() => repository.finalizePublication('guard-r2', { outcome: 'degraded', error_code: 'control_readiness_failed',
      error_detail: 'control failed', recovery_disposition: 'retryable' }, CREATED_AT + 1))
      .toThrow('in-place publication control failure requires an aborted ledger');

    repository.markInPlacePublicationAborted('guard-r2', CREATED_AT + 2);
    expect(repository.finalizePublication('guard-r2', replacementFailed, CREATED_AT + 3))
      .toMatchObject({ state: 'degraded', error_code: 'replacement_convergence_failed' });
    expect(repository.finalizePublication('guard-r2', replacementFailed, CREATED_AT + 4))
      .toMatchObject({ state: 'degraded' });
  });

  test('finalizes an aborted in-place publication as a control readiness failure', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'guard-control-r2', 1);
    const controlFailed = { outcome: 'degraded', error_code: 'control_readiness_failed',
      error_detail: 'control failed', recovery_disposition: 'retryable' } as const;

    repository.markInPlacePublicationAborted('guard-control-r2', CREATED_AT + 1);
    expect(repository.finalizePublication('guard-control-r2', controlFailed, CREATED_AT + 2))
      .toMatchObject({ state: 'degraded', error_code: 'control_readiness_failed' });
    // The ledger stays reachable for an idempotent replay after the operation is terminal.
    expect(repository.markInPlacePublicationAborted('guard-control-r2', CREATED_AT + 3)).toMatchObject({ state: 'aborted' });
  });

  test('converges an in-place publication only after seal and release', () => {
    const { repository } = open();
    inPlaceCommit(repository, 'drain-r2', 1);
    const released = { outcome: 'converged', in_place_released: true } as const;

    repository.markInPlacePublicationCutoverConfirmed('drain-r2', CREATED_AT + 1);
    repository.markDraining('drain-r2', CREATED_AT + 2);
    expect(() => repository.finalizePublication('drain-r2', released, CREATED_AT + 3)).toThrow('ledger is not released');
    repository.markInPlacePublicationSealed('drain-r2', CREATED_AT + 3);
    expect(() => repository.finalizePublication('drain-r2', released, CREATED_AT + 4)).toThrow('ledger is not released');

    repository.markInPlacePublicationReleased('drain-r2', CREATED_AT + 4);
    expect(repository.finalizePublication('drain-r2', released, CREATED_AT + 5))
      .toMatchObject({ state: 'converged', result_status: 200 });
    expect(repository.finalizePublication('drain-r2', released, CREATED_AT + 6)).toMatchObject({ state: 'converged' });
    expect(repository.markInPlacePublicationReleased('drain-r2', CREATED_AT + 7)).toMatchObject({ state: 'released' });
    expect(repository.getInPlacePublication('drain-r2')).toMatchObject({ state: 'released' });
    expect(repository.getActiveInPlacePublication()).toBeNull();
  });

  test('refuses an in-place release proof for a blue-green publication', () => {
    const { repository } = open();
    commit(repository, 'bluegreen-r2', 1);
    claim(repository);
    repository.beginPublication('bluegreen-r2', CREATED_AT + 1);
    repository.beginWorkerAttempt('bluegreen-r2', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('bluegreen-r2', 0, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 3);
    repository.enterPublicationPrepare('bluegreen-r2', 2, CREATED_AT + 4);
    repository.markDraining('bluegreen-r2', CREATED_AT + 5);

    expect(() => repository.finalizePublication('bluegreen-r2', { outcome: 'converged', in_place_released: true,
      recovery_disposition: 'retryable' } as any, CREATED_AT + 6)).toThrow('requires an in-place publication');
  });
});
