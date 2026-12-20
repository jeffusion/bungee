import { describe, expect, test } from 'bun:test';
import { DEFAULT_PUBLICATION_POLICY, type PublicationPolicy } from '@jeffusion/bungee-types';
import type {
  ConfigPublicationWorkerProcess,
  PublicationScheduler,
  ScheduledTimeout,
  ServingConfigWorker,
  WorkerExitEvidence,
} from '../../../src/config-publication';
import type { ConfigMasterMessage, ConfigProcessIdentity } from '../../../src/config-publication/messages';
import type { WorkerDrainedMessage, WorkerDrainFailedMessage, WorkerDrainStartedMessage } from '../../../src/config-publication/types';
import { allDrainExitsConfirmed, drainFailures, drainWorkers, drainWorkersUntilKnown } from '../../../src/config-publication/drain-workers';

const IDENTITY: ConfigProcessIdentity = {
  master_generation: '10000000-0000-4000-8000-000000000001',
  worker_instance_id: '20000000-0000-4000-8000-000000000001',
  worker_slot: 0,
};
const KERNEL_BOOT_ID = 'linux:11111111-1111-4111-8111-111111111111';
const WORKER: ServingConfigWorker = {
  process: undefined as never,
  boot_nonce: 'c0000000-0000-4000-8000-000000000001',
  revision: 1,
  content_hash: `sha256:${'a'.repeat(64)}`,
  plugin_catalog_hash: `sha256:${'b'.repeat(64)}`,
  private_port: 41_000,
  publication: null,
};

class FakeScheduler implements PublicationScheduler {
  readonly delays: number[] = [];
  elapsed = 0;
  private pending: { readonly deadlineMs: number; readonly callback: () => void }[] = [];

  schedule(delayMs: number, callback: () => void): ScheduledTimeout {
    this.delays.push(delayMs);
    const entry = { deadlineMs: this.elapsed + delayMs, callback };
    this.pending.push(entry);
    return { cancel: () => {
      const index = this.pending.indexOf(entry);
      if (index >= 0) this.pending.splice(index, 1);
    } };
  }

  fireNext(): void {
    const index = this.pending.reduce((best, entry, candidate) => entry.deadlineMs < this.pending[best]?.deadlineMs! ? candidate : best, 0);
    const entry = this.pending.splice(index, 1)[0];
    if (entry === undefined) return;
    this.elapsed = entry.deadlineMs;
    entry.callback();
  }

  get size(): number { return this.pending.length; }
}

class FakeProcess implements ConfigPublicationWorkerProcess {
  readonly identity = IDENTITY;
  readonly pid = 4321;
  readonly slot = 0;
  readonly kernelBootId = KERNEL_BOOT_ID;
  readonly calls: ('graceful' | 'force')[] = [];
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly exitListeners = new Set<(evidence: WorkerExitEvidence) => void>();
  private terminalMessage: any = null;
  private currentDrainStatus: WorkerDrainStartedMessage | WorkerDrainedMessage | WorkerDrainFailedMessage | null = null;
  constructor(private readonly acknowledge: boolean, private readonly reorder = false) {}

  send(message: ConfigMasterMessage): Promise<void> {
    if (this.acknowledge && message.command === 'drain-worker') {
      const policy = this.reorder ? {
        worker_exit_timeout_ms: message.policy.worker_exit_timeout_ms,
        drain_timeout_ms: message.policy.drain_timeout_ms,
        drain_start_timeout_ms: message.policy.drain_start_timeout_ms,
      } : message.policy;
      const publication = this.reorder && message.publication !== null ? {
        drain_recovery_generation: message.publication.drain_recovery_generation,
        attempt_no: message.publication.attempt_no,
        mutation_id: message.publication.mutation_id,
      } : message.publication;
      this.currentDrainStatus = {
        status: 'worker-draining', ...IDENTITY, boot_nonce: message.boot_nonce, pid: message.pid,
        revision: 1, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
        drain_id: message.drain_id, policy, remaining_ms: policy.drain_timeout_ms,
        publication,
      };
      for (const listener of this.messageListeners) listener(this.currentDrainStatus);
      this.markTerminal({
        status: 'worker-drained', ...IDENTITY, boot_nonce: message.boot_nonce, pid: message.pid,
        revision: 1, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
        drain_id: message.drain_id, policy, boot_id: KERNEL_BOOT_ID,
        exit_deadline_ns: '123456789000', exit_remaining_ms: policy.worker_exit_timeout_ms,
        cleanup_state: 'pending', publication,
      });
      for (const listener of this.messageListeners) listener(this.terminalMessage);
    }
    return Promise.resolve();
  }

  subscribeMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => { this.messageListeners.delete(listener); };
  }

  subscribeExit(listener: (evidence: WorkerExitEvidence) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  async drainStatus(): Promise<WorkerDrainStartedMessage | WorkerDrainedMessage | WorkerDrainFailedMessage | null> { return this.currentDrainStatus; }

  async verifyExactExit(): Promise<WorkerExitEvidence | null> {
    if (this.terminalMessage === null) return null;
    return { exited: true, pid: this.pid, terminalDrain: { ...this.terminalMessage,
      exit_remaining_ms: Math.max(1, this.terminalMessage.policy.worker_exit_timeout_ms - 1), cleanup_state: 'success' } };
  }

  protected markTerminal(message: WorkerDrainedMessage | WorkerDrainFailedMessage): WorkerDrainedMessage | WorkerDrainFailedMessage {
    this.terminalMessage = message;
    this.currentDrainStatus = message;
    return message;
  }

  terminate(mode: 'graceful' | 'force'): Promise<void> {
    this.calls.push(mode);
    return Promise.resolve();
  }
}

class RecoveredProcess extends FakeProcess {
  readonly sent: ConfigMasterMessage[] = [];
  readonly originalPolicy: PublicationPolicy = {
    drain_start_timeout_ms: 2_000, drain_timeout_ms: 8_000, worker_exit_timeout_ms: 4_000,
  };

  private statusReads = 0;

  override async drainStatus() {
    this.statusReads += 1;
    if (this.statusReads > 1) return this.markTerminal({
      status: 'worker-drained', ...IDENTITY, boot_nonce: WORKER.boot_nonce!, pid: this.pid,
      revision: WORKER.revision, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
      drain_id: '94000000-0000-4000-8000-000000000001', policy: this.originalPolicy,
      boot_id: KERNEL_BOOT_ID, exit_deadline_ns: '123456789000', exit_remaining_ms: 4_000, cleanup_state: 'pending',
      publication: WORKER.publication,
    });
    return {
      status: 'worker-draining' as const, ...IDENTITY, boot_nonce: WORKER.boot_nonce!, pid: this.pid,
      revision: WORKER.revision, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
      drain_id: '94000000-0000-4000-8000-000000000001', policy: this.originalPolicy,
      remaining_ms: 1_500, publication: WORKER.publication,
    };
  }

  override send(message: ConfigMasterMessage): Promise<void> {
    this.sent.push(message);
    return super.send(message);
  }
}

class CRecoveryProcess extends FakeProcess {
  readonly sent: ConfigMasterMessage[] = [];
  private statusReads = 0;
  private task: WorkerDrainStartedMessage | WorkerDrainedMessage | WorkerDrainFailedMessage | null = null;
  constructor() { super(false); }
  override async send(message: ConfigMasterMessage): Promise<void> {
    this.sent.push(message);
    if (message.command !== 'drain-worker') return;
    this.task = {
      status: 'worker-drained', ...IDENTITY, boot_nonce: message.boot_nonce, pid: this.pid,
      revision: WORKER.revision, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
      drain_id: message.drain_id, policy: message.policy,
      boot_id: KERNEL_BOOT_ID, exit_deadline_ns: '123456789000', exit_remaining_ms: message.policy.worker_exit_timeout_ms,
      cleanup_state: 'pending', publication: WORKER.publication,
    };
    throw Object.assign(new Error('start ACK timed out'), { code: 'timeout' });
  }
  override async drainStatus(): Promise<WorkerDrainStartedMessage | WorkerDrainedMessage | WorkerDrainFailedMessage | null> {
    this.statusReads += 1;
    if (this.statusReads < 3) return null;
    return this.task;
  }
  override async verifyExactExit(): Promise<WorkerExitEvidence | null> {
    if (this.task === null || this.task.status === 'worker-draining') return null;
    return { exited: true, pid: this.pid, terminalDrain: { ...this.task,
      exit_remaining_ms: Math.max(1, this.task.policy.worker_exit_timeout_ms - 1), cleanup_state: 'success' } };
  }
}

