import { describe, expect, test } from 'bun:test';
import {
  recoverInPlacePublication,
  runInPlacePublication,
  type InPlacePublicationRepository,
  type InPlaceRecoveryIngress,
  type ServingConfigWorker,
} from '../../../src/config-publication';
import { MasterIngressControllerError, type PreparedInPlaceIngressAdmission } from '../../../src/ingress/master-controller';
import { admissionSetRetiredId, type AdmissionSet } from '../../../src/ingress/admission-set';
import type { InPlacePublicationRecord } from '../../../src/config-storage/in-place-publication-store';
import type { ConfigurationOperation } from '../../../src/config-storage/repository-types';
import type { WorkerStatusPayload } from '../../../src/master-runtime/supervised-worker-client';

const GENERATION = '10000000-0000-4000-8000-000000000001';
const CATALOG = `sha256:${'b'.repeat(64)}`;
const PREVIOUS_HASH = `sha256:${'1'.repeat(64)}`;
const CANDIDATE_HASH = `sha256:${'2'.repeat(64)}`;
const INGRESS_INSTANCE = '80000000-0000-4000-8000-000000000001';
const INGRESS_BOOT = '90000000-0000-4000-8000-000000000001';
const OTHER_BOOT = '90000000-0000-4000-8000-000000000002';
const MUTATION_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

type Slot = {
  revision: number;
  content_hash: string;
  plugin_catalog_hash: string;
  state: string;
  admission_sequence: number | null;
  active_requests: number;
  active_websockets: number;
  active_auxiliaries: number;
  reclaim_blocked: boolean;
  health_checks_active: number;
};

function slot(revision: number, contentHash: string, state: string, sequence: number | null): Slot {
  return {
    revision, content_hash: contentHash, plugin_catalog_hash: CATALOG, state, admission_sequence: sequence,
    active_requests: 0, active_websockets: 0, active_auxiliaries: 0, reclaim_blocked: false, health_checks_active: 0,
  };
}

function admission(revision: number, contentHash: string, sequence: number): AdmissionSet {
  return {
    master_generation: GENERATION, admission_sequence: sequence, revision, content_hash: contentHash,
    plugin_catalog_hash: CATALOG, websocket_max_connections: null, websocket_max_message_bytes: 1024,
    workers: [0, 1].map(workerSlot => ({
      master_generation: GENERATION, worker_instance_id: `40000000-0000-4000-8000-00000000000${workerSlot + 1}`,
      boot_nonce: `50000000-0000-4000-8000-00000000000${workerSlot + 1}`, worker_slot: workerSlot, private_port: 44101 + workerSlot,
    })),
  } as AdmissionSet;
}

type VersionCommand = { readonly revision: number; readonly content_hash: string; readonly admission_sequence?: number };

type FakeProcess = ServingConfigWorker['process'] & {
  readonly calls: string[];
  readonly slots: Slot[];
  /** Number of seal rounds that must pass before the slot is reclaimed; `null` keeps it blocked. */
  reclaimRounds: number | null;
};

