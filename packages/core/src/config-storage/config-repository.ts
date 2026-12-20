import { readManagementProtection, readManagementRequestIdentity } from './management-protection';
import { hashConfigurationRequest } from './content-hash';
import { validateMutationId } from './repository-validation';
import { readMenuLayout, writeMenuLayout } from './menu-store';
import type { MenuLayout, PluginBinding, ConfigurationUpstream } from '@jeffusion/bungee-types';
import * as retirementStore from './retirement-store';
import * as runtimeRecoveryBudget from './runtime-recovery-budget';
import { Database } from 'bun:sqlite';
import type { Sha256Digest } from '@jeffusion/bungee-types';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  claimPublicationTarget as claimOperationTarget,
  confirmPublicationCandidateExited as confirmOperationCandidateExited,
  enterPublicationPrepare as enterOperationPrepare,
  readActivePublication,
  readOutstandingPublicationCandidates,
  readPublicationOwner,
  recordPublicationCandidateExit as recordOperationCandidateExit,
  requestPublicationCancellation as requestOperationCancellation,
} from './active-publication';
import { commitTransaction } from './commit-transaction';
import { migrateConfigurationDatabase, migrateStoppedDockerCutover } from './migrations';
import {
  beginPublication as beginOperationPublication,
  beginDrainingRecovery as beginOperationDrainingRecovery,
  beginWorkerAttempt as beginOperationWorkerAttempt,
  finalizeOfflineOperation,
  finalizePublication as finalizeOperationPublication,
  getOperation as readOperation,
  markDraining as markOperationDraining,
  recordWorkerResult as recordOperationWorkerResult,
} from './operation-store';
import { OPERATION_SELECT, operationFromRow, type OperationRow, readOperationWorkers } from './operation-records';
import { prepareCommitCommand } from './prepared-command';
import { readRepositorySnapshot, verifyAndReadRepositorySnapshot, verifyRepositoryIntegrity } from './repository-snapshot';
import { applyRequestLogsDefault, settleRequestLogsDefault } from './request-logs-default';
import { appendServingSnapshot, getServingSnapshot } from './serving-snapshot';
import {
  claimRecoveryAttempt,
  createAutomaticRecovery,
  createStoppedRecovery,
  createManualRecovery,
  readLatestRecovery,
  readCurrentRecovery,
  readPublicationRecoveryBarrier,
  readRecovery,
  requeueRecovery,
  scheduleRecoveryRetry,
  stopRecovery,
  succeedRecovery,
} from './recovery-store';
import type {
  ManagementProtection,
  ControlProjection,
  ActiveConfigurationPublication,
  CommitConfigurationCommandV1,
  CommitConfigurationResult,
  ConfigurationOperation,
  ConfigurationOperationState,
  ConfigurationOperationWorker,
  ConfigurationRecovery,
  ConfigurationRecoveryReasonCode,
  ConfigRepositoryOptions,
  FinalizePublicationOutcome,
  PublicationCandidateAllocation,
  PublicationCandidateExitEvidence,
  PublicationPrepareDecision,
  RepositorySnapshot,
  ServingSnapshotKey,
  WorkerPublicationResult,
  WorkerAttemptReason,
} from './repository-types';
import { ConfigRepositoryError } from './repository-types';
import { randomUUID } from 'node:crypto';
import { sqliteGet } from './sqlite-query';
import { assertSupportedSqliteVersion, readSqliteVersion } from './sqlite-version';
import { SupervisionStateRepository, type SupervisionState } from '../supervision/state-repository';
import type { ControllerClaimCapability } from '../master-runtime/instance-lock';
import { consumeControllerClaimCapability } from '../master-runtime/instance-lock';
import { withConsistentRead } from './consistent-read';
import { isSqliteBusyError, repositoryFailure } from './sqlite-errors';
import { freezeSnapshot } from './immutable-snapshot';
import type { PreparedCommitCommand } from './prepared-command';
import { readActiveRevision } from './current-revision';
import { validateOperationRelations } from './operation-relations';
import { readSchemaObjectFingerprint } from './schema-fingerprint';
import { CURRENT_RUNTIME_EPOCH, readRuntimeEpoch, type ColdStartResult } from './runtime-cutover';
import { recoverInterruptedPublication } from './interrupted-publication';
import { bindIngressLock, readCheckedIngressLockBinding, type IngressLockFileIdentity } from './ingress-lock-binding';
import {
  assertPublicationLaunchDebtSettled,
  bindPreparedWorkerLaunch,
  readWorkerLaunchInventory,
  readUnsettledWorkerLaunches,
  readWorkerLaunch,
  readWorkerLaunchAllocationFacts,
  recordWorkerLaunchAdmitted,
  recordWorkerLaunchCapacityReclaimed,
  recordWorkerLaunchExit,
  registerWorkerLaunch,
  fenceWorkerLaunchNotStarted,
  type UnsettledWorkerLaunch,
  type WorkerLaunch,
  type WorkerLaunchAllocation,
  type WorkerLaunchAllocationFacts,
  type WorkerLaunchExitEvidence,
  type WorkerLaunchIdentity,
} from './worker-launch-store';
import type { ProcessLifetimeGuardFacts, ProcessLifetimeRetirementFence } from '../supervision/process-lifetime-guard';
import type { AdmissionSet } from '../ingress/admission-set';
import * as inPlacePublicationStore from './in-place-publication-store';
import {
  readInPlacePublication,
  readActiveInPlacePublication as readActiveInPlace,
  createInPlacePublication,
  markInPlacePublicationCutoverConfirmed as advanceInPlaceCutoverConfirmed,
  markInPlacePublicationSealed as advanceInPlaceSealed,
  markInPlacePublicationReleased as advanceInPlaceReleased,
  markInPlacePublicationAborted as advanceInPlaceAborted,
} from './in-place-publication-store';

