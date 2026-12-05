import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import { ConfigRepository, ConfigRepositoryError } from '../../../src/config-storage';
import { verifyAndReadRepositorySnapshot } from '../../../src/config-storage/repository-snapshot';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';
import { settleWorkerLaunch } from '../../helpers/worker-launch';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const CREATED_AT = 1_700_000_000_000;
const PLUGIN_CATALOG_HASH = `sha256:${'c'.repeat(64)}` as const;
const AGGREGATE: ConfigurationAggregate = {
  logical_configuration: {
    auth: { enabled: true, tokens: ['literal'] }, services: [], routes: [], plugins: [],
  },
  plugin_activations: [],
};
const roots: string[] = [];
const repositories: ConfigRepository[] = [];
let templateRoot: string;
let templateDbPath: string;
beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'bungee-publication-state-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
});
afterAll(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

function open(): { readonly repository: ConfigRepository } {
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  return { repository };
}

function openFileRepository(): { readonly repository: ConfigRepository; readonly dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'bungee-publication-state-'));
  roots.push(root);
  const dbPath = join(root, 'config.db');
  copyFileSync(templateDbPath, dbPath);
  const repository = ConfigRepository.open(dbPath);
  repositories.push(repository);
  return { repository, dbPath };
}

function reopen(repository: ConfigRepository, dbPath: string): ConfigRepository {
  repository.close();
  repositories.splice(repositories.indexOf(repository), 1);
  const reopened = ConfigRepository.open(dbPath);
  repositories.push(reopened);
  return reopened;
}

function commit(repository: ConfigRepository, mutationId: string, slots: readonly number[] = [0]): void {
  expect(repository.commit({
    mutation_id: mutationId,
    expected_revision: 1,
    aggregate: AGGREGATE,
    kind: 'config',
    created_at: CREATED_AT,
    target_worker_slots: slots,
  }).kind).toBe('committed');
  expect(repository.claimPublicationTarget(PLUGIN_CATALOG_HASH, CREATED_AT + 1)?.operation.mutation_id)
    .toBe(mutationId);
}

