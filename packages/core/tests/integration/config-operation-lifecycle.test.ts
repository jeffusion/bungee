import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigurationAggregate, Sha256Digest } from '@jeffusion/bungee-types';
import {
  ConfigRepository,
  ConfigRepositoryError,
  hashConfigurationContent,
  hashConfigurationRequest,
} from '../../src/config-storage';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../helpers/test-budgets';
import { settleWorkerLaunch } from '../helpers/worker-launch';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const roots: string[] = [];
const repositories: ConfigRepository[] = [];
const CREATED_AT = 1_700_000_000_000;

function aggregate(tokens: readonly string[] = ['literal'], enabled = true): ConfigurationAggregate {
  return {
    logical_configuration: { auth: { enabled, tokens: [...tokens] }, services: [], routes: [], plugins: [] },
    plugin_activations: [],
  };
}

function open(): { readonly repository: ConfigRepository } {
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  return { repository };
}

function openFileRepository() {
  const root = mkdtempSync(join(tmpdir(), 'bungee-config-lifecycle-'));
  roots.push(root);
  const dbPath = join(root, 'config.db');
  copyFileSync(emptyDatabaseTemplate.dbPath, dbPath);
  const repository = ConfigRepository.open(dbPath);
  repositories.push(repository);
  return { repository, dbPath };
}

function counts(dbPath: string): { readonly revisions: number; readonly operations: number; readonly workers: number } {
  const db = new Database(dbPath, { readonly: true, strict: true });
  const result = {
    revisions: db.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_revisions').get()?.count ?? -1,
    operations: db.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operations').get()?.count ?? -1,
    workers: db.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operation_workers').get()?.count ?? -1,
  };
  db.close(true);
  return result;
}

function command(mutationId: string, targets: readonly number[], value = aggregate()) {
  return {
    mutation_id: mutationId,
    expected_revision: 1,
    aggregate: value,
    kind: 'config' as const,
    created_at: CREATED_AT,
    target_worker_slots: targets,
  };
}

function nextCommand(mutationId: string, targets: readonly number[] = [1]) {
  return { ...command(mutationId, targets), expected_revision: 2, created_at: CREATED_AT + 10 };
}

function beginTargets(repository: ConfigRepository, mutationId: string, slots: readonly number[]): void {
  for (const slot of slots) {
    repository.beginWorkerAttempt(mutationId, slot, 0, 'initial', CREATED_AT + 2);
    settleWorkerLaunch(repository, mutationId, slot, 1, CREATED_AT + 2);
  }
}

const CATALOG: Sha256Digest = `sha256:${'a'.repeat(64)}`;