/** Blue-green publication: new processes are launched and the old ones are retired. */
export type PreparedReplacementConfigurationPublication = {
  readonly mode?: 'replacement';
  readonly pluginCatalogHash: Sha256Digest;
  readonly workers: readonly retirementStore.PublicationServingMember[];
  readonly retired: readonly retirementStore.PublicationRetirementMember[];
};

/** In-place publication: the serving processes stay and are promoted to the candidate version. */
export type PreparedInPlaceConfigurationPublication = {
  readonly mode: 'in_place';
  readonly pluginCatalogHash: Sha256Digest;
  readonly previousRevision: number;
  readonly previousContentHash: Sha256Digest;
  readonly ingressInstanceId: string;
  readonly ingressBootNonce: string;
  readonly previousAdmission: AdmissionSet;
  readonly candidateAdmission: AdmissionSet;
  readonly workerProofs: readonly inPlacePublicationStore.InPlacePublicationWorkerProof[];
};

export type PreparedConfigurationPublication =
  | PreparedReplacementConfigurationPublication
  | PreparedInPlaceConfigurationPublication;
function configureConnection(db: Database, inMemory = false): void {
  const encoding = sqliteGet<{ readonly encoding: string }, []>(db, 'PRAGMA encoding')?.encoding;
  if (encoding !== 'UTF-8') {
    throw new ConfigRepositoryError('connection_invariant', 'SQLite database encoding must be UTF-8');
  }
  db.run('PRAGMA busy_timeout = 5000');
  assertSupportedSqliteVersion(readSqliteVersion(db), 'delete');
  const journal = sqliteGet<{ readonly journal_mode: string }, []>(db, 'PRAGMA journal_mode = DELETE')?.journal_mode;
  db.run('PRAGMA synchronous = FULL');
  db.run('PRAGMA foreign_keys = ON');
  const synchronous = sqliteGet<{ readonly synchronous: number }, []>(db, 'PRAGMA synchronous')?.synchronous;
  const foreignKeys = sqliteGet<{ readonly foreign_keys: number }, []>(db, 'PRAGMA foreign_keys')?.foreign_keys;
  const busyTimeout = sqliteGet<{ readonly timeout: number }, []>(db, 'PRAGMA busy_timeout')?.timeout;
  if (journal !== (inMemory ? 'memory' : 'delete') || synchronous !== 2 || foreignKeys !== 1 || busyTimeout !== 5000) {
    throw new ConfigRepositoryError('connection_invariant', 'SQLite connection invariants were not applied');
  }
}

/** Used while the stopped-instance session holds all writer locks. */
export function prepareConfigurationRuntimeCutover(db: Database, stoppedContainerId: string, now: number) {
  configureConnection(db);
  return migrateStoppedDockerCutover(db, stoppedContainerId, now);
}

function runRepositoryAction<Result>(action: () => Result): Result {
  try {
    return action();
  } catch (error) {
    if (error instanceof ConfigRepositoryError) throw error;
    if (isSqliteBusyError(error)) throw repositoryFailure('configuration repository operation was blocked by SQLite', error);
    throw new ConfigRepositoryError('repository_failure', 'configuration repository operation failed', error);
  }
}

type TailParameters<F extends (...args: any[]) => unknown> = Parameters<F> extends [unknown, ...infer Rest] ? Rest : never;

export class ConfigRepository {
  private readonly schemaObjects: string;
  private constructor(
    private readonly db: Database,
    private readonly options: ConfigRepositoryOptions,
    private snapshot: RepositorySnapshot,
    private readonly supervision = new SupervisionStateRepository(db),
  ) {
    this.schemaObjects = readSchemaObjectFingerprint(db);
  }

  /** Synchronous backend for the exclusive storage executor and stopped-instance tools. */
  static open(dbPath: string, options: ConfigRepositoryOptions = {}): ConfigRepository {
    let db: Database | undefined;
    try {
      const inMemory = dbPath === ':memory:';
      if (!inMemory) mkdirSync(dirname(dbPath), { recursive: true });
      db = new Database(dbPath, { create: true, readwrite: true, strict: true });
      configureConnection(db, inMemory);
      migrateConfigurationDatabase(db, undefined, options);
      const repository = new ConfigRepository(db, options, freezeSnapshot(verifyAndReadRepositorySnapshot(db)));
      repository.removeUnavailablePlugins();
      repository.getSnapshot();
      repository.getSupervisionState();
      repository.getRuntimeRecoveryBudget();
      repository.getMenuLayout();
      return repository;
    } catch (error) {
      db?.close(true);
      if (error instanceof ConfigRepositoryError) throw error;
      if (isSqliteBusyError(error)) throw repositoryFailure('configuration repository startup was blocked by SQLite', error);
      throw new ConfigRepositoryError('repository_failure', 'configuration repository startup failed', error);
    }
  }

  close(): void {
    this.db.close(true);
  }

  /** Offline tools only. Production extensions own a separate storage connection. */
  getDatabase(): Database {
    return this.db;
  }

  getManagementProtection(): ManagementProtection {
    return runRepositoryAction(() => withConsistentRead(this.db, () => Object.freeze(readManagementProtection(this.db))));
  }

  getControlProjection(): ControlProjection {
    const projection = runRepositoryAction(() => withConsistentRead(this.db, () => ({
      snapshot: readActiveRevision(this.db) === this.snapshot.revision ? this.snapshot : freezeSnapshot(readRepositorySnapshot(this.db)),
      managementProtection: Object.freeze(readManagementProtection(this.db)),
    })));
    this.snapshot = projection.snapshot;
    return projection;
  }

