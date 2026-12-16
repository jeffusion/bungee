import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_PUBLICATION_POLICY, type ConfigurationAggregate, type Sha256Digest } from '@jeffusion/bungee-types';
import { ConfigRepository, ConfigRepositoryError } from '../../../src/config-storage';
import {
  MasterConfigPublicationCoordinator as BaseMasterConfigPublicationCoordinator,
  type MasterConfigPublicationCoordinatorOptions,
  type ConfigPublicationWorkerProcess,
  type ConfigPublicationWorkerFactory,
  MasterConfigPublicationError,
  type ConfigPublicationRepository,
  type PublicationScheduler,
  type PreparedWorkerAdmission,
  type ScheduledTimeout,
  type ServingConfigWorker,
  type WorkerAdmissionController,
  type WorkerExitEvidence,
  WorkerAdmissionRegistry,
} from '../../../src/config-publication';
import type { WorkerDrainedMessage, WorkerDrainFailedMessage, WorkerExitDeadlineEvidence } from '../../../src/config-publication/types';
import type { ConfigMasterMessage, ConfigProcessIdentity, ConfigPublicationIdentity } from '../../../src/config-publication/messages';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';
import { configurationRepositoryFixture } from '../../helpers/config-repository';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const CREATED_AT = 1_700_000_000_000;
const MASTER_GENERATION = '10000000-0000-4000-8000-000000000001';
const KERNEL_BOOT_ID = 'linux:11111111-1111-4111-8111-111111111111';
const PLUGIN_CATALOG_HASH: Sha256Digest = `sha256:${'c'.repeat(64)}`;
const OTHER_PLUGIN_CATALOG_HASH: Sha256Digest = `sha256:${'d'.repeat(64)}`;
let nextInstance = 1;
const createWorkerInstanceId = (): string =>
  `20000000-0000-4000-8000-${String(nextInstance++).padStart(12, '0')}`;
const AGGREGATE: ConfigurationAggregate = {
  logical_configuration: {
    auth: { enabled: true, tokens: ['literal'] }, services: [], routes: [], plugins: [],
  },
  plugin_activations: [],
};
const SETUP_AGGREGATE: ConfigurationAggregate = {
  logical_configuration: { services: [], routes: [], plugins: [] },
  plugin_activations: [],
};
const roots: string[] = [];
const repositories: ConfigRepository[] = [];
/** The live synchronous repository backing this file's factory fakes. */
let launchLedger: ConfigRepository | null = null;

function launchGuardFacts(identity: ConfigProcessIdentity) {
  return {
    schema: 'bungee-process-lifetime-guard-v1' as const,
    identity: identity.worker_instance_id,
    process_instance_id: identity.worker_instance_id,
    path: resolve(`/tmp/bungee-test-guard-${identity.worker_instance_id}`),
    device: '2049',
    inode: '42',
    host_boot_id: KERNEL_BOOT_ID,
    domain: 'bungee-local-flock' as const,
  };
}

function recordLaunchIntent(
  worker: FakeWorker, mutationId: string, attemptNo: number, admitted = false,
): void {
  if (launchLedger === null) return;
  launchLedger.registerWorkerLaunch(worker.identity, launchGuardFacts(worker.identity), {
    mutation_id: mutationId, worker_slot: worker.slot, attempt_no: attemptNo,
  }, Date.now());
  if (admitted) launchLedger.recordWorkerLaunchAdmitted(worker.identity.worker_instance_id, Date.now());
}

let nextFixturePid = 900;
/** A prior attempt that really ran and later exited with signed cleanup proof. */
function settleLaunch(mutationId: string, slot: number, attemptNo: number): void {
  const worker = new FakeWorker(slot, nextFixturePid++, []);
  recordLaunchIntent(worker, mutationId, attemptNo, true);
  worker.exit();
}

type MessageListener = (message: unknown) => void;
type ExitListener = (evidence: WorkerExitEvidence) => void;

class FakeWorker implements ConfigPublicationWorkerProcess {
  readonly sent: ConfigMasterMessage[] = [];
  readonly events: string[];
  readonly messageListeners = new Set<MessageListener>();
  readonly exitListeners = new Set<ExitListener>();
  private exitEvidence: WorkerExitEvidence | null = null;
  private terminalDrain: WorkerDrainedMessage | WorkerDrainFailedMessage | null = null;
  drainTerminalSubscribed = false;
  drainStatus?: ConfigPublicationWorkerProcess['drainStatus'];
  get drainEvidence(): WorkerDrainedMessage | WorkerDrainFailedMessage | null { return this.terminalDrain; }
  async verifyExactExit(): Promise<WorkerExitEvidence | null> { return this.exitEvidence; }
  readonly kernelBootId = KERNEL_BOOT_ID;
  private readonly processIdentity: ConfigProcessIdentity;

  constructor(
    readonly slot: number,
    readonly pid: number,
    events: string[],
    public terminateExits = true,
    identity?: ConfigProcessIdentity,
  ) {
    this.events = events;
    this.processIdentity = identity ?? {
      master_generation: MASTER_GENERATION,
      worker_instance_id: `30000000-0000-4000-8000-${String(pid).padStart(12, '0')}`,
      worker_slot: slot,
    };
  }

  get identity(): ConfigProcessIdentity {
    if (this.identityReadError !== null) throw this.identityReadError;
    return this.processIdentity;
  }

  async send(message: ConfigMasterMessage): Promise<void> {
    if (this.sendError !== null) throw this.sendError;
    if (this.sendNeverSettles) return await new Promise<void>(() => undefined);
    this.sent.push(message);
    this.events.push(`send:${this.pid}:${message.command}`);
    if (message.command === 'drain-worker' && this.emitDrainStarted) this.emit({ status: 'worker-draining' });
  }

  subscribeMessage(listener: MessageListener): () => void {
    if (this.messageSubscribeFailures > 0) {
      this.messageSubscribeFailures -= 1;
      throw new Error('injected message subscription failure');
    }
    this.messageListeners.add(listener);
    if (this.sent.some(({ command }) => command === 'drain-worker')) this.drainTerminalSubscribed = true;
    return () => {
      this.messageListeners.delete(listener);
      if (this.messageUnsubscribeFails) throw new Error('injected message unsubscribe failure');
    };
  }

  subscribeExit(listener: ExitListener): () => void {
    if (this.exitSubscribeFailures > 0) {
      this.exitSubscribeFailures -= 1;
      throw new Error('injected exit subscription failure');
    }
    this.exitListeners.add(listener);
    if (this.exitEvidence !== null) listener(this.exitEvidence);
    return () => {
      this.exitListeners.delete(listener);
      if (this.exitUnsubscribeFails) throw new Error('injected exit unsubscribe failure');
    };
  }

  async terminate(mode: 'graceful' | 'force', _timeoutMs?: number, exitDeadline?: WorkerExitDeadlineEvidence): Promise<void> {
    // This fake models E observation only; real shutdown transport is tested separately.
    if (exitDeadline !== undefined) { this.events.push(`wait-exit:${this.pid}`); return; }
    if (this.terminationError !== null) throw this.terminationError;
    this.events.push(`terminate:${this.pid}:${mode}`);
    if (this.terminateExits) this.exit();
    if (this.terminationErrorAfterExit !== null) throw this.terminationErrorAfterExit;
  }

  emitDrainStarted = true;
  sendError: Error | null = null;
  sendNeverSettles = false;
  terminationError: Error | null = null;
  terminationErrorAfterExit: Error | null = null;
  messageSubscribeFailures = 0;
  exitSubscribeFailures = 0;
  messageUnsubscribeFails = false;
  exitUnsubscribeFails = false;
  identityReadError: Error | null = null;

  emit(message: unknown): void {
    const identified = typeof message === 'object' && message !== null
      ? { ...this.identity, boot_nonce: `40000000-0000-4000-8000-${String(this.pid).padStart(12, '0')}`, ...message }
      : message;
    let outbound = identified;
    if (typeof identified === 'object' && identified !== null
      && (identified as { status?: unknown }).status === 'worker-draining') {
      const command = this.sent.findLast((entry) => entry.command === 'drain-worker');
      if (command?.command === 'drain-worker') outbound = { status: 'worker-draining', ...this.identity,
        boot_nonce: command.boot_nonce, pid: this.pid, revision: command.revision, content_hash: command.content_hash,
        plugin_catalog_hash: command.plugin_catalog_hash, drain_id: command.drain_id, policy: command.policy,
        publication: command.publication, remaining_ms: command.policy.drain_timeout_ms };
    }
    if (typeof identified === 'object' && identified !== null
      && ['worker-drained', 'worker-drain-failed'].includes(String((identified as { status?: unknown }).status))) {
      const command = this.sent.findLast((entry) => entry.command === 'drain-worker');
      this.terminalDrain = { ...(command?.command === 'drain-worker' ? { drain_id: command.drain_id, policy: command.policy } : {}), ...identified,
        boot_id: KERNEL_BOOT_ID, exit_deadline_ns: '123456789000', exit_remaining_ms: command?.command === 'drain-worker' ? command.policy.worker_exit_timeout_ms : 0, cleanup_state: 'pending' } as WorkerDrainedMessage | WorkerDrainFailedMessage;
      outbound = this.terminalDrain;
    }
    for (const listener of this.messageListeners) listener(outbound);
    if (this.terminalDrain !== null && this.terminateExits) queueMicrotask(() => this.exit());
  }

  exit(): void {
    if (this.exitEvidence !== null) return;
    const evidence = { exited: true as const, pid: this.pid,
      ...(this.terminalDrain === null
        ? { cleanup_state: 'success' as const }
        : { terminalDrain: { ...this.terminalDrain,
          exit_remaining_ms: Math.max(1, this.terminalDrain.policy.worker_exit_timeout_ms - 1), cleanup_state: 'success' as const } }) };
    this.exitEvidence = evidence;
    const ledger = launchLedger;
    if (ledger !== null) {
      try {
        if (ledger.getWorkerLaunch(this.identity.worker_instance_id) !== null) {
          ledger.recordWorkerLaunchExit(this.identity.worker_instance_id, {
            kind: 'exited', cleanup: 'released',
          }, Date.now());
        }
      } catch { /* exit evidence is still reported; a ledger mismatch is a fixture bug */ }
    }
    for (const listener of this.exitListeners) listener(evidence);
  }

  emitExitPid(pid: number): void {
    for (const listener of this.exitListeners) listener({ exited: true, pid });
  }
}

class ManualScheduler implements PublicationScheduler {
  private readonly pending = new Set<() => void>();
  scheduleFailures = 0;
  cancelFails = false;

  schedule(_delayMs: number, callback: () => void): ScheduledTimeout {
    if (this.scheduleFailures > 0) {
      this.scheduleFailures -= 1;
      throw new Error('injected schedule failure');
    }
    this.pending.add(callback);
    return { cancel: () => {
      this.pending.delete(callback);
      if (this.cancelFails) throw new Error('injected cancel failure');
    } };
  }

  fireAll(): void {
    const callbacks = [...this.pending];
    this.pending.clear();
    for (const callback of callbacks) callback();
  }

  get size(): number { return this.pending.size; }
}

class SynchronousScheduler implements PublicationScheduler {
  active = 0;

  schedule(_delayMs: number, callback: () => void): ScheduledTimeout {
    this.active += 1;
    callback();
    return { cancel: () => { this.active -= 1; } };
  }
}

class FakeFactory implements ConfigPublicationWorkerFactory {
  readonly workers: FakeWorker[] = [];
  readonly allocations: (undefined | { readonly mutation_id: string; readonly committed_revision: number; readonly attempt_no: number })[] = [];
  private nextPid = 100;

  failAtSpawn: number | null = null;
  priorAttemptExited = false;
  async confirmActivePublicationExited(): Promise<boolean> { return this.priorAttemptExited; }

  constructor(private readonly events: string[]) {}

  spawn(identity: ConfigProcessIdentity, allocation?: { readonly mutation_id: string; readonly committed_revision: number; readonly attempt_no: number }): FakeWorker {
    this.allocations.push(allocation);
    if (this.failAtSpawn === this.workers.length + 1) {
      // A post-reservation spawn failure is fenced as "no child was created".
      if (allocation !== undefined && launchLedger !== null) {
        launchLedger.fenceWorkerLaunchNotStarted(allocation.mutation_id, identity.worker_slot, allocation.attempt_no, Date.now());
      }
      throw new Error('injected spawn failure');
    }
    if (allocation !== undefined && launchLedger !== null) {
      launchLedger.registerWorkerLaunch(identity, launchGuardFacts(identity), {
        mutation_id: allocation.mutation_id,
        worker_slot: identity.worker_slot,
        attempt_no: allocation.attempt_no,
      }, Date.now());
    }
    const worker = new FakeWorker(identity.worker_slot, this.nextPid, this.events, true, identity);
    this.nextPid += 1;
    this.workers.push(worker);
    return worker;
  }