function fakeWorkers(set: AdmissionSet, initial: (workerSlot: number) => Slot[] = () => []): FakeProcess[] {
  return set.workers.map(member => {
    const calls: string[] = [];
    const slots: Slot[] = initial(member.worker_slot);
    const match = (command: VersionCommand): Slot | undefined =>
      slots.find(entry => entry.revision === command.revision && entry.content_hash === command.content_hash);
    const process = {
      slot: member.worker_slot, calls, slots, reclaimRounds: 0,
      identity: { master_generation: GENERATION, worker_instance_id: member.worker_instance_id, worker_slot: member.worker_slot },
      pid: 100 + member.worker_slot, kernelBootId: `boot-${member.worker_slot}`,
      send: async () => undefined, subscribeMessage: () => () => undefined,
      subscribeExit: () => () => undefined, terminate: async () => undefined,
      prepareVersion: async (command: VersionCommand) => {
        calls.push('prepare');
        slots.push(slot(command.revision, command.content_hash, 'prepared', command.admission_sequence ?? null));
        return status(slots);
      },
      promoteVersion: async (command: VersionCommand) => {
        calls.push('promote');
        const target = match(command);
        if (target === undefined) throw new Error('slot_not_found');
        for (const entry of slots) if (entry.state === 'active' && entry !== target) entry.state = 'handoff_draining';
        target.state = 'active';
        return status(slots);
      },
      sealVersion: async (command: VersionCommand) => {
        calls.push('seal');
        const target = match(command);
        if (target === undefined) return status(slots);
        if (process.reclaimRounds === null) {
          target.state = 'draining';
          target.reclaim_blocked = true;
          return status(slots);
        }
        if (process.reclaimRounds > 0) {
          process.reclaimRounds -= 1;
          target.state = 'draining';
          return status(slots);
        }
        // A reclaimed slot leaves the worker's snapshot; later seal rounds answer idempotently.
        slots.splice(slots.indexOf(target), 1);
        return status(slots);
      },
      abortPreparedVersion: async (command: VersionCommand) => {
        calls.push('abortPrepared');
        const target = match(command);
        if (target !== undefined) slots.splice(slots.indexOf(target), 1);
        return status(slots);
      },
    } as unknown as FakeProcess & { reclaimRounds: number | null };
    return process as unknown as FakeProcess;
  });
}

function status(slots: readonly Slot[]): WorkerStatusPayload {
  return { version_slots: slots } as unknown as WorkerStatusPayload;
}

function serving(process: FakeProcess, set: AdmissionSet, revision: number, hash: string): ServingConfigWorker {
  const member = set.workers[process.slot as number];
  return {
    process, boot_nonce: member?.boot_nonce ?? `50000000-0000-4000-8000-00000000000${(process.slot as number) + 1}`,
    revision, content_hash: hash, plugin_catalog_hash: CATALOG,
    private_port: member?.private_port ?? 44101 + (process.slot as number), publication: null,
  } as unknown as ServingConfigWorker;
}

type FakeIngress = PreparedInPlaceIngressAdmission & { readonly counts: { aborted: number; committed: number; released: number } };

function ingress(previous: AdmissionSet, candidate: AdmissionSet, commitError?: unknown): FakeIngress {
  const counts = { aborted: 0, committed: 0, released: 0 };
  return {
    counts,
    admission: candidate, previousActive: previous,
    ingressIdentity: { role: 'ingress', process_instance_id: INGRESS_INSTANCE, boot_nonce: INGRESS_BOOT },
    commit: async () => { counts.committed += 1; if (commitError !== undefined) throw commitError; },
    abort: async () => { counts.aborted += 1; },
    handoffStatus: async () => ({ retired_id: admissionSetRetiredId(previous), pending: 0, complete: true, remaining_ms: 0 }),
    releaseLogicalRetired: async () => { counts.released += 1; },
  } as unknown as FakeIngress;
}

type FakeLedger = InPlacePublicationRepository & {
  readonly states: string[];
  readonly finalizeCalls: unknown[];
};

function ledger(): FakeLedger {
  const states: string[] = [];
  const finalizeCalls: unknown[] = [];
  return {
    states, finalizeCalls,
    markInPlacePublicationCutoverConfirmed: async () => { states.push('cutover_confirmed'); },
    markInPlacePublicationSealed: async () => { states.push('sealed'); },
    markInPlacePublicationReleased: async () => { states.push('released'); },
    markInPlacePublicationAborted: async () => { states.push('aborted'); },
    finalizePublication: async (_id: string, outcome: unknown) => {
      finalizeCalls.push(outcome);
      return { state: 'converged' } as unknown as ConfigurationOperation;
    },
  };
}

type FakeScheduler = {
  readonly queued: Array<() => void>;
  schedule(delayMs: number, callback: () => void): { cancel(): void };
  flush(): void;
};

