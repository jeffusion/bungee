import { kernelMonotonicNowNs } from '../../src/master-runtime/kernel-monotonic-clock';
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWorkerDescriptor } from '../../src/supervision/worker-descriptor';
import { ServingVersionSlotError } from '../../src/config-worker/serving-version-slots';
import { DEFAULT_PUBLICATION_POLICY } from '@jeffusion/bungee-types';
import { WorkerControllerClient, WorkerControllerClientError, type WorkerControllerClientTimers } from '../../src/master-runtime/supervised-worker-client';
import { createConfigWorkerRuntimeController } from '../../src/config-publication';
import { drainWorkers } from '../../src/config-publication/drain-workers';
import {
  deriveWorkerSupervisionCredential,
  deriveWorkerSupervisionSeed,
  hashSupervisionBody,
  MAX_WORKER_RUNTIME_SNAPSHOT_RECORDS,
  signSupervisionMessage,
  WorkerSupervisionHttpServer,
  type ControllerAuthority,
  type WorkerRuntimeSnapshot,
  type WorkerRuntimeSnapshotInput,
} from '../../src/supervision';
import { drainMessage, PLUGIN_CATALOG_HASH, startCurrentMessage } from '../helpers/config-publication-worker-runtime';

const IDENTITY = {
  master_generation: '51000000-0000-4000-8000-000000000001',
  worker_instance_id: '61000000-0000-4000-8000-000000000001',
  worker_slot: 0,
} as const;
const BOOT = '71000000-0000-4000-8000-000000000001';
const KERNEL_BOOT_ID = 'linux:11111111-1111-4111-8111-111111111111';
const AUTHORITY: ControllerAuthority = {
  controller_epoch: 1,
  controller_id: '81000000-0000-4000-8000-000000000001',
};

type RuntimeProvider = (input: WorkerRuntimeSnapshotInput) => WorkerRuntimeSnapshot;

function virtualTimers() {
  let now = 0;
  let nextHandle = 0;
  const pending = new Map<ReturnType<typeof setTimeout>, { readonly due: number; readonly callback: () => void }>();
  const timers = {
    setTimeout(callback: () => void, delayMs: number) {
      const handle = ++nextHandle as unknown as ReturnType<typeof setTimeout>;
      pending.set(handle, { due: now + Math.max(0, delayMs), callback });
      return handle;
    },
    clearTimeout(handle: ReturnType<typeof setTimeout>) { pending.delete(handle); },
  };
  return {
    timers,
    get now() { return now; },
    advance(delayMs: number) {
      now += delayMs;
      while (true) {
        const due = [...pending.entries()].filter(([, timer]) => timer.due <= now).sort(([, left], [, right]) => left.due - right.due)[0];
        if (due === undefined) return;
        pending.delete(due[0]);
        due[1].callback();
      }
    },
  };
}

function record(index: number, padding = '') {
  return {
    state_key: `state-${index}${padding}`,
    upstream_id: `upstream-${index}`,
    circuit_state: 'HEALTHY' as const,
    active_request_count: 0,
    last_used_time: null,
    last_failure_time: null,
    consecutive_failures: 0,
    consecutive_successes: 0,
    health_check_successes: 0,
    health_check_failures: 0,
    recovery_attempt_count: 0,
  };
}

function completeSnapshot(input: WorkerRuntimeSnapshotInput, records = [record(1)]): WorkerRuntimeSnapshot {
  return { schema: 'bungee-worker-runtime-snapshot-v1', ...input, result: { kind: 'complete', records } };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`test timed out after ${ms}ms`)), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function workerFixture(provider: RuntimeProvider = completeSnapshot, options: {
  readonly timers?: WorkerControllerClientTimers;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly leaseDurationMs?: number;
  readonly renewBeforeMs?: number;
  readonly clock?: () => number;
} = {}) {
  const kernelBootId = KERNEL_BOOT_ID;
  const credential = deriveWorkerSupervisionCredential(
    deriveWorkerSupervisionSeed(new Uint8Array(32).fill(9), IDENTITY.master_generation, IDENTITY.worker_instance_id, IDENTITY.worker_slot),
    BOOT,
  );
  let drainStatus: any = null;
  const runtime = {
    async apply(input: any) {
      if (input.command === 'start-current-config-worker' || input.command === 'start-config-worker') {
        return { ok: true as const, message: {
          status: 'config-ready' as const, ...IDENTITY, boot_nonce: BOOT, pid: process.pid,
          revision: input.revision, content_hash: input.content_hash, plugin_catalog_hash: input.plugin_catalog_hash,
          private_port: 41_003, plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [], publication: input.publication,
        } };
      }
      const started = { status: 'worker-draining' as const, ...IDENTITY, boot_nonce: BOOT, pid: process.pid,
        revision: input.revision, content_hash: input.content_hash, plugin_catalog_hash: input.plugin_catalog_hash,
        drain_id: input.drain_id, policy: input.policy, remaining_ms: input.policy.drain_timeout_ms, publication: input.publication };
      drainStatus = { ok: true as const, message: { status: 'worker-drained' as const, ...IDENTITY, boot_nonce: BOOT, pid: process.pid,
        revision: input.revision, content_hash: input.content_hash, plugin_catalog_hash: input.plugin_catalog_hash,
        drain_id: input.drain_id, policy: input.policy,
        boot_id: kernelBootId,
        exit_deadline_ns: (kernelMonotonicNowNs() + BigInt(input.policy.worker_exit_timeout_ms) * 1_000_000n).toString(),
        exit_remaining_ms: input.policy.worker_exit_timeout_ms, cleanup_state: 'pending' as const,
        publication: input.publication } };
      return { ok: true as const, message: started };
    },
    drainStatus() { return drainStatus; },
    async failClosed() {},
  };
  const worker = new WorkerSupervisionHttpServer({ credential, identity: IDENTITY, runtime: runtime as any,
    masterControlPort: 3011, controlPort: 0, runtimeSnapshotProvider: provider, clock: options.clock });
  await worker.listen();
  const client = new WorkerControllerClient({
    baseUrl: `http://127.0.0.1:${worker.port}`,
    credential,
    authority: AUTHORITY,
    timeoutMs: 1_000,
    leaseDurationMs: 5_000,
    renewBeforeMs: 1_000,
    ...options,
  });
  return { credential, worker, client };
}

async function serve(worker: Awaited<ReturnType<typeof workerFixture>>) {
  await worker.client.attach();
  await worker.client.start({ ...startCurrentMessage(), ...IDENTITY });
}

async function stop(worker: Awaited<ReturnType<typeof workerFixture>>) {
  worker.client.disconnect(false);
  await worker.worker.stop();
}

async function realShutdownFixture(options: {
  readonly leaseDurationMs?: number;
  readonly renewBeforeMs?: number;
  readonly timeoutMs?: number;
  readonly fetcher?: typeof fetch;
  readonly clock?: () => number;
  readonly timers?: WorkerControllerClientTimers;
} = {}) {
  const kernelBootId = KERNEL_BOOT_ID;
  const credential = deriveWorkerSupervisionCredential(
    deriveWorkerSupervisionSeed(new Uint8Array(32).fill(10), IDENTITY.master_generation, IDENTITY.worker_instance_id, IDENTITY.worker_slot),
    BOOT,
  );
  let releaseDrain!: () => void;
  let drainStarted!: () => void;
  const drainGate = new Promise<void>((resolve) => { releaseDrain = resolve; });
  const drainReady = new Promise<void>((resolve) => { drainStarted = resolve; });
  let stopCalls = 0;
  let forceCalls = 0;
  let stopCompleted = false;
  let shutdownCalls = 0;
  const runtime = createConfigWorkerRuntimeController({
    pid: process.pid,
    identity: IDENTITY,
    bootNonce: BOOT,
    bootId: kernelBootId,
    lifecycle: {
      async start() {
        return { handle: {}, private_port: 41_004, plugin_runtime_generation: 1,
          plugin_status: { generation: 1, appliedAt: new Date().toISOString(), plugins: [], summary: { total: 0, serving: 0, disabled: 0, degraded: 0, quarantined: 0 } } } as any;
      },
      async stopAccepting() {},
      async drain() { drainStarted(); await drainGate; },
      async stop() {
        if (stopCompleted) return;
        stopCompleted = true;
        stopCalls += 1;
        releaseDrain();
      },
      async forceStop() { forceCalls += 1; releaseDrain(); },
    },
    compileSnapshot: (command) => ({ revision: command.revision, content_hash: command.content_hash, config: { config_version: 4, routes: [] } } as any),
  });
  const worker = new WorkerSupervisionHttpServer({ credential, identity: IDENTITY, runtime,
    masterControlPort: 3011, controlPort: 0, clock: options.clock,
    onShutdown: async () => { shutdownCalls += 1; await runtime.failClosed(); } });
  await worker.listen();
  const client = new WorkerControllerClient({
    baseUrl: `http://127.0.0.1:${worker.port}`, credential, authority: AUTHORITY,
    timeoutMs: options.timeoutMs ?? 500, leaseDurationMs: options.leaseDurationMs ?? 5_000,
    renewBeforeMs: options.renewBeforeMs ?? 1_000,
    fetch: options.fetcher,
    timers: options.timers,
  });
  return { worker, client, credential, drainReady, releaseDrain, get stopCalls() { return stopCalls; },
    get forceCalls() { return forceCalls; }, get shutdownCalls() { return shutdownCalls; } };
}