class RejectingProcess extends FakeProcess {
  constructor() { super(false); }
  override async send(): Promise<void> { throw Object.assign(new Error('explicit HTTP command rejection'), { code: 'http' }); }
}

class TerminalStatusProcess extends FakeProcess {
  readonly terminal: WorkerDrainFailedMessage;
  constructor(cleanupState: 'failed' | 'pending') {
    super(false);
    this.terminal = {
      status: 'worker-drain-failed', ...IDENTITY, boot_nonce: WORKER.boot_nonce!, pid: this.pid,
      revision: WORKER.revision, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
      drain_id: '95000000-0000-4000-8000-000000000001', policy: DEFAULT_PUBLICATION_POLICY,
      error_code: 'timeout', http_stopped: true,
      boot_id: KERNEL_BOOT_ID, exit_deadline_ns: '123456789000', exit_remaining_ms: 500,
      cleanup_state: cleanupState, publication: WORKER.publication,
    };
  }
  override async drainStatus() { return this.terminal; }
  override async verifyExactExit(): Promise<WorkerExitEvidence | null> {
    return { exited: true, pid: this.pid, terminalDrain: this.terminal };
  }
}

class ExitWithoutTerminalProcess extends TerminalStatusProcess {
  override async verifyExactExit(): Promise<WorkerExitEvidence | null> { return { exited: true, pid: this.pid }; }
}

class ShutdownResponseLostProcess extends FakeProcess {
  override async terminate(): Promise<void> { throw new Error('shutdown response lost after worker cleanup'); }
}

class FailedFinalProofProcess extends ShutdownResponseLostProcess {
  override async verifyExactExit(): Promise<WorkerExitEvidence | null> {
    const evidence = await super.verifyExactExit();
    if (evidence?.terminalDrain === undefined) return evidence;
    return { ...evidence, terminalDrain: { ...evidence.terminalDrain,
      status: 'worker-drain-failed', error_code: 'timeout', http_stopped: true } };
  }
}

class StalledExitProbeProcess extends RecoveredProcess {
  override async drainStatus(): Promise<WorkerDrainStartedMessage> {
    return { status: 'worker-draining', ...IDENTITY, boot_nonce: WORKER.boot_nonce!, pid: this.pid,
      revision: WORKER.revision, content_hash: WORKER.content_hash, plugin_catalog_hash: WORKER.plugin_catalog_hash,
      drain_id: '94000000-0000-4000-8000-000000000001', policy: this.originalPolicy,
      remaining_ms: 0, publication: WORKER.publication };
  }
  override verifyExactExit(): Promise<WorkerExitEvidence | null> { return new Promise(() => undefined); }
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 32; step += 1) await Promise.resolve();
}

async function runWithFakeClock(
  process: FakeProcess,
  scheduler: FakeScheduler,
  policy: PublicationPolicy,
): Promise<readonly [number[], ('graceful' | 'force')[], number]> {
  await drainEvidenceWithFakeClock(process, scheduler, policy);
  return [scheduler.delays, process.calls, scheduler.elapsed];
}

async function drainEvidenceWithFakeClock(process: FakeProcess, scheduler: FakeScheduler, policy: PublicationPolicy) {
  const pending = drainWorkers([{ ...WORKER, process }], scheduler, policy, undefined, () => scheduler.elapsed);
  await flushMicrotasks();
  while (scheduler.size > 0) { scheduler.fireNext(); await flushMicrotasks(); }
  return await pending;
}