function scheduler(): FakeScheduler {
  const queued: Array<() => void> = [];
  return {
    queued,
    schedule(_delayMs, callback) {
      queued.push(callback);
      return { cancel: () => { const index = queued.indexOf(callback); if (index >= 0) queued.splice(index, 1); } };
    },
    flush() { for (const callback of queued.splice(0, queued.length)) callback(); },
  };
}

/** Drives an orchestration that polls through the injected scheduler; no wall-clock waiting. */
async function drive<T>(work: Promise<T>, schedule: FakeScheduler, tick: (ms: number) => void): Promise<T> {
  let finished = false;
  const tracked = work.then(value => { finished = true; return value; }, error => { finished = true; throw error; });
  for (let round = 0; !finished && round < 100; round += 1) {
    await new Promise(resolve => { setImmediate(resolve); });
    tick(200);
    schedule.flush();
  }
  if (!finished) throw new Error('publication did not settle');
  return await tracked;
}

function baseOptions(previous: AdmissionSet, candidate: AdmissionSet) {
  const workers = fakeWorkers(candidate, () => [slot(previous.revision, previous.content_hash, 'active', previous.admission_sequence)]);
  const old = workers.map(process => serving(process, previous, previous.revision, previous.content_hash));
  const prepared = ingress(previous, candidate);
  const repo = ledger();
  const schedule = scheduler();
  let now = 0;
  const options = {
    mutationId: MUTATION_ID, snapshot: { revision: candidate.revision, content_hash: candidate.content_hash },
    aggregate: {}, activatedPluginNames: [], workers: old, preparedIngress: prepared, commit: async () => true,
    repository: repo, clock: { now: () => now }, scheduler: schedule, drainTimeoutMs: 1000,
    onCutoverConfirmed: () => undefined, markDraining: async () => undefined,
  } as unknown as Parameters<typeof runInPlacePublication>[0];
  return { options, workers, old, prepared, repo, schedule, tick: (ms: number) => { now += ms; } };
}