  markCommitted(processes: readonly ConfigPublicationWorkerProcess[] = []): void {
    if (launchLedger === null) return;
    for (const process of processes) {
      const worker = process as FakeWorker;
      let instance: string;
      try { instance = worker.identity.worker_instance_id; } catch { continue; }
      if (launchLedger.getWorkerLaunch(instance) !== null) {
        launchLedger.recordWorkerLaunchAdmitted(instance, Date.now());
      }
    }
  }
  disconnectProcesses(): void {}
  async discardConfirmedUncommitted(): Promise<void> {}
}

class FaultRepository implements ConfigPublicationRepository {
  beginAttemptFailureAt: number | null = null;
  recordFailureAt: number | null = null;
  markDrainingError: Error | null = null;
  finalizeError: Error | null = null;
  private beginAttemptCalls = 0;
  private drainingRecoveryCalls = 0;
  private recordCalls = 0;

  constructor(private readonly repository: ConfigRepository, private readonly events: string[] = []) {}

  getSnapshot(): ReturnType<ConfigRepository['getSnapshot']> { return this.repository.getSnapshot(); }
  async getActivePublication(): Promise<ReturnType<ConfigRepository['getActivePublication']>> {
    return this.repository.getActivePublication();
  }
  async beginPublication(...parameters: Parameters<ConfigRepository['beginPublication']>): Promise<ReturnType<ConfigRepository['beginPublication']>> {
    return this.repository.beginPublication(...parameters);
  }
  async beginWorkerAttempt(...parameters: Parameters<ConfigRepository['beginWorkerAttempt']>): Promise<ReturnType<ConfigRepository['beginWorkerAttempt']>> {
    this.beginAttemptCalls += 1;
    if (this.beginAttemptFailureAt === this.beginAttemptCalls) throw Object.assign(new Error('injected attempt failure'), { code: 'repository_failure' });
    return this.repository.beginWorkerAttempt(...parameters);
  }
  async beginDrainingRecovery(...parameters: Parameters<ConfigRepository['beginDrainingRecovery']>): Promise<ReturnType<ConfigRepository['beginDrainingRecovery']>> {
    this.drainingRecoveryCalls += 1;
    return this.repository.beginDrainingRecovery(...parameters);
  }
  async recordWorkerResult(...parameters: Parameters<ConfigRepository['recordWorkerResult']>): Promise<ReturnType<ConfigRepository['recordWorkerResult']>> {
    this.recordCalls += 1;
    if (this.recordFailureAt === this.recordCalls) throw Object.assign(new Error('injected record failure'), { code: 'repository_failure' });
    return this.repository.recordWorkerResult(...parameters);
  }
  async markDraining(...parameters: Parameters<ConfigRepository['markDraining']>): Promise<ReturnType<ConfigRepository['markDraining']>> {
    this.events.push('markDraining');
    if (this.markDrainingError !== null) throw this.markDrainingError;
    return this.repository.markDraining(...parameters);
  }
  async finalizePublication(...parameters: Parameters<ConfigRepository['finalizePublication']>): Promise<ReturnType<ConfigRepository['finalizePublication']>> {
    if (this.finalizeError !== null) throw this.finalizeError;
    return this.repository.finalizePublication(...parameters);
  }
  async confirmPublicationCandidateExited(...parameters: Parameters<ConfigRepository['confirmPublicationCandidateExited']>): Promise<ReturnType<ConfigRepository['confirmPublicationCandidateExited']>> {
    return this.repository.confirmPublicationCandidateExited(...parameters);
  }
  async getOutstandingPublicationCandidates(): Promise<ReturnType<ConfigRepository['getOutstandingPublicationCandidates']>> {
    return this.repository.getOutstandingPublicationCandidates();
  }
  async recordPublicationCandidateExit(
    ...parameters: Parameters<ConfigRepository['recordPublicationCandidateExit']>
  ): Promise<ReturnType<ConfigRepository['recordPublicationCandidateExit']>> {
    return this.repository.recordPublicationCandidateExit(...parameters);
  }

  get beginDrainingRecoveryCalls(): number { return this.drainingRecoveryCalls; }
}