describe('drainWorkers', () => {
  const policy: PublicationPolicy = { drain_start_timeout_ms: 1_000, drain_timeout_ms: 2_000, worker_exit_timeout_ms: 3_000 };

  test('uses separate start, drain and exit deadlines after natural drain proof', async () => {
    const scheduler = new FakeScheduler();
    const process = new FakeProcess(true);
    const [delays, calls, elapsed] = await runWithFakeClock(process, scheduler, policy);

    expect(elapsed).toBeLessThanOrEqual(100);
    expect(delays).toEqual([100,policy.drain_start_timeout_ms, policy.worker_exit_timeout_ms]);
    expect(calls).toEqual(['graceful']);
  });

  test('accepts exact drain evidence with reordered publication and policy fields', async () => {
    const process = new FakeProcess(true, true);
    const scheduler = new FakeScheduler();
    const publication = { mutation_id: 'reordered-drain', attempt_no: 1, drain_recovery_generation: 0 };
    const result = await drainWorkers([{ ...WORKER, process, publication }], scheduler, policy);
    expect(drainFailures(result)).toEqual([]);
    expect(result[0]?.exitEvidence?.terminalDrain).toMatchObject({ publication, policy, cleanup_state: 'success' });
    expect(scheduler.size).toBe(0);
  });

  test('retains ownership without force when start is unconfirmed and drain has no proof', async () => {
    const scheduler = new FakeScheduler();
    const process = new FakeProcess(false);
    const [delays, calls, elapsed] = await runWithFakeClock(process, scheduler, policy);

    expect(elapsed).toBeLessThanOrEqual(policy.drain_start_timeout_ms);
    expect(delays).toEqual([100,policy.drain_start_timeout_ms, 100]);
    expect(calls).toEqual([]);
  });

  test('reports an explicit C command rejection immediately and clears start waiters without D or force', async () => {
    const scheduler = new FakeScheduler();
    const process = new RejectingProcess();
    const result = await drainWorkers([{ ...WORKER, process }], scheduler, policy);
    expect(result[0]?.acknowledgementFailure).toMatchObject({ code: 'apply_failed', detail: 'explicit HTTP command rejection' });
    expect(result[0]?.unknownStage).toBe('rejected');
    expect(process.calls).toEqual([]);
    expect(scheduler.size).toBe(0);
    expect(scheduler.delays).toEqual([100,policy.drain_start_timeout_ms, 100]);
  });

  test('reconnects to the existing drain id and frozen policy without resetting D', async () => {
    const scheduler = new FakeScheduler();
    const process = new RecoveredProcess(true);
    const requestedPolicy: PublicationPolicy = {
      drain_start_timeout_ms: 1_000, drain_timeout_ms: 3_000, worker_exit_timeout_ms: 1_000,
    };
    const result = await runWithFakeClock(process, scheduler, requestedPolicy);
    expect(process.sent).toEqual([]);
    expect(result[0][0]).toBe(1_500);
    expect(result[0]).toContain(process.originalPolicy.worker_exit_timeout_ms);
    expect(result[2]).toBeLessThanOrEqual(1_600);
    expect(result[1]).toEqual(['graceful']);
  });

  test('confirms an adopted worker that exits after its last draining status without waiting D', async () => {
    class ExitedRecoveredProcess extends RecoveredProcess {
      private observed = false;
      private probes = 0;
      override async drainStatus() {
        if (this.observed) throw new Error('worker status connection refused after exit');
        this.observed = true;
        const draining = await super.drainStatus();
        // The signed terminal snapshot exists, but no message or child-exit
        // event can reach this controller after adoption.
        await super.drainStatus();
        return draining;
      }
      override async verifyExactExit() {
        if (++this.probes === 1) return null;
        return await super.verifyExactExit();
      }
    }
    const process = new ExitedRecoveredProcess(false);
    const scheduler = new FakeScheduler();
    const result = await drainEvidenceWithFakeClock(process, scheduler, policy);
    expect(scheduler.elapsed).toBeLessThanOrEqual(100);
    expect(process.sent).toEqual([]);
    expect(drainFailures(result)).toEqual([]);
    expect(allDrainExitsConfirmed(result)).toBe(true);
    expect(result[0]?.exitEvidence?.terminalDrain).toMatchObject({
      drain_id: '94000000-0000-4000-8000-000000000001',
      policy: process.originalPolicy, cleanup_state: 'success',
    });
    expect(scheduler.size).toBe(0);
  });

  test('does not accept another drain task from an adopted worker exit probe', async () => {
    class WrongTaskProcess extends RecoveredProcess {
      override async verifyExactExit() {
        const evidence = await super.verifyExactExit();
        if (evidence?.terminalDrain === undefined) {
          await super.drainStatus();
          return null;
        }
        return { ...evidence, terminalDrain: { ...evidence.terminalDrain,
          drain_id: '94000000-0000-4000-8000-000000000002' } };
      }
      override async drainStatus() {
        const current = await super.drainStatus();
        if (current.status !== 'worker-draining') throw new Error('worker status unavailable');
        return current;
      }
    }
    const process = new WrongTaskProcess(false);
    const scheduler = new FakeScheduler();
    const result = await drainEvidenceWithFakeClock(process, scheduler, policy);
    expect(allDrainExitsConfirmed(result)).toBe(false);
    expect(result[0]?.unknownStage).toBe('exit');
    expect(drainFailures(result)).toContainEqual(expect.objectContaining({ code: 'mismatched_message' }));
    expect(process.calls).toEqual([]);
    expect(scheduler.size).toBe(0);
  });

  test('keeps one task across a C timeout until signed terminal status resolves', async () => {
    const scheduler = new FakeScheduler();
    const process = new CRecoveryProcess();
    const pending = drainWorkersUntilKnown([{ ...WORKER, process }], scheduler, policy, undefined, () => scheduler.elapsed);
    await flushMicrotasks();
    while (scheduler.size > 0) { scheduler.fireNext(); await flushMicrotasks(); }
    const evidence = await pending;
    expect(process.sent).toHaveLength(1);
    expect(evidence[0]?.acknowledgementFailure).toBeNull();
    const sent = process.sent[0];
    const sentDrainId = sent?.command === 'drain-worker' ? sent.drain_id : undefined;
    expect(evidence[0]?.exitEvidence?.terminalDrain?.drain_id).toBe(sentDrainId);
    expect(process.calls).toEqual([]);
  });

  test('lost start ACK can outlive control shutdown before the exact exit proof is available', async () => {
    for (const [exitAt, probeMs] of [[25, 0], [99, 0], [101, 0], [99, 1], [99, 2]] as const) {
      const scheduler = new FakeScheduler();
      class ClosingProcess extends CRecoveryProcess {
        override async drainStatus() {
          if (this.sent.length) throw new Error('control listener closed');
          return null;
        }
        override async verifyExactExit() {
          if (scheduler.elapsed < exitAt) return null;
          // The OS check can finish before an overdue timer gets its turn.
          scheduler.elapsed += probeMs;
          return super.verifyExactExit();
        }
      }
      const process = new ClosingProcess();
      const [evidence] = await drainEvidenceWithFakeClock(process, scheduler, policy);
      if (exitAt + probeMs < 100) {
        expect(evidence?.acknowledgementFailure).toBeNull();
        expect(evidence?.exitEvidence?.terminalDrain?.cleanup_state).toBe('success');
      } else {
        expect(evidence).toMatchObject({ unknownStage: 'exit', exitEvidence: null, acknowledgementFailure: { code: 'timeout' } });
      }
      if (probeMs) expect(scheduler.elapsed).toBe(99 + probeMs);
      else expect(scheduler.elapsed).toBeLessThanOrEqual(100);
      expect(process.sent).toHaveLength(1);
      expect(process.calls).toEqual([]);
    }
  });

  test('signed cleanup failure plus exact exit is degraded and cannot converge', async () => {
    const scheduler = new FakeScheduler();
    const process = new TerminalStatusProcess('failed');
    const result = await drainEvidenceWithFakeClock(process, scheduler, DEFAULT_PUBLICATION_POLICY);
    expect(allDrainExitsConfirmed(result)).toBe(true);
    expect(drainFailures(result)).toContainEqual(expect.objectContaining({ code: 'apply_failed' }));
    expect(process.calls).toEqual([]);
  });

  test('matching signed cleanup and exact exit supersede a lost shutdown response', async () => {
    const process = new ShutdownResponseLostProcess(true);
    const result = await drainEvidenceWithFakeClock(process, new FakeScheduler(), policy);
    expect(allDrainExitsConfirmed(result)).toBe(true);
    expect(drainFailures(result)).toEqual([]);
    expect(result[0]?.terminationError).toBeUndefined();
  });

  test('the final signed drain failure remains degraded even when shutdown response is lost', async () => {
    const result = await drainEvidenceWithFakeClock(new FailedFinalProofProcess(true), new FakeScheduler(), policy);
    expect(allDrainExitsConfirmed(result)).toBe(true);
    expect(drainFailures(result)).toContainEqual(expect.objectContaining({ code: 'timeout' }));
  });

  test('exact process exit without signed terminal evidence keeps cleanup unknown', async () => {
    const scheduler = new FakeScheduler();
    const process = new ExitWithoutTerminalProcess('pending');
    const result = await drainEvidenceWithFakeClock(process, scheduler, DEFAULT_PUBLICATION_POLICY);
    expect(result[0]?.exitEvidence).toEqual({ exited: true, pid: process.pid });
    expect(allDrainExitsConfirmed(result)).toBe(true);
    expect(drainFailures(result)).toContainEqual(expect.objectContaining({ code: 'apply_failed' }));
  });

  test('a stalled OS probe cannot extend the terminal polling window', async () => {
    const process = new StalledExitProbeProcess(false);
    const scheduler = new FakeScheduler();
    const result = await drainEvidenceWithFakeClock(process, scheduler, policy);
    expect(result[0]?.unknownStage).toBe('exit');
    expect(result[0]?.exitEvidence).toBeNull();
    expect(scheduler.elapsed).toBeLessThanOrEqual(process.originalPolicy.worker_exit_timeout_ms + 1);
    expect(process.calls).toEqual([]);
  });

  test('wall-clock rollback cannot extend terminal polling past its monotonic deadline', async () => {
    const process = new StalledExitProbeProcess(false);
    const scheduler = new FakeScheduler();
    const realNow = Date.now;
    const deadline = 1 + process.originalPolicy.worker_exit_timeout_ms;
    let wallNow = 60_000;
    Date.now = () => wallNow;
    try {
      const pending = drainWorkersUntilKnown([{ ...WORKER, process }], scheduler, policy, undefined, () => scheduler.elapsed);
      await flushMicrotasks();
      scheduler.fireNext();
      await flushMicrotasks();
      wallNow -= 30_000;
      while (scheduler.size > 0 && scheduler.elapsed < deadline) {
        scheduler.fireNext();
        await flushMicrotasks();
      }
      expect(scheduler.elapsed).toBe(deadline);
      expect(scheduler.size).toBe(0);
      const [result] = await pending;
      expect(result).toMatchObject({ unknownStage: 'exit', exitEvidence: null });
      expect(process.calls).toEqual([]);
    } finally { Date.now = realNow; }
  });

  test('terminal polling checks cancellation again after a stalled OS probe', async () => {
    const process = new StalledExitProbeProcess(false);
    const scheduler: PublicationScheduler = { schedule(delay, callback) {
      const timer = setTimeout(callback, delay);
      return { cancel: () => clearTimeout(timer) };
    } };
    let checks = 0;
    const started = performance.now();
    await expect(drainWorkersUntilKnown([{ ...WORKER, process }], scheduler, policy, () => {
      if (++checks === 3) throw new Error('publication cancelled');
    })).rejects.toThrow('publication cancelled');
    expect(performance.now() - started).toBeLessThan(1000);
    expect(process.calls).toEqual([]);
  });});