function runtimeClient(baseUrl: string, fixture: Awaited<ReturnType<typeof workerFixture>>, fetcher?: typeof fetch, sequence = 10_000, timers?: WorkerControllerClientTimers) {
  const client = new WorkerControllerClient({ baseUrl, credential: fixture.credential, authority: AUTHORITY, fetch: fetcher, timers });
  // The primary controller obtained this signed status through the real worker before this observer probes its runtime endpoint.
  (client as any).lastStatus = fixture.client.cachedStatus;
  (client as any).sequence = sequence;
  return client;
}

function drainBody(client: WorkerControllerClient) {
  const status = client.cachedStatus!;
  return { command: 'drain-worker' as const, ...IDENTITY, revision: status.revision!, content_hash: status.content_hash!,
    plugin_catalog_hash: status.plugin_catalog_hash!, publication: null,
    boot_nonce: status.boot_nonce, pid: status.pid,
    drain_id: '92000000-0000-4000-8000-000000000001', policy: DEFAULT_PUBLICATION_POLICY,
    start_boot_id: KERNEL_BOOT_ID,
    start_deadline_ns: (kernelMonotonicNowNs() + BigInt(DEFAULT_PUBLICATION_POLICY.drain_start_timeout_ms) * 1_000_000n).toString() };
}

function assertIdentity(snapshot: WorkerRuntimeSnapshot) {
  expect(snapshot).toMatchObject({
    master_generation: IDENTITY.master_generation,
    worker_instance_id: IDENTITY.worker_instance_id,
    worker_slot: IDENTITY.worker_slot,
    boot_nonce: BOOT,
    pid: process.pid,
    private_port: 41_003,
    revision: 7,
  });
}