class FakeAdmissionController implements WorkerAdmissionController {
  readonly registry = new WorkerAdmissionRegistry();
  prepareError: Error | null = null;
  commitError: Error | null = null;
  afterCommit: (() => void) | null = null;
  private readonly handoff = Object.freeze({
    retired_id: `sha256:${'d'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0,
  });

  constructor(private readonly events: string[] = []) {}

  prepare(workers: readonly ServingConfigWorker[], signal?: AbortSignal, handoffTimeoutMs?: number): Promise<PreparedWorkerAdmission> {
    this.events.push('prepare');
    if (this.prepareError !== null) throw this.prepareError;
    void signal;
    void handoffTimeoutMs;
    return this.registry.prepare(workers).then((prepared) => Object.freeze({
      commit: async (): Promise<void> => {
        this.events.push('commit');
        if (this.commitError !== null) {
          await prepared.abort();
          throw this.commitError;
        }
        await prepared.commit();
        this.afterCommit?.();
      },
      abort: async (): Promise<void> => { await prepared.abort(); },
      releaseRetiredAfterExitProof: async (): Promise<void> => { await prepared.releaseRetiredAfterExitProof(); },
      // This in-process fake is not the remote ingress H implementation; report its fixture explicitly.
      handoffStatus: async () => this.handoff,
    }));
  }
}

let templateRoot: string | undefined;
let templateDbPath: string;
let startupRepository: ConfigRepository;

beforeAll(() => {
  templateRoot = mkdtempSync(join(tmpdir(), 'bungee-master-publication-template-'));
  templateDbPath = join(templateRoot, 'config.db');
  ConfigRepository.open(templateDbPath).close();
  startupRepository = ConfigRepository.open(':memory:');
  startupRepository.getDatabase().exec('PRAGMA query_only=ON');
});

afterAll(() => {
  startupRepository?.close();
  if (templateRoot !== undefined) rmSync(templateRoot, { recursive: true, force: true });
});

function readonlyStartupRepository(): { readonly repository: ConfigRepository } {
  launchLedger = startupRepository;
  return { repository: startupRepository };
}

function openRepository(): { readonly repository: ConfigRepository } {
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  launchLedger = repository;
  return { repository };
}

function openFileRepository(): { readonly repository: ConfigRepository; readonly dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'bungee-master-publication-'));
  roots.push(root);
  const dbPath = join(root, 'config.db');
  copyFileSync(templateDbPath, dbPath);
  const repository = ConfigRepository.open(dbPath);
  repositories.push(repository);
  launchLedger = repository;
  return { repository, dbPath };
}

function reopen(repository: ConfigRepository, dbPath: string): ConfigRepository {
  repository.close();
  repositories.splice(repositories.indexOf(repository), 1);
  const reopened = ConfigRepository.open(dbPath);
  repositories.push(reopened);
  launchLedger = reopened;
  return reopened;
}

function commit(repository: ConfigRepository, mutationId: string, slots: readonly number[], aggregate = AGGREGATE): void {
  expect(repository.commit({
    mutation_id: mutationId,
    expected_revision: 1,
    aggregate,
    kind: 'config',
    created_at: CREATED_AT,
    target_worker_slots: slots,
  }).kind).toBe('committed');
  expect(repository.claimPublicationTarget(PLUGIN_CATALOG_HASH, CREATED_AT + 1)?.operation.mutation_id)
    .toBe(mutationId);
}

function publicationReady(worker: FakeWorker, publication: ConfigPublicationIdentity, revision: number, hash: Sha256Digest): void {
  worker.events.push(`ready:${worker.pid}`);
  worker.emit({
    status: 'config-ready', worker_slot: worker.slot, pid: worker.pid, revision,
    content_hash: hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
    private_port: 41_000 + worker.slot, plugin_runtime_generation: 0,
    required_plugins: [], serving_plugins: [],
    publication,
  });
}

const PROCESS_OPTIONS = {
  masterGeneration: MASTER_GENERATION,
  createWorkerInstanceId,
  pluginCatalogHash: PLUGIN_CATALOG_HASH,
};

class MasterConfigPublicationCoordinator extends BaseMasterConfigPublicationCoordinator {
  constructor(options: Omit<MasterConfigPublicationCoordinatorOptions, 'pluginCatalogHash' | 'admission' | 'repository' | 'ensureCreationPermitted'> & {
    readonly repository: ConfigRepository | ConfigPublicationRepository;
    readonly admission?: WorkerAdmissionController;
    readonly ensureCreationPermitted?: MasterConfigPublicationCoordinatorOptions['ensureCreationPermitted'];
  }) {
    super({ admission: options.admission ?? new FakeAdmissionController(), ...PROCESS_OPTIONS, ...options,
      ensureCreationPermitted: options.ensureCreationPermitted ?? (async () => ({ allowed: true as const })),
      repository: options.repository instanceof ConfigRepository ? new FaultRepository(options.repository) : options.repository });
  }
}

function serving(worker: FakeWorker, revision: number, contentHash: Sha256Digest): ServingConfigWorker {
  return Object.create(Object.freeze({ boot_nonce: `40000000-0000-4000-8000-${String(worker.pid).padStart(12, '0')}` }),
    Object.getOwnPropertyDescriptors({ process: worker, revision, content_hash: contentHash,
      plugin_catalog_hash: PLUGIN_CATALOG_HASH, private_port: 41_000 + worker.slot, publication: null }));
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 40; step += 1) await Promise.resolve();
}

async function waitForDrainTerminalSubscription(worker: FakeWorker): Promise<void> {
  for (let step = 0; step < 200; step += 1) {
    if (worker.sent.some(({ command }) => command === 'drain-worker') && worker.drainTerminalSubscribed) return;
    await Promise.resolve();
  }
  throw new Error(`worker ${worker.pid} did not subscribe to drain terminal evidence`);
}

async function fireSchedulerRounds(scheduler: ManualScheduler, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await flushMicrotasks();
    scheduler.fireAll();
  }
}

afterEach(() => {
  for (const repository of repositories.splice(0)) repository.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('MasterConfigPublicationCoordinator', () => {
  for (const retirementFrozen of [false, true]) {
    test(`publishing recovery preserves immutable serving attempts across the pre-admission crash window (retirement frozen=${retirementFrozen})`, async () => {
      const opened = openFileRepository();
      const mutation = `pre-admission-authority-${retirementFrozen}`;
      commit(opened.repository, mutation, [0, 1]);
      opened.repository.beginPublication(mutation, CREATED_AT + 1);
      const oldTargets = [new FakeWorker(0, 80, []), new FakeWorker(1, 81, [])];
      for (const worker of oldTargets) {
        opened.repository.beginWorkerAttempt(mutation, worker.slot, 0, 'initial', CREATED_AT + 2);
        recordLaunchIntent(worker, mutation, 1);
      }
      for (const worker of oldTargets) {
        opened.repository.recordWorkerResult(mutation, worker.slot, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 3);
      }
      const frozen = opened.repository.freezePublicationServingSet(mutation, 0, oldTargets.map(worker => ({
        identity: worker.identity, pid: worker.pid, boot_nonce: `40000000-0000-4000-8000-${String(worker.pid).padStart(12, '0')}`,
        private_port: 41_000 + worker.slot, revision: 2, content_hash: opened.repository.getSnapshot().content_hash,
        plugin_catalog_hash: PLUGIN_CATALOG_HASH, publication: { mutation_id: mutation, attempt_no: 1, drain_recovery_generation: 0 },
        guard: null, kernel_boot_id: KERNEL_BOOT_ID,
      })));
      if (retirementFrozen) opened.repository.freezePublicationRetirement(mutation, 0, [], CREATED_AT + 4);
      // Crash after durable authority and before prepare/markDraining: real DB reopen.
      const repository = reopen(opened.repository, opened.dbPath);
      expect(repository.getActivePublication()?.operation.state).toBe('publishing');
      expect(() => repository.beginWorkerAttempt(mutation, 0, 1, 'master_recovery', CREATED_AT + 5)).toThrow('complete durable exit fence');
      const factory = new FakeFactory([]);
      factory.confirmActivePublicationExited = async () => {
        for (const worker of oldTargets) {
          if (await worker.verifyExactExit() === null) return false;
          repository.confirmPublicationServingMemberExit(mutation, 0, worker.identity.worker_instance_id);
        }
        return true;
      };
      const coordinator = new MasterConfigPublicationCoordinator({ repository: configurationRepositoryFixture(repository),
        workerFactory: factory, workerCount: 2, clock: { now: () => CREATED_AT + 100 },
        startupApplyTimeoutMs: 100, drainTimeoutMs: 100, confirmPreviousWorkersExited: async () => true });
      for (let retry = 0; retry < 3; retry += 1) {
        expect(await coordinator.recoverAndPublish()).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering' });
      }
      expect(factory.workers).toHaveLength(0);
      expect(repository.getActivePublication()?.targets.map(target => target.attempt_no)).toEqual([1, 1]);
      expect(repository.getPublicationServingSet(mutation, 0)).toEqual(frozen);
      oldTargets[0]!.exit();
      expect(await coordinator.recoverAndPublish()).toMatchObject({ kind: 'outcome_unknown', fatal: false });
      expect(factory.workers).toHaveLength(0);
      oldTargets[1]!.exit();
      const pending = coordinator.recoverAndPublish();
      for (let step = 0; step < 10 && factory.workers.length < 2; step += 1) await flushMicrotasks();
      expect(factory.workers).toHaveLength(2);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('recovered publication missing');
      expect(active.targets.map(target => target.attempt_no)).toEqual([2, 2]);
      expect(active.operation.drain_recovery_generation).toBe(0);
      for (const worker of factory.workers) publicationReady(worker,
        { mutation_id: mutation, attempt_no: 2, drain_recovery_generation: 0 }, 2, active.snapshot.content_hash);
      expect(await pending).toMatchObject({ kind: 'degraded', error_code: 'old_worker_drain_failed' });
      const histories = repository.getDatabase().query<{ attempt_key: string; workers_json: string; exited_json: string }, [string]>(
        'SELECT attempt_key,workers_json,exited_json FROM configuration_publication_serving_sets WHERE mutation_id=? ORDER BY attempt_key').all(mutation);
      expect(histories.map(history => history.attempt_key)).toEqual(['[[0,1],[1,1]]', '[[0,2],[1,2]]']);
      expect(JSON.parse(histories[0]!.workers_json)).toEqual(frozen.workers);
      expect(JSON.parse(histories[0]!.exited_json)).toEqual(oldTargets.map(worker => worker.identity.worker_instance_id).sort());
      expect(() => repository.getDatabase().run('DELETE FROM configuration_publication_serving_sets WHERE mutation_id=?', [mutation])).toThrow('immutable');
      expect(() => repository.getDatabase().run('UPDATE configuration_publication_serving_sets SET workers_json=\'[]\' WHERE mutation_id=?', [mutation])).toThrow('immutable');
      const audit = repository.getOperationState(mutation);
      expect(await coordinator.recoverAndPublish()).toBeNull();
      expect(repository.getOperationState(mutation)).toEqual(audit);
    });
  }

  test('starts a later setup revision with the exact current message shape', async () => {
    // Given
    const { repository } = openRepository();
    const committed = repository.commit({
      mutation_id: 'setup-current', expected_revision: 1, aggregate: SETUP_AGGREGATE,
      kind: 'config', created_at: CREATED_AT, target_worker_slots: [0],
    });
    expect(committed.kind).toBe('committed');
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });
    const snapshot = repository.getSnapshot();

    // When
    const pending = coordinator.startCurrent(snapshot);
    await flushMicrotasks();
    const worker = factory.workers[0];
    if (worker === undefined) throw new Error('current worker missing');
    worker.emit({
      status: 'config-ready', worker_slot: 0, pid: worker.pid,
      revision: snapshot.revision, content_hash: snapshot.content_hash,
      plugin_catalog_hash: PLUGIN_CATALOG_HASH, private_port: 41_000,
      plugin_runtime_generation: 0, required_plugins: [], serving_plugins: [], publication: null,
    });
    const outcome = await pending;

    // Then
    expect(outcome.kind).toBe('startup_ready');
    expect(factory.allocations).toEqual([undefined]);
    expect(snapshot).toMatchObject({ revision: 2 });
    expect(worker.sent[0]).toEqual({
      command: 'start-current-config-worker',
      ...worker.identity,
      revision: 2,
      content_hash: snapshot.content_hash,
      plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      aggregate: snapshot.aggregate,
      activated_plugin_names: [],
      publication: null,
    });
  });

  test('recovery does not fork replacements when the shared creation permit is denied', async () => {
    const { repository } = openRepository();
    commit(repository, 'creation-permit-recovery', [0]);
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      ensureCreationPermitted: async () => ({ allowed: false, error: new Error('historical launch debt') }),
    });
    const outcome = await coordinator.recoverAndPublish();
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering' });
    expect(factory.workers).toHaveLength(0);
    expect(factory.allocations).toHaveLength(0);
  });

  test('startCurrent does not fork missing slots when the shared creation permit is denied', async () => {
    const { repository } = openRepository();
    repository.commit({
      mutation_id: 'creation-permit-start', expected_revision: 1, aggregate: SETUP_AGGREGATE,
      kind: 'config', created_at: CREATED_AT, target_worker_slots: [0],
    });
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      ensureCreationPermitted: async () => ({ allowed: false, error: new Error('2N budget is occupied') }),
    });
    const outcome = await coordinator.startCurrent(repository.getSnapshot());
    expect(outcome).toMatchObject({ kind: 'startup_degraded', error_code: 'admission_outcome_unknown',
      recovery_disposition: 'retryable' });
    expect(factory.workers).toHaveLength(0);
  });

  test('starts current revision without creating a durable operation', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const events: string[] = [];
    const factory = new FakeFactory(events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 },
      startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(repository.getSnapshot());
    await flushMicrotasks();
    for (const worker of factory.workers) {
      const snapshot = repository.getSnapshot();
      worker.emit({
        status: 'config-ready', worker_slot: worker.slot, pid: worker.pid,
        revision: snapshot.revision, content_hash: snapshot.content_hash,
        plugin_catalog_hash: PLUGIN_CATALOG_HASH, private_port: 41_000 + worker.slot,
        plugin_runtime_generation: 0, required_plugins: [], serving_plugins: [], publication: null,
      });
    }
    const outcome = await pending;

    // Then
    expect(outcome.kind).toBe('startup_ready');
    expect(outcome.serving.map(({ process }) => process.slot)).toEqual([0, 1]);
    expect(outcome.serving.map(({ plugin_catalog_hash, private_port }) =>
      [plugin_catalog_hash, private_port])).toEqual([
      [PLUGIN_CATALOG_HASH, 41_000], [PLUGIN_CATALOG_HASH, 41_001],
    ]);
    expect(factory.workers.every(({ sent }) => sent[0] !== undefined
      && 'plugin_catalog_hash' in sent[0]
      && sent[0].plugin_catalog_hash === PLUGIN_CATALOG_HASH
      && 'activated_plugin_names' in sent[0]
      && sent[0].activated_plugin_names.join(',') === repository.getSnapshot().aggregate.plugin_activations
        .map(({ plugin_name }) => plugin_name).join(','))).toBeTrue();
    expect(repository.getActivePublication()).toBeNull();
    expect(factory.workers.every(({ messageListeners, exitListeners }) =>
      messageListeners.size === 0 && exitListeners.size === 0)).toBeTrue();
  });

  test.each(['committed', 'storage failure', 'ack lost', 'ack and recording failed'] as const)('retains current admission after commit with %s', async (stage) => {
    // Given
    const { repository } = readonlyStartupRepository();
    const events: string[] = [];
    const admission = new FakeAdmissionController(events);
    const factory = new FakeFactory(events);
    const corruption = new ConfigRepositoryError('schema_corrupt', 'cannot record admitted launch');
    const lostAck = new Error('acknowledgement lost', { cause: corruption });
    if (stage === 'ack lost' || stage === 'ack and recording failed') admission.afterCommit = () => { throw lostAck; };
    if (stage === 'storage failure' || stage === 'ack and recording failed') factory.markCommitted = () => { throw corruption; };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(repository.getSnapshot());
    await flushMicrotasks();
    const worker = factory.workers[0];
    if (worker === undefined) throw new Error('current worker missing');
    worker.events.push(`ready:${worker.pid}`);
    worker.emit({ status: 'config-ready', pid: worker.pid, revision: 1,
      content_hash: repository.getSnapshot().content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const outcome = await pending;

    // Then
    if (stage === 'ack lost') {
      if (outcome.kind !== 'startup_degraded') throw new Error('lost the unconfirmed admission');
      expect(outcome.cause).toBe(lostAck);
    } else if (stage !== 'committed') {
      if (outcome.kind !== 'startup_outcome_unknown') throw new Error('lost the post-commit storage error');
      if (stage === 'storage failure') expect(outcome.error).toBe(corruption);
      else {
        if (!(outcome.error instanceof AggregateError)) throw new Error('lost admission or launch recording error');
        expect(outcome.error.errors).toEqual([lostAck, corruption]);
      }
      expect(outcome.serving[0]?.process).toBe(worker);
      expect(outcome.pending).toEqual([]);
    } else expect(outcome.kind).toBe('startup_ready');
    expect(events.some(event => event.startsWith('terminate:'))).toBeFalse();
    expect(events.filter((event) => event === 'prepare' || event === 'commit' || event.startsWith('ready:')))
      .toEqual([`ready:${worker.pid}`, 'prepare', 'commit']);
    expect(admission.registry.select()?.process).toBe(worker);
  });

  test.each(['prepare', 'commit'] as const)('cleans newly ready current workers and preserves existing admission when %s is known to fail', async (phase) => {
    // Given
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const events: string[] = [];
    const existing = new FakeWorker(0, 40, events);
    const existingEvidence = serving(existing, 1, snapshot.content_hash);
    const admission = new FakeAdmissionController(events);
    await (await admission.registry.prepare([existingEvidence])).commit();
    if (phase === 'prepare') admission.prepareError = new Error('injected startup prepare failure');
    else admission.commitError = Object.assign(new Error('injected ingress commit rejection'), { code: 'admission_not_committed' });
    const factory = new FakeFactory(events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(snapshot, [existingEvidence]);
    await flushMicrotasks();
    existing.emit({ status: 'config-ready', pid: existing.pid, revision: 1,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const spawned = factory.workers[0];
    if (spawned === undefined) throw new Error('current replacement missing');
    spawned.emit({ status: 'config-ready', pid: spawned.pid, revision: 1,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_001, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_failed' });
    expect(admission.registry.select()?.process).toBe(existing);
    expect(spawned.events).toContain(`terminate:${spawned.pid}:graceful`);
    expect(existing.events.some((event) => event.startsWith(`terminate:${existing.pid}:`))).toBeFalse();
  });

  test('fails current startup on timeout and cleans every new worker listener and timer', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(repository.getSnapshot());
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_failed', serving: [] });
    expect(repository.getActivePublication()).toBeNull();
    expect(factory.workers.every(({ messageListeners, exitListeners }) =>
      messageListeners.size === 0 && exitListeners.size === 0)).toBeTrue();
    expect(scheduler.size).toBe(0);
  });

  test('repairs a missing slot around a published admitted survivor without restarting it', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const existing = new FakeWorker(0, 10, []);
    const admission = new WorkerAdmissionRegistry();
    const existingEvidence = {
      ...serving(existing, 1, snapshot.content_hash),
      publication: { mutation_id: 'published-survivor', attempt_no: 1, drain_recovery_generation: 0 },
    } satisfies ServingConfigWorker;
    await (await admission.prepare([existingEvidence])).commit();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(snapshot, [existingEvidence]);
    await flushMicrotasks();
    const spawned = factory.workers[0];
    if (spawned === undefined) throw new Error('missing current worker was not spawned');
    spawned.emit({ status: 'config-ready', worker_slot: 1, pid: spawned.pid, revision: 1,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_001, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const outcome = await pending;

    // Then
    expect(factory.workers).toHaveLength(1);
    expect(existing.sent).toEqual([]);
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([10, 100]);
    expect(admission.snapshot().map(({ process }) => process.pid)).toEqual([10, 100]);
  });

  test('keeps unproven retired workers owned when startup drain cannot confirm exit', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const events: string[] = [];
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory(events);
    const retired = new FakeWorker(0, 10, events);
    retired.terminateExits = false;
    const admission = new FakeAdmissionController(events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(snapshot, [], [serving(retired, 1, snapshot.content_hash)]);
    await flushMicrotasks();
    const spawned = factory.workers[0];
    if (spawned === undefined) throw new Error('replacement worker missing');
    spawned.emit({ status: 'config-ready', worker_slot: 0, pid: spawned.pid, revision: snapshot.revision,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    await flushMicrotasks();
    await fireSchedulerRounds(scheduler, 4);
    const outcome = await pending;

    // Then: startup reports missing proof, and never signals without a terminal stop proof,
    // and the unproven retired worker is never released from ownership.
    expect(outcome).toMatchObject({ kind: 'startup_degraded', http_status: 202,
      error_code: 'old_worker_drain_failed' });
    expect(events).toContain('send:10:drain-worker');
    expect(events.some((event) => event.startsWith('terminate:10:'))).toBeFalse();
    expect(admission.registry.select()?.process).toBe(spawned);
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([spawned.pid]);
  });

  test('rejects wrong-generation existing workers before repairing current capacity', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      ...PROCESS_OPTIONS,
    });

    // When
    const stale = new FakeWorker(0, 11, [], true, {
      master_generation: 'f0000000-0000-4000-8000-000000000001',
      worker_instance_id: '30000000-0000-4000-8000-000000000011',
      worker_slot: 0,
    });
    const staleCall = coordinator.startCurrent(snapshot, [serving(stale, 1, snapshot.content_hash)]);

    // Then
    expect(staleCall).rejects.toMatchObject({ code: 'invalid_options' });
    expect(factory.workers).toEqual([]);
  });

  test('rejects duplicate generated instance ids before publication factory effects', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'duplicate-generated-instance', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const duplicate = '70000000-0000-4000-8000-000000000001';
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      masterGeneration: MASTER_GENERATION, createWorkerInstanceId: () => duplicate,
    });

    // When
    const pending = coordinator.publish(active, []);
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(factory.workers).toEqual([]);
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true, code: 'repository_failure' });
  });

  test('rejects malformed generated instance ids before startup factory effects', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      masterGeneration: MASTER_GENERATION,
      createWorkerInstanceId: () => '70000000-0000-4000-8000-00000000000A',
    });

    // When: malformed allocation fails through the public startup entrypoint
    // before any factory spawn and without any durable publication commit.
    const startup = coordinator.startCurrent(repository.getSnapshot(), []);

    // Then
    expect(startup).rejects.toBeInstanceOf(MasterConfigPublicationError);
    expect(startup).rejects.toMatchObject({ code: 'invalid_options' });
    expect(factory.workers).toEqual([]);
  });

  test.each(['pid', 'instance'] as const)(
    'rejects replacement %s conflicts before draining old workers',
    async (conflict) => {
      // Given
      const { repository } = openRepository();
      commit(repository, `replacement-${conflict}-conflict`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const old = new FakeWorker(0, 100, []);
      const spawnedEvents: string[] = [];
      const factory = new FakeFactory([]);
      factory.spawn = (identity): FakeWorker => {
        const spawnedIdentity = conflict === 'instance'
          ? { ...identity, worker_instance_id: old.identity.worker_instance_id }
          : identity;
        const worker = new FakeWorker(identity.worker_slot,
          conflict === 'pid' ? old.pid : 101, spawnedEvents, true, spawnedIdentity);
        factory.workers.push(worker);
        return worker;
      };
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });

      // When
      const outcome = await coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);

      // Then
      expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true,
        code: 'repository_failure' });
      expect(old.sent).toEqual([]);
      expect(spawnedEvents).toEqual([]);
    },
  );

  test('rejects a replacement that reuses the old process object without terminating it', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'replacement-reference-conflict', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const old = new FakeWorker(0, 55, []);
    const factory = new FakeFactory([]);
    factory.spawn = (): FakeWorker => old;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true,
      code: 'repository_failure' });
    expect(old.sent).toEqual([]);
    expect(old.events).toEqual([]);
  });

  test('does not signal a current-startup process whose PID conflicts with an existing worker', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const existing = new FakeWorker(0, 70, []);
    const spawnedEvents: string[] = [];
    const factory = new FakeFactory([]);
    factory.spawn = (identity): FakeWorker => {
      const worker = new FakeWorker(identity.worker_slot, existing.pid, spawnedEvents, true, identity);
      factory.workers.push(worker);
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.startCurrent(snapshot, [serving(existing, 1, snapshot.content_hash)]);

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_outcome_unknown', serving: [
      expect.objectContaining({ process: existing }),
    ] });
    expect(existing.events).toEqual([]);
    expect(spawnedEvents).toEqual([]);
  });

  test('does not signal a later replacement whose PID conflicts with a prior replacement', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'prior-replacement-pid-conflict', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const firstEvents: string[] = [];
    const secondEvents: string[] = [];
    const factory = new FakeFactory([]);
    factory.spawn = (identity): FakeWorker => {
      const events = identity.worker_slot === 0 ? firstEvents : secondEvents;
      const worker = new FakeWorker(identity.worker_slot, 80, events, true, identity);
      factory.workers.push(worker);
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, []);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true,
      code: 'repository_failure', serving: [] });
    expect(firstEvents).toContain('terminate:80:graceful');
    expect(secondEvents).toEqual([]);
  });

  test('rejects an instance id reused by a later publication attempt', async () => {
    // Given
    const { repository } = openRepository();
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const duplicate = '70000000-0000-4000-8000-000000000002';
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      masterGeneration: MASTER_GENERATION, createWorkerInstanceId: () => duplicate,
    });
    const startup = coordinator.startCurrent(repository.getSnapshot());
    await flushMicrotasks();
    const current = factory.workers[0];
    if (current === undefined) throw new Error('current worker missing');
    current.emit({ status: 'config-ready', pid: current.pid, revision: 1,
      content_hash: repository.getSnapshot().content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const startupOutcome = await startup;
    if (startupOutcome.kind !== 'startup_ready') throw new Error('startup must be ready');
    commit(repository, 'later-duplicate-instance', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');

    // When
    const pending = coordinator.publish(active, startupOutcome.serving);
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(factory.workers).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true });
  });

  test('rejects malformed old process sets before spawning replacements', async () => {
    // Given / When / Then
    const { repository } = openRepository();
    commit(repository, 'invalid-old', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    for (const malformed of ['pid', 'generation', 'duplicate-reference'] as const) {
      const scheduler = new ManualScheduler();
      const factory = new FakeFactory([]);
      const identity = malformed === 'generation'
        ? { master_generation: 'f0000000-0000-4000-8000-000000000001',
          worker_instance_id: '30000000-0000-4000-8000-000000000001', worker_slot: 0 }
        : undefined;
      const old = new FakeWorker(0, malformed === 'pid' ? 0 : 10, [], true, identity);
      const oldWorkers = malformed === 'duplicate-reference'
        ? [serving(old, 1, active.snapshot.content_hash), serving(old, 1, active.snapshot.content_hash)]
        : [serving(old, 1, active.snapshot.content_hash)];
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
        ...PROCESS_OPTIONS,
      });

      const pending = coordinator.publish(active, oldWorkers);
      expect(pending).rejects.toMatchObject({ code: 'invalid_options' });

      expect(factory.workers).toEqual([]);
      expect(old.sent).toEqual([]);
    }
  });

  test('rejects distinct old workers with duplicate slot PID or instance', async () => {
    // Given / When / Then
    const { repository } = openRepository();
    commit(repository, 'duplicate-old', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    for (const duplicate of ['slot', 'pid', 'instance'] as const) {
      const sharedInstance = '30000000-0000-4000-8000-000000000099';
      const first = new FakeWorker(0, 10, [], true, {
        master_generation: MASTER_GENERATION,
        worker_instance_id: duplicate === 'instance' ? sharedInstance : '30000000-0000-4000-8000-000000000010',
        worker_slot: 0,
      });
      const secondSlot = duplicate === 'slot' ? 0 : 1;
      const second = new FakeWorker(secondSlot, duplicate === 'pid' ? 10 : 11, [], true, {
        master_generation: MASTER_GENERATION,
        worker_instance_id: duplicate === 'instance' ? sharedInstance : '30000000-0000-4000-8000-000000000011',
        worker_slot: secondSlot,
      });
      const factory = new FakeFactory([]);
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 2,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });

      const pending = coordinator.publish(active, [
        serving(first, 1, active.snapshot.content_hash),
        serving(second, 1, active.snapshot.content_hash),
      ]);

      expect(pending).rejects.toMatchObject({ code: 'invalid_options' });
      expect(factory.workers).toEqual([]);
    }
  });

  test('marks draining before draining old workers and finalizes only after exit proof', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'normal-publication', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const factory = new FakeFactory(events);
    const oldZero = new FakeWorker(0, 10, events);
    const oldOne = new FakeWorker(1, 11, events);
    const oldWorkers = [
      serving(oldZero, 1, repository.getSnapshot().content_hash),
      serving(oldOne, 1, repository.getSnapshot().content_hash),
    ];
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 },
      startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, oldWorkers);
    await flushMicrotasks();
    const publishing = repository.getActivePublication();
    expect(publishing?.operation.state).toBe('publishing');
    for (const worker of factory.workers) {
      const target = repository.getActivePublication()?.targets.find(({ worker_slot }) => worker_slot === worker.slot);
      if (target === undefined) throw new Error('target missing');
      publicationReady(worker, {
        mutation_id: active.operation.mutation_id,
        attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation,
      }, active.snapshot.revision, active.snapshot.content_hash);
    }
    await flushMicrotasks();
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    for (const old of [oldZero, oldOne]) {
      await waitForDrainTerminalSubscription(old);
      old.emit({ status: 'worker-drained', worker_slot: old.slot, pid: old.pid, revision: 1,
        content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        publication: null });
    }
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'converged', http_status: 200 });
    expect(repository.getOperation('normal-publication')).toMatchObject({ state: 'converged', result_status: 200 });
    expect(factory.workers.every(({ sent }) => sent[0] !== undefined
      && 'activated_plugin_names' in sent[0]
      && sent[0].activated_plugin_names.join(',') === active.snapshot.aggregate.plugin_activations
        .map(({ plugin_name }) => plugin_name).join(','))).toBeTrue();
    expect(events.indexOf('send:10:drain-worker')).toBeGreaterThan(events.indexOf('send:101:start-config-worker'));
    expect(events.some((event) => event.startsWith('terminate:10:') || event.startsWith('terminate:11:'))).toBeFalse();
  });

  test('switches admission between durable draining mark and the first old-worker drain command', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'atomic-admission-order', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const admission = new FakeAdmissionController(events);
    const faultRepository = new FaultRepository(repository, events);
    const factory = new FakeFactory(events);
    const old = new FakeWorker(0, 10, events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: faultRepository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const replacement = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (replacement === undefined || target === undefined) throw new Error('replacement missing');
    publicationReady(replacement, { mutation_id: 'atomic-admission-order', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    await flushMicrotasks();
    await waitForDrainTerminalSubscription(old);
    old.emit({ status: 'worker-drained', pid: old.pid, revision: 1,
      content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH, publication: null });
    await pending;

    // Then
    expect(events.filter((event) => event.startsWith('ready:') || event === 'prepare'
      || event === 'markDraining' || event === 'commit' || event === 'send:10:drain-worker'))
      .toEqual([`ready:${replacement.pid}`, 'prepare', 'markDraining', 'commit', 'send:10:drain-worker']);
  });

  test('keeps old admission when prepare or markDraining fails before commit', async () => {
    // Given / When / Then
    for (const failurePoint of ['prepare', 'markDraining'] as const) {
      const { repository } = openRepository();
      commit(repository, `precommit-${failurePoint}`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const events: string[] = [];
      const old = new FakeWorker(0, failurePoint === 'prepare' ? 20 : 21, events);
      const oldEvidence = serving(old, 1, active.snapshot.content_hash);
      const admission = new FakeAdmissionController(events);
      await (await admission.registry.prepare([oldEvidence])).commit();
      if (failurePoint === 'prepare') admission.prepareError = new Error('injected prepare failure');
      const faultRepository = new FaultRepository(repository, events);
      if (failurePoint === 'markDraining') faultRepository.markDrainingError = new Error('injected mark failure');
      const factory = new FakeFactory(events);
      const coordinator = new MasterConfigPublicationCoordinator({
        repository: faultRepository, workerFactory: factory, workerCount: 1, admission,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      const pending = coordinator.publish(active, [oldEvidence]);
      await flushMicrotasks();
      const replacement = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (replacement === undefined || target === undefined) throw new Error('replacement missing');

      publicationReady(replacement, { mutation_id: `precommit-${failurePoint}`, attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
      const outcome = await pending;

      expect(outcome).toMatchObject({ kind: 'degraded', error_code: 'control_readiness_failed', recovery_disposition: 'retryable' });
      expect(admission.registry.select()?.process).toBe(old);
      expect(replacement.events).toContain(`terminate:${replacement.pid}:graceful`);
      expect(old.sent).toEqual([]);
      expect(events).not.toContain('commit');
    }
  });

  test('cleans up after a synchronous control recovery failure during prepare', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'sync-prepare-recovery', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const old = new FakeWorker(0, 22, events);
    const oldEvidence = serving(old, 1, active.snapshot.content_hash);
    const admission = new FakeAdmissionController(events);
    await (await admission.registry.prepare([oldEvidence])).commit();
    admission.prepareError = Object.assign(new Error('control plane recovering'), { code: 'control_recovering' });
    const factory = new FakeFactory(events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [oldEvidence]);
    await flushMicrotasks();
    const replacement = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (replacement === undefined || target === undefined) throw new Error('replacement missing');
    publicationReady(replacement, { mutation_id: 'sync-prepare-recovery', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', error_code: 'control_readiness_failed' });
    expect(repository.getOperation('sync-prepare-recovery')).toMatchObject({
      state: 'degraded', error_code: 'control_readiness_failed', result_status: 202,
    });
    expect(admission.registry.select()?.process).toBe(old);
    expect(replacement.events).toContain(`terminate:${replacement.pid}:graceful`);
    expect(events.filter((event) => event === 'prepare' || event === 'markDraining' || event === 'commit'))
      .toEqual(['prepare']);
    expect(old.sent).toEqual([]);
  });

  test('fails closed when cleanup cannot confirm a synchronous prepare recovery failure', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'sync-prepare-cleanup-unknown', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const old = new FakeWorker(0, 23, events);
    const oldEvidence = serving(old, 1, active.snapshot.content_hash);
    const admission = new FakeAdmissionController(events);
    await (await admission.registry.prepare([oldEvidence])).commit();
    admission.prepareError = Object.assign(new Error('control plane recovering'), { code: 'control_recovering' });
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory(events);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [oldEvidence]);
    await flushMicrotasks();
    const replacement = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (replacement === undefined || target === undefined) throw new Error('replacement missing');
    replacement.terminateExits = false;
    publicationReady(replacement, { mutation_id: 'sync-prepare-cleanup-unknown', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    await flushMicrotasks();
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'worker_exit_unconfirmed' });
    expect(repository.getActivePublication()?.operation.state).toBe('publishing');
    expect(admission.registry.select()?.process).toBe(old);
    expect(outcome.kind === 'outcome_unknown' && outcome.serving.map(({ process }) => process.pid))
      .toEqual([old.pid, replacement.pid]);
  });

  test('keeps committed replacements alive and admitted when old-worker drain initialization throws', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'postcommit-drain-throw', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const admission = new FakeAdmissionController(events);
    const factory = new FakeFactory(events);
    const old = new FakeWorker(0, 30, events);
    admission.afterCommit = () => { old.identityReadError = new Error('injected drain identity failure'); };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const replacement = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (replacement === undefined || target === undefined) throw new Error('replacement missing');
    publicationReady(replacement, { mutation_id: 'postcommit-drain-throw', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', code: 'repository_failure' });
    expect(admission.registry.select()?.process).toBe(replacement);
    expect(replacement.events.some((event) => event.startsWith(`terminate:${replacement.pid}:`))).toBeFalse();
    expect(replacement.sent.some((message) => {
      if ('status' in message) return false;
      return message.command === 'drain-worker';
    })).toBeFalse();
    expect(outcome.serving.map(({ process }) => process.pid).sort()).toEqual([old.pid, replacement.pid].sort());
  });

  test('persists replacement failure, terminates new workers, and preserves old workers', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'replacement-failure', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const factory = new FakeFactory(events);
    const old = new FakeWorker(0, 10, events);
    const oldEvidence = serving(old, 1, active.snapshot.content_hash);
    const admission = new FakeAdmissionController(events);
    await (await admission.registry.prepare([oldEvidence])).commit();
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 },
      startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [oldEvidence]);
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    if (target === undefined) throw new Error('target missing');
    factory.workers[0]?.emit({
      status: 'config-apply-failed', worker_slot: 0, pid: 100,
      target_revision: 2, target_content_hash: active.snapshot.content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'apply failed',
      publication: { mutation_id: 'replacement-failure', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation },
    });
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', http_status: 202,
      error_code: 'replacement_convergence_failed' });
    expect(repository.getOperation('replacement-failure')).toMatchObject({ state: 'degraded' });
    expect(events).toContain('terminate:100:graceful');
    expect(events).not.toContain('send:10:drain-worker');
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([10]);
    expect(admission.registry.select()?.process).toBe(old);
  });

  test('treats malformed, mismatched, and early-exit replacement signals as terminal failures', async () => {
    // Given / When / Then
    for (const signal of ['malformed', 'mismatched', 'exit'] as const) {
      const { repository } = openRepository();
      commit(repository, `signal-${signal}`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const factory = new FakeFactory([]);
      const old = new FakeWorker(0, 10, []);
      const scheduler = new ManualScheduler();
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
      await flushMicrotasks();
      const worker = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (worker === undefined || target === undefined) throw new Error('signal target missing');
      switch (signal) {
        case 'malformed':
          worker.emit({ status: 'config-ready', worker_slot: 0 });
          break;
        case 'mismatched':
          publicationReady(worker, { mutation_id: active.operation.mutation_id,
            attempt_no: target.attempt_no, drain_recovery_generation: target.drain_recovery_generation },
          3, active.snapshot.content_hash);
          break;
        case 'exit':
          worker.exit();
          break;
        default:
          throw new Error(`unexpected signal: ${signal}`);
      }
      await fireSchedulerRounds(scheduler);
      const outcome = await pending;
      expect(outcome).toMatchObject({ kind: 'degraded', error_code: 'replacement_convergence_failed' });
      expect(old.sent).toEqual([]);
      expect(worker.messageListeners.size).toBe(0);
      expect(worker.exitListeners.size).toBe(0);
    }
  });

  test('finalizes replacement timeout as 202 and leaves the old worker untouched', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'replacement-timeout', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const old = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', http_status: 202,
      error_code: 'replacement_convergence_failed', failures: [expect.objectContaining({ code: 'timeout' })] });
    expect(old.sent).toEqual([]);
    expect(scheduler.size).toBe(0);
  });

  test('ignores duplicate ready after one terminal target decision', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'duplicate-ready', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });
    const pending = coordinator.publish(active, []);
    await flushMicrotasks();
    const worker = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (worker === undefined || target === undefined) throw new Error('duplicate target missing');
    const identity = { mutation_id: 'duplicate-ready', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation };

    // When
    publicationReady(worker, identity, 2, active.snapshot.content_hash);
    publicationReady(worker, identity, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'converged', http_status: 200 });
    expect(repository.getOperation('duplicate-ready')).toMatchObject({ state: 'converged' });
    expect(worker.messageListeners.size).toBe(0);
  });

  test('ignores stale process identities even when publication identity is exact', async () => {
    // Given / When / Then
    for (const mismatch of ['master', 'instance', 'slot', 'pid'] as const) {
      const { repository } = openRepository();
      commit(repository, `stale-process-${mismatch}`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const factory = new FakeFactory([]);
      const scheduler = new ManualScheduler();
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
        ...PROCESS_OPTIONS,
      });
      const pending = coordinator.publish(active, []);
      await flushMicrotasks();
      const worker = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (worker === undefined || target === undefined) throw new Error('target missing');
      const publication = { mutation_id: active.operation.mutation_id, attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation };
      const identity = mismatch === 'master'
        ? { ...worker.identity, master_generation: 'f0000000-0000-4000-8000-000000000001' }
        : mismatch === 'instance'
          ? { ...worker.identity, worker_instance_id: 'f0000000-0000-4000-8000-000000000002' }
          : mismatch === 'slot' ? { ...worker.identity, worker_slot: 1 } : worker.identity;
      worker.emit({ status: 'config-ready', ...identity,
        pid: mismatch === 'pid' ? worker.pid + 1 : worker.pid, revision: 2,
        content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        private_port: 41_000, plugin_runtime_generation: 0,
        required_plugins: [], serving_plugins: [], publication });
      await fireSchedulerRounds(scheduler);
      const outcome = await pending;
      expect(outcome).toMatchObject({ kind: 'degraded', failures: [
        expect.objectContaining({ code: 'mismatched_message' }),
      ] });
    }
  });

  test('requires exact drain hash and publication before accepting drained ACK', async () => {
    // Given / When / Then
    for (const mismatch of ['hash', 'publication'] as const) {
      let fakeNow = 0;
      const { repository } = openRepository();
      commit(repository, `drain-ack-${mismatch}`, [0], { ...AGGREGATE,
        logical_configuration: { ...AGGREGATE.logical_configuration,
          publication: { ...DEFAULT_PUBLICATION_POLICY, worker_exit_timeout_ms: 1_000 } } });
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const factory = new FakeFactory([]);
      const old = new FakeWorker(0, mismatch === 'hash' ? 40 : 41, []);
      const timers = new Set<{ delayMs: number; callback: () => void }>();
      const scheduler: PublicationScheduler = {
        schedule(delayMs, callback) {
          const entry = { delayMs, callback };
          timers.add(entry);
          return { cancel() { timers.delete(entry); } };
        },
      };
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler, monotonicNowMs: () => fakeNow,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      let settled = false;
      const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)])
        .finally(() => { settled = true; });
      await flushMicrotasks();
      const replacement = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (replacement === undefined || target === undefined) throw new Error('replacement missing');
      publicationReady(replacement, { mutation_id: active.operation.mutation_id,
        attempt_no: target.attempt_no, drain_recovery_generation: target.drain_recovery_generation },
      active.snapshot.revision, active.snapshot.content_hash);
      await flushMicrotasks();
      await waitForDrainTerminalSubscription(old);
      old.emit({ status: 'worker-drained', pid: old.pid, revision: 1,
        content_hash: mismatch === 'hash' ? `sha256:${'f'.repeat(64)}` : active.snapshot.content_hash,
        plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        publication: mismatch === 'publication'
          ? { mutation_id: 'wrong', attempt_no: 1, drain_recovery_generation: 0 } : null });
      old.drainStatus = async () => old.drainEvidence;
      old.exit();
      for (let round = 0; round < 50 && !settled; round++) {
        await flushMicrotasks();
        if (settled || timers.size === 0) continue;
        const entries = [...timers];
        fakeNow += Math.min(...entries.map(entry => entry.delayMs));
        for (const entry of entries) if (timers.delete(entry)) entry.callback();
      }
      expect(settled).toBe(true);
      const outcome = await pending;

      expect(await old.verifyExactExit()).toMatchObject({ exited: true, pid: old.pid });
      expect(old.events.some((event) => event.startsWith(`terminate:${old.pid}:`))).toBeFalse();
      expect(repository.getActivePublication()?.operation.state).toBe('draining');
      expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering',
        error: [expect.objectContaining({ acknowledgementFailure: expect.objectContaining({ code: 'mismatched_message' }), exitEvidence: null })] });
    }
  });

  test('finalizes worker D timeout only after signed HTTP stop, cleanup, and exact exit', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'drain-timeout', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory(events);
    const old = new FakeWorker(0, 10, events);
    old.terminateExits = false;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 },
      startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    if (target === undefined) throw new Error('target missing');
    publicationReady(factory.workers[0] ?? old, {
      mutation_id: active.operation.mutation_id, attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation,
    }, 2, active.snapshot.content_hash);
    await flushMicrotasks();
    await waitForDrainTerminalSubscription(old);
    old.emit({ status: 'worker-drain-failed', pid: old.pid, revision: 1,
      content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      publication: null, error_code: 'timeout', http_stopped: true });
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    old.exit();
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', http_status: 202,
      error_code: 'old_worker_drain_failed' });
    expect(repository.getOperation('drain-timeout')).toMatchObject({ state: 'degraded',
      error_code: 'old_worker_drain_failed' });
    expect(events.some((event) => event.startsWith('terminate:10:'))).toBeFalse();
  });

  test('converges with replayed or deferred exact exit after signed terminal cleanup', async () => {
    // Given / When / Then
    for (const timing of ['immediate-exit', 'deferred-exit'] as const) {
      const { repository } = openRepository();
      commit(repository, `continuous-exit-${timing}`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const events: string[] = [];
      const scheduler = new ManualScheduler();
      const factory = new FakeFactory(events);
      const old = new FakeWorker(0, timing === 'immediate-exit' ? 20 : 21, events, false);
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
        ...PROCESS_OPTIONS,
      });
      const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
      await flushMicrotasks();
      const replacement = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (replacement === undefined || target === undefined) throw new Error('replacement missing');
      publicationReady(replacement, { mutation_id: active.operation.mutation_id,
        attempt_no: target.attempt_no, drain_recovery_generation: target.drain_recovery_generation },
      active.snapshot.revision, active.snapshot.content_hash);
      await flushMicrotasks();
      await waitForDrainTerminalSubscription(old);
      old.emit({ status: 'worker-drained', pid: old.pid, revision: 1,
        content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        publication: null });
      if (timing === 'immediate-exit') old.exit();
      else {
        await flushMicrotasks();
        old.exit();
      }
      const outcome = await pending;

      expect(outcome.kind).toBe('converged');
      expect(events).not.toContain(`terminate:${old.pid}:force`);
      expect(events).not.toContain(`terminate:${old.pid}:graceful`);
    }
  });

  test('converges on signed exact exit without invoking a failing signal request', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'signal-error-with-exit', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const old = new FakeWorker(0, 30, []);
    old.terminationErrorAfterExit = new Error('signal raced with exit');
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      ...PROCESS_OPTIONS,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const replacement = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (replacement === undefined || target === undefined) throw new Error('replacement missing');
    publicationReady(replacement, { mutation_id: active.operation.mutation_id,
      attempt_no: target.attempt_no, drain_recovery_generation: target.drain_recovery_generation },
    active.snapshot.revision, active.snapshot.content_hash);
    await flushMicrotasks();
    await waitForDrainTerminalSubscription(old);
    old.emit({ status: 'worker-drained', pid: old.pid, revision: 1,
      content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      publication: null });
    const outcome = await pending;

    // Then
    expect(outcome.kind).toBe('converged');
    expect(old.events.some((event) => event.startsWith(`terminate:${old.pid}:`))).toBeFalse();
    expect(await old.verifyExactExit()).toMatchObject({ exited: true, pid: old.pid,
      terminalDrain: { status: 'worker-drained', cleanup_state: 'success' } });
  });

  test.each(['start', 'exit'] as const)('retains nonterminal ownership without confirmed %s proof', async (missingProof) => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'exit-unconfirmed', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory(events);
    const old = new FakeWorker(0, 10, events, false);
    old.emitDrainStarted = missingProof !== 'start';
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 },
      startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    if (target === undefined) throw new Error('target missing');
    publicationReady(factory.workers[0] ?? old, {
      mutation_id: active.operation.mutation_id, attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation,
    }, 2, active.snapshot.content_hash);
    await flushMicrotasks();
    if (missingProof === 'exit') {
      await waitForDrainTerminalSubscription(old);
      old.emit({ status: 'worker-drained', pid: old.pid, revision: 1,
        content_hash: active.snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        publication: null });
    }
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([100]);
    if (outcome.kind !== 'outcome_unknown') throw new Error('expected outcome_unknown');
    expect(outcome.pending.map(({ process }) => process.pid)).toEqual([10]);
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    expect(events).toContain('send:10:drain-worker');
    expect(events.some((event) => event.startsWith('terminate:10:'))).toBeFalse();
    expect(await old.verifyExactExit()).toBeNull();
  });

  test('reopens publishing and fences every target with master recovery attempts', async () => {
    // Given
    const opened = openFileRepository();
    commit(opened.repository, 'publishing-recovery', [0, 1]);
    opened.repository.beginPublication('publishing-recovery', CREATED_AT + 1);
    opened.repository.beginWorkerAttempt('publishing-recovery', 0, 0, 'initial', CREATED_AT + 2);
    opened.repository.recordWorkerResult('publishing-recovery', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    const repository = reopen(opened.repository, opened.dbPath);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    // Pre-ready attempt allocations must be proven exited before a new attempt begins.
    factory.confirmActivePublicationExited = async () => {
      for (const target of active.targets) {
        if (target.attempt_no > 0) {
          repository.recordPublicationCandidateExit('publishing-recovery', active.operation.committed_revision,
            target.worker_slot, target.attempt_no, { kind: 'not_started' }, CREATED_AT + 99);
        }
      }
      return true;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    const fenced = repository.getActivePublication();
    if (fenced === null) throw new Error('fenced publication missing');
    for (const worker of factory.workers) {
      const target = fenced.targets.find(({ worker_slot }) => worker_slot === worker.slot);
      if (target === undefined) throw new Error('target missing');
      publicationReady(worker, { mutation_id: 'publishing-recovery', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    }
    const outcome = await pending;

    // Then
    expect(fenced.targets.map(({ attempt_no, last_begin_reason }) => ({ attempt_no, last_begin_reason }))).toEqual([
      { attempt_no: 2, last_begin_reason: 'master_recovery' },
      { attempt_no: 1, last_begin_reason: 'master_recovery' },
    ]);
    // No rebuilt old-generation ownership: an empty drain set is not exit proof, so the
    // recovery stops nonfatally while the durable operation stays untouched.
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getActivePublication()).not.toBeNull();
  });

  test('settles a requested cancellation during recovery without beginning a new attempt', async () => {
    const { repository } = openRepository();
    commit(repository, 'cancel-recovery', [0]);
    repository.requestPublicationCancellation('cancel-recovery', 2, CREATED_AT + 2);
    const factory = new FakeFactory([]);
    factory.confirmActivePublicationExited = async () => true;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    const outcome = await coordinator.recoverAndPublish();

    expect(outcome).toMatchObject({ kind: 'superseded' });
    expect(repository.getOperation('cancel-recovery')?.state).toBe('superseded');
    expect(factory.workers).toEqual([]);
  });

  test('reopens committed publication and begins master recovery attempts', async () => {
    // Given
    const opened = openFileRepository();
    commit(opened.repository, 'committed-recovery', [0]);
    const repository = reopen(opened.repository, opened.dbPath);
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    const worker = factory.workers[0];
    const active = repository.getActivePublication();
    const target = active?.targets[0];
    if (worker === undefined || active === null || target === undefined) throw new Error('committed target missing');
    publicationReady(worker, { mutation_id: 'committed-recovery', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(target).toMatchObject({ attempt_no: 1, last_begin_reason: 'master_recovery' });
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getActivePublication()).not.toBeNull();
  });

  test('adopts verified active targets, retries retirement without spawning and preserves the terminal audit', async () => {
    const { repository } = openRepository();
    commit(repository, 'adopt-current-target', [0]);
    repository.beginPublication('adopt-current-target', CREATED_AT + 1);
    repository.beginWorkerAttempt('adopt-current-target', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('adopt-current-target', 0, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 3);
    repository.markDraining('adopt-current-target', CREATED_AT + 4);
    const snapshot = repository.getSnapshot();
    const events: string[] = [];
    const worker = new FakeWorker(0, 42, events);
    recordLaunchIntent(worker, 'adopt-current-target', 1, true);
    const activeServing = { ...serving(worker, 2, snapshot.content_hash),
      boot_nonce: '40000000-0000-4000-8000-000000000042',
      publication: { mutation_id: 'adopt-current-target', attempt_no: 1, drain_recovery_generation: 0 } };
    const factory = new FakeFactory(events);
    const faults = new FaultRepository(repository, events);
    let proven = false; let releases = 0;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: faults, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      recoverActiveServingWorkers: async () => ({ workers: [activeServing], admission: {
        async commit() { throw new Error('active adoption must not commit another set'); },
        async abort() { throw new Error('active adoption must preserve serving'); },
        async handoffStatus() { return null; },
        async releaseRetiredAfterExitProof() { releases += 1; },
      } }),
      confirmPreviousWorkersExited: async () => proven,
    });
    for (let retry = 0; retry < 3; retry += 1) {
      const outcome = await coordinator.recoverAndPublish();
      expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering' });
      expect(outcome?.serving).toEqual([activeServing]);
      expect(repository.getActivePublication()?.targets[0]).toMatchObject({ attempt_no: 1, drain_recovery_generation: 0 });
    }
    expect(factory.workers).toEqual([]); expect(faults.beginDrainingRecoveryCalls).toBe(0); expect(releases).toBe(0);
    proven = true;
    expect(await coordinator.recoverAndPublish()).toMatchObject({ kind: 'degraded', error_code: 'old_worker_drain_failed' });
    expect(releases).toBe(1);
    const terminal = repository.getOperation('adopt-current-target');
    expect(await coordinator.recoverAndPublish()).toBeNull();
    expect(repository.getOperation('adopt-current-target')).toEqual(terminal);
  });

  test('returns null from recovery entrypoint when no active operation exists', async () => {
    // Given
    const { repository } = openRepository();
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.recoverAndPublish();

    // Then
    expect(outcome).toBeNull();
  });

  for (const phase of ['committed', 'draining'] as const) {
    test(`completes ${phase} startup recovery after the host proves all previous worker instances exited`, async () => {
      const { repository } = openRepository();
      const mutationId = `proven-exit-${phase}`;
      commit(repository, mutationId, [0]);
      if (phase === 'draining') {
        repository.beginPublication(mutationId, CREATED_AT + 1);
        repository.beginWorkerAttempt(mutationId, 0, 0, 'initial', CREATED_AT + 2);
        repository.recordWorkerResult(mutationId, 0, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, CREATED_AT + 3);
        repository.markDraining(mutationId, CREATED_AT + 4);
        settleLaunch(mutationId, 0, 1);
      }
      const factory = new FakeFactory([]);
      factory.priorAttemptExited = phase === 'draining';
      const admission = new FakeAdmissionController();
      let proofs = 0;
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, admission,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
        confirmPreviousWorkersExited: async (workers) => {
          expect(admission.registry.select()?.process).toBe(workers[0]?.process);
          expect(repository.getActivePublication()?.operation.state).toBe('draining');
          proofs += 1;
          return true;
        },
      });
      const pending = coordinator.recoverAndPublish();
      await flushMicrotasks();
      await flushMicrotasks();
      const active = repository.getActivePublication();
      const target = active?.targets[0];
      const worker = factory.workers[0];
      if (active === null || target === undefined || worker === undefined) throw new Error('recovery fixture missing');
      publicationReady(worker, { mutation_id: mutationId, attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
      const outcome = await pending;
      expect(proofs).toBe(1);
      expect(outcome).toMatchObject(phase === 'committed'
        ? { kind: 'converged', operation: { state: 'converged' } }
        : { kind: 'degraded', error_code: 'old_worker_drain_failed', operation: { state: 'degraded' } });
      expect(repository.getActivePublication()).toBeNull();
      expect(admission.registry.select()?.process).toBe(worker);
    });
  }

  test('fences draining recovery once, admits fresh workers, and refuses to finalize without old-generation exit proof', async () => {
    // Given
    const opened = openFileRepository();
    commit(opened.repository, 'draining-recovery', [0]);
    opened.repository.beginPublication('draining-recovery', CREATED_AT + 1);
    opened.repository.beginWorkerAttempt('draining-recovery', 0, 0, 'initial', CREATED_AT + 2);
    opened.repository.recordWorkerResult('draining-recovery', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    opened.repository.markDraining('draining-recovery', CREATED_AT + 4);
    settleLaunch('draining-recovery', 0, 1);
    const repository = reopen(opened.repository, opened.dbPath);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const events: string[] = [];
    const factory = new FakeFactory(events);
    const admission = new FakeAdmissionController(events);
    const faultRepository = new FaultRepository(repository, events);
    factory.priorAttemptExited = true;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: faultRepository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      ...PROCESS_OPTIONS,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    await flushMicrotasks();
    const recovered = repository.getActivePublication();
    const worker = factory.workers[0];
    const target = recovered?.targets[0];
    if (worker === undefined || recovered === null || target === undefined) throw new Error('recovery target missing');
    publicationReady(worker, { mutation_id: 'draining-recovery', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, recovered.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(faultRepository.beginDrainingRecoveryCalls).toBe(1);
    expect(target).toMatchObject({ attempt_no: 2, last_begin_reason: 'master_recovery',
      drain_recovery_generation: 1 });
    expect(events).toContain('prepare');
    expect(events).toContain('commit');
    // The recovering master rebuilt no exact old-generation ownership, so the empty drain
    // set is not exit proof: stopped outcome, admission kept, operation and
    // retired set untouched — nothing is finalized or released.
    expect(events.some((event) => event.includes('drain-worker'))).toBeFalse();
    expect(admission.registry.select()?.process).toBe(worker);
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getOperation('draining-recovery')).toMatchObject({ state: 'draining' });
    expect(repository.getActivePublication()).not.toBeNull();
  });

  test('keeps draining recovery active and nonfatal when cleaned replacements fail', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'draining-replacement-failure', [0]);
    repository.beginPublication('draining-replacement-failure', CREATED_AT + 1);
    repository.beginWorkerAttempt('draining-replacement-failure', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('draining-replacement-failure', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    repository.markDraining('draining-replacement-failure', CREATED_AT + 4);
    settleLaunch('draining-replacement-failure', 0, 1);
    const factory = new FakeFactory([]);
    factory.priorAttemptExited = true;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    const worker = factory.workers[0];
    if (target === undefined || worker === undefined) throw new Error('recovery failure target missing');
    worker.emit({ status: 'config-apply-failed', worker_slot: 0, pid: worker.pid,
      target_revision: 2, target_content_hash: repository.getSnapshot().content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'recovery failed',
      publication: { mutation_id: 'draining-replacement-failure', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation } });
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'recovery_replacements_failed', serving: [], pending: [] });
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    expect(worker.events).toContain(`terminate:${worker.pid}:graceful`);
  });

  test('terminalizes cleaned committed recovery replacement failure as conservative 202', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'committed-replacement-failure', [0]);
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    const worker = factory.workers[0];
    if (target === undefined || worker === undefined) throw new Error('committed recovery target missing');
    worker.emit({ status: 'config-apply-failed', worker_slot: 0, pid: worker.pid,
      target_revision: 2, target_content_hash: repository.getSnapshot().content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'recovery failed',
      publication: { mutation_id: 'committed-replacement-failure', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation } });
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', http_status: 202,
      error_code: 'replacement_convergence_failed', serving: [] });
    expect(repository.getOperation('committed-replacement-failure')?.state).toBe('degraded');
  });

  test('retains admitted recovery workers when old-generation exit proof is unavailable', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'recovery-finalize-failure', [0]);
    const admission = new FakeAdmissionController();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, admission,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    const active = repository.getActivePublication();
    const target = active?.targets[0];
    const worker = factory.workers[0];
    if (active === null || target === undefined || worker === undefined) throw new Error('finalize target missing');
    publicationReady(worker, { mutation_id: 'recovery-finalize-failure', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering' });
    expect(admission.registry.select()?.process).toBe(worker);
    expect(worker.events.some((event) => event.startsWith(`terminate:${worker.pid}:`))).toBeFalse();
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
  });

  test('starts another attempt after a second crash only when prior targets are proven exited', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'second-recovery-crash', [0]);
    repository.beginPublication('second-recovery-crash', CREATED_AT + 1);
    repository.beginWorkerAttempt('second-recovery-crash', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('second-recovery-crash', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    repository.markDraining('second-recovery-crash', CREATED_AT + 4);
    settleLaunch('second-recovery-crash', 0, 1);
    repository.beginDrainingRecovery('second-recovery-crash', 0, CREATED_AT + 5);
    settleLaunch('second-recovery-crash', 0, 2);
    const factory = new FakeFactory([]);
    factory.priorAttemptExited = true;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.recoverAndPublish();
    await flushMicrotasks();
    await flushMicrotasks();
    const active = repository.getActivePublication();
    const target = active?.targets[0];
    const worker = factory.workers[0];
    if (active === null || target === undefined || worker === undefined) throw new Error('second recovery target missing');
    publicationReady(worker, { mutation_id: 'second-recovery-crash', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    const outcome = await pending;

    // Then
    expect(target).toMatchObject({ attempt_no: 3, drain_recovery_generation: 2,
      last_begin_previous_attempt_no: 2, last_begin_reason: 'master_recovery' });
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getActivePublication()).not.toBeNull();
  });

  test('rejects same and different mutation while a publication is in flight', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'serialized', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const first = coordinator.publish(active, []);
    expect(coordinator.publish(active, [])).rejects.toBeInstanceOf(MasterConfigPublicationError);
    expect(coordinator.publish({ ...active,
      operation: { ...active.operation, mutation_id: 'different' } }, [])).rejects
      .toBeInstanceOf(MasterConfigPublicationError);

    // Then
    await flushMicrotasks();
    const target = repository.getActivePublication()?.targets[0];
    const worker = factory.workers[0];
    if (target === undefined || worker === undefined) throw new Error('serialized target missing');
    worker.emit({
      status: 'config-apply-failed', worker_slot: 0, pid: worker.pid,
      target_revision: 2, target_content_hash: active.snapshot.content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'finish test',
      publication: { mutation_id: 'serialized', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation },
    });
    await first;
  });

  test('rejects a durable target set that differs from canonical coordinator slots', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'target-mismatch', [1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When / Then
    expect(coordinator.publish(active, [])).rejects.toMatchObject({ code: 'target_set_mismatch' });
    expect(repository.getActivePublication()?.operation.state).toBe('committed');
  });

  test('returns outcome unknown without claiming a terminal result when repository write fails', async () => {
    // Given
    const opened = openRepository();
    commit(opened.repository, 'repository-unknown', [0]);
    const active = opened.repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    opened.repository.close();
    repositories.splice(repositories.indexOf(opened.repository), 1);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: opened.repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, []);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: true, code: 'repository_failure' });
  });

  test('does not finalize replacement failure while a ready replacement has unconfirmed exit', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'owned-ready-refuses-exit', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const old = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const durable = repository.getActivePublication();
    const readyWorker = factory.workers[0];
    const failedWorker = factory.workers[1];
    const readyTarget = durable?.targets[0];
    const failedTarget = durable?.targets[1];
    if (readyWorker === undefined || failedWorker === undefined || readyTarget === undefined || failedTarget === undefined) {
      throw new Error('replacement targets missing');
    }
    readyWorker.terminateExits = false;
    publicationReady(readyWorker, { mutation_id: 'owned-ready-refuses-exit', attempt_no: readyTarget.attempt_no,
      drain_recovery_generation: readyTarget.drain_recovery_generation }, 2, active.snapshot.content_hash);
    failedWorker.emit({ status: 'config-apply-failed', worker_slot: 1, pid: failedWorker.pid,
      target_revision: 2, target_content_hash: active.snapshot.content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'apply failed',
      publication: { mutation_id: 'owned-ready-refuses-exit', attempt_no: failedTarget.attempt_no,
        drain_recovery_generation: failedTarget.drain_recovery_generation } });
    await flushMicrotasks();
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'worker_exit_unconfirmed' });
    expect(repository.getActivePublication()?.operation.state).toBe('publishing');
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([10, readyWorker.pid]);
    expect(readyWorker.exitListeners.size).toBe(0);
    expect(scheduler.size).toBe(0);
  });

  test('retains ownership evidence when termination throws or reports the wrong pid', async () => {
    // Given / When / Then
    for (const mode of ['throws', 'wrong-pid'] as const) {
      const { repository } = openRepository();
      commit(repository, `cleanup-${mode}`, [0]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const scheduler = new ManualScheduler();
      const factory = new FakeFactory([]);
      const old = new FakeWorker(0, 10, []);
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
      await flushMicrotasks();
      const worker = factory.workers[0];
      const target = repository.getActivePublication()?.targets[0];
      if (worker === undefined || target === undefined) throw new Error('cleanup target missing');
      worker.terminateExits = false;
      if (mode === 'throws') worker.terminationError = new Error('termination refused');
      worker.emit({ status: 'config-apply-failed', worker_slot: 0, pid: worker.pid,
        target_revision: 2, target_content_hash: active.snapshot.content_hash,
        target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
        serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'apply failed',
        publication: { mutation_id: `cleanup-${mode}`, attempt_no: target.attempt_no,
          drain_recovery_generation: target.drain_recovery_generation } });
      await flushMicrotasks();
      if (mode === 'wrong-pid') worker.emitExitPid(worker.pid + 1);
      await fireSchedulerRounds(scheduler);
      const outcome = await pending;
      expect(outcome).toMatchObject({ kind: 'outcome_unknown', code: 'worker_exit_unconfirmed' });
      expect(repository.getActivePublication()?.operation.state).toBe('publishing');
      if (outcome.kind !== 'outcome_unknown') throw new Error('expected outcome_unknown');
      expect(outcome.serving.map(({ process }) => process.pid)).toEqual([10]);
      expect(outcome.pending.map(({ process }) => process.pid)).toEqual([worker.pid]);
      expect(worker.exitListeners.size).toBe(0);
      expect(scheduler.size).toBe(0);
    }
  });

  test('does not terminalize when terminate throws even if exact exit is later observed', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'terminate-error-exits', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const old = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const worker = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (worker === undefined || target === undefined) throw new Error('termination target missing');
    worker.terminationError = new Error('termination command failed');
    worker.emit({ status: 'config-apply-failed', worker_slot: 0, pid: worker.pid,
      target_revision: 2, target_content_hash: active.snapshot.content_hash,
      target_plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      serving_revision: null, serving_content_hash: null, failed_plugins: [], error: 'apply failed',
      publication: { mutation_id: 'terminate-error-exits', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation } });
    await flushMicrotasks();
    worker.exit();
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'degraded', error_code: 'replacement_convergence_failed' });
    expect(repository.getOperation('terminate-error-exits')?.state).toBe('degraded');
  });

  test('cleans the first owned replacement when second spawn or attempt transition throws', async () => {
    // Given / When / Then
    for (const failure of ['spawn', 'attempt'] as const) {
      const { repository } = openRepository();
      commit(repository, `partial-${failure}`, [0, 1]);
      const active = repository.getActivePublication();
      if (active === null) throw new Error('active publication missing');
      const faultRepository = new FaultRepository(repository);
      const factory = new FakeFactory([]);
      if (failure === 'spawn') factory.failAtSpawn = 2;
      if (failure === 'attempt') faultRepository.beginAttemptFailureAt = 2;
      const coordinator = new MasterConfigPublicationCoordinator({
        repository: faultRepository, workerFactory: factory, workerCount: 2,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      const outcome = await coordinator.publish(active, []);
      expect(outcome).toMatchObject(failure === 'spawn'
         ? { kind: 'degraded', error_code: 'control_readiness_failed', recovery_disposition: 'retryable' }
         : { kind: 'outcome_unknown', code: 'repository_failure' });
      expect(factory.workers).toHaveLength(1);
      expect(factory.workers[0]?.exitListeners.size).toBe(0);
      expect(factory.workers[0]?.sent).toEqual([]);
      expect(factory.workers[0]?.events).toContain('terminate:100:graceful');
      expect(repository.getActivePublication()?.operation.state).toBe(failure === 'spawn' ? undefined : 'publishing');
    }
  });

  test('returns startup outcome unknown for send, partial spawn, and unconfirmed cleanup failures', async () => {
    // Given / When / Then
    for (const failure of ['send', 'spawn', 'unconfirmed'] as const) {
      const { repository } = readonlyStartupRepository();
      const scheduler = new ManualScheduler();
      const factory = new FakeFactory([]);
      if (failure === 'spawn') factory.failAtSpawn = 2;
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: failure === 'spawn' ? 2 : 1, scheduler,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      if (failure === 'spawn') {
        const originalSpawn = factory.spawn.bind(factory);
        factory.spawn = (identity): FakeWorker => {
          const worker = originalSpawn(identity);
          worker.terminateExits = false;
          return worker;
        };
      }
      if (failure !== 'spawn') {
        const originalSpawn = factory.spawn.bind(factory);
        factory.spawn = (identity): FakeWorker => {
          const worker = originalSpawn(identity);
          if (failure === 'send') worker.sendError = new Error('send refused');
          worker.terminateExits = false;
          return worker;
        };
      }
      const pending = coordinator.startCurrent(repository.getSnapshot());
      await flushMicrotasks();
      await fireSchedulerRounds(scheduler);
      const outcome = await pending;
      expect(outcome).toMatchObject(failure === 'spawn'
        ? { kind: 'startup_outcome_unknown', code: 'worker_exit_unconfirmed' }
        : { kind: 'startup_outcome_unknown' });
      if (outcome.kind !== 'startup_outcome_unknown') throw new Error('expected startup_outcome_unknown');
      expect(outcome.serving).toEqual([]);
      expect(outcome.pending.map(({ process }) => process.pid)).toEqual([100]);
      expect(factory.workers[0]?.messageListeners.size).toBe(0);
      expect(factory.workers[0]?.exitListeners.size).toBe(0);
      expect(scheduler.size).toBe(0);
    }
  });

  test('rejects every overlapping coordinator call under one cross-api lease', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'lease-gate', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const startup = coordinator.startCurrent(repository.getSnapshot());
    const startupOverlap = coordinator.startCurrent(repository.getSnapshot());
    const publishOverlap = coordinator.publish(active, []);

    // Then
    expect(startupOverlap).rejects.toMatchObject({ code: 'concurrent_publication' });
    expect(publishOverlap).rejects.toMatchObject({ code: 'concurrent_publication' });
    await fireSchedulerRounds(scheduler);
    await startup;
    const publish = coordinator.publish(active, []);
    const sameMutation = coordinator.publish(active, [serving(new FakeWorker(0, 99, []), 1, active.snapshot.content_hash)]);
    const startupDuringPublish = coordinator.startCurrent(repository.getSnapshot());
    const recoveryOverlap = coordinator.recoverAndPublish();
    await expect(sameMutation).rejects.toMatchObject({ code: 'concurrent_publication' });
    await expect(startupDuringPublish).rejects.toMatchObject({ code: 'concurrent_publication' });
    expect(recoveryOverlap).rejects.toMatchObject({ code: 'concurrent_publication' });
    await flushMicrotasks();
    await fireSchedulerRounds(scheduler);
    await publish;
  });

  test('settles every startup waiter immediately when one of multiple sends throws', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      if (identity.worker_slot === 0) worker.sendError = new Error('first send failed');
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.startCurrent(repository.getSnapshot());

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_failed' });
    expect(factory.workers.every(({ messageListeners, exitListeners }) =>
      messageListeners.size === 0 && exitListeners.size === 0)).toBeTrue();
    expect(scheduler.size).toBe(0);
  });

  test('handles synchronous timeout scheduling without TDZ or leaked timeout state', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new SynchronousScheduler();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.startCurrent(repository.getSnapshot());

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_failed' });
    expect(factory.workers[0]?.exitListeners.size).toBe(0);
    expect(scheduler.active).toBe(0);
  });

  test('settles from waiter timeout when worker control send never settles', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      worker.sendNeverSettles = true;
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(repository.getSnapshot());
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'startup_failed', failures: [
      expect.objectContaining({ code: 'timeout' }),
    ] });
  });

  test('does not attempt replacement convergence during unproven draining recovery', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'draining-retryable', [0]);
    repository.beginPublication('draining-retryable', CREATED_AT + 1);
    repository.beginWorkerAttempt('draining-retryable', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('draining-retryable', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    repository.markDraining('draining-retryable', CREATED_AT + 4);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('draining publication missing');
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, []);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    expect(outcome.serving).toEqual([]);
    expect(factory.workers).toEqual([]);
  });

  test('cleans every owned replacement after a repository result write fails', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'record-write-failure', [0, 1]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const faultRepository = new FaultRepository(repository);
    faultRepository.recordFailureAt = 1;
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: faultRepository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, []);
    await flushMicrotasks();
    const durable = repository.getActivePublication();
    if (durable === null) throw new Error('durable publication missing');
    for (const worker of factory.workers) {
      const target = durable.targets.find(({ worker_slot }) => worker_slot === worker.slot);
      if (target === undefined) throw new Error('record target missing');
      publicationReady(worker, { mutation_id: 'record-write-failure', attempt_no: target.attempt_no,
        drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    }
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', code: 'repository_failure' });
    expect(factory.workers.every(({ events }) => events.some((event) => event.startsWith('terminate:')))).toBeTrue();
    expect(factory.workers.every(({ exitListeners }) => exitListeners.size === 0)).toBeTrue();
    expect(repository.getActivePublication()?.operation.state).toBe('publishing');
  });

  test('does not touch recovery repository writes without old-generation exit proof', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'draining-repository-failure', [0]);
    repository.beginPublication('draining-repository-failure', CREATED_AT + 1);
    repository.beginWorkerAttempt('draining-repository-failure', 0, 0, 'initial', CREATED_AT + 2);
    repository.recordWorkerResult('draining-repository-failure', 0, {
      kind: 'converged', attempt_no: 1, applied_revision: 2,
    }, CREATED_AT + 3);
    repository.markDraining('draining-repository-failure', CREATED_AT + 4);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('draining publication missing');
    const faultRepository = new FaultRepository(repository);
    faultRepository.recordFailureAt = 1;
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository: faultRepository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, []);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    expect(factory.workers).toEqual([]);
  });

  test('does not partially spawn during unproven draining recovery', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'draining-partial-spawn', [0, 1]);
    repository.beginPublication('draining-partial-spawn', CREATED_AT + 1);
    for (const slot of [0, 1]) {
      const attemptTime = CREATED_AT + 2 + (slot * 2);
      repository.beginWorkerAttempt('draining-partial-spawn', slot, 0, 'initial', attemptTime);
      repository.recordWorkerResult('draining-partial-spawn', slot, {
        kind: 'converged', attempt_no: 1, applied_revision: 2,
      }, attemptTime + 1);
    }
    repository.markDraining('draining-partial-spawn', CREATED_AT + 6);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('draining publication missing');
    const factory = new FakeFactory([]);
    factory.failAtSpawn = 2;
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 2,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.publish(active, []);

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false,
      code: 'control_recovering' });
    expect(factory.workers).toEqual([]);
    expect(repository.getActivePublication()?.operation).toMatchObject({ state: 'draining',
      drain_recovery_generation: 0 });
  });

  test('cleans installed startup message listener when exit subscription initialization throws', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      if (worker.pid === 100) worker.exitSubscribeFailures = 1;
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.startCurrent(repository.getSnapshot());
    const second = coordinator.startCurrent(repository.getSnapshot());
    await flushMicrotasks();
    const secondWorker = factory.workers[1];
    if (secondWorker === undefined) throw new Error('lease was not reacquired');
    secondWorker.emit({ status: 'config-ready', worker_slot: 0, pid: secondWorker.pid, revision: 1,
      content_hash: repository.getSnapshot().content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const secondOutcome = await second;

    // Then
    expect(outcome.kind).not.toBe('startup_ready');
    expect(secondOutcome.kind).toBe('startup_ready');
    expect(factory.workers[0]?.messageListeners.size).toBe(0);
    expect(factory.workers[0]?.exitListeners.size).toBe(0);
  });

  test('removes both startup subscriptions when scheduler initialization throws', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new ManualScheduler();
    scheduler.scheduleFailures = 1;
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const outcome = await coordinator.startCurrent(repository.getSnapshot());

    // Then
    expect(outcome.kind).not.toBe('startup_ready');
    expect(factory.workers[0]?.messageListeners.size).toBe(0);
    expect(factory.workers[0]?.exitListeners.size).toBe(0);
    expect(scheduler.size).toBe(0);
  });

  test('retains replacement ownership when waiter initialization and exit cleanup cannot prove exit', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'waiter-init-unknown', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const scheduler = new ManualScheduler();
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      worker.exitSubscribeFailures = 2;
      worker.terminateExits = false;
      return worker;
    };
    const old = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'worker_exit_unconfirmed' });
    expect(repository.getActivePublication()?.operation.state).toBe('publishing');
    if (outcome.kind !== 'outcome_unknown') throw new Error('expected outcome_unknown');
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([10]);
    expect(outcome.pending.map(({ process }) => process.pid)).toEqual([100]);
    expect(factory.workers[0]?.messageListeners.size).toBe(0);
    expect(factory.workers[0]?.exitListeners.size).toBe(0);
  });

  test('preserves an existing current worker private port without restarting it', async () => {
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const existing = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });
    const evidence = { process: existing, revision: snapshot.revision,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41001, publication: null } satisfies ServingConfigWorker;

    const outcome = await coordinator.startCurrent(snapshot, [evidence]);
    existing.emit({ status: 'config-ready', pid: existing.pid, revision: snapshot.revision,
      content_hash: snapshot.content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41002, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });

    expect(outcome).toMatchObject({ kind: 'startup_ready', serving: [evidence] });
    expect(existing.sent).toEqual([]);
  });

  test('rejects existing current evidence from a different plugin catalog', async () => {
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const existing = new FakeWorker(0, 10, []);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });
    const evidence = { ...serving(existing, snapshot.revision, snapshot.content_hash),
      plugin_catalog_hash: OTHER_PLUGIN_CATALOG_HASH };

    expect(coordinator.startCurrent(snapshot, [evidence])).rejects.toMatchObject({ code: 'invalid_options' });
  });

  test('rejects invalid current serving evidence before spawning', async () => {
    const { repository } = readonlyStartupRepository();
    const snapshot = repository.getSnapshot();
    const factory = new FakeFactory([]);
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });
    const existing = new FakeWorker(0, 10, []);
    const zeroPort = { ...serving(existing, snapshot.revision, snapshot.content_hash),
      private_port: 0 } satisfies ServingConfigWorker;
    const throwingRevision = {
      ...serving(existing, snapshot.revision, snapshot.content_hash),
      get revision(): number { throw new Error('injected evidence getter failure'); },
    } satisfies ServingConfigWorker;

    expect(coordinator.startCurrent(snapshot, [zeroPort])).rejects.toMatchObject({ code: 'invalid_options' });
    expect(coordinator.startCurrent(snapshot, [throwingRevision])).rejects.toMatchObject({ code: 'invalid_options' });
    expect(factory.workers).toEqual([]);
  });

  test('rejects invalid old serving evidence before repository mutation or spawn', async () => {
    const cases = [
      ['zero private port', (evidence: ServingConfigWorker): ServingConfigWorker => ({
        ...evidence, private_port: 0,
      })],
      ['wrong catalog hash', (evidence: ServingConfigWorker): ServingConfigWorker => ({
        ...evidence, plugin_catalog_hash: OTHER_PLUGIN_CATALOG_HASH,
      })],
      ['malformed publication', (evidence: ServingConfigWorker): ServingConfigWorker => ({
        ...evidence, publication: { mutation_id: 'invalid publication', attempt_no: 0, drain_recovery_generation: -1 },
      })],
    ] as const;
    const { repository } = openRepository();
    commit(repository, 'invalid-old-serving', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    for (const [, invalidate] of cases) {
      const factory = new FakeFactory([]);
      const originalSpawn = factory.spawn.bind(factory);
      factory.spawn = (identity): FakeWorker => {
        const replacement = originalSpawn(identity);
        replacement.sendError = new Error('replacement failed');
        return replacement;
      };
      const coordinator = new MasterConfigPublicationCoordinator({
        repository, workerFactory: factory, workerCount: 1,
        clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      });
      const old = invalidate(serving(new FakeWorker(0, 10, []), 1, active.snapshot.content_hash));

      await expect(coordinator.publish(active, [old])).rejects.toMatchObject({ code: 'invalid_options' });
      expect(factory.workers).toEqual([]);
      expect(repository.getActivePublication()?.operation.state).toBe('committed');
    }
  });

  test('rejects a malformed coordinator plugin catalog hash', () => {
    const { repository } = readonlyStartupRepository();
    expect(() => Reflect.construct(BaseMasterConfigPublicationCoordinator, [{
      repository, workerFactory: new FakeFactory([]), workerCount: 1,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
      pluginCatalogHash: 'not-a-digest',
    }])).toThrow(MasterConfigPublicationError);
  });

  test('keeps cleanup total when exit wait and termination initialization throw together', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'cleanup-total', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      worker.exitSubscribeFailures = 2;
      worker.terminationError = new Error('terminate failed');
      return worker;
    };
    const scheduler = new ManualScheduler();
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, []);
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', code: 'worker_exit_unconfirmed' });
    if (outcome.kind !== 'outcome_unknown') throw new Error('expected outcome_unknown');
    expect(outcome.serving).toEqual([]);
    expect(outcome.pending.map(({ process }) => process.pid)).toEqual([100]);
    expect(repository.getActivePublication()?.operation.state).toBe('publishing');
  });

  test('does not terminalize drain when acknowledgement initialization and exit proof fail', async () => {
    // Given
    const { repository } = openRepository();
    commit(repository, 'drain-init-total', [0]);
    const active = repository.getActivePublication();
    if (active === null) throw new Error('active publication missing');
    const factory = new FakeFactory([]);
    const old = new FakeWorker(0, 10, []);
    old.exitSubscribeFailures = 2;
    old.terminateExits = false;
    const scheduler = new ManualScheduler();
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.publish(active, [serving(old, 1, active.snapshot.content_hash)]);
    await flushMicrotasks();
    const worker = factory.workers[0];
    const target = repository.getActivePublication()?.targets[0];
    if (worker === undefined || target === undefined) throw new Error('replacement target missing');
    publicationReady(worker, { mutation_id: 'drain-init-total', attempt_no: target.attempt_no,
      drain_recovery_generation: target.drain_recovery_generation }, 2, active.snapshot.content_hash);
    await fireSchedulerRounds(scheduler);
    const outcome = await pending;

    // Then
    expect(outcome).toMatchObject({ kind: 'outcome_unknown', fatal: false, code: 'control_recovering' });
    expect(repository.getActivePublication()?.operation.state).toBe('draining');
    expect(old.events.some((event) => event.startsWith(`terminate:${old.pid}:`))).toBeFalse();
    expect(outcome.serving.map(({ process }) => process.pid)).toEqual([100]);
    if (outcome.kind !== 'outcome_unknown') throw new Error('expected outcome_unknown');
    expect(outcome.pending.map(({ process }) => process.pid)).toEqual([10]);
  });

  test('ignores throwing unsubscribe and cancel callbacks without rejecting startup', async () => {
    // Given
    const { repository } = readonlyStartupRepository();
    const scheduler = new ManualScheduler();
    scheduler.cancelFails = true;
    const factory = new FakeFactory([]);
    const originalSpawn = factory.spawn.bind(factory);
    factory.spawn = (identity): FakeWorker => {
      const worker = originalSpawn(identity);
      worker.messageUnsubscribeFails = true;
      worker.exitUnsubscribeFails = true;
      return worker;
    };
    const coordinator = new MasterConfigPublicationCoordinator({
      repository, workerFactory: factory, workerCount: 1, scheduler,
      clock: { now: () => CREATED_AT + 100 }, startupApplyTimeoutMs: 100, drainTimeoutMs: 100,
    });

    // When
    const pending = coordinator.startCurrent(repository.getSnapshot());
    await flushMicrotasks();
    const worker = factory.workers[0];
    if (worker === undefined) throw new Error('startup worker missing');
    worker.emit({ status: 'config-ready', worker_slot: 0, pid: worker.pid, revision: 1,
      content_hash: repository.getSnapshot().content_hash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      private_port: 41_000, plugin_runtime_generation: 0,
      required_plugins: [], serving_plugins: [], publication: null });
    const outcome = await pending;

    // Then
    expect(outcome.kind).toBe('startup_ready');
    expect(worker.messageListeners.size).toBe(0);
    expect(worker.exitListeners.size).toBe(0);
    expect(scheduler.size).toBe(0);
  });
});