describe('in-place publication orchestration', () => {
  test('a successful cutover converges and releases the previous admission', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, prepared, repo } = baseOptions(previous, candidate);
    const outcome = await runInPlacePublication(options);
    expect(outcome.kind).toBe('converged');
    expect(repo.states).toEqual(['cutover_confirmed', 'sealed', 'released']);
    expect(repo.finalizeCalls).toEqual([{ outcome: 'converged', in_place_released: true }]);
    expect(prepared.counts.released).toBe(1);
    expect(workers.map(worker => worker.calls)).toEqual([['prepare', 'promote', 'seal'], ['prepare', 'promote', 'seal']]);
  });

  test('a preflight refusal discards the candidate without writing the ledger', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, repo, prepared, workers } = baseOptions(previous, candidate);
    options.workers[0]!.process.prepareVersion = async () => { throw new Error('compile failed'); };
    const outcome = await runInPlacePublication(options);
    expect(outcome.kind).toBe('preflight_failed');
    expect(repo.states).toEqual([]);
    expect(repo.finalizeCalls).toEqual([]);
    expect(prepared.counts.aborted).toBe(1);
    expect(prepared.counts.committed).toBe(0);
    expect(workers.every(worker => !worker.calls.includes('promote'))).toBe(true);
  });

  test('a proven ingress refusal aborts, marks aborted and reports degraded', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, repo } = baseOptions(previous, candidate);
    const rejected = ingress(previous, candidate, new MasterIngressControllerError('admission_not_committed', 'refused'));
    const outcome = await runInPlacePublication({ ...options, preparedIngress: rejected });
    expect(outcome.kind).toBe('degraded');
    expect(workers.some(worker => worker.calls.includes('promote'))).toBe(false);
    expect(workers.every(worker => worker.calls.includes('abortPrepared'))).toBe(true);
    expect(rejected.counts.aborted).toBe(1);
    expect(repo.states).toEqual(['aborted']);
    expect(repo.finalizeCalls[0]).toMatchObject({
      outcome: 'degraded', error_code: 'replacement_convergence_failed', recovery_disposition: 'retryable',
    });
  });

  test('an unknown cutover outcome never aborts and leaves the ledger pending', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, repo } = baseOptions(previous, candidate);
    const unknown = ingress(previous, candidate, new MasterIngressControllerError('outcome_unknown', 'lost'));
    const outcome = await runInPlacePublication({ ...options, preparedIngress: unknown });
    expect(outcome.kind).toBe('outcome_unknown');
    expect(workers.some(worker => worker.calls.includes('abortPrepared'))).toBe(false);
    expect(unknown.counts.aborted).toBe(0);
    expect(repo.states).toEqual([]);
  });

  test('a lingering previous slot is polled until it is reclaimed', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, repo, schedule, tick } = baseOptions(previous, candidate);
    for (const worker of workers) (worker as unknown as { reclaimRounds: number | null }).reclaimRounds = 2;
    const outcome = await drive(runInPlacePublication(options), schedule, tick);
    expect(outcome.kind).toBe('converged');
    expect(repo.states).toEqual(['cutover_confirmed', 'sealed', 'released']);
    expect(workers.every(worker => worker.calls.filter(call => call === 'seal').length >= 2)).toBe(true);
  });

  test('a reclaim blocked on every worker keeps the ledger sealed', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, repo } = baseOptions(previous, candidate);
    for (const worker of workers) (worker as unknown as { reclaimRounds: number | null }).reclaimRounds = null;
    const outcome = await runInPlacePublication(options);
    expect(outcome.kind).toBe('outcome_unknown');
    expect(repo.states).toEqual(['cutover_confirmed', 'sealed']);
    expect(repo.finalizeCalls).toEqual([]);
  });

  test('a serving record that inherits its boot nonce keeps the lifetime identity on every promoted copy', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers } = baseOptions(previous, candidate);
    // The production serving record keeps `boot_nonce` on its prototype, so a plain spread drops it.
    const inherited = workers.map(process => (Object.create(
      Object.freeze({ boot_nonce: `50000000-0000-4000-8000-00000000000${(process.slot as number) + 1}` }),
      Object.getOwnPropertyDescriptors({ process, revision: previous.revision, content_hash: previous.content_hash,
        plugin_catalog_hash: CATALOG, private_port: 44101 + (process.slot as number), publication: null }),
    )) as unknown as ServingConfigWorker);
    const proofs: unknown[] = [];
    const promotedBootNonces: string[] = [];
    const outcome = await runInPlacePublication({
      ...options, workers: inherited,
      commit: async publication => { proofs.push(...publication.workerProofs); return true; },
      onCutoverConfirmed: promoted => { promotedBootNonces.push(...promoted.map(worker => worker.boot_nonce ?? 'missing')); },
    });
    expect(outcome.kind).toBe('converged');
    expect(proofs.map(proof => (proof as { boot_nonce: string }).boot_nonce)).toEqual([
      '50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002',
    ]);
    expect(promotedBootNonces).toEqual([
      '50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002',
    ]);
    expect(Object.hasOwn(inherited[0]!, 'boot_nonce')).toBe(false);
  });

  test('a drain deadline keeps the ledger sealed instead of fabricating a reclaim', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const { options, workers, repo, schedule, tick } = baseOptions(previous, candidate);
    for (const worker of workers) (worker as unknown as { reclaimRounds: number | null }).reclaimRounds = 1000;
    const outcome = await drive(runInPlacePublication({ ...options, drainTimeoutMs: 300 }), schedule, tick);
    expect(outcome.kind).toBe('outcome_unknown');
    expect(repo.states).toEqual(['cutover_confirmed', 'sealed']);
  });
});