function claim(repository: ConfigRepository) {
  const active = repository.claimPublicationTarget(CATALOG, CREATED_AT);
  if (active === null) throw new Error('expected a claimed publication target');
  return active;
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const emptyDatabaseTemplate = (() => {
  const root = mkdtempSync(join(tmpdir(), 'bungee-config-lifecycle-empty-'));
  const dbPath = join(root, 'config.db');
  let repository: ConfigRepository | undefined;
  try {
    repository = ConfigRepository.open(dbPath);
    if (repository.getSnapshot().revision !== 1) throw new Error('empty template revision was not 1');
    repository.close();
    repository = undefined;
    const inspector = new Database(dbPath, { readonly: true, strict: true });
    try {
      const counts = {
        operations: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operations').get()?.count ?? -1,
        workers: inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operation_workers').get()?.count ?? -1,
        migratedPluginTables: inspector.query<{ count: number }, []>("SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name IN ('secret_store_namespaces','secret_store_objects')").get()?.count ?? -1,
      };
      if (counts.operations !== 0 || counts.workers !== 0 || counts.migratedPluginTables !== 0) {
        throw new Error(`empty template contains business data: ${JSON.stringify(counts)}`);
      }
    } finally {
      inspector.close(true);
    }
    return { root, dbPath };
  } catch (error) {
    repository?.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
})();

afterAll(() => rmSync(emptyDatabaseTemplate.root, { recursive: true, force: true }));

describe('ConfigRepository operation lifecycle', () => {
  test('persists newer revisions while an older target is claimed and publishing', () => {
    // Given
    const { repository, dbPath } = openFileRepository();
    repository.commit(command('active-r2', [0]));
    claim(repository);

    // When / Then
    const r3 = repository.commit(nextCommand('newer-r3'));
    expect(r3.kind).toBe('committed');
    expect(counts(dbPath)).toEqual({ revisions: 3, operations: 2, workers: 2 });
    repository.beginPublication('active-r2', CREATED_AT + 1);
    const r4 = repository.commit({ ...nextCommand('newer-r4'), expected_revision: 3, created_at: CREATED_AT + 20 });
    expect(r4.kind).toBe('committed');
    expect(repository.getSnapshot().revision).toBe(4);
    expect(repository.getActivePublication()?.operation).toMatchObject({
      mutation_id: 'active-r2', committed_revision: 2, state: 'publishing',
    });
    expect(repository.getOperation('newer-r3')).toMatchObject({ state: 'pending', committed_revision: 3 });
    expect(repository.getOperation('newer-r4')).toMatchObject({ state: 'pending', committed_revision: 4 });
  });

  test('preserves duplicate precedence for terminal historical revisions', () => {
    // Given
    const { repository } = open();
    repository.commit(command('r2-terminal', [0]));
    claim(repository);
    repository.beginPublication('r2-terminal', CREATED_AT + 1);
    beginTargets(repository, 'r2-terminal', [0]);
    repository.recordWorkerResult('r2-terminal', 0, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 3);
    repository.markDraining('r2-terminal', CREATED_AT + 4);
    const r2 = repository.finalizePublication('r2-terminal', {
      outcome: 'converged', old_workers_exited: true,
    }, CREATED_AT + 5);

    // When
    const r3 = repository.commit(nextCommand('r3-active'));

    // Then
    expect(r3.kind).toBe('committed');
    expect(repository.commit({ ...command('r2-terminal', [0]), created_at: CREATED_AT + 99 })).toEqual({
      kind: 'duplicate', operation: r2,
    });
  });

  test('moves an empty-target operation to draining because its exact target set is converged', () => {
    // Given
    const { repository } = open();
    repository.commit(command('empty-r2', []));

    // When / Then
    claim(repository);
    repository.beginPublication('empty-r2', CREATED_AT + 1);
    expect(repository.markDraining('empty-r2', CREATED_AT + 2).state).toBe('draining');
    expect(repository.commit(nextCommand('empty-r3')).kind).toBe('committed');
  });

  test('rejects publication actions for an unclaimed target before any write', () => {
    // Given
    const { repository } = open();
    repository.commit(command('old-r2', [0]));
    claim(repository);
    repository.beginPublication('old-r2', CREATED_AT + 1);
    beginTargets(repository, 'old-r2', [0]);
    repository.recordWorkerResult('old-r2', 0, { kind: 'failed', attempt_no: 1, error: 'failed' }, CREATED_AT + 3);
    repository.finalizePublication('old-r2', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'failed', recovery_disposition: 'retryable',
    }, CREATED_AT + 4);
    repository.commit(nextCommand('pending-r3', [1]));

    // When / Then
    for (const action of [
      () => repository.beginPublication('pending-r3', CREATED_AT + 20),
      () => repository.recordWorkerResult('pending-r3', 1, { kind: 'failed', attempt_no: 1, error: 'late' }, CREATED_AT + 20),
      () => repository.finalizePublication('pending-r3', {
        outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'late', recovery_disposition: 'retryable',
      }, CREATED_AT + 20),
    ]) expect(action).toThrow(ConfigRepositoryError);
    expect(repository.getOperation('pending-r3')).toMatchObject({ state: 'pending', result_status: null });
  });

  test('canonicalizes target slots into request identity and atomically freezes pending targets', () => {
    // Given
    const value = aggregate();
    const { repository, dbPath } = openFileRepository();

    // When
    const result = repository.commit(command('targets', [3, 1], value));
    const inspector = new Database(dbPath, { readonly: true, strict: true });
    const workers = inspector.query<{
      worker_slot: number; target_revision: number; attempt_no: number;
      last_begin_previous_attempt_no: number | null; last_begin_reason: string | null;
      state: string; applied_revision: number | null; last_error: string | null;
    }, []>(`SELECT worker_slot,target_revision,attempt_no,last_begin_previous_attempt_no,last_begin_reason,
      state,applied_revision,last_error
      FROM configuration_operation_workers ORDER BY worker_slot`).all();
    inspector.close(true);

    // Then
    expect(result.kind).toBe('committed');
    if (result.kind !== 'committed') return;
    expect(result.operation).toMatchObject({
      state: 'pending', target_worker_count: 2, result_status: null, error_code: null,
    });
    expect(result.operation.request_hash).toBe(hashConfigurationRequest({
      kind: 'config', expected_revision: 1, aggregate: value, target_worker_slots: [1, 3],
    }));
    expect(workers).toEqual([
      { worker_slot: 1, target_revision: 2, state: 'pending', applied_revision: null, last_error: null,
        attempt_no: 0, last_begin_previous_attempt_no: null, last_begin_reason: null },
      { worker_slot: 3, target_revision: 2, state: 'pending', applied_revision: null, last_error: null,
        attempt_no: 0, last_begin_previous_attempt_no: null, last_begin_reason: null },
    ]);
    expect(repository.commit(command('targets', [1, 3], value)).kind).toBe('duplicate');
    expect(repository.commit(command('targets', [1], value))).toEqual({
      kind: 'idempotency_key_reused', mutation_id: 'targets',
    });
  });

  test('rejects duplicate, negative, and unsafe target slots but permits an empty frozen target set', () => {
    // Given
    const { repository } = open();

    // When / Then
    for (const slots of [[1, 1], [-1], [Number.MAX_SAFE_INTEGER + 1]]) {
      expect(() => repository.commit(command(`invalid-${String(slots[0])}`, slots))).toThrow(ConfigRepositoryError);
    }
    const empty = repository.commit(command('empty-targets', []));
    expect(empty.kind).toBe('committed');
    claim(repository);
    repository.beginPublication('empty-targets', CREATED_AT + 1);
    expect(repository.markDraining('empty-targets', CREATED_AT + 2).state).toBe('draining');
  });

  test('transitions through publishing to converged only after every frozen target converges', () => {
    // Given
    const { repository } = open();
    repository.commit(command('converge', [0, 2]));

    // When / Then
    claim(repository);
    expect(repository.beginPublication('converge', CREATED_AT + 1).state).toBe('publishing');
    beginTargets(repository, 'converge', [0, 2]);
    expect(() => repository.markDraining('converge', CREATED_AT + 3)).toThrow(ConfigRepositoryError);
    expect(repository.recordWorkerResult('converge', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3).state).toBe('converged');
    expect(() => repository.recordWorkerResult('converge', 2, {
      kind: 'converged', attempt_no: 1, applied_revision: 3,
    }, CREATED_AT + 4)).toThrow(ConfigRepositoryError);
    repository.recordWorkerResult('converge', 2, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 4);
    repository.markDraining('converge', CREATED_AT + 5);
    const terminal = repository.finalizePublication('converge', {
      outcome: 'converged', old_workers_exited: true,
    }, CREATED_AT + 6);
    expect(terminal).toMatchObject({ state: 'converged', result_status: 200, error_code: null });
    expect(repository.commit({ ...command('converge', [2, 0]), created_at: CREATED_AT + 99 })).toEqual({
      kind: 'duplicate', operation: terminal,
    });
    expect(() => repository.beginPublication('converge', CREATED_AT + 5)).toThrow(ConfigRepositoryError);
  });

  test('records failed targets and finalizes degraded with a durable 202 result', () => {
    // Given
    const { repository } = open();
    repository.commit(command('degrade', [4]));
    claim(repository);
    repository.beginPublication('degrade', CREATED_AT + 1);
    beginTargets(repository, 'degrade', [4]);

    // When
    const worker = repository.recordWorkerResult('degrade', 4, {
      kind: 'failed', attempt_no: 1, error: 'worker startup failed', applied_revision: 1,
    }, CREATED_AT + 3);
    const terminal = repository.finalizePublication('degrade', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'worker startup failed', recovery_disposition: 'retryable',
    }, CREATED_AT + 4);

    // Then
    expect(worker).toMatchObject({ state: 'failed', applied_revision: 1, last_error: 'worker startup failed' });
    expect(terminal).toMatchObject({ state: 'degraded', result_status: 202,
      error_code: 'replacement_convergence_failed', error_detail: 'worker startup failed' });
    expect(repository.getOperation('degrade')).toEqual(terminal);
  });

  test('rejects unknown workers, timestamp regression, premature worker reports, and terminal mutation', () => {
    // Given
    const { repository } = open();
    repository.commit(command('illegal', [0]));

    // When / Then
    expect(() => repository.recordWorkerResult('illegal', 0, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, CREATED_AT + 1)).toThrow(ConfigRepositoryError);
    claim(repository);
    repository.beginPublication('illegal', CREATED_AT + 2);
    repository.beginWorkerAttempt('illegal', 0, 0, 'initial', CREATED_AT + 2);
    settleWorkerLaunch(repository, 'illegal', 0, 1, CREATED_AT + 2);
    expect(() => repository.recordWorkerResult('illegal', 9, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, CREATED_AT + 3)).toThrow(ConfigRepositoryError);
    expect(() => repository.recordWorkerResult('illegal', 0, {
      kind: 'failed', attempt_no: 1, error: '',
    }, CREATED_AT + 3)).toThrow(ConfigRepositoryError);
    expect(() => repository.recordWorkerResult('illegal', 0, {
      kind: 'failed', attempt_no: 1, error: 'failed',
    }, CREATED_AT + 1)).toThrow(ConfigRepositoryError);
    repository.recordWorkerResult('illegal', 0, { kind: 'failed', attempt_no: 1, error: 'failed' }, CREATED_AT + 3);
    repository.finalizePublication('illegal', {
      outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'failed', recovery_disposition: 'retryable',
    }, CREATED_AT + 3);
    expect(() => repository.recordWorkerResult('illegal', 0, {
      kind: 'failed', attempt_no: 1, error: 'late',
    }, CREATED_AT + 4)).toThrow(ConfigRepositoryError);
  });

  test('rolls back materialization, operation, revision, and frozen targets when target insertion seam fails', () => {
    // Given
    const root = mkdtempSync(join(tmpdir(), 'bungee-config-target-rollback-'));
    roots.push(root);
    const dbPath = join(root, 'config.db');
    const failure = new Error('after targets');
    const repository = ConfigRepository.open(dbPath, {
      faultInjection: (stage) => { if (stage === 'after_targets') throw failure; },
    });
    repositories.push(repository);

    // When / Then
    expect(() => repository.commit(command('target-rollback', [0, 1]))).toThrow(ConfigRepositoryError);
    expect(counts(dbPath)).toEqual({ revisions: 1, operations: 0, workers: 0 });
    expect(repository.getSnapshot().revision).toBe(1);
  });

  test('rejects degraded finalization after every target already converged', () => {
    // Given
    const { repository, dbPath } = openFileRepository();
    repository.commit(command('truthful-terminal', [0]));
    claim(repository);
    repository.beginPublication('truthful-terminal', CREATED_AT + 1);
    beginTargets(repository, 'truthful-terminal', [0]);
    repository.recordWorkerResult('truthful-terminal', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    const beforeState = repository.getOperationState('truthful-terminal');
    const beforeSnapshot = repository.getSnapshot();
    expect(beforeState).toMatchObject({
      operation: { state: 'publishing', committed_revision: 2, target_worker_count: 1 },
      workers: [{ worker_slot: 0, target_revision: 2, attempt_no: 1, state: 'converged', applied_revision: 2, last_error: null }],
    });
    expect(repository.getCurrentRecovery()).toBeNull();

    // When / Then
    try {
      repository.finalizePublication(
        'truthful-terminal', {
          outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'false failure', recovery_disposition: 'retryable',
        }, CREATED_AT + 4,
      );
      throw new Error('expected invalid_operation');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigRepositoryError);
      if (error instanceof ConfigRepositoryError) {
        expect(error.code).toBe('invalid_operation');
        expect(error.message).toBe('replacement failure prerequisites are not met');
      }
    }
    expect(repository.getOperationState('truthful-terminal')).toEqual(beforeState);
    expect(repository.getSnapshot()).toEqual(beforeSnapshot);
    expect(repository.getCurrentRecovery()).toBeNull();

    repository.close();
    repositories.splice(repositories.indexOf(repository), 1);
    const reopened = ConfigRepository.open(dbPath);
    repositories.push(reopened);
    expect(reopened.getOperationState('truthful-terminal')).toEqual(beforeState);
    expect(reopened.getSnapshot()).toEqual(beforeSnapshot);
    expect(reopened.getCurrentRecovery()).toBeNull();
  });
});