function expectRepositoryError(action: () => unknown, code: ConfigRepositoryError['code']): void {
  let error: unknown;
  try { action(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(ConfigRepositoryError);
  expect(error).toMatchObject({ code });
}

function expectInvalid(action: () => unknown): void {
  expectRepositoryError(action, 'invalid_operation');
}

function expectCorrupt(action: () => unknown): void {
  expectRepositoryError(action, 'schema_corrupt');
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('durable worker publication attempts', () => {
  test('retries a failed target with attempt fencing and rejects a late prior-attempt result', () => {
    const { repository } = open();
    commit(repository, 'retry');
    repository.beginPublication('retry', CREATED_AT + 1);

    expect(repository.beginWorkerAttempt('retry', 0, 0, 'initial', CREATED_AT + 2)).toMatchObject({
      state: 'pending', attempt_no: 1, last_begin_previous_attempt_no: 0, last_begin_reason: 'initial',
    });
    expect(repository.recordWorkerResult('retry', 0, {
      kind: 'failed', attempt_no: 1, error: 'startup failed', applied_revision: 1,
    }, CREATED_AT + 3)).toMatchObject({ state: 'failed', attempt_no: 1 });
    settleWorkerLaunch(repository, 'retry', 0, 1, CREATED_AT + 4);
    expect(repository.beginWorkerAttempt('retry', 0, 1, 'retry', CREATED_AT + 4)).toMatchObject({
      state: 'pending', attempt_no: 2, applied_revision: null, last_error: null,
    });
    expectInvalid(() => repository.recordWorkerResult('retry', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 5));
    expect(repository.recordWorkerResult('retry', 0, {
      kind: 'converged', attempt_no: 2, applied_revision: 2,
    }, CREATED_AT + 5)).toMatchObject({ state: 'converged', attempt_no: 2 });
  });

  test.each(['pending', 'failed', 'converged'] as const)(
    'fences %s rows on master recovery and does not start another attempt on replay',
    (terminal) => {
      const file = terminal === 'failed' ? openFileRepository() : undefined;
      const { repository } = file ?? open();
      const mutationId = `recover-${terminal}`;
      commit(repository, mutationId);
      repository.beginPublication(mutationId, CREATED_AT + 1);
      const first = repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', CREATED_AT + 2);
      if (terminal === 'pending') {
        const replayed = repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', CREATED_AT + 3);
        expect(replayed).toEqual(first);
        expect(replayed.attempt_no).toBe(1);
      }
      if (terminal === 'failed') {
        repository.recordWorkerResult(mutationId, 0, {
          kind: 'failed', attempt_no: 1, error: 'failed', applied_revision: 1,
        }, CREATED_AT + 3);
      } else if (terminal === 'converged') {
        repository.recordWorkerResult(mutationId, 0, {
          kind: 'converged', attempt_no: 1, applied_revision: 2,
        }, CREATED_AT + 3);
      }
      settleWorkerLaunch(repository, mutationId, 0, 1, CREATED_AT + 4);
      const recovered = repository.beginWorkerAttempt(mutationId, 0, 1, 'master_recovery', CREATED_AT + 4);
      expect(recovered).toMatchObject({ state: 'pending', attempt_no: 2, applied_revision: null, last_error: null });
      const checked = file ? reopen(repository, file.dbPath) : repository;
      expect(checked.beginWorkerAttempt(mutationId, 0, 1, 'master_recovery', CREATED_AT + 5)).toEqual(recovered);
    },
  );

  test('accepts exact duplicate terminal results but rejects conflicting, stale, and future results', () => {
    const { repository } = open();
    commit(repository, 'result-idempotent');
    repository.beginPublication('result-idempotent', CREATED_AT + 1);
    repository.beginWorkerAttempt('result-idempotent', 0, 0, 'initial', CREATED_AT + 2);
    const first = repository.recordWorkerResult('result-idempotent', 0, {
      kind: 'failed', attempt_no: 1, error: 'bounded failure', applied_revision: 1,
    }, CREATED_AT + 3);

    expect(repository.recordWorkerResult('result-idempotent', 0, {
      kind: 'failed', attempt_no: 1, error: 'bounded failure', applied_revision: 1,
    }, CREATED_AT + 2)).toEqual(first);
    expectInvalid(() => repository.recordWorkerResult('result-idempotent', 0, {
      kind: 'failed', attempt_no: 1, error: 'different failure', applied_revision: 1,
    }, CREATED_AT + 4));
    expectInvalid(() => repository.recordWorkerResult('result-idempotent', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 4));
    expectInvalid(() => repository.recordWorkerResult('result-idempotent', 0, {
      kind: 'failed', attempt_no: 2, error: 'future',
    }, CREATED_AT + 4));
  });

  test('rejects attempt overflow and fails closed on malformed persisted attempt metadata', () => {
    const { repository } = open();
    commit(repository, 'attempt-corrupt');
    repository.beginPublication('attempt-corrupt', CREATED_AT + 1);
    const db = repository['db'];
    expect(() => db.run(`UPDATE configuration_operation_workers SET attempt_no=9007199254740992`)).toThrow();
    expect(() => db.run(`UPDATE configuration_operation_workers SET attempt_no=1,
      last_begin_previous_attempt_no=0,last_begin_reason='unknown'`)).toThrow();
    db.run('PRAGMA ignore_check_constraints=ON');
    db.run(`UPDATE configuration_operation_workers SET attempt_no=${Number.MAX_SAFE_INTEGER},
      last_begin_previous_attempt_no=${Number.MAX_SAFE_INTEGER - 1},last_begin_reason='master_recovery'`);
    db.run('PRAGMA ignore_check_constraints=OFF');
    expectInvalid(() => repository.beginWorkerAttempt(
      'attempt-corrupt', 0, Number.MAX_SAFE_INTEGER, 'master_recovery', CREATED_AT + 2,
    ));
    db.run('PRAGMA ignore_check_constraints=ON');
    db.run('UPDATE configuration_operation_workers SET attempt_no=9007199254740992');
    db.run('PRAGMA ignore_check_constraints=OFF');
    expectCorrupt(() => verifyAndReadRepositorySnapshot(db));
  });
});

describe('draining and exact terminal outcomes', () => {
  test('persists the draining boundary only after all exact targets converge', () => {
    const { repository } = open();
    commit(repository, 'drain', [0, 1]);
    repository.beginPublication('drain', CREATED_AT + 1);
    for (const slot of [0, 1]) repository.beginWorkerAttempt('drain', slot, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('drain', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    expectInvalid(() => repository.markDraining('drain', CREATED_AT + 4));
    repository.recordWorkerResult('drain', 1, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 4);
    const draining = repository.markDraining('drain', CREATED_AT + 5);
    expect(draining).toMatchObject({ state: 'draining', result_status: null, error_code: null, error_detail: null });
    expect(repository.getActivePublication()?.operation).toMatchObject(draining);
    expect(repository.markDraining('drain', CREATED_AT + 6)).toEqual(draining);
  });

  test('allows replacement failure only after no target remains pending and at least one failed', () => {
    const { repository } = open();
    commit(repository, 'replacement-failed', [0, 1]);
    repository.beginPublication('replacement-failed', CREATED_AT + 1);
    for (const slot of [0, 1]) repository.beginWorkerAttempt('replacement-failed', slot, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('replacement-failed', 0, {
      kind: 'failed', attempt_no: 1, error: 'startup failed',
    }, CREATED_AT + 3);
    settleWorkerLaunch(repository, 'replacement-failed', 0, 1, CREATED_AT + 4);
    expectInvalid(() => repository.finalizePublication('replacement-failed', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'one replacement failed', recovery_disposition: 'retryable',
    }, CREATED_AT + 4));
    repository.recordWorkerResult('replacement-failed', 1, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 4);
    settleWorkerLaunch(repository, 'replacement-failed', 1, 1, CREATED_AT + 5);
    expect(repository.finalizePublication('replacement-failed', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'one replacement failed', recovery_disposition: 'retryable',
    }, CREATED_AT + 5)).toMatchObject({
      state: 'degraded', result_status: 202,
      error_code: 'replacement_convergence_failed', error_detail: 'one replacement failed',
    });
  });

  test.each(['converged', 'degraded'] as const)(
    'requires old-worker exit proof for %s outcomes',
    (outcome) => {
      const file = outcome === 'converged' ? openFileRepository() : undefined;
      const { repository } = file ?? open();
      const mutationId = `drain-${outcome}`;
      commit(repository, mutationId);
      repository.beginPublication(mutationId, CREATED_AT + 1);
      repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', CREATED_AT + 2);
      repository.recordWorkerResult(mutationId, 0, {
        kind: 'converged', attempt_no: 1, applied_revision: 2,
      }, CREATED_AT + 3);
      settleWorkerLaunch(repository, mutationId, 0, 1, CREATED_AT + 4);
      repository.markDraining(mutationId, CREATED_AT + 4);
      const unproved = outcome === 'converged'
        ? { outcome: 'converged', old_workers_exited: false }
        : {
          outcome: 'degraded', error_code: 'old_worker_drain_failed',
          error_detail: 'forced termination completed', old_workers_exited: false, recovery_disposition: 'retryable',
        };
      expectInvalid(() => Reflect.apply(repository.finalizePublication, repository, [mutationId, unproved, CREATED_AT + 5]));
      const proved = outcome === 'converged'
        ? { outcome: 'converged' as const, old_workers_exited: true as const }
        : {
          outcome: 'degraded' as const, error_code: 'old_worker_drain_failed' as const,
          error_detail: 'forced termination completed', old_workers_exited: true as const, recovery_disposition: 'retryable' as const,
        };
      const terminal = repository.finalizePublication(mutationId, proved, CREATED_AT + 5);
      const checked = file ? reopen(repository, file.dbPath) : repository;
      expect(checked.finalizePublication(mutationId, proved, CREATED_AT + 3)).toEqual(terminal);
      const conflicting = outcome === 'converged'
        ? {
          outcome: 'degraded' as const, error_code: 'old_worker_drain_failed' as const,
          error_detail: 'different', old_workers_exited: true as const, recovery_disposition: 'retryable' as const,
        }
        : { outcome: 'converged' as const, old_workers_exited: true as const };
      expectInvalid(() => checked.finalizePublication(mutationId, conflicting, CREATED_AT + 6));
    },
  );
});

describe('publication state corruption', () => {
  test('enforces exact operation terminal combinations in SQLite', () => {
    const { repository } = open();
    commit(repository, 'ddl-terminal');
    const db = repository['db'];
    const invalid = [
      "UPDATE configuration_operations SET state='draining',error_detail='shadow'",
      "UPDATE configuration_operations SET state='degraded',result_status=202,error_code='replacement_convergence_failed',error_detail=NULL",
      "UPDATE configuration_operations SET state='degraded',result_status=202,error_code='old_worker_drain_failed',error_detail='   '",
      "UPDATE configuration_operations SET state='degraded',result_status=202,error_code='worker_convergence_failed',error_detail='failed'",
      `UPDATE configuration_operations SET state='degraded',result_status=202,
       error_code='replacement_convergence_failed',error_detail='${'x'.repeat(513)}'`,
    ] as const;
    for (const sql of invalid) expect(() => db.run(sql)).toThrow();
    expect(() => db.run(`UPDATE configuration_operations SET state='degraded',result_status=202,
      error_code='replacement_convergence_failed',error_detail='failed',drain_recovery_generation=1,
      last_drain_recovery_previous_generation=0`)).toThrow();
    expect(() => db.run(`UPDATE configuration_operations SET state='degraded',result_status=202,
      error_code='control_readiness_failed',error_detail='failed',drain_recovery_generation=1,
      last_drain_recovery_previous_generation=0`)).not.toThrow();
  });

  test('fails closed for invalid operation detail, phase, attempt, and cross-table combinations', () => {
    const corruptions = [
      "UPDATE configuration_operations SET error_detail='shadow'",
      "UPDATE configuration_operations SET state='draining'",
      'UPDATE configuration_operation_workers SET attempt_no=1',
      "UPDATE configuration_operation_workers SET last_begin_reason='retry'",
    ] as const;
    const { repository } = open();
    commit(repository, 'corrupt');
    const db = repository.getDatabase();
    for (const sql of corruptions) {
      db.run('SAVEPOINT publication_corruption');
      try {
        db.run('PRAGMA ignore_check_constraints=ON');
        db.run(sql);
        db.run('PRAGMA ignore_check_constraints=OFF');
        expectCorrupt(() => verifyAndReadRepositorySnapshot(db));
      } finally {
        db.run('ROLLBACK TO publication_corruption');
        db.run('RELEASE publication_corruption');
        db.run('PRAGMA ignore_check_constraints=OFF');
      }
    }
  });
});