function recoveryLedger(state: string, previous: AdmissionSet, candidate: AdmissionSet): InPlacePublicationRecord {
  return {
    mutation_id: MUTATION_ID,
    previous_revision: previous.revision, previous_content_hash: previous.content_hash,
    plugin_catalog_hash: CATALOG, ingress_instance_id: INGRESS_INSTANCE, ingress_boot_nonce: INGRESS_BOOT,
    previous_admission: previous, candidate_admission: candidate,
    worker_proofs: candidate.workers.map(member => ({
      identity: { master_generation: GENERATION, worker_instance_id: member.worker_instance_id, worker_slot: member.worker_slot },
      boot_nonce: member.boot_nonce, pid: 100 + member.worker_slot, private_port: member.private_port,
      kernel_boot_id: `boot-${member.worker_slot}`,
      prepared_revision: candidate.revision, prepared_content_hash: candidate.content_hash,
      prepared_plugin_catalog_hash: CATALOG,
    })),
    state, updated_at: 0,
  } as unknown as InPlacePublicationRecord;
}

function recoveryIngress(input: {
  readonly active: AdmissionSet;
  readonly previous: AdmissionSet;
  readonly prepared: AdmissionSet | null;
  readonly logicalRetained: boolean;
  readonly boot?: string;
}): InPlaceRecoveryIngress & { readonly released: Set<string>; readonly aborted: Set<string> } {
  const released = new Set<string>();
  const aborted = new Set<string>();
  const boot = input.boot ?? INGRESS_BOOT;
  let logicalRetained = input.logicalRetained;
  const retiredId = admissionSetRetiredId(input.previous);
  const handoff = { retired_id: retiredId, pending: 0, complete: true, remaining_ms: 0 };
  const read = (): unknown => ({
    pid: 1, state: 'attached',
    registry: {
      active: input.active, prepared: input.prepared, retired: [],
      ...(logicalRetained ? { logical_retired: [{ admission: input.previous, retired_id: retiredId, pending: 0, complete: true }] } : {}),
      handoff: logicalRetained ? handoff : null,
    },
  });
  return {
    released, aborted,
    status: async () => read() as never,
    identity: () => ({ role: 'ingress', process_instance_id: INGRESS_INSTANCE, boot_nonce: boot }),
    recoverInPlaceAdmission: async () => ({
      admission: input.active, previousActive: input.previous,
      ingressIdentity: { role: 'ingress', process_instance_id: INGRESS_INSTANCE, boot_nonce: boot },
      commit: async () => { throw new Error('already committed'); },
      abort: async () => { throw new Error('cannot abort'); },
      handoffStatus: async () => (logicalRetained ? handoff : null),
      releaseLogicalRetired: async () => { logicalRetained = false; },
    }) as unknown as PreparedInPlaceIngressAdmission,
    abortPreparedAdmission: async set => { aborted.add(set.content_hash); },
    releaseLogicalRetired: async set => { logicalRetained = false; released.add(set.content_hash); },
  };
}

function recoveryOptions(
  record: InPlacePublicationRecord,
  recovered: InPlaceRecoveryIngress,
  initial: (workerSlot: number) => Slot[],
) {
  const candidate = record.candidate_admission;
  const workers = fakeWorkers(candidate, initial);
  const adopted = workers.map(process => serving(process, candidate, candidate.revision, candidate.content_hash));
  const repo = ledger();
  const schedule = scheduler();
  const options = {
    record, active: { operation: { state: 'publishing' } }, repository: repo, ingress: recovered,
    adoptWorkers: async () => adopted, onServingAdopted: () => undefined,
    clock: { now: () => 0 }, scheduler: schedule, drainTimeoutMs: 1000,
  } as unknown as Parameters<typeof recoverInPlacePublication>[0];
  return { options, workers, repo, schedule };
}

const preparedCandidate = (previous: AdmissionSet, candidate: AdmissionSet) => (): Slot[] => [
  slot(previous.revision, previous.content_hash, 'active', previous.admission_sequence),
  slot(candidate.revision, candidate.content_hash, 'prepared', candidate.admission_sequence),
];