describe('ConfigRepository configuration commits', () => {
  test('commits exact configured-auth snapshots as ordinary configuration state', () => {
    // Given
    const { repository: first } = open();
    const { repository: second } = open();

    // When
    const firstAggregate = aggregate(['first-token']);
    const secondAggregate = aggregate(['first-token', 'second-token']);
    const firstResult = first.commit(command('configured-auth-first', [0], firstAggregate));
    const secondResult = second.commit(command('configured-auth-second', [0], secondAggregate));

    // Then
    expect(firstResult.kind).toBe('committed');
    expect(secondResult.kind).toBe('committed');
    expect(first.getSnapshot()).toEqual({
      revision: 2,
      content_hash: hashConfigurationContent(firstAggregate),
      aggregate: firstAggregate,
    });
    expect(second.getSnapshot()).toEqual({
      revision: 2,
      content_hash: hashConfigurationContent(secondAggregate),
      aggregate: secondAggregate,
    });
  });

  test('commits absent, disabled, and enabled configured-auth shapes', () => {
    // Given
    const cases = [
      { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] },
      aggregate([], false),
      aggregate(['configured-token']),
    ] as const;

    // When / Then
    for (const [index, value] of cases.entries()) {
      const { repository, dbPath } = openFileRepository();
      const result = repository.commit(command(`configured-auth-${index}`, [0], value));
      expect(result.kind).toBe('committed');
      if (result.kind !== 'committed') continue;
      expect(result.snapshot).toEqual({
        revision: 2,
        content_hash: hashConfigurationContent(value),
        aggregate: value,
      });
      const inspector = new Database(dbPath, { readonly: true, strict: true });
      expect(inspector.query<{ count: number }, []>('SELECT count(*) AS count FROM configuration_operations').get()?.count).toBe(1);
      inspector.close(true);
      expect(repository.getSnapshot()).toEqual(result.snapshot);
    }
  });
});