describe('worker runtime signed HTTP integration', () => {
  test('keeps supervision leases alive across multiple signed renewals during a real HTTP drain', async () => {
    const clock = virtualTimers();
    const leaseDurationMs = 4_000;
    const renewBeforeMs = 1_000;
    let leaseResponses = 0;
    let leaseResponse = Promise.withResolvers<void>();
    const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (new URL(String(input)).pathname === '/__supervision/lease' && response.ok) {
        leaseResponses += 1;
        leaseResponse.resolve();
      }
      return response;
    }) as typeof fetch;
    const epoch = Date.now();
    const fixture = await realShutdownFixture({ leaseDurationMs, renewBeforeMs, fetcher, timers: clock.timers });
    const wall = spyOn(Date, 'now').mockImplementation(() => epoch + clock.now);
    const monotonic = spyOn(performance, 'now').mockImplementation(() => clock.now);
    const states: WorkerControllerClient['state'][] = [];
    const unsubscribe = fixture.client.subscribeControlState((state) => states.push(state));
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      const command = { ...drainBody(fixture.client), policy: {
        drain_start_timeout_ms: 1_000, drain_timeout_ms: 15_000, worker_exit_timeout_ms: 5_000,
      } };
      const started = await fixture.client.command(command);
      expect(started.evidence).toMatchObject({ kind: 'draining', message: { drain_id: command.drain_id, policy: command.policy } });
      await fixture.drainReady;
      const baselineLeases = leaseResponses;
      await withTimeout((async () => {
        for (let renewal = 0; renewal < 4; renewal += 1) {
          leaseResponse = Promise.withResolvers<void>();
          clock.advance(leaseDurationMs - renewBeforeMs - 1);
          expect((await fixture.client.status()).phase).toBe('draining');
          expect(leaseResponses).toBe(baselineLeases + renewal);
          clock.advance(1);
          await leaseResponse.promise;
          // Status queues behind the renewal, so the signed reply has been accepted.
          expect((await fixture.client.status()).phase).toBe('draining');
          expect(leaseResponses).toBe(baselineLeases + renewal + 1);
        }
      })(), 3_000);
      await fixture.client.lease();
      expect(leaseResponses).toBe(baselineLeases + 5);
      expect(states).not.toContain('recovering');
      fixture.releaseDrain();
      let finalStatus = await fixture.client.status();
      for (let attempt = 0; attempt < 50 && finalStatus.evidence.kind !== 'drained'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        finalStatus = await fixture.client.status();
      }
      expect(finalStatus.evidence).toMatchObject({ kind: 'drained', message: { drain_id: command.drain_id, policy: command.policy } });
    } finally {
      unsubscribe();
      fixture.client.disconnect(false);
      monotonic.mockRestore();
      wall.mockRestore();
      await fixture.worker.stop();
    }
  });

  test('continues the same drain task when the HTTP ACK is lost and confirms it by signed status', async () => {
    const clock = virtualTimers();
    const requestTimeoutMs = 120;
    let drainRequests = 0;
    const delayedFetch: typeof fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const response = await fetch(input, init);
      const url = new URL(String(input));
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as any : null;
      if (url.pathname === '/__supervision/command' && body?.body?.command === 'drain-worker') {
        drainRequests += 1;
        // Deliver the command over HTTP, then let the client's deadline expire before it sees the ACK.
        clock.advance(requestTimeoutMs);
      }
      return response;
    }) as typeof fetch;
    const fixture = await realShutdownFixture({ timeoutMs: requestTimeoutMs, fetcher: delayedFetch, timers: clock.timers });
    const monotonic = spyOn(performance, 'now').mockImplementation(() => clock.now);
    const listeners = new Set<(message: unknown) => void>();
    const exits = new Set<(evidence: { readonly exited: true; readonly pid: number }) => void>();
    const terminations: string[] = [];
    let stopPolling = false;
    const currentPid = process.pid;
    let lastDrain: any = null;
    const workerProcess = {
      slot: IDENTITY.worker_slot, identity: IDENTITY, pid: currentPid, kernelBootId: KERNEL_BOOT_ID,
      async drainStatus() {
        const current = await fixture.client.status();
        const evidence = current.evidence;
        if (evidence.kind === 'draining' || evidence.kind === 'drained' || evidence.kind === 'drain-failed') {
          lastDrain = evidence.message;
          return evidence.message as any;
        }
        return null;
      },
      async send(message: any) {
        try {
          const status = await fixture.client.command(message);
          if (status.evidence.message) {
            if (status.evidence.message.status === 'worker-drained' || status.evidence.message.status === 'worker-drain-failed') lastDrain = status.evidence.message;
            for (const listener of listeners) listener(status.evidence.message);
          }
        } catch (error) {
          void (async () => {
            while (!stopPolling) {
              const status = await fixture.client.status();
              if (status.evidence.message) for (const listener of listeners) listener(status.evidence.message);
              if (status.evidence.kind === 'drained' || status.evidence.kind === 'drain-failed') return;
              await new Promise((resolve) => setTimeout(resolve, 15));
            }
          })();
          throw error;
        }
      },
      subscribeMessage(listener: (message: unknown) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      subscribeExit(listener: (evidence: { readonly exited: true; readonly pid: number }) => void) { exits.add(listener); return () => exits.delete(listener); },
      async terminate(mode: 'graceful' | 'force', timeoutMs?: number, deadline?: any) {
        terminations.push(mode);
        const finalStatus = await fixture.client.status();
        if (finalStatus.evidence.message?.status === 'worker-drained' || finalStatus.evidence.message?.status === 'worker-drain-failed') {
          lastDrain = finalStatus.evidence.message;
        }
        if (deadline !== undefined && lastDrain !== null) {
          expect(deadline.exit_deadline_ns).toBe(lastDrain.exit_deadline_ns);
          expect(timeoutMs).toBeGreaterThanOrEqual(lastDrain.exit_remaining_ms);
        }
        await fixture.client.shutdown(timeoutMs);
        for (const listener of exits) listener({ exited: true, pid: currentPid,
          ...(lastDrain === null ? {} : { terminalDrain: { ...lastDrain,
            exit_remaining_ms: Math.max(1, lastDrain.exit_remaining_ms - 1), cleanup_state: 'success' } }) });
      },
    };
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      const cached = fixture.client.cachedStatus!;
      const policy = { drain_start_timeout_ms: 3_000, drain_timeout_ms: 5_000, worker_exit_timeout_ms: 3_000 };
      const worker = { process: workerProcess, boot_nonce: BOOT, revision: cached.revision!, content_hash: cached.content_hash!,
        plugin_catalog_hash: cached.plugin_catalog_hash!, publication: null, private_port: cached.private_port! };
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => { startedResolve = resolve; });
      workerProcess.subscribeMessage((message: any) => { if (message.status === 'worker-draining') startedResolve(); });
      const drainPromise = drainWorkers([worker], { schedule(delayMs, callback) {
        const timer = setTimeout(callback, delayMs);
        return { cancel: () => clearTimeout(timer) };
      } }, policy);
      await started;
      expect(drainRequests).toBeGreaterThanOrEqual(1);
      expect(terminations).toEqual([]);
      const active = await fixture.client.status();
      expect(active.evidence.kind).toBe('draining');
      const currentDrain = active.evidence.message;
      if (currentDrain?.status !== 'worker-draining') throw new Error(`unexpected signed drain status: ${JSON.stringify(active.evidence)}`);
      expect(currentDrain.remaining_ms).toBeLessThan(policy.drain_timeout_ms);
      expect(currentDrain).toMatchObject({ drain_id: expect.any(String), policy, remaining_ms: expect.any(Number) });
      fixture.releaseDrain();
      const evidence = await drainPromise;
      expect(evidence[0]?.acknowledgementFailure).toBeNull();
      expect(evidence[0]?.exitEvidence).toMatchObject({ exited: true, pid: currentPid,
        terminalDrain: { status: 'worker-drained', cleanup_state: 'success' } });
      expect(terminations).toEqual(['graceful']);
    } finally {
      stopPolling = true;
      monotonic.mockRestore();
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  });

  test('defers lease renewal during the C control window and resumes after the drain ACK', async () => {
    const clock = virtualTimers();
    let leaseRequests = 0, leaseResponses = 0;
    const secondLeaseCompleted = Promise.withResolvers<void>();
    const leaseDurationMs = 4_000, renewBeforeMs = 1_000;
    const fetcher: typeof fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/__supervision/lease') {
        leaseRequests += 1;
        const response = await fetch(input, init);
        if (response.ok && ++leaseResponses >= 2) secondLeaseCompleted.resolve();
        return response;
      }
      if (path === '/__supervision/command' && typeof init?.body === 'string'
        && (JSON.parse(init.body) as any).body?.command === 'drain-worker') {
        // Cross the ordinary renewal point, not lease expiry or the command deadline.
        clock.advance(leaseDurationMs - renewBeforeMs + 30);
        expect(leaseRequests).toBe(1);
      }
      return fetch(input, init);
    }) as typeof fetch;
    const epoch = Date.now();
    const fixture = await realShutdownFixture({ leaseDurationMs, renewBeforeMs, timeoutMs: 4_000, fetcher, timers: clock.timers });
    const wall = spyOn(Date, 'now').mockImplementation(() => epoch + clock.now);
    const monotonic = spyOn(performance, 'now').mockImplementation(() => clock.now);
    const states: WorkerControllerClient['state'][] = [];
    const unsubscribe = fixture.client.subscribeControlState((state) => states.push(state));
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      const drain = await withTimeout(fixture.client.drain(drainBody(fixture.client)), 2_000);
      expect(drain.phase).toBe('draining');
      clock.advance(1);
      await withTimeout(secondLeaseCompleted.promise, 1_500);
      const status = await withTimeout(fixture.client.status(), 1_000);
      expect(status.phase).toBe('draining');
      expect(leaseResponses).toBeGreaterThanOrEqual(2);
      expect(fixture.client.state).toBe('attached');
      expect(states).not.toContain('recovering');
    } finally {
      unsubscribe();
      await fixture.client.shutdown().catch(() => undefined);
      fixture.client.disconnect(false);
      monotonic.mockRestore();
      wall.mockRestore();
      await fixture.worker.stop();
    }
  });

  test('reports D timeout after explicit HTTP force-stop and preserves drain failure through shutdown', async () => {
    const fixture = await realShutdownFixture();
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      const command = { ...drainBody(fixture.client), policy: {
        drain_start_timeout_ms: 1_000, drain_timeout_ms: 1_000, worker_exit_timeout_ms: 1_000,
      } };
      const started = await fixture.client.command(command);
      expect(started.evidence).toMatchObject({ kind: 'draining', message: { drain_id: command.drain_id } });
      await fixture.drainReady;
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const timedOut = await fixture.client.status();
      expect(timedOut.evidence).toMatchObject({ kind: 'drain-failed', message: {
        drain_id: command.drain_id, error_code: 'timeout', policy: command.policy,
      } });
      expect(fixture.forceCalls).toBe(1);
      expect(fixture.shutdownCalls).toBe(0);
      await fixture.client.shutdown();
      for (let attempt = 0; attempt < 50 && fixture.shutdownCalls === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(fixture.stopCalls).toBe(1);
      expect(fixture.shutdownCalls).toBe(1);
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('preempts the queued second renewal for drain and resumes lease renewal afterwards', async () => {
    const clock = virtualTimers();
    let renewalAttempts = 0;
    let drainRequests = 0;
    let holdRenewals = false;
    let firstAttemptEntered!: () => void;
    let firstAttemptSettled!: () => void;
    let secondAttemptEntered!: () => void;
    let secondAttemptSettled!: () => void;
    let drainEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstAttemptEntered = resolve; });
    const firstSettled = new Promise<void>((resolve) => { firstAttemptSettled = resolve; });
    const secondEntered = new Promise<void>((resolve) => { secondAttemptEntered = resolve; });
    const secondSettled = new Promise<void>((resolve) => { secondAttemptSettled = resolve; });
    const drainRequestEntered = new Promise<void>((resolve) => { drainEntered = resolve; });
    const states: string[] = [];
    const renewalTransport: typeof fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (holdRenewals && path === '/__supervision/lease') {
        renewalAttempts += 1;
        const entered = renewalAttempts === 1 ? firstAttemptEntered : secondAttemptEntered;
        const settled = renewalAttempts === 1 ? firstAttemptSettled : secondAttemptSettled;
        entered();
        return await new Promise<Response>((_, reject) => {
          const abort = () => { settled(); reject(new DOMException('cancelled', 'AbortError')); };
          init?.signal?.addEventListener('abort', abort, { once: true });
          if (init?.signal?.aborted) abort();
        });
      }
      if (path === '/__supervision/command' && typeof init?.body === 'string'
        && (JSON.parse(init.body) as any).body?.command === 'drain-worker') drainRequests += 1;
      if (drainRequests === 1) drainEntered();
      return fetch(input, init);
    }) as typeof fetch;
    const fixture = await workerFixture(completeSnapshot, {
      timers: clock.timers, fetch: renewalTransport, timeoutMs: 5_000, leaseDurationMs: 60_000, renewBeforeMs: 1_000,
    });
    const unsubscribe = fixture.client.subscribeControlState((state) => states.push(state));
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      holdRenewals = true;
      const renewal = fixture.client.lease().catch((error) => error);
      await firstEntered;
      clock.advance(5_000);
      await firstSettled;
      await secondEntered;
      const drain = fixture.client.drain(drainBody(fixture.client));
      await drainRequestEntered;
      await withTimeout(drain, 100);
      await secondSettled;
      expect(await renewal).toMatchObject({ code: 'timeout' });
      expect({ renewalAttempts, drainRequests, blockedStates: states.filter((state) => state === 'unavailable' || state === 'recovering') })
        .toEqual({ renewalAttempts: 2, drainRequests: 1, blockedStates: [] });
      const attemptsAfterDrain = renewalAttempts;
      clock.advance(60_000);
      for (let attempt = 0; attempt < 8; attempt += 1) await Promise.resolve();
      expect(renewalAttempts).toBe(attemptsAfterDrain + 1);
    } finally {
      unsubscribe();
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 3_000);

  test('does not accept an already-served lease response after drain cancellation', async () => {
    const clock = virtualTimers();
    let holdRenewals = false;
    let leaseResponseReady!: () => void;
    const leaseReady = new Promise<void>((resolve) => { leaseResponseReady = resolve; });
    let releaseLateResponse!: () => void;
    let bodyCancelled!: () => void;
    const lateBodyCancelled = new Promise<void>((resolve) => { bodyCancelled = resolve; });
    let bodyCancels = 0;
    let renewalRequests = 0;
    let lateResponse: Response | undefined;
    const fetcher: typeof fetch = (async (input, init) => {
      if (holdRenewals && new URL(String(input)).pathname === '/__supervision/lease') {
        renewalRequests += 1;
        const upstream = await fetch(input, init);
        const bytes = new Uint8Array(await upstream.arrayBuffer());
        const body = new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(bytes); controller.close(); },
          cancel() { bodyCancels += 1; bodyCancelled(); },
        });
        lateResponse = new Response(body, { status: upstream.status, headers: { 'content-type': 'application/json' } });
        leaseResponseReady();
        return await new Promise<Response>((resolve) => {
          releaseLateResponse = () => resolve(lateResponse!);
        });
      }
      return fetch(input, init);
    }) as typeof fetch;
    const fixture = await workerFixture(completeSnapshot, {
      timers: clock.timers, fetch: fetcher, timeoutMs: 5_000, leaseDurationMs: 60_000, renewBeforeMs: 1_000,
    });
    const states: string[] = [];
    const unsubscribe = fixture.client.subscribeControlState((state) => states.push(state));
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      holdRenewals = true;
      const before = fixture.client.cachedStatus;
      const renewal = fixture.client.lease().catch((error) => error);
      await leaseReady;
      const drain = await withTimeout(fixture.client.drain(drainBody(fixture.client)), 100);
      const afterDrain = fixture.client.cachedStatus;
      const stateAfterDrain = fixture.client.state;
      releaseLateResponse();
      await lateBodyCancelled;
      expect(await renewal).toMatchObject({ code: 'timeout' });
      expect(bodyCancels).toBe(1);
      expect(renewalRequests).toBe(1);
      expect(fixture.client.cachedStatus).toBe(afterDrain);
      expect(afterDrain).not.toBe(before);
      expect(drain.phase).toBe('draining');
      expect(fixture.client.state).toBe(stateAfterDrain);
      expect(states.filter((state) => state === 'unavailable' || state === 'recovering')).toEqual([]);
    } finally {
      releaseLateResponse?.();
      unsubscribe();
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 3_000);

  test('cancels a supervision response reader locally before drain', async () => {
    const clock = virtualTimers();
    let holdRenewals = false;
    let leaseResponseReady!: () => void;
    let bodyCancelled!: () => void;
    const leaseReady = new Promise<void>((resolve) => { leaseResponseReady = resolve; });
    const readerCancelled = new Promise<void>((resolve) => { bodyCancelled = resolve; });
    let bodyCancels = 0;
    const fetcher: typeof fetch = (async (input, init) => {
      if (holdRenewals && new URL(String(input)).pathname === '/__supervision/lease') {
        const upstream = await fetch(input, init);
        await upstream.arrayBuffer();
        const reader = {
          read: () => {
            leaseResponseReady();
            return new Promise<ReadableStreamReadResult<Uint8Array>>(() => undefined);
          },
          cancel: () => { bodyCancels += 1; bodyCancelled(); },
        };
        return { ok: true, status: 200, body: { getReader: () => reader, cancel: reader.cancel } } as unknown as Response;
      }
      return fetch(input, init);
    }) as typeof fetch;
    const fixture = await workerFixture(completeSnapshot, {
      timers: clock.timers, fetch: fetcher, timeoutMs: 5_000, leaseDurationMs: 60_000, renewBeforeMs: 1_000,
    });
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      holdRenewals = true;
      const renewal = fixture.client.lease().catch((error) => error);
      await leaseReady;
      const drain = await withTimeout(fixture.client.drain(drainBody(fixture.client)), 100);
      await withTimeout(readerCancelled, 100);
      expect(await renewal).toMatchObject({ code: 'timeout' });
      expect(bodyCancels).toBe(1);
      expect(drain.phase).toBe('draining');
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 3_000);

  test('fails closed on an expired undelivered lease and keeps shutdown reachable', async () => {
    let workerNow = Date.now();
    const fixture = await workerFixture(completeSnapshot, {
      timeoutMs: 5_000, leaseDurationMs: 5_000, renewBeforeMs: 1_000, clock: () => workerNow,
    });
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      workerNow += 6_000;
      await expect(fixture.client.drain(drainBody(fixture.client))).rejects.toMatchObject({ code: 'http' });
      await expect(fixture.client.shutdown()).resolves.toMatchObject({ phase: 'stopped' });
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 3_000);

  test('rejects invalid start and drain entry points without stopping later lease renewal', async () => {
    const fixture = await workerFixture();
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      await expect(fixture.client.drain(startCurrentMessage() as any)).rejects.toMatchObject({ code: 'protocol' });
      await expect(fixture.client.start(drainMessage() as any)).rejects.toMatchObject({ code: 'protocol' });
      await expect(fixture.client.lease()).resolves.toMatchObject({ phase: 'serving' });
      await expect(fixture.client.lease()).resolves.toMatchObject({ phase: 'serving' });
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('does not execute a scheduled recovery attach after drain', async () => {
    const clock = virtualTimers();
    let holdRenewals = false;
    let renewalAttempts = 0;
    let challengeRequests = 0;
    let secondAttemptEntered!: () => void;
    let recoveryScheduled!: () => void;
    const secondAttempt = new Promise<void>((resolve) => { secondAttemptEntered = resolve; });
    const recoveryTimer = new Promise<void>((resolve) => { recoveryScheduled = resolve; });
    const timers = {
      setTimeout(callback: () => void, delayMs: number) {
        if (delayMs === 250) recoveryScheduled();
        return clock.timers.setTimeout(callback, delayMs);
      },
      clearTimeout: clock.timers.clearTimeout,
    };
    const fetcher: typeof fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (holdRenewals && path === '/__supervision/challenge') challengeRequests += 1;
      if (holdRenewals && path === '/__supervision/lease') {
        renewalAttempts += 1;
        if (renewalAttempts === 2) secondAttemptEntered();
        throw new Error('renewal transport unavailable');
      }
      return fetch(input, init);
    }) as typeof fetch;
    const fixture = await workerFixture(completeSnapshot, {
      timers, fetch: fetcher, timeoutMs: 5_000, leaseDurationMs: 5_000, renewBeforeMs: 1_000,
    });
    const states: string[] = [];
    const unsubscribe = fixture.client.subscribeControlState((state) => states.push(state));
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      holdRenewals = true;
      clock.advance(4_000);
      await secondAttempt;
      await recoveryTimer;
      const stateCountBeforeDrain = states.length;
      await fixture.client.drain(drainBody(fixture.client));
      clock.advance(250);
      expect(challengeRequests).toBe(0);
      expect(renewalAttempts).toBe(2);
      expect(states.slice(stateCountBeforeDrain)).not.toContain('recovering');
      expect(states.slice(stateCountBeforeDrain)).not.toContain('unavailable');
    } finally {
      unsubscribe();
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 3_000);

  test('returns a signed serving snapshot and serializes concurrent status/runtime calls without a sequence fork', async () => {
    const fixture = await workerFixture();
    try {
      await serve(fixture);
      const [status, snapshot] = await Promise.all([fixture.client.status(), fixture.client.runtimeSnapshot()]);
      expect(status.phase).toBe('serving');
      expect(status.frozen).toBeFalse();
      expect(snapshot.result).toEqual({ kind: 'complete', records: [record(1)] });
      assertIdentity(snapshot);
    } finally {
      await stop(fixture);
    }
  }, 5_000);

  test('refuses runtime snapshots before serving and after its lease is frozen', async () => {
    const fixture = await workerFixture();
    try {
      await fixture.client.attach();
      await expect(fixture.client.runtimeSnapshot()).rejects.toMatchObject({ code: 'http' });

      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      const expired = signSupervisionMessage({
        protocol: 'bungee-supervision-v1', kind: 'lease', direction: 'controller-to-process',
        ...fixture.credential.identity, ...AUTHORITY, sequence: 999, request_id: randomUUID(), lease_expires_at: Date.now() + 20,
      }, fixture.credential);
      const response = await fetch(`http://127.0.0.1:${fixture.worker.port}/__supervision/lease`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(expired),
      });
      expect(response.status).toBe(200);
      await Bun.sleep(40);
      await expect(fixture.client.runtimeSnapshot()).rejects.toMatchObject({ code: 'http' });
    } finally {
      await stop(fixture);
    }
  }, 5_000);

  test('converts record and byte overflows while preserving the complete worker identity', async () => {
    for (const provider of [
      (input: WorkerRuntimeSnapshotInput) => completeSnapshot(input, Array.from({ length: MAX_WORKER_RUNTIME_SNAPSHOT_RECORDS + 1 }, (_, index) => record(index))),
      (input: WorkerRuntimeSnapshotInput) => completeSnapshot(input, Array.from({ length: 500 }, (_, index) => record(index, 'x'.repeat(600)))),
    ] satisfies RuntimeProvider[]) {
      const fixture = await workerFixture(provider);
      try {
        await serve(fixture);
        const snapshot = await fixture.client.runtimeSnapshot();
        expect(snapshot.result.kind).toBe('overflow');
        assertIdentity(snapshot);
      } finally {
        await stop(fixture);
      }
    }
  });

  test('rejects signed runtime replies with wrong authority, correlation, body hash, or full identity, plus a bad MAC', async () => {
    const fixture = await workerFixture();
    const proxyFor = (mode: string) => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
      const upstream = await fetch(`http://127.0.0.1:${fixture.worker.port}${new URL(request.url).pathname}`, {
        method: request.method, headers: request.headers, body: request.body,
      });
      if (new URL(request.url).pathname !== '/__supervision/runtime') return upstream;
      if (!upstream.ok) return upstream;
      const value = await upstream.json() as { message: any; body: WorkerRuntimeSnapshot };
      const message = { ...value.message };
      if (mode === 'authority') Object.assign(message, { controller_epoch: 2, controller_id: '82000000-0000-4000-8000-000000000001' });
      if (mode === 'correlation') message.request_id = '82000000-0000-4000-8000-000000000002';
      if (mode === 'identity') value.body = { ...value.body, worker_instance_id: '62000000-0000-4000-8000-000000000001' };
      if (mode === 'bodyhash') message.body_hash = hashSupervisionBody(null);
      const { mac: _mac, ...unsigned } = message;
      const signed = mode === 'bad-mac'
        ? { ...message, mac: `hmac-sha256:${'0'.repeat(64)}` }
        : signSupervisionMessage({ ...unsigned, body_hash: mode === 'bodyhash' ? message.body_hash : hashSupervisionBody(value.body) }, fixture.credential);
      return Response.json({ message: signed, body: value.body });
    } });
    try {
      await serve(fixture);
      for (const [index, mode] of ['authority', 'correlation', 'bodyhash', 'identity', 'bad-mac'].entries()) {
        const proxy = proxyFor(mode);
        const client = runtimeClient(`http://127.0.0.1:${proxy.port}`, fixture, undefined, 10_000 + index);
        try {
          if (mode === 'bad-mac') await expect(client.runtimeSnapshot()).rejects.toThrow('MAC');
          else await expect(client.runtimeSnapshot()).rejects.toMatchObject({ code: 'protocol' });
        } finally {
          client.disconnect(false);
          await proxy.stop(true);
        }
      }
    } finally {
      await stop(fixture);
    }
  });

  test('rejects duplicate JSON and oversized runtime response bodies over real loopback HTTP', async () => {
    const fixture = await workerFixture();
    const proxyFor = (mode: 'duplicate' | 'oversize') => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
      if (new URL(request.url).pathname === '/__supervision/runtime' && mode === 'duplicate') {
        return new Response('{"message":{},"message":{}}', { headers: { 'content-type': 'application/json' } });
      }
      if (new URL(request.url).pathname === '/__supervision/runtime' && mode === 'oversize') {
        return new Response('x'.repeat(256 * 1024 + 1), { headers: { 'content-type': 'application/json' } });
      }
      return fetch(`http://127.0.0.1:${fixture.worker.port}${new URL(request.url).pathname}`, {
        method: request.method, headers: request.headers, body: request.body,
      });
    } });
    try {
      await serve(fixture);
      for (const [mode, code] of [['duplicate', 'protocol'], ['oversize', 'response_too_large']] as const) {
        const proxy = proxyFor(mode);
        const client = runtimeClient(`http://127.0.0.1:${proxy.port}`, fixture);
        try {
          await expect(client.runtimeSnapshot()).rejects.toMatchObject({ code });
        } finally {
          client.disconnect(false);
          await proxy.stop(true);
        }
      }
    } finally {
      await stop(fixture);
    }
  });

  test('uses one 750ms absolute runtime deadline across queue waiting and does not retry', async () => {
    const fixture = await workerFixture();
    const clock = virtualTimers();
    const originalNow = Date.now, epoch = originalNow();
    let runtimeRequests = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: (() => void)[] = [];
    const firstStarted = new Promise<void>(resolve => { started[0] = resolve; });
    const secondStarted = new Promise<void>(resolve => { started[1] = resolve; });
    const responses: Promise<Response>[] = [];
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
      const response = (async () => {
        if (new URL(request.url).pathname === '/__supervision/runtime') {
          started[runtimeRequests++]?.();
          await gate;
        }
        return fetch(`http://127.0.0.1:${fixture.worker.port}${new URL(request.url).pathname}`, {
          method: request.method, headers: request.headers, body: request.body,
        });
      })();
      responses.push(response);return response;
    } });
    const client = runtimeClient(`http://127.0.0.1:${proxy.port}`, fixture, undefined, 10_000, clock.timers);
    try {
      await serve(fixture);
      Date.now = () => epoch + clock.now;
      let firstSettled = false, queuedSettled = false;
      const first = client.runtimeSnapshot().catch(error => error).then(value => { firstSettled = true;return value; });
      await withTimeout(firstStarted, 1_200);
      clock.advance(250);
      const queued = client.runtimeSnapshot().catch(error => error).then(value => { queuedSettled = true;return value; });
      clock.advance(499);await Bun.sleep(0);
      expect(firstSettled).toBe(false);expect(queuedSettled).toBe(false);expect(runtimeRequests).toBe(1);
      clock.advance(1);
      expect(await withTimeout(first, 1_200)).toMatchObject({ code: 'timeout' });
      await withTimeout(secondStarted, 1_200);
      clock.advance(249);await Bun.sleep(0);
      expect(queuedSettled).toBe(false);
      clock.advance(1);
      expect(await withTimeout(queued, 1_200)).toMatchObject({ code: 'timeout' });
      expect(runtimeRequests).toBe(2);
    } finally {
      Date.now = originalNow;
      release();await Promise.allSettled(responses);
      client.disconnect(false);
      await proxy.stop(true);
      await stop(fixture);
    }
  }, 5_000);

  test('times out, aborts, disconnects, and releases a body resolved after a hostile transport ignores AbortSignal', async () => {
    const fixture = await workerFixture();
    const clock = virtualTimers();
    const originalNow = Date.now, epoch = originalNow();
    let resolveLate: ((response: Response) => void) | undefined;
    let closeLate: (() => void) | undefined;
    let lateResolved = false;
    let bodyCancels = 0;
    const started = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
    const lateBody = new ReadableStream<Uint8Array>({
      start(controller) { closeLate = () => { try { controller.close(); } catch {} }; },
      cancel() { bodyCancels += 1; cancelled.resolve(); },
    });
    const hostileFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/__supervision/runtime')) return fetch(input, init);
      // hostile fetch is intentional: a real network peer cannot reliably be made to ignore AbortSignal and resolve late.
      return new Promise<Response>((resolve) => { resolveLate = resolve; started.resolve(); });
    }) as typeof fetch;
    const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, hostileFetch, 10_000, clock.timers);
    try {
      await serve(fixture);
      Date.now = () => epoch + clock.now;
      let settled = false;
      const pending = client.runtimeSnapshot().catch(error => error).then(value => { settled = true; return value; });
      await withTimeout(started.promise, 1_200);
      clock.advance(749); await Bun.sleep(0);
      expect(settled).toBe(false);
      clock.advance(1);
      const outcome = await withTimeout(pending, 1_200);
      expect(outcome).toMatchObject({ code: 'timeout' });
      client.disconnect(false);
      if (!lateResolved) {
        resolveLate?.(new Response(lateBody));
        lateResolved = true;
      }
      await withTimeout(cancelled.promise, 1_200);
      expect(bodyCancels).toBe(1);
    } finally {
      Date.now = originalNow;
      client.disconnect(false);
      if (!lateResolved) resolveLate?.(new Response(lateBody));
      closeLate?.();
      await stop(fixture);
    }
  }, 3_000);

  test('does not let expired runtime probes bypass a pending control request or add per-probe delay after it releases', async () => {
    const fixture = await workerFixture();
    const clock = virtualTimers();
    const originalNow = Date.now, epoch = originalNow();
    let releaseControl!: () => void;
    let controlStarted!: () => void;
    const controlGate = new Promise<void>((resolve) => { releaseControl = resolve; });
    const controlReady = new Promise<void>((resolve) => { controlStarted = resolve; });
    let runtimeRequests = 0;
    let leaseRequests = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === '/__supervision/status') {
        controlStarted();
        await controlGate;
      }
      if (path === '/__supervision/runtime') runtimeRequests += 1;
      if (path === '/__supervision/lease') leaseRequests += 1;
      return fetch(input, init);
    }) as typeof fetch;
    const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, fetcher, 10_000, clock.timers);
    try {
      await serve(fixture);
      Date.now = () => epoch + clock.now;
      const control = client.status();
      await controlReady;
      let settled = 0;
      const expired = Array.from({ length: 8 }, () => client.runtimeSnapshot().catch(error => error)
        .then(value => { settled += 1; return value; }));
      const laterControl = client.lease();
      clock.advance(749); await Bun.sleep(0);
      expect(settled).toBe(0);
      clock.advance(1);
      expect(runtimeRequests).toBe(0);
      expect(leaseRequests).toBe(0);
      expect((client as any).sequence).toBe(10_001);
      const releasedAt = performance.now();
      releaseControl();
      await control;
      expect((await Promise.all(expired)).every((error: any) => error?.code === 'timeout')).toBeTrue();
      await withTimeout(laterControl, 700);
      expect(leaseRequests).toBe(1);
      expect(performance.now() - releasedAt).toBeLessThan(500);
      await client.drain(drainBody(client));
    } finally {
      Date.now = originalNow;
      releaseControl?.();
      client.disconnect(false);
      await stop(fixture);
    }
  }, 5_000);

  test('releases the control lane when runtime fetch, read, or cleanup never settles', async () => {
    for (const mode of ['fetch', 'read', 'cancel'] as const) {
      const fixture = await workerFixture();
      const clock = virtualTimers();
      const originalNow = Date.now, epoch = originalNow();
      const blocked = Promise.withResolvers<void>();
      const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith('/__supervision/runtime')) return fetch(input, init);
        if (mode === 'fetch') { blocked.resolve(); return new Promise<Response>(() => undefined); }
        const reader = {
          read: () => new Promise<ReadableStreamReadResult<Uint8Array>>(() => { blocked.resolve(); }),
          cancel: () => mode === 'cancel' ? new Promise<void>(() => undefined) : undefined,
        };
        return Promise.resolve({ ok: true, status: 200, body: { getReader: () => reader } } as unknown as Response);
      }) as typeof fetch;
      const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, fetcher, 10_000, clock.timers);
      try {
        await serve(fixture);
        Date.now = () => epoch + clock.now;
        let settled = false;
        const pending = client.runtimeSnapshot().catch(error => error).then(value => { settled = true; return value; });
        await withTimeout(blocked.promise, 1_200);
        clock.advance(749); await Bun.sleep(0);
        expect(settled).toBe(false);
        clock.advance(1);
        const error = await withTimeout(pending, 1_200);
        expect(error).toMatchObject({ code: 'timeout' });
        await withTimeout(client.status(), 700);
        await withTimeout(client.lease(), 700);
        await withTimeout(client.drain(drainBody(client)), 700);
      } finally {
        Date.now = originalNow;
        client.disconnect(false);
        await stop(fixture);
      }
    }
  });

  test('fences a late valid high-sequence runtime reply around normal status reads', async () => {
    const fixture = await workerFixture();
    const clock = virtualTimers();
    const originalNow = Date.now, epoch = originalNow();
    let release!: () => void;
    let lateReady!: () => void;
    const ready = new Promise<void>((resolve) => { lateReady = resolve; });
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/__supervision/runtime')) return fetch(input, init);
      const upstream = await fetch(input, init);
      const value = await upstream.json() as { message: any; body: WorkerRuntimeSnapshot };
      const { mac: _mac, ...unsigned } = value.message;
      const message = signSupervisionMessage({ ...unsigned, sequence: 20_000, body_hash: hashSupervisionBody(value.body) }, fixture.credential);
      lateReady();
      return new Promise<Response>((resolve) => { release = () => resolve(Response.json({ message, body: value.body })); });
    }) as typeof fetch;
    const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, fetcher, 10_000, clock.timers);
    try {
      await serve(fixture);
      Date.now = () => epoch + clock.now;
      let settled = false;
      const late = client.runtimeSnapshot().catch(error => error).then(value => { settled = true; return value; });
      await withTimeout(ready, 1_200);
      clock.advance(749); await Bun.sleep(0);
      expect(settled).toBe(false);
      clock.advance(1);
      expect(await withTimeout(late, 1_200)).toMatchObject({ code: 'timeout' });
      await client.status();
      const watermark = (client as any).statusSequence;
      const cached = client.cachedStatus;
      release();
      await Bun.sleep(0);
      expect((client as any).statusSequence).toBe(watermark);
      expect(client.cachedStatus).toBe(cached);
      await client.status();
    } finally {
      Date.now = originalNow;
      release?.();
      client.disconnect(false);
      await stop(fixture);
    }
  }, 5_000);

  test('fences abort, stop, and deadline in the fetch-to-accept microtask handoff', async () => {
    for (const mode of ['abort', 'stop', 'deadline'] as const) {
      const fixture = await workerFixture();
      const originalNow = Date.now;
      let releaseRead!: () => void;
      let interstice!: () => void;
      let ready!: () => void;
      let finalReadReady!: () => void;
      const responseReady = new Promise<void>((resolve) => { ready = resolve; });
      const finalRead = new Promise<void>((resolve) => { finalReadReady = resolve; });
      const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith('/__supervision/runtime')) return fetch(input, init);
        const upstream = await fetch(input, init);
        const value = await upstream.json() as { message: any; body: WorkerRuntimeSnapshot };
        const { mac: _mac, ...unsigned } = value.message;
        const message = signSupervisionMessage({ ...unsigned, sequence: 20_000, body_hash: hashSupervisionBody(value.body) }, fixture.credential);
        const bytes = new TextEncoder().encode(JSON.stringify({ message, body: value.body }));
        let reads = 0;
        const reader = {
          read: () => reads++ === 0
            ? Promise.resolve({ done: false, value: bytes } as ReadableStreamReadResult<Uint8Array>)
            : new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
            releaseRead = () => {
              resolve({ done: true, value: undefined });
              queueMicrotask(interstice);
            };
            finalReadReady();
          }),
          cancel: () => undefined,
        };
        ready();
        return { ok: true, status: 200, body: { getReader: () => reader } } as unknown as Response;
      }) as typeof fetch;
      const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, fetcher);
      const deadline = originalNow() + 5_000;
      const abort = new AbortController();
      try {
        await serve(fixture);
        const before = { statusSequence: (client as any).statusSequence, statusRequestId: (client as any).statusRequestId,
          cachedStatus: client.cachedStatus, controlState: client.state };
        interstice = () => {
          if (mode === 'abort') abort.abort('interstice');
          if (mode === 'stop') client.disconnect(false);
          if (mode === 'deadline') Date.now = () => deadline + 1;
        };
        const pending = client.runtimeSnapshot(mode === 'abort' ? abort.signal : undefined, deadline).catch((error) => error);
        await responseReady;
        await finalRead;
        releaseRead();
        expect(await withTimeout(pending, 700)).toMatchObject({ code: 'timeout' });
        await Bun.sleep(10);
        expect((client as any).statusSequence).toBe(before.statusSequence);
        expect((client as any).statusRequestId).toBe(before.statusRequestId);
        expect(client.cachedStatus).toBe(before.cachedStatus);
        expect(client.state).toBe(mode === 'stop' ? 'disconnected' : before.controlState);
      } finally {
        Date.now = originalNow;
        client.disconnect(false);
        await stop(fixture);
      }
    }
  });

  test('keeps a blocked control tail ordered and accepts a lower lease sequence from its separate direction', async () => {
    const fixture = await workerFixture();
    let releaseControl!: () => void;
    let controlStarted!: () => void;
    const controlGate = new Promise<void>((resolve) => { releaseControl = resolve; });
    const controlReady = new Promise<void>((resolve) => { controlStarted = resolve; });
    const events: string[] = [];
    let statusCalls = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === '/__supervision/status') {
        statusCalls += 1;
        if (statusCalls === 1) {
          events.push('control-start');
          controlStarted();
          await controlGate;
          events.push('control-end');
        } else events.push('later-control');
      }
      if (path === '/__supervision/runtime') events.push('runtime');
      return fetch(input, init);
    }) as typeof fetch;
    const client = runtimeClient(`http://127.0.0.1:${fixture.worker.port}`, fixture, fetcher);
    try {
      await serve(fixture);
      const firstControl = client.status();
      await controlReady;
      const runtime = client.runtimeSnapshot();
      const laterControl = client.status();
      await Bun.sleep(20);
      expect(events).toEqual(['control-start']);
      releaseControl();
      await Promise.all([firstControl, runtime, laterControl]);
      expect(events).toEqual(['control-start', 'control-end', 'runtime', 'later-control']);
      const lease = signSupervisionMessage({ protocol: 'bungee-supervision-v1', kind: 'lease', direction: 'controller-to-process',
        ...fixture.credential.identity, ...AUTHORITY, sequence: 5, request_id: randomUUID(), lease_expires_at: Date.now() + 5_000 }, fixture.credential);
      const response = await fixture.worker.fetch(new Request('http://127.0.0.1/__supervision/lease', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(lease),
      }));
      expect(response.status).toBe(200);
    } finally {
      releaseControl?.();
      client.disconnect(false);
      await stop(fixture);
    }
  }, 5_000);

  test('uses the same real client for start, held drain, and shutdown without reviving drain', async () => {
    let drainRequests = 0;
    const fixture = await realShutdownFixture({
      fetcher: (async (input, init) => {
        if (new URL(String(input)).pathname === '/__supervision/command'
          && typeof init?.body === 'string' && (JSON.parse(init.body) as any).body?.command === 'drain-worker') drainRequests += 1;
        return fetch(input, init);
      }) as typeof fetch,
    });
    try {
      await fixture.client.attach();
      const ready = await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      expect(ready.evidence).toMatchObject({ kind: 'ready', message: { boot_nonce: BOOT, worker_instance_id: IDENTITY.worker_instance_id } });
      expect(fixture.worker.identity.boot_nonce).toBe(fixture.credential.identity.boot_nonce);
      const draining = fixture.client.drain(drainBody(fixture.client)).then(() => null, (error) => error);
      await fixture.drainReady;
      const shutdown = fixture.client.shutdown();
      const status = await withTimeout(shutdown, 500);
      expect(status.phase).toBe('stopped');
      expect(await withTimeout(draining, 500)).toMatchObject({ code: 'timeout' });
      await Bun.sleep(20);
      expect(fixture.stopCalls).toBe(1);
      expect(fixture.shutdownCalls).toBe(1);
      expect(drainRequests).toBe(1);
      expect(fixture.worker.currentPhase).toBe('stopped');
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('permits shutdown with the current authority after the lease expires', async () => {
    let workerNow = Date.now();
    const fixture = await realShutdownFixture({ clock: () => workerNow });
    try {
      await fixture.client.attach();
      const ready = await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      expect(ready.phase).toBe('serving');
      expect(fixture.worker.isFrozen()).toBe(false);
      fixture.client.disconnect(false);
      workerNow = Date.now() + 6_000;
      expect(fixture.worker.isFrozen()).toBe(true);
      expect(fixture.worker.currentPhase).toBe('serving');
      const status = await withTimeout(fixture.client.shutdown(), 500);
      expect(status.phase).toBe('stopped');
      const observeUntil = performance.now() + 500;
      while ((fixture.stopCalls === 0 || fixture.shutdownCalls === 0) && performance.now() < observeUntil) {
        await Bun.sleep(1);
      }
      expect(fixture.stopCalls).toBe(1);
      expect(fixture.shutdownCalls).toBe(1);
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('does not repeat stop when delivered shutdown responses are lost, then resends with a new sequence', async () => {
    const requests: any[] = [];
    let dropped = 0;
    const fixture = await realShutdownFixture({
      fetcher: (async (input, init) => {
        if (new URL(String(input)).pathname === '/__supervision/command') {
          const request = JSON.parse(String(init?.body));
          if (request.message.path === '/shutdown') requests.push(request);
          const response = await fetch(input, init);
          if (request.message.path === '/shutdown' && dropped < 2) { dropped += 1; throw new Error('lost shutdown response'); }
          return response;
        }
        return fetch(input, init);
      }) as typeof fetch,
    });
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      let firstError: unknown;
      try { await fixture.client.shutdown(); } catch (error) { firstError = error; }
      expect(firstError).toMatchObject({ code: 'network' });
      const status = await withTimeout(fixture.client.shutdown(), 500);
      expect(status.phase).toBe('stopped');
      await Bun.sleep(20);
      expect(requests).toHaveLength(3);
      expect(requests[0].message.request_id).toBe(requests[1].message.request_id);
      expect(requests[0].message.sequence).toBe(requests[1].message.sequence);
      expect(requests[2].message.request_id).not.toBe(requests[0].message.request_id);
      expect(requests[2].message.sequence).toBeGreaterThan(requests[1].message.sequence);
      expect(fixture.stopCalls).toBe(1);
      await expect(fixture.client.start({ ...startCurrentMessage(), ...IDENTITY })).rejects.toMatchObject({ code: 'recovering' });
    } finally {
      fixture.client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('clears a rejected shutdown attempt while preserving the terminating fence', async () => {
    const fixture = await workerFixture();
    let attempts = 0;
    const requests: any[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === '/__supervision/command') {
        const root = JSON.parse(String(init?.body));
        requests.push(root);
        attempts += 1;
        if (attempts <= 2) throw new Error('shutdown transport unavailable');
      }
      return fetch(input, init);
    }) as typeof fetch;
    const client = new WorkerControllerClient({
      baseUrl: `http://127.0.0.1:${fixture.worker.port}`, credential: fixture.credential, authority: AUTHORITY,
      timeoutMs: 100, leaseDurationMs: 5_000, fetch: fetcher,
    });
    try {
      await client.attach();
      let firstError: unknown;
      try { await client.shutdown(); } catch (error) { firstError = error; }
      expect(firstError).toMatchObject({ code: 'network' });
      const status = await client.shutdown();
      expect(status.phase).toBe('stopped');
      expect(requests).toHaveLength(3);
      expect(requests[0].message.request_id).not.toBe(requests[2].message.request_id);
      expect(requests[0].message.sequence).toBeLessThan(requests[2].message.sequence);
      await expect(client.start({ ...startCurrentMessage(), ...IDENTITY })).rejects.toMatchObject({ code: 'recovering' });
    } finally {
      client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);

  test('concurrent shutdown calls share one in-flight signed request', async () => {
    const fixture = await workerFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let shutdownRequests = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname === '/__supervision/command') {
        shutdownRequests += 1;
        await gate;
      }
      return fetch(input, init);
    }) as typeof fetch;
    const client = new WorkerControllerClient({
      baseUrl: `http://127.0.0.1:${fixture.worker.port}`, credential: fixture.credential, authority: AUTHORITY,
      timeoutMs: 500, leaseDurationMs: 5_000, fetch: fetcher,
    });
    try {
      await client.attach();
      const first = client.shutdown();
      const second = client.shutdown();
      expect(first).toBe(second);
      await Bun.sleep(20);
      expect(shutdownRequests).toBe(1);
      release();
      await first;
    } finally {
      release?.();
      client.disconnect(false);
      await fixture.worker.stop();
    }
  }, 5_000);
});

describe('in-place version slot HTTP control', () => {
  const CANDIDATE_REVISION = 9;

  function slotRuntime() {
    const calls: string[] = [];
    let slots: readonly any[] = [];
    const snapshot = (revision: number, state: 'prepared' | 'active') => ({
      revision, content_hash: `sha256:${'a'.repeat(63)}${revision % 10}`, plugin_catalog_hash: `sha256:${'b'.repeat(64)}`,
      state, admission_sequence: null, active_requests: 0, active_websockets: 0, active_auxiliaries: 0,
      reclaim_blocked: false, health_checks_active: 0,
    });
    const runtime = {
      async apply(input: any) {
        if (input.command === 'start-current-config-worker' || input.command === 'start-config-worker') {
          slots = [snapshot(input.revision, 'active')];
          return { ok: true as const, message: {
            status: 'config-ready' as const, ...IDENTITY, boot_nonce: BOOT, pid: process.pid,
            revision: input.revision, content_hash: input.content_hash, plugin_catalog_hash: input.plugin_catalog_hash,
            private_port: 41_003, plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [], publication: input.publication,
          } };
        }
        return { ok: false as const, error: new Error('unsupported') };
      },
      async prepareVersion(command: any) {
        calls.push(`prepare:${command.revision}`);
        slots = [...slots, snapshot(command.revision, 'prepared')];
        return slots;
      },
      // Refusals mirror the real registry so the server's 409 mapping is exercised, not bypassed.
      async promoteVersion(command: any) {
        const held = slots.find(slot => slot.revision === command.revision);
        if (held === undefined || held.state !== 'prepared') throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
        calls.push(`promote:${command.revision}`);
        slots = slots.map(slot => slot.revision === command.revision ? snapshot(slot.revision, 'active') : slot);
        return slots;
      },
      async sealVersion(command: any) {
        const held = slots.find(slot => slot.revision === command.revision);
        if (held === undefined) throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
        calls.push(`seal:${command.revision}`);
        slots = slots.filter(slot => slot.revision !== command.revision);
        return { outcome: 'reclaimed' as const, slots };
      },
      async abortPreparedVersion(command: any) {
        const held = slots.find(slot => slot.revision === command.revision);
        if (held === undefined || held.state !== 'prepared') throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
        calls.push(`abort:${command.revision}`);
        slots = slots.filter(slot => slot.revision !== command.revision);
        return slots;
      },
      versionSlots() { return slots; },
      drainStatus() { return null; },
      async failClosed() {},
    };
    return { calls, runtime };
  }

  function versionTarget(revision = CANDIDATE_REVISION) {
    const content_hash = `sha256:${'a'.repeat(63)}${revision % 10}` as `sha256:${string}`;
    const plugin_catalog_hash = `sha256:${'b'.repeat(64)}` as const;
    return { ...IDENTITY, revision, content_hash, plugin_catalog_hash };
  }

  async function slotFixture() {
    const { calls, runtime } = slotRuntime();
    const directory = await mkdtemp(join(tmpdir(), 'bungee-version-slots-'));
    const descriptorPath = join(directory, 'worker.json');
    const credential = deriveWorkerSupervisionCredential(
      deriveWorkerSupervisionSeed(new Uint8Array(32).fill(11), IDENTITY.master_generation, IDENTITY.worker_instance_id, IDENTITY.worker_slot),
      BOOT,
    );
    const worker = new WorkerSupervisionHttpServer({ credential, identity: IDENTITY, runtime: runtime as any,
      masterControlPort: 3011, controlPort: 0, descriptorPath });
    await worker.listen();
    const client = new WorkerControllerClient({ baseUrl: `http://127.0.0.1:${worker.port}`, credential,
      authority: AUTHORITY, timeoutMs: 1_000, leaseDurationMs: 5_000, renewBeforeMs: 1_000 });
    const close = async () => {
      client.disconnect(false);
      await worker.stop();
      await rm(directory, { recursive: true, force: true });
    };
    return { calls, client, credential, close, port: worker.port, descriptorPath };
  }

  test('carries prepare, promote and seal through the signed status and rejects a stale transition', async () => {
    const fixture = await slotFixture();
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });

      const prepareBody = { ...versionTarget(), activated_plugin_names: [], aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } };
      const prepared = await fixture.client.prepareVersion(prepareBody);
      expect(prepared.version_slots?.map(slot => [slot.revision, slot.state])).toEqual([[7, 'active'], [9, 'prepared']]);

      const promoted = await fixture.client.promoteVersion(versionTarget());
      expect(promoted.revision).toBe(CANDIDATE_REVISION);
      expect(promoted.content_hash).toBe(versionTarget().content_hash);
      expect(promoted.version_slots?.filter(slot => slot.state === 'active').map(slot => slot.revision)).toEqual([7, 9]);

      await expect(fixture.client.promoteVersion(versionTarget(11))).rejects.toMatchObject({ code: 'http' });
      const sealed = await fixture.client.sealVersion(versionTarget(7));
      expect(sealed.version_slots?.map(slot => slot.revision)).toEqual([9]);
      expect(fixture.calls).toEqual(['prepare:9', 'promote:9', 'seal:7']);
    } finally {
      await fixture.close();
    }
  });

  test('keeps the on-disk descriptor strictly parseable after promotion', async () => {
    const fixture = await slotFixture();
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      await fixture.client.prepareVersion({ ...versionTarget(), activated_plugin_names: [],
        aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
      await fixture.client.promoteVersion(versionTarget());

      const descriptor = parseWorkerDescriptor(JSON.parse(await readFile(fixture.descriptorPath, 'utf8')), fixture.credential);
      expect(descriptor.revision).toBe(CANDIDATE_REVISION);
      expect(descriptor.content_hash).toBe(versionTarget().content_hash);
      expect(Object.hasOwn(descriptor, 'version_slots')).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  test('refuses an out-of-band identity, an aborted slot and a version command before serving', async () => {
    const fixture = await slotFixture();
    try {
      await expect(fixture.client.prepareVersion({ ...versionTarget(), worker_slot: 5, activated_plugin_names: [],
        aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } }))
        .rejects.toMatchObject({ code: 'http' });

      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      await fixture.client.prepareVersion({ ...versionTarget(), activated_plugin_names: [],
        aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
      await fixture.client.abortPreparedVersion(versionTarget());
      await expect(fixture.client.sealVersion(versionTarget())).rejects.toMatchObject({ code: 'http' });
      expect(fixture.calls).toEqual(['prepare:9', 'abort:9']);
    } finally {
      await fixture.close();
    }
  });

  test('rejects a version command signed by a superseded controller epoch without touching the runtime', async () => {
    const fixture = await slotFixture();
    try {
      await fixture.client.attach();
      await fixture.client.start({ ...startCurrentMessage(), ...IDENTITY });
      await fixture.client.prepareVersion({ ...versionTarget(), activated_plugin_names: [],
        aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
      // The worker has leased AUTHORITY (epoch 1); a client from an older epoch is no longer the controller.
      const superseded = new WorkerControllerClient({
        baseUrl: `http://127.0.0.1:${fixture.port}`,
        credential: fixture.credential, authority: { controller_epoch: 0, controller_id: '81000000-0000-4000-8000-000000000009' },
        timeoutMs: 1_000, leaseDurationMs: 5_000, renewBeforeMs: 1_000,
      });
      let failed: unknown;
      try { await superseded.promoteVersion(versionTarget()); } catch (error) { failed = error; }
      superseded.disconnect(false);

      expect(failed).toBeInstanceOf(WorkerControllerClientError);
      expect(fixture.calls).toEqual(['prepare:9']);
      expect(fixture.client.cachedStatus?.revision).toBe(7);
    } finally {
      await fixture.close();
    }
  });

  test('accepts drain for the promoted version and rejects the pre-promotion version', async () => {
    const candidateContentHash = `sha256:${'a'.repeat(63)}9` as const;
    const slotSnapshot = (revision: number, contentHash: string, state: 'prepared' | 'active') => ({
      revision, content_hash: contentHash, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
      state, admission_sequence: null, active_requests: 0, active_websockets: 0, active_auxiliaries: 0,
      reclaim_blocked: false, health_checks_active: 0,
    });
    const slotCalls: string[] = [];
    let slots: readonly Record<string, unknown>[] = [];
    const lifecycle = {
      async start(_config: unknown, command: { revision: number; content_hash: string }) {
        slots = [slotSnapshot(command.revision, command.content_hash, 'active')];
        const handle = {
          prepareVersion(target: { revision: number; content_hash: string }) {
            slotCalls.push(`prepare:${target.revision}`);
            slots = [...slots, slotSnapshot(target.revision, target.content_hash, 'prepared')];
          },
          promoteVersion(target: { revision: number; content_hash: string }) {
            slotCalls.push(`promote:${target.revision}`);
            slots = slots.map(slot => slot.revision === target.revision ? slotSnapshot(target.revision, target.content_hash, 'active') : slot);
          },
          sealVersion(target: { revision: number }) {
            slotCalls.push(`seal:${target.revision}`);
            slots = slots.filter(slot => slot.revision !== target.revision);
            return 'reclaimed' as const;
          },
          abortPreparedVersion(target: { revision: number }) {
            slotCalls.push(`abort:${target.revision}`);
            slots = slots.filter(slot => slot.revision !== target.revision);
          },
          versionSlotSnapshots() { return slots; },
        };
        return { handle, private_port: 41_005, plugin_runtime_generation: 1,
          plugin_status: { generation: 1, appliedAt: new Date().toISOString(), plugins: [], summary: { total: 0, serving: 0, disabled: 0, degraded: 0, quarantined: 0 } } } as any;
      },
      async stopAccepting() {},
      async drain() {},
      async stop() {},
      async forceStop() {},
    };
    const runtime = createConfigWorkerRuntimeController({ pid: process.pid, identity: IDENTITY, bootNonce: BOOT, bootId: KERNEL_BOOT_ID,
      lifecycle: lifecycle as any,
      compileSnapshot: (command) => ({ revision: command.revision, content_hash: command.content_hash, config: { config_version: 4, routes: [] } } as any),
    });
    const credential = deriveWorkerSupervisionCredential(
      deriveWorkerSupervisionSeed(new Uint8Array(32).fill(12), IDENTITY.master_generation, IDENTITY.worker_instance_id, IDENTITY.worker_slot),
      BOOT,
    );
    const worker = new WorkerSupervisionHttpServer({ credential, identity: IDENTITY, runtime,
      masterControlPort: 3011, controlPort: 0 });
    await worker.listen();
    const client = new WorkerControllerClient({ baseUrl: `http://127.0.0.1:${worker.port}`, credential,
      authority: AUTHORITY, timeoutMs: 1_000, leaseDurationMs: 5_000, renewBeforeMs: 1_000 });
    const target = (revision: number, contentHash: `sha256:${string}`) =>
      ({ ...IDENTITY, revision, content_hash: contentHash, plugin_catalog_hash: PLUGIN_CATALOG_HASH });
    try {
      await client.attach();
      const ready = await client.start({ ...startCurrentMessage(), ...IDENTITY });
      const previous = { revision: ready.revision!, content_hash: ready.content_hash! };

      await client.prepareVersion({ ...target(CANDIDATE_REVISION, candidateContentHash),
        activated_plugin_names: startCurrentMessage().activated_plugin_names,
        aggregate: startCurrentMessage().aggregate });
      const promoted = await client.promoteVersion(target(CANDIDATE_REVISION, candidateContentHash));
      expect(promoted.revision).toBe(CANDIDATE_REVISION);
      expect(promoted.content_hash).toBe(candidateContentHash);

      // A drain that still names the version this process was started with is stale.
      await expect(client.drain({ ...drainBody(client), revision: previous.revision, content_hash: previous.content_hash }))
        .rejects.toMatchObject({ code: 'http' });
      // The drain naming the promoted version is accepted and reported against it.
      const drain = await client.drain(drainBody(client));
      expect(drain.phase).toBe('draining');
      expect(drain.evidence.message).toMatchObject({ status: 'worker-draining', revision: CANDIDATE_REVISION });
      expect(slotCalls).toEqual(['prepare:9', 'promote:9']);
    } finally {
      client.disconnect(false);
      await runtime.failClosed();
      await worker.stop();
    }
  });
});