describe('in-place publication recovery', () => {
  test('a pending ledger whose cutover already landed resumes to convergence', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const recovered = recoveryIngress({ active: candidate, previous, prepared: null, logicalRetained: true });
    const { options, workers, repo } = recoveryOptions(
      recoveryLedger('cutover_pending', previous, candidate), recovered, preparedCandidate(previous, candidate));
    const outcome = await recoverInPlacePublication(options);
    expect(outcome.kind).toBe('converged');
    expect(repo.states).toEqual(['cutover_confirmed', 'sealed', 'released']);
    expect(workers.every(worker => worker.calls.includes('promote') && worker.calls.includes('seal'))).toBe(true);
    expect([...recovered.released]).toEqual([PREVIOUS_HASH]);
  });

  test('a pending ledger on the same boot is rolled back and degraded', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const recovered = recoveryIngress({ active: previous, previous, prepared: candidate, logicalRetained: false });
    const { options, repo } = recoveryOptions(
      recoveryLedger('cutover_pending', previous, candidate), recovered,
      () => [slot(previous.revision, previous.content_hash, 'active', previous.admission_sequence),
        slot(candidate.revision, candidate.content_hash, 'prepared', candidate.admission_sequence)]);
    const adoptedWith: string[] = [];
    const outcome = await recoverInPlacePublication({
      ...options, onServingAdopted: async (_workers, set) => { adoptedWith.push(set.content_hash); },
    });
    expect(outcome.kind).toBe('degraded');
    expect(adoptedWith).toEqual([PREVIOUS_HASH]);
    expect([...recovered.aborted]).toEqual([CANDIDATE_HASH]);
    expect(repo.states).toEqual(['aborted']);
    expect(repo.finalizeCalls[0]).toMatchObject({
      outcome: 'degraded', error_detail: 'in-place cutover was not committed before master recovery',
    });
  });

  test('a pending ledger on a different ingress boot cannot be rolled back', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const recovered = recoveryIngress({
      active: previous, previous, prepared: candidate, logicalRetained: false, boot: OTHER_BOOT,
    });
    const { options, repo } = recoveryOptions(
      recoveryLedger('cutover_pending', previous, candidate), recovered, () => []);
    const outcome = await recoverInPlacePublication(options);
    expect(outcome.kind).toBe('outcome_unknown');
    expect(repo.states).toEqual([]);
    expect([...recovered.aborted]).toEqual([]);
  });

  test('a confirmed ledger whose workers only prepared is promoted and sealed', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const recovered = recoveryIngress({ active: candidate, previous, prepared: null, logicalRetained: true });
    const { options, workers, repo } = recoveryOptions(
      recoveryLedger('cutover_confirmed', previous, candidate), recovered, preparedCandidate(previous, candidate));
    const outcome = await recoverInPlacePublication(options);
    expect(outcome.kind).toBe('converged');
    expect(workers.every(worker => worker.calls.includes('promote') && worker.calls.includes('seal'))).toBe(true);
    expect(repo.states).toEqual(['sealed', 'released']);
  });

  test('a sealed ledger reclaims and releases the logical retirement', async () => {
    const previous = admission(1, PREVIOUS_HASH, 1);
    const candidate = admission(2, CANDIDATE_HASH, 2);
    const recovered = recoveryIngress({ active: candidate, previous, prepared: null, logicalRetained: true });
    const { options, repo } = recoveryOptions(
      recoveryLedger('sealed', previous, candidate), recovered,
      () => [slot(candidate.revision, candidate.content_hash, 'active', candidate.admission_sequence)]);
    const outcome = await recoverInPlacePublication(options);
    expect(outcome.kind).toBe('converged');
    expect(repo.states).toEqual(['released']);
    expect([...recovered.released]).toEqual([PREVIOUS_HASH]);
    expect(repo.finalizeCalls).toEqual([{ outcome: 'converged', in_place_released: true }]);
  });
});