  /** Reconcile installed artifacts before exposing a startup snapshot to any consumer. */
  private removeUnavailablePlugins(): void {
    const available = this.options.compileOptions?.availablePlugins;
    // An omitted catalog is used by integrity/inspection tools; it is not an empty catalog.
    if (available === undefined) return;
    runRepositoryAction(() => this.mutationTransaction(() => {
      const snapshot = readRepositorySnapshot(this.db);
      const removed = new Set<string>();
      const installed = (name: string): boolean => {
        if (available.has(name)) return true;
        removed.add(name);
        return false;
      };
      const bindings = (values: readonly PluginBinding[]) => values.filter(value => installed(value.name));
      const endpoints = (values: readonly ConfigurationUpstream[]) => values.map(value => {
        const { provider, ...endpoint } = value;
        return { ...endpoint, plugins: bindings(value.plugins),
          ...(provider === undefined ? {} : installed(provider.plugin) ? { provider } : { is_disabled: true }) };
      });
      const logical = snapshot.aggregate.logical_configuration;
      const aggregate = {
        plugin_activations: snapshot.aggregate.plugin_activations.filter(value => installed(value.plugin_name)),
        logical_configuration: {
          ...logical, plugins: bindings(logical.plugins),
          services: logical.services.map(service => ({ ...service,
            plugins: bindings(service.plugins), endpoints: endpoints(service.endpoints) })),
          routes: logical.routes.map(route => ({ ...route, plugins: bindings(route.plugins),
            ...(route.endpoints === undefined ? {} : { endpoints: endpoints(route.endpoints) }) })),
        },
      };
      if (removed.size === 0) return;
      const protection = readManagementProtection(this.db);
      const owner = readPublicationOwner(this.db)?.operation;
      if (owner?.state === 'draining' || (owner?.state === 'publishing' && owner.prepare_started)) {
        if (protection.selectedProvider !== null && !available.has(protection.selectedProvider)) {
          throw new ConfigRepositoryError('invalid_configuration', 'prepared publication requires the protected management provider');
        }
        return;
      }
      const provider = protection.selectedProvider !== null && available.has(protection.selectedProvider)
        ? protection.selectedProvider : null;
      const now = Date.now(), operationId = randomUUID();
      // Reuse revision/CAS and publication bookkeeping; never edit historical snapshots.
      // Existing bindings have already been audited. Catalog compilation follows in the master.
      const prepared = prepareCommitCommand({ mutation_id: operationId, expected_revision: snapshot.revision,
        aggregate, kind: 'config', created_at: now, target_worker_slots: [] });
      const command = { ...prepared, managementProvider: provider,
        requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
          aggregate: prepared.aggregate, target_worker_slots: [], management_provider: provider, offline_management: true }),
      };
      const result = commitTransaction(this.db, command, this.options, snapshot, true);
      if (result.kind !== 'committed') throw new ConfigRepositoryError('invalid_operation',
        `plugin catalog reconciliation cannot proceed (${result.kind})`);
      finalizeOfflineOperation(this.db, operationId, now);
    }));
    this.snapshot = freezeSnapshot(readRepositorySnapshot(this.db));
  }

  /** Exclusive stopped-instance operation; ordinary commit never receives this authority. */
  setManagementProviderOffline(provider: string | null, operationId: string, now: number): ControlProjection {
    if (this.options.offline !== true) throw new ConfigRepositoryError('invalid_command', 'management protection changes require an offline repository');
    if (typeof operationId !== 'string' || !validateMutationId(operationId) || !Number.isSafeInteger(now) || now < 0 ||
        (provider !== null && typeof provider !== 'string')) {
      throw new ConfigRepositoryError('invalid_command', 'offline management command is invalid');
    }
    runRepositoryAction(() => this.mutationTransaction(() => {
      const existing = readOperation(this.db, operationId);
      if (existing !== null) {
        const identity = readManagementRequestIdentity(this.db, operationId);
        if (!identity.offline_management || identity.management_provider !== provider) {
          throw new ConfigRepositoryError('idempotency_key_reused', 'offline management operation ID has different input');
        }
        return;
      }
      const providers = this.options.compileOptions?.managementProviders;
      if (provider !== null && !providers?.has(provider)) {
        throw new ConfigRepositoryError('invalid_configuration', 'offline management provider is not in the catalog');
      }
      const snapshot = readRepositorySnapshot(this.db);
      const protection = readManagementProtection(this.db);
      const aggregate = structuredClone(snapshot.aggregate);
      const activations = aggregate.plugin_activations.filter(({ plugin_name }) =>
        plugin_name !== protection.selectedProvider && !providers?.has(plugin_name));
      if (provider !== null) activations.push({ plugin_name: provider });
      // Existing settings and bindings are already audited. Only activation selection changes here.
      const prepared = prepareCommitCommand({
        mutation_id: operationId, expected_revision: snapshot.revision,
        aggregate: { ...aggregate, plugin_activations: activations }, kind: 'config', created_at: now, target_worker_slots: [],
      });
      const offlinePrepared = { ...prepared, managementProvider: provider,
        requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
          aggregate: prepared.aggregate, target_worker_slots: [], management_provider: provider, offline_management: true }),
      };
      const result = commitTransaction(this.db, offlinePrepared, this.options, snapshot, true);
      if (result.kind !== 'committed') {
        throw new ConfigRepositoryError('invalid_operation', `offline management change cannot proceed (${result.kind})`);
      }
      finalizeOfflineOperation(this.db, operationId, now);
    }));
    return this.getControlProjection();
  }

  getSnapshot(): RepositorySnapshot {
    return this.snapshot;
  }

  getRuntimeEpoch(): number {
    return runRepositoryAction(() => readRuntimeEpoch(this.db));
  }

  bindIngressLock(path: string, expected?: IngressLockFileIdentity): void {
    return runRepositoryAction(() => this.mutationTransaction(() => bindIngressLock(this.db, path, expected)));
  }

  assertIngressLockForStartup(path: string): void {
    const mismatch = runRepositoryAction(() => withConsistentRead(this.db, () => {
      const operation = readPublicationOwner(this.db)?.operation;
      return (operation?.state === 'publishing' || operation?.state === 'draining') &&
        readCheckedIngressLockBinding(this.db, path, operation.mutation_id, operation.drain_recovery_generation) === 'ingress_lock_mismatch';
    }));
    if (mismatch) throw new ConfigRepositoryError('invalid_operation', 'startup ingress lock does not match the interrupted publication');
  }

  /** Bootstrap storage endpoint. The caller holds the exclusive instance locks. */
  recoverInterruptedPublication(ingressLockPath: string): ColdStartResult {
    const fences: ProcessLifetimeRetirementFence[] = [];
    try {
      return runRepositoryAction(() => this.mutationTransaction(() => recoverInterruptedPublication(this.db, ingressLockPath, fences)));
    } finally {
      for (const fence of fences) fence.close();
    }
  }

  getMenuLayout() {
    return runRepositoryAction(() => withConsistentRead(this.db, () => readMenuLayout(this.db)));
  }

  putMenuLayout(expectedRevision: number, layout: MenuLayout, catalogPageIds: readonly string[]) {
    return runRepositoryAction(() => this.mutationTransaction(() => writeMenuLayout(this.db, expectedRevision, layout, catalogPageIds)));
  }

  appendServingSnapshot(snapshot: RepositorySnapshot, pluginCatalogHash: Sha256Digest): void {
    return runRepositoryAction(() => this.mutationTransaction(() => appendServingSnapshot(
      this.db, snapshot, pluginCatalogHash,
    )));
  }

  getServingSnapshot(key: ServingSnapshotKey): RepositorySnapshot | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => getServingSnapshot(this.db, key)));
  }

  getSupervisionState(): SupervisionState {
    return runRepositoryAction(() => this.supervision.get());
  }

  claimControllerWithCapability(
    capability: ControllerClaimCapability,
    controllerId: string,
    updatedAt: number,
  ): SupervisionState {
    return runRepositoryAction(() => consumeControllerClaimCapability(
      capability, () => this.mutationTransaction(() => this.supervision.claim(controllerId, updatedAt)),
    ));
  }

  getActivePublication(): ActiveConfigurationPublication | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => readActivePublication(this.db)));
  }

  /** Claims the newest persisted target when the publication owner is free. */
  claimPublicationTarget(pluginCatalogHash: Sha256Digest, updatedAt: number): ActiveConfigurationPublication | null {
    return runRepositoryAction(() => this.publicationTransaction(null, () =>
      claimOperationTarget(this.db, this.snapshot, pluginCatalogHash, updatedAt)));
  }

  requestPublicationCancellation(
    mutationId: string, committedRevision: number, updatedAt: number,
  ): ConfigurationOperation {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () =>
      requestOperationCancellation(this.db, mutationId, committedRevision, updatedAt)));
  }

  enterPublicationPrepare(
    mutationId: string, committedRevision: number, updatedAt: number,
  ): PublicationPrepareDecision {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () =>
      enterOperationPrepare(this.db, mutationId, committedRevision, updatedAt)));
  }

  recordPublicationCandidateExit(
    mutationId: string, committedRevision: number, workerSlot: number, attemptNo: number,
    evidence: PublicationCandidateExitEvidence, updatedAt: number,
  ): void {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      recordOperationCandidateExit(this.db, mutationId, committedRevision, workerSlot, attemptNo, evidence, updatedAt)));
  }

  confirmPublicationCandidateExited(
    mutationId: string, committedRevision: number, updatedAt: number,
  ): ConfigurationOperation {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      confirmOperationCandidateExited(this.db, mutationId, committedRevision, updatedAt)));
  }

  getOutstandingPublicationCandidates(): readonly PublicationCandidateAllocation[] {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readOutstandingPublicationCandidates(this.db)));
  }

  commit(command: CommitConfigurationCommandV1): CommitConfigurationResult {
    return this.commitPrepared(prepareCommitCommand(command, this.options.compileOptions));
  }

  applyPendingRequestLogsDefault(targetWorkerSlots: readonly number[]): ControlProjection | null {
    const applied = this.mutationTransaction(() => applyRequestLogsDefault(this.db, this.options, targetWorkerSlots));
    return applied ? this.getControlProjection() : null;
  }

  /** Executes a main-thread compiled command in the exclusive storage thread. */
  commitPrepared(prepared: PreparedCommitCommand, publication?: PreparedConfigurationPublication): CommitConfigurationResult {
    try {
      const decision = this.mutationTransaction(() => {
        let result = commitTransaction(this.db, prepared, this.options, this.snapshot);
        // A committed aggregate explicitly selects plugins, including an empty imported list.
        if (result.kind === 'committed') {
          const { committed_revision: revision } = result.operation;
          settleRequestLogsDefault(this.db, this.options, revision);
          if (publication !== undefined) {
            result = { kind: 'committed', operation: this.bindPreparedPublication(prepared, revision, publication) };
          }
        }
        readManagementProtection(this.db);
        return result;
      });
      if (decision.kind === 'committed') {
        this.snapshot = freezeSnapshot({ revision: decision.operation.committed_revision, content_hash: prepared.contentHash, aggregate: prepared.aggregate });
        return { kind: 'committed', snapshot: this.snapshot, operation: decision.operation };
      }
      if (decision.kind === 'duplicate') this.getControlProjection();
      return decision;
    } catch (error) {
      if (error instanceof ConfigRepositoryError) throw error;
      if (isSqliteBusyError(error)) throw repositoryFailure('configuration commit was blocked by SQLite', error);
      throw new ConfigRepositoryError('repository_failure', 'configuration commit transaction failed', error);
    }
  }

  private bindPreparedPublication(
    command: PreparedCommitCommand, revision: number, publication: PreparedConfigurationPublication,
  ): ConfigurationOperation {
    if (publication.mode === 'in_place') return this.bindPreparedInPlacePublication(command, revision, publication);
    return this.bindPreparedReplacementPublication(command, revision, publication);
  }

  /** The ledger is durable in the commit transaction, before any worker may be promoted. */
  private bindPreparedInPlacePublication(
    command: PreparedCommitCommand, revision: number, publication: PreparedInPlaceConfigurationPublication,
  ): ConfigurationOperation {
    const { mutationId, createdAt, contentHash, aggregate, targetSlots } = command;
    const { pluginCatalogHash, previousAdmission, candidateAdmission, workerProofs } = publication;
    const sortedProofs = [...workerProofs].sort((left, right) => left.identity.worker_slot - right.identity.worker_slot);
    if (publication.previousRevision !== command.expectedRevision
      || candidateAdmission.revision !== revision || candidateAdmission.content_hash !== contentHash
      || candidateAdmission.plugin_catalog_hash !== pluginCatalogHash
      || previousAdmission.plugin_catalog_hash !== pluginCatalogHash
      || previousAdmission.revision !== publication.previousRevision
      || previousAdmission.content_hash !== publication.previousContentHash
      || sortedProofs.length === 0 || sortedProofs.length !== targetSlots.length
      || sortedProofs.some((proof, index) => proof.identity.worker_slot !== targetSlots[index]
        || proof.prepared_revision !== revision || proof.prepared_content_hash !== contentHash
        || proof.prepared_plugin_catalog_hash !== pluginCatalogHash)) {
      throw new ConfigRepositoryError('invalid_operation', 'in-place publication evidence does not match configuration commit');
    }
    const owner = claimOperationTarget(this.db, { revision, content_hash: contentHash, aggregate }, pluginCatalogHash, createdAt);
    if (owner?.operation.mutation_id !== mutationId) {
      throw new ConfigRepositoryError('invalid_operation', 'prepared configuration could not claim publication');
    }
    beginOperationPublication(this.db, mutationId, createdAt);
    for (const proof of sortedProofs) {
      const slot = proof.identity.worker_slot;
      beginOperationWorkerAttempt(this.db, mutationId, slot, 0, 'initial', createdAt);
      // Beginning an attempt reserves a launch, but an in-place publication forks nothing:
      // the serving process is promoted. The fence settles that reservation durably so the
      // publication never owes a launch exit it cannot produce.
      fenceWorkerLaunchNotStarted(this.db, mutationId, slot, 1, createdAt);
      recordOperationWorkerResult(this.db, mutationId, slot, { kind: 'converged', attempt_no: 1, applied_revision: revision }, createdAt);
    }
    const decision = enterOperationPrepare(this.db, mutationId, revision, createdAt);
    if (decision.kind !== 'granted') throw new ConfigRepositoryError('invalid_operation', 'prepared configuration lost publication authority');
    createInPlacePublication(this.db, {
      mutation_id: mutationId,
      previous_revision: publication.previousRevision,
      previous_content_hash: publication.previousContentHash,
      plugin_catalog_hash: pluginCatalogHash,
      ingress_instance_id: publication.ingressInstanceId,
      ingress_boot_nonce: publication.ingressBootNonce,
      previous_admission: previousAdmission,
      candidate_admission: candidateAdmission,
      worker_proofs: sortedProofs,
    }, createdAt);
    return decision.operation;
  }

  private bindPreparedReplacementPublication(
    command: PreparedCommitCommand, revision: number, publication: PreparedReplacementConfigurationPublication,
  ): ConfigurationOperation {
    const { mutationId, createdAt, contentHash, aggregate, targetSlots } = command;
    const { pluginCatalogHash, workers, retired } = publication;
    if (workers.length === 0 || workers.length !== targetSlots.length || workers.some((worker, index) =>
      worker.identity.worker_slot !== targetSlots[index] || worker.revision !== revision || worker.content_hash !== contentHash
      || worker.plugin_catalog_hash !== pluginCatalogHash || worker.publication?.mutation_id !== mutationId
      || worker.publication.attempt_no !== 1 || worker.publication.drain_recovery_generation !== 0)) {
      throw new ConfigRepositoryError('invalid_operation', 'prepared worker evidence does not match configuration commit');
    }
    const instances = new Set(workers.map(worker => worker.identity.worker_instance_id));
    const owner = claimOperationTarget(this.db, { revision, content_hash: contentHash, aggregate }, pluginCatalogHash, createdAt, instances);
    if (owner?.operation.mutation_id !== mutationId) {
      throw new ConfigRepositoryError('invalid_operation', 'prepared configuration could not claim publication');
    }
    beginOperationPublication(this.db, mutationId, createdAt);
    for (const worker of workers) {
      const slot = worker.identity.worker_slot;
      beginOperationWorkerAttempt(this.db, mutationId, slot, 0, 'initial', createdAt);
      bindPreparedWorkerLaunch(this.db, worker.identity, worker.guard, { mutation_id: mutationId, worker_slot: slot, attempt_no: 1 });
      recordOperationWorkerResult(this.db, mutationId, slot, { kind: 'converged', attempt_no: 1, applied_revision: revision }, createdAt);
    }
    const decision = enterOperationPrepare(this.db, mutationId, revision, createdAt);
    if (decision.kind !== 'granted') throw new ConfigRepositoryError('invalid_operation', 'prepared configuration lost publication authority');
    retirementStore.freezePublicationServingSet(this.db, mutationId, 0, workers);
    retirementStore.freezePublicationRetirement(this.db, mutationId, 0, retired, createdAt);
    return decision.operation;
  }

  getOperation(mutationId: string): ConfigurationOperation | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => {
      return readOperation(this.db, mutationId);
    }));
  }

  getOperationState(mutationId: string): ConfigurationOperationState | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => {
      const operation = readOperation(this.db, mutationId);
      if (operation === null) return null;
      const workers = readOperationWorkers(this.db, mutationId);
      validateOperationRelations(operation, workers);
      return { operation, workers };
    }));
  }

  getRecovery(recoveryId: string): ConfigurationRecovery | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => {
      return readRecovery(this.db, recoveryId);
    }));
  }

  getCurrentRecovery(): ConfigurationRecovery | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => readCurrentRecovery(this.db)));
  }

  getPublicationRecoveryBarrier(excludeRecoveryId: string | null = null): ConfigurationRecovery | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readPublicationRecoveryBarrier(this.db, excludeRecoveryId)));
  }

  getLatestRecovery(targetRevision: number): ConfigurationRecovery | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => {
      if (!Number.isSafeInteger(targetRevision) || targetRevision <= 0) {
        throw new ConfigRepositoryError('invalid_operation', 'recovery target revision is invalid');
      }
      return readLatestRecovery(this.db, targetRevision);
    }));
  }

  createManualRecovery(
    recoveryId: string, sourceMutationId: string, expectedRevision: number, now: number,
  ): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = createManualRecovery(this.db, recoveryId, sourceMutationId, expectedRevision, now);
      return recovery;
    }));
  }

  claimRecoveryAttempt(recoveryId: string, previousAttemptCount: number, now: number): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = claimRecoveryAttempt(this.db, recoveryId, previousAttemptCount, now);
      return recovery;
    }));
  }

  scheduleRecoveryRetry(
    recoveryId: string, attemptCount: number, nextRetryAt: number, now: number,
  ): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = scheduleRecoveryRetry(this.db, recoveryId, attemptCount, nextRetryAt, now);
      return recovery;
    }));
  }

  succeedRecovery(
    recoveryId: string, attemptCount: number, reasonCode: ConfigurationRecoveryReasonCode,
    reasonDetail: string | null, now: number,
  ): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = succeedRecovery(this.db, recoveryId, attemptCount, reasonCode, reasonDetail, now);
      return recovery;
    }));
  }

  stopRecovery(
    recoveryId: string, attemptCount: number, reasonCode: ConfigurationRecoveryReasonCode,
    reasonDetail: string | null, now: number,
  ): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = stopRecovery(this.db, recoveryId, attemptCount, reasonCode, reasonDetail, now);
      return recovery;
    }));
  }

  requeueRecovery(recoveryId: string, attemptCount: number, now: number): ConfigurationRecovery {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const recovery = requeueRecovery(this.db, recoveryId, attemptCount, now);
      return recovery;
    }));
  }

  getCurrentOperationState(): ConfigurationOperationState | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => {
      const revision = readActiveRevision(this.db);
      const row = sqliteGet<OperationRow, [number]>(this.db, `${OPERATION_SELECT} WHERE committed_revision=?
        AND (state='pending' OR runtime_epoch=${CURRENT_RUNTIME_EPOCH})`, revision);
      const operation = row === null ? null : operationFromRow(row);
      if (operation === null) return null;
      const workers = readOperationWorkers(this.db, operation.mutation_id);
      validateOperationRelations(operation, workers);
      return { operation, workers };
    }));
  }

  beginPublication(mutationId: string, updatedAt: number): ConfigurationOperation {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () => {
      const operation = beginOperationPublication(this.db, mutationId, updatedAt);
      return operation;
    }));
  }

  beginWorkerAttempt(
    mutationId: string,
    workerSlot: number,
    previousAttemptNo: number,
    reason: WorkerAttemptReason,
    updatedAt: number,
  ): ConfigurationOperationWorker {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () => {
      const current = readOperationWorkers(this.db, mutationId).find(target => target.worker_slot === workerSlot);
      if (current?.attempt_no === previousAttemptNo) retirementStore.assertPublicationServingAttemptsExited(this.db, mutationId);
      const worker = beginOperationWorkerAttempt(
        this.db, mutationId, workerSlot, previousAttemptNo, reason, updatedAt,
      );
      return worker;
    }));
  }

  beginDrainingRecovery(
    mutationId: string,
    previousGeneration: number,
    updatedAt: number,
  ): ConfigurationOperation {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () => {
      if (readOperation(this.db, mutationId)?.drain_recovery_generation === previousGeneration) {
        retirementStore.assertPublicationServingAttemptsExited(this.db, mutationId);
      }
      const operation = beginOperationDrainingRecovery(this.db, mutationId, previousGeneration, updatedAt);
      return operation;
    }));
  }

  registerWorkerLaunch(
    identity: WorkerLaunchIdentity, guard: ProcessLifetimeGuardFacts,
    allocation: WorkerLaunchAllocation | null, updatedAt: number,
  ): WorkerLaunch {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      registerWorkerLaunch(this.db, identity, guard, allocation, updatedAt)));
  }

  fenceWorkerLaunchNotStarted(
    mutationId: string, workerSlot: number, attemptNo: number, updatedAt: number,
  ): void {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      fenceWorkerLaunchNotStarted(this.db, mutationId, workerSlot, attemptNo, updatedAt)));
  }

  recordWorkerLaunchAdmitted(workerInstanceId: string, updatedAt: number): WorkerLaunch {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      recordWorkerLaunchAdmitted(this.db, workerInstanceId, updatedAt)));
  }

  recordWorkerLaunchExit(
    workerInstanceId: string, evidence: WorkerLaunchExitEvidence, updatedAt: number,
  ): WorkerLaunch {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      recordWorkerLaunchExit(this.db, workerInstanceId, evidence, updatedAt)));
  }

  recordWorkerLaunchCapacityReclaimed(workerInstanceId: string, guard: ProcessLifetimeGuardFacts, updatedAt: number): void {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      recordWorkerLaunchCapacityReclaimed(this.db, workerInstanceId, guard, updatedAt)));
  }

  getWorkerLaunch(workerInstanceId: string): WorkerLaunch | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readWorkerLaunch(this.db, workerInstanceId)));
  }

  getWorkerLaunchAllocationFacts(allocation: WorkerLaunchAllocation): WorkerLaunchAllocationFacts | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readWorkerLaunchAllocationFacts(this.db, allocation)));
  }

  getUnsettledWorkerLaunches(): readonly UnsettledWorkerLaunch[] {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readUnsettledWorkerLaunches(this.db)));
  }

  getWorkerLaunchInventory(): readonly UnsettledWorkerLaunch[] {
    return runRepositoryAction(() => withConsistentRead(this.db, () =>
      readWorkerLaunchInventory(this.db)));
  }

  recordWorkerResult(
    mutationId: string,
    workerSlot: number,
    result: WorkerPublicationResult,
    updatedAt: number,
  ): ConfigurationOperationWorker {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () => {
      const worker = recordOperationWorkerResult(this.db, mutationId, workerSlot, result, updatedAt);
      return worker;
    }));
  }

  finalizePublication(
    mutationId: string,
    outcome: FinalizePublicationOutcome,
    updatedAt: number,
  ): ConfigurationOperation {
    return runRepositoryAction(() => this.mutationTransaction(() => {
      const before = readOperation(this.db, mutationId);
      if (before === null) throw new ConfigRepositoryError('invalid_operation', 'configuration operation was not found');
      // A terminal operation still answers a repeated finalization by identity.
      if (before.state !== 'converged' && before.state !== 'degraded' && before.state !== 'superseded') {
        this.requirePublicationOwner(mutationId);
        if (outcome.outcome === 'degraded') assertPublicationLaunchDebtSettled(this.db, mutationId);
      }
      const operation = finalizeOperationPublication(this.db, mutationId, outcome, updatedAt);
      if (before.state !== 'converged' && before.state !== 'degraded' && before.state !== 'superseded' &&
          outcome.outcome === 'degraded' &&
          (outcome.error_code === 'replacement_convergence_failed' || outcome.error_code === 'control_readiness_failed')) {
        switch (outcome.recovery_disposition) {
          case 'retryable':
            createAutomaticRecovery(this.db, randomUUID(), mutationId, operation.committed_revision, updatedAt);
            this.options.faultInjection?.('after_automatic_recovery');
            break;
          case 'deterministic_worker_rejection':
          case 'deterministic_protocol_failure':
          case 'deterministic_control_failure':
          case 'fatal':
            createStoppedRecovery(this.db, randomUUID(), mutationId, operation.committed_revision,
              outcome.recovery_disposition === 'fatal' ? 'fatal_source_failure' : outcome.recovery_disposition,
              outcome.error_detail, updatedAt);
            break;
          default: {
            const unhandled: never = outcome.recovery_disposition;
            throw new ConfigRepositoryError('repository_failure', 'unknown recovery disposition', unhandled);
          }
        }
      }
      return operation;
    }));
  }

  markDraining(mutationId: string, updatedAt: number): ConfigurationOperation {
    return runRepositoryAction(() => this.publicationTransaction(mutationId, () => {
      const operation = markOperationDraining(this.db, mutationId, updatedAt);
      return operation;
    }));
  }

  getInPlacePublication(mutationId: string): inPlacePublicationStore.InPlacePublicationRecord | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => readInPlacePublication(this.db, mutationId)));
  }

  getActiveInPlacePublication(): inPlacePublicationStore.InPlacePublicationRecord | null {
    return runRepositoryAction(() => withConsistentRead(this.db, () => readActiveInPlace(this.db)));
  }

  markInPlacePublicationCutoverConfirmed(mutationId: string, now: number): inPlacePublicationStore.InPlacePublicationRecord {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      advanceInPlaceCutoverConfirmed(this.db, mutationId, now)));
  }

  markInPlacePublicationSealed(mutationId: string, now: number): inPlacePublicationStore.InPlacePublicationRecord {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      advanceInPlaceSealed(this.db, mutationId, now)));
  }

  markInPlacePublicationReleased(mutationId: string, now: number): inPlacePublicationStore.InPlacePublicationRecord {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      advanceInPlaceReleased(this.db, mutationId, now)));
  }

  markInPlacePublicationAborted(mutationId: string, now: number): inPlacePublicationStore.InPlacePublicationRecord {
    return runRepositoryAction(() => this.mutationTransaction(() =>
      advanceInPlaceAborted(this.db, mutationId, now)));
  }

  getPublicationServingSet(...args: TailParameters<typeof retirementStore.readPublicationServingSet>): ReturnType<typeof retirementStore.readPublicationServingSet> {
    return runRepositoryAction(() => withConsistentRead(this.db, () => retirementStore.readPublicationServingSet(this.db, ...args)));
  }

  freezePublicationServingSet(...args: TailParameters<typeof retirementStore.freezePublicationServingSet>): ReturnType<typeof retirementStore.freezePublicationServingSet> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.freezePublicationServingSet(this.db, ...args)));
  }

  confirmPublicationServingMemberExit(...args: TailParameters<typeof retirementStore.confirmPublicationServingMemberExit>): ReturnType<typeof retirementStore.confirmPublicationServingMemberExit> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.confirmPublicationServingMemberExit(this.db, ...args)));
  }

  getRetirementDescriptorCleanupState(workerInstanceId: string): 'absent' | 'pending' | 'terminal' {
    return runRepositoryAction(() => withConsistentRead(this.db, () => retirementStore.readRetirementDescriptorCleanupState(this.db, workerInstanceId)));
  }

  getRetiredWorkerInstanceIds(): readonly string[] {
    return runRepositoryAction(() => withConsistentRead(this.db, () => retirementStore.readRetiredWorkerInstanceIds(this.db)));
  }

  getPublicationRetirement(...args: TailParameters<typeof retirementStore.readPublicationRetirement>): ReturnType<typeof retirementStore.readPublicationRetirement> {
    return runRepositoryAction(() => withConsistentRead(this.db, () => retirementStore.readPublicationRetirement(this.db, ...args)));
  }

  freezePublicationRetirement(...args: TailParameters<typeof retirementStore.freezePublicationRetirement>): ReturnType<typeof retirementStore.freezePublicationRetirement> {
    return runRepositoryAction(() => this.publicationTransaction(args[0], () => retirementStore.freezePublicationRetirement(this.db, ...args)));
  }

  recordPublicationRetirementEvidence(...args: TailParameters<typeof retirementStore.recordPublicationRetirementEvidence>): ReturnType<typeof retirementStore.recordPublicationRetirementEvidence> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.recordPublicationRetirementEvidence(this.db, ...args)));
  }

  stopPublicationRetirement(...args: TailParameters<typeof retirementStore.stopPublicationRetirement>): ReturnType<typeof retirementStore.stopPublicationRetirement> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.stopPublicationRetirement(this.db, ...args)));
  }

  retryPublicationRetirement(...args: TailParameters<typeof retirementStore.retryPublicationRetirement>): ReturnType<typeof retirementStore.retryPublicationRetirement> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.retryPublicationRetirement(this.db, ...args)));
  }
  freezePublicationRetirementDrainStart(...args:TailParameters<typeof retirementStore.freezePublicationRetirementDrainStart>):ReturnType<typeof retirementStore.freezePublicationRetirementDrainStart> {
    return runRepositoryAction(()=>this.mutationTransaction(()=>retirementStore.freezePublicationRetirementDrainStart(this.db,...args)));
  }
  getPublicationRetirementRetry(...args: TailParameters<typeof retirementStore.readPublicationRetirementRetry>): ReturnType<typeof retirementStore.readPublicationRetirementRetry> {
    return runRepositoryAction(()=>withConsistentRead(this.db,()=>retirementStore.readPublicationRetirementRetry(this.db,...args)));
  }
  requestPublicationRetirementRetry(...args: TailParameters<typeof retirementStore.requestPublicationRetirementRetry>): ReturnType<typeof retirementStore.requestPublicationRetirementRetry> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.requestPublicationRetirementRetry(this.db, ...args)));
  }

  markPublicationRetirementReleased(...args: TailParameters<typeof retirementStore.markPublicationRetirementReleased>): ReturnType<typeof retirementStore.markPublicationRetirementReleased> {
    return runRepositoryAction(() => this.mutationTransaction(() => retirementStore.markPublicationRetirementReleased(this.db, ...args)));
  }

  getRuntimeRecoveryBudget(...args: TailParameters<typeof runtimeRecoveryBudget.readRuntimeRecoveryBudget>): ReturnType<typeof runtimeRecoveryBudget.readRuntimeRecoveryBudget> {
    return runRepositoryAction(() => withConsistentRead(this.db, () => runtimeRecoveryBudget.readRuntimeRecoveryBudget(this.db, ...args)));
  }

  consumeRuntimeRecoveryRestartTicket(...args: TailParameters<typeof runtimeRecoveryBudget.consumeRuntimeRecoveryRestartTicket>): ReturnType<typeof runtimeRecoveryBudget.consumeRuntimeRecoveryRestartTicket> {
    return runRepositoryAction(() => this.mutationTransaction(() => runtimeRecoveryBudget.consumeRuntimeRecoveryRestartTicket(this.db, ...args)));
  }

  getRuntimeRecoveryStartupGate(...args: TailParameters<typeof runtimeRecoveryBudget.readRuntimeRecoveryStartupGate>): ReturnType<typeof runtimeRecoveryBudget.readRuntimeRecoveryStartupGate> {
    return runRepositoryAction(() => withConsistentRead(this.db, () => runtimeRecoveryBudget.readRuntimeRecoveryStartupGate(this.db, ...args)));
  }

  observeRuntimeRecoveryHealth(...args: TailParameters<typeof runtimeRecoveryBudget.observeRuntimeRecoveryHealth>): ReturnType<typeof runtimeRecoveryBudget.observeRuntimeRecoveryHealth> {
    return runRepositoryAction(() => this.mutationTransaction(() => runtimeRecoveryBudget.observeRuntimeRecoveryHealth(this.db, ...args)));
  }

  /** Startup/explicit verification may audit the complete repository. */
  verify(): void {
    verifyRepositoryIntegrity(this.db);
    readRepositorySnapshot(this.db);
    this.getRuntimeRecoveryBudget();
    this.getMenuLayout();
  }

  /** Internal execution endpoint. The client consumes the lock capability before IPC. */
  claimController(controllerId: string, updatedAt: number): SupervisionState {
    return runRepositoryAction(() => this.mutationTransaction(() => this.supervision.claim(controllerId, updatedAt)));
  }

  private publicationTransaction<Result>(mutationId: string | null, action: () => Result): Result {
    return this.mutationTransaction(() => {
      if (mutationId !== null) this.requirePublicationOwner(mutationId);
      const result = action();
      if (mutationId !== null) {
        const operation = readOperation(this.db, mutationId);
        if (operation === null) throw new ConfigRepositoryError('repository_failure', 'publication operation disappeared');
        // Releasing ownership is a legal result of terminal finalization.
        if (operation.state === 'committed' || operation.state === 'publishing' || operation.state === 'draining') {
          readActivePublication(this.db);
        }
      } else if (readPublicationOwner(this.db) !== null) {
        readActivePublication(this.db);
      }
      return result;
    });
  }

  private mutationTransaction<Result>(action: () => Result): Result {
    return this.db.transaction(() => {
      if (readSchemaObjectFingerprint(this.db) !== this.schemaObjects) {
        throw new ConfigRepositoryError('schema_corrupt', 'configuration schema objects changed before mutation');
      }
      return action();
    }).immediate();
  }

  private requirePublicationOwner(mutationId: string): void {
    const owner = readPublicationOwner(this.db);
    if (owner === null || owner.operation.mutation_id !== mutationId) {
      throw new ConfigRepositoryError('invalid_operation', 'only the current publication owner may publish');
    }
    readActivePublication(this.db);
  }

}
