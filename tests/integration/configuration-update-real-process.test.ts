import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import { ConfigRepository } from '../../packages/core/src/config-storage';
import {
  captureProcessIdentity,
  probeProcessIdentity,
  type CapturedProcessIdentity,
} from '../../packages/core/src/master-runtime/process-identity';
import {
  cleanupGatewayFixture,
  createGatewayFixture,
  quarantinePortBlock,
  recordOwnedWorkers,
  releasePortBlock,
  requestJson,
  reservePortBlock,
  safeGatewayError,
  scrub,
  startTrackedGatewayMaster,
  stopOwnedMaster,
  waitForHealth,
  waitUntil,
  type GatewayFixture,
  type GatewayMasterStartupState,
  type OwnedMaster,
  type PortLease,
} from '../helpers/gateway-runtime';
import { ensureTestPortBlockClosed } from '../helpers/test-port-block-broker';
import { waitForFixturePublication } from '../helpers/publication-fixture';

const SERVICE_ID = '10000000-0000-4000-8000-000000000101';
const ENDPOINT_ID = '20000000-0000-4000-8000-000000000101';
const STREAM_ROUTE_ID = '30000000-0000-4000-8000-000000000101';
const PROBE_ROUTE_ID = '30000000-0000-4000-8000-000000000102';
const WS_ROUTE_ID = '30000000-0000-4000-8000-000000000103';
const STREAM_REFERENCE_ID = '40000000-0000-4000-8000-000000000101';
const PROBE_REFERENCE_ID = '40000000-0000-4000-8000-000000000102';
const WS_REFERENCE_ID = '40000000-0000-4000-8000-000000000103';
const GATE_BINDING_ID = '50000000-0000-4000-8000-000000000101';
const GATE_PLUGIN_NAME = 'candidate-gate';
const encoder = new TextEncoder();
const CANDIDATE_GATE_MAIN = `
export default class CandidateGate {
  static name = '${GATE_PLUGIN_NAME}';
  static version = '1.0.0';
  static configSchema = [
    { name: 'gate_url', type: 'string', label: 'gate_url' },
  ];
  constructor(options) {
    this.gateUrl = options.gate_url;
  }
  bodyRequirements() { return { request: 'none' }; }
  marker() {
    const marker = process.argv.find((argument) => argument.startsWith('--bungee-process-identity='))
      ?.slice('--bungee-process-identity='.length) ?? '';
    if (marker === '') throw new Error('candidate gate could not read worker identity');
    return marker;
  }
  async init(context) {
    const response = await fetch(this.gateUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pid: process.pid, marker: this.marker() }),
      signal: context.signal,
    });
    if (!response.ok) throw new Error('candidate gate rejected worker initialization');
  }
  register() {}
}
`;
const CANDIDATE_GATE_MANIFEST = {
  name: GATE_PLUGIN_NAME,
  version: '1.0.0',
  schemaVersion: 3,
  artifactKind: 'runtime-plugin',
  main: 'index.js',
  capabilities: ['hooks', 'dynamicRuntimeLoad'],
  runtimeScope: 'global',
  uiExtensionMode: 'none',
  engines: { bungee: '^6.0.0' },
  configSchema: [
    { name: 'gate_url', type: 'string', label: 'gate_url' },
  ],
} as const;

async function prepareCandidateGatePlugin(pluginsPath: string): Promise<void> {
  const directory = join(pluginsPath, GATE_PLUGIN_NAME);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'index.js'), CANDIDATE_GATE_MAIN, 'utf8');
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(CANDIDATE_GATE_MANIFEST), 'utf8');
}

type RuntimeWorker = Readonly<{
  pid: number;
  worker_instance_id: string;
  boot_nonce: string;
  revision: number;
  content_hash: string;
}>;

type RuntimeBody = Readonly<{
  revision?: number;
  workers?: readonly RuntimeWorker[];
  publication?: Readonly<{ serving_complete?: boolean; serving_revision?: number | null }>;
}>;

type OperationBody = Readonly<{
  operation?: Readonly<{
    mutation_id?: string;
    expected_revision?: number;
    committed_revision?: number;
    target_worker_count?: number;
    state?: string;
    result_status?: number;
    error_code?: string | null;
    error_detail?: string | null;
  }>;
  workers?: readonly Readonly<{
    mutation_id?: string;
    target_revision?: number;
    attempt_no?: number;
    last_begin_previous_attempt_no?: number | null;
    last_begin_reason?: string | null;
    state?: string;
    applied_revision?: number | null;
  }>[];
}>;

type SnapshotBody = Readonly<{ revision?: number; content_hash?: string }>;

function aggregate(
  targetPort: number,
  gateUrl?: string,
  options?: { readonly websocketMaxMessageBytes?: number },
): ConfigurationAggregate {
  const reference = (id: string, position: number) => ({
    id, position, service_id: SERVICE_ID, weight: 100, priority: 1, is_disabled: false,
  });
  return {
    plugin_activations: gateUrl === undefined ? [] : [{ plugin_name: GATE_PLUGIN_NAME }],
    logical_configuration: {
      // A non-default limit is a global configuration change: it forces a cold swap even
      // when the endpoint target is the only other difference.
      ...(options?.websocketMaxMessageBytes === undefined ? {} : { websocket_max_message_bytes: options.websocketMaxMessageBytes }),
      plugins: gateUrl === undefined ? [] : [{
        id: GATE_BINDING_ID, position: 1, name: GATE_PLUGIN_NAME, enabled: true,
        options: { gate_url: gateUrl },
      }],
      publication: {
        drain_start_timeout_ms: 5_000,
        drain_timeout_ms: 20_000,
        worker_exit_timeout_ms: 10_000,
      },
      services: [{
        id: SERVICE_ID,
        position: 1,
        name: 'configuration-update-fixture',
        plugins: [],
        endpoints: [{
          id: ENDPOINT_ID,
          position: 1,
          target: `http://127.0.0.1:${targetPort}`,
          weight: 100,
          priority: 1,
          is_disabled: false,
          plugins: [],
        }],
      }],
      routes: [{
        id: STREAM_ROUTE_ID,
        position: 1,
        path: '/stream',
        service_references: [reference(STREAM_REFERENCE_ID, 0)],
        plugins: [],
      }, {
        id: PROBE_ROUTE_ID,
        position: 2,
        path: '/probe',
        service_references: [reference(PROBE_REFERENCE_ID, 1)],
        plugins: [],
      }, {
        id: WS_ROUTE_ID,
        position: 3,
        path: '/ws',
        websocket: { enabled: true },
        service_references: [reference(WS_REFERENCE_ID, 2)],
        plugins: [],
      }],
    },
  };
}

type GateHit = Readonly<{
  pid: number;
  marker: string;
  identity: CapturedProcessIdentity;
}>;

async function readGateHit(request: Request): Promise<GateHit> {
  const body = await request.json() as { pid?: unknown; marker?: unknown };
  if (!Number.isSafeInteger(body.pid) || (body.pid as number) <= 0
    || typeof body.marker !== 'string' || !/^[0-9a-f-]{36}$/.test(body.marker)) {
    throw new Error('candidate gate received an invalid worker identity');
  }
  const pid = body.pid as number;
  return { pid, marker: body.marker, identity: await captureProcessIdentity(pid, body.marker) };
}

function markerUpstream(marker: string): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => new URL(request.url).pathname === '/probe'
      ? new Response(marker, { headers: { 'content-type': 'text/plain' } })
      : new Response('fixture not found', { status: 404 }),
  });
}

async function readBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`stream read exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readRemaining(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`stream body exceeded ${timeoutMs}ms`);
    const chunk = await readBounded(reader, remaining);
    if (chunk.done) return text + decoder.decode();
    text += decoder.decode(chunk.value, { stream: true });
  }
}

async function snapshot(management: string, fixture: GatewayFixture): Promise<{ revision: number; content_hash: string }> {
  const result = await requestJson(`${management}/api/config`, {}, fixture);
  if (result.response.status !== 200) throw new Error(`config snapshot returned ${result.response.status}`);
  const body = result.body as SnapshotBody;
  if (!Number.isSafeInteger(body.revision) || typeof body.content_hash !== 'string') {
    throw new Error('config snapshot did not include a safe revision and content hash');
  }
  return { revision: body.revision!, content_hash: body.content_hash };
}

async function runtime(management: string, fixture: GatewayFixture): Promise<RuntimeBody> {
  const result = await requestJson(`${management}/api/config/runtime`, {}, fixture);
  if (result.response.status !== 200) throw new Error(`runtime snapshot returned ${result.response.status}`);
  return result.body as RuntimeBody;
}

async function waitForOperation(
  management: string,
  mutationId: string,
  states: readonly string[],
  fixture: GatewayFixture,
): Promise<OperationBody> {
  let last: OperationBody | undefined;
  await waitUntil(async () => {
    const result = await requestJson(`${management}/api/config/operations/${mutationId}`, {}, fixture);
    if (!result.response.ok && result.response.status !== 409) {
      throw new Error(`operation ${mutationId} returned ${result.response.status}: ${result.text}`);
    }
    const current = result.body as OperationBody;
    last = current;
    const state = current.operation?.state;
    if (state === 'failed' || (state === 'degraded' && !states.includes('degraded'))) {
      throw new Error(`operation ${mutationId} ended ${state}: ${JSON.stringify(current.operation)}`);
    }
    return state !== undefined && states.includes(state);
  }, `operation ${mutationId} did not reach ${states.join('|')}`, 30_000);
  if (last === undefined) throw new Error(`operation ${mutationId} was not observed`);
  return last;
}

async function waitForServing(
  management: string,
  revision: number,
  master: OwnedMaster,
  fixture: GatewayFixture,
): Promise<readonly RuntimeWorker[]> {
  await waitForFixturePublication({
    base: management,
    revision,
    childExited: () => master.child.exitCode !== null || master.child.signalCode !== null,
  });
  const body = await runtime(management, fixture);
  const workers = body.workers ?? [];
  if (body.revision !== revision || workers.length !== 2
    || !workers.every((worker) => Number.isSafeInteger(worker.pid)
      && typeof worker.worker_instance_id === 'string'
      && typeof worker.boot_nonce === 'string'
      && worker.revision === revision)) {
    throw new Error(`runtime did not expose two revision ${revision} workers after serving evidence`);
  }
  return workers;
}

async function probe(proxy: string, fixture: GatewayFixture): Promise<string> {
  const result = await requestJson(`${proxy}/probe`, {}, fixture);
  if (result.response.status !== 200) throw new Error(`probe returned ${result.response.status}: ${result.text}`);
  return result.text;
}

async function commit(
  management: string,
  expectedRevision: number,
  mutationId: string,
  aggregateValue: ConfigurationAggregate,
  fixture: GatewayFixture,
): Promise<void> {
  const result = await saveConfiguration(management, expectedRevision, mutationId, aggregateValue);
  if (result.status !== 202) {
    throw new Error(`config API ${result.status}: ${scrub(JSON.stringify(result.body), fixture)}`);
  }
}

async function commitWhenReady(
  management: string,
  expectedRevision: number,
  mutationId: string,
  aggregateValue: ConfigurationAggregate,
  fixture: GatewayFixture,
): Promise<void> {
  let lastStatus = 0;
  let lastBody: unknown = null;
  try {
    await waitUntil(async () => {
      const result = await saveConfiguration(management, expectedRevision, mutationId, aggregateValue);
      lastStatus = result.status;
      lastBody = result.body;
      if (result.status === 202) return true;
      const errorCode = (result.body as { error?: string } | null)?.error;
      if (result.status === 503 && (errorCode === 'control_recovering' || errorCode === 'control_readiness_failed')) {
        return false;
      }
      throw new Error(`config API ${result.status}: ${scrub(JSON.stringify(result.body) ?? '', fixture)}`);
    }, 'config API did not become ready', 25_000);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('config API ')) throw error;
    throw new Error(`config API ${lastStatus}: ${scrub(JSON.stringify(lastBody ?? null), fixture)}`);
  }
}

async function saveConfiguration(
  management: string,
  expectedRevision: number,
  mutationId: string,
  aggregateValue: ConfigurationAggregate,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${management}/api/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: expectedRevision, mutation_id: mutationId, aggregate: aggregateValue }),
    signal: AbortSignal.timeout(40_000),
  });
  return { status: response.status, body: await response.json() };
}

async function expectUnsaved(management: string, mutationId: string, fixture: GatewayFixture): Promise<void> {
  const result = await requestJson(`${management}/api/config/operations/${mutationId}`, {}, fixture);
  expect(result.response.status).toBe(404);
  expect(result.body).toEqual({ error: 'operation_not_found' });
}

async function exactWorkerCount(master: OwnedMaster, workerInstanceIds: readonly string[]): Promise<number> {
  let count = 0;
  for (const workerInstanceId of workerInstanceIds) {
    const owned = master.workers.get(workerInstanceId);
    if (owned?.identity === undefined) continue;
    if (await probeProcessIdentity(owned.identity) === 'exact') count += 1;
  }
  return count;
}

async function waitForWorkersExited(
  master: OwnedMaster,
  workerInstanceIds: readonly string[],
  message: string,
): Promise<void> {
  await waitUntil(async () => {
    for (const workerInstanceId of workerInstanceIds) {
      const owned = master.workers.get(workerInstanceId);
      if (owned?.identity === undefined) throw new Error(`worker identity ${workerInstanceId} was not captured`);
      const probeResult = await probeProcessIdentity(owned.identity);
      if (probeResult === 'unknown') throw new Error(`worker identity ${workerInstanceId} could not be inspected`);
      if (probeResult === 'exact') return false;
    }
    return true;
  }, message, 20_000);
}

function expectDisjoint(left: readonly string[], right: readonly string[]): void {
  expect(left.filter((value) => right.includes(value))).toEqual([]);
}

function expectStartedWorkers(operationValue: OperationBody, revision: number): void {
  expect(operationValue.operation?.target_worker_count).toBe(2);
  expect(operationValue.workers).toHaveLength(2);
  expect(operationValue.workers?.every((worker) => worker.mutation_id === operationValue.operation?.mutation_id
    && worker.target_revision === revision && typeof worker.attempt_no === 'number' && worker.attempt_no > 0
    && worker.last_begin_previous_attempt_no === worker.attempt_no - 1
    && worker.last_begin_reason !== null && worker.state === 'converged'
    && worker.applied_revision === revision)).toBe(true);
}

describe.serial('configuration updates while the old generation drains', () => {
  let fixture: GatewayFixture | undefined;
  let lease: PortLease | undefined;
  let master: OwnedMaster | undefined;
  const startup: GatewayMasterStartupState = { attempted: false, errors: [] };
  let upstreamA: ReturnType<typeof Bun.serve> | undefined;
  let upstreamB: ReturnType<typeof Bun.serve> | undefined;
  let upstreamD: ReturnType<typeof Bun.serve> | undefined;
  const baselineMutation = randomUUID();
  let baselineRevision: number;
  let releaseStream: () => void = () => undefined;
  let streamGate: Promise<void> = Promise.resolve();
  let testFailed = false;

  async function startMaster(currentFixture: GatewayFixture, currentLease: PortLease): Promise<OwnedMaster> {
    try {
      master = await startTrackedGatewayMaster(startup, currentFixture, currentLease);
      return master;
    } catch (error) {
      master = startup.master;
      throw error;
    }
  }

  beforeAll(async () => {
    fixture = await createGatewayFixture({
      prefix: 'configuration-update-drain',
      plugins: [],
      preparePlugins: prepareCandidateGatePlugin,
    });
    const gate = Promise.withResolvers<void>();
    streamGate = gate.promise;
    releaseStream = () => gate.resolve();
    upstreamA = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === '/probe') return new Response('A', { headers: { 'content-type': 'text/plain' } });
        if (path !== '/stream') return new Response('fixture not found', { status: 404 });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('first\n'));
            void streamGate.then(() => {
              try {
                controller.enqueue(encoder.encode('last\n'));
                controller.close();
              } catch {
                // The client cancelled or the test already failed.
              }
            });
          },
        }), { headers: { 'content-type': 'text/plain' } });
      },
    });
    upstreamB = markerUpstream('B');
    upstreamD = markerUpstream('D');
    if (upstreamA.port === undefined || upstreamB.port === undefined || upstreamD.port === undefined) {
      throw new Error('configuration update upstreams did not bind');
    }
    const repository = ConfigRepository.open(fixture.configDbPath);
    try {
      const { revision } = repository.getSnapshot();
      expect(repository.commit({ expected_revision: revision, mutation_id: baselineMutation,
        aggregate: aggregate(upstreamA.port), kind: 'config', created_at: Date.now(), target_worker_slots: [0, 1] }).kind).toBe('committed');
      baselineRevision = revision + 1;
    } finally { repository.close(); }
    // Bind the upstreams first so port 0 cannot reuse the released ingress discovery port.
    lease = await reservePortBlock();
    master = await startMaster(fixture, lease);
    await waitForHealth(master, lease.base, fixture);
  }, 90_000);

  afterAll(async () => {
    const evidenceFixture = fixture;
    const cleanupErrors: unknown[] = [...startup.errors];
    let shutdownVerified = false;
    const ownedForShutdown = master ?? startup.master;
    if (ownedForShutdown !== undefined) {
      if (lease !== undefined && fixture !== undefined && ownedForShutdown.child.exitCode === null && ownedForShutdown.child.signalCode === null) {
        try {
          const body = await runtime(`http://127.0.0.1:${lease.base}`, fixture);
          if (Array.isArray(body.workers)) await recordOwnedWorkers(ownedForShutdown, body.workers as Parameters<typeof recordOwnedWorkers>[1]);
        } catch { /* best-effort runtime worker capture before teardown */ }
      }
      try {
        await stopOwnedMaster(ownedForShutdown);
        shutdownVerified = true;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    let upstreamsClosed = true;
    for (const upstream of [upstreamA, upstreamB, upstreamD]) {
      try { await upstream?.stop(true); } catch (error) {
        upstreamsClosed = false;
        cleanupErrors.push(error);
      }
    }
    let leaseReleased = !startup.attempted;
    if (lease !== undefined) {
      try {
        await releasePortBlock(lease);
        leaseReleased = true;
      } catch (error) {
        quarantinePortBlock(lease);
        cleanupErrors.push(error);
      }
      lease = undefined;
    }
    const portsVerifiedClosed = !startup.attempted || (upstreamsClosed && leaseReleased);
    if (fixture !== undefined && testFailed) {
      console.error(`configuration update failure evidence preserved at ${scrub(fixture.root, fixture)}; process=${shutdownVerified ? 'stopped' : 'unverified'} ports=${portsVerifiedClosed ? 'closed' : 'unverified'}`);
    } else if (fixture !== undefined) {
      try {
        const removed = await cleanupGatewayFixture(fixture, {
          startupAttempted: startup.attempted,
          master: ownedForShutdown,
          shutdownVerified,
          portsVerifiedClosed,
        });
        if (!removed) cleanupErrors.push(new Error(`startup, process ownership, or port closure is unverified; preserving fixture and logs at ${fixture.root}`));
      } catch (error) { cleanupErrors.push(error); }
      fixture = undefined;
    }
    if (cleanupErrors.length > 0) {
      const summaries = cleanupErrors.map((error) => evidenceFixture === undefined
        ? error instanceof Error ? error.message : 'unknown cleanup error'
        : safeGatewayError(error, evidenceFixture, 4_096));
      throw new Error(`configuration update fixture cleanup failed: ${summaries.join('\n').slice(-24_576)}`);
    }
  }, 45_000);

  test('old streaming request drains while B serves, then the next save starts and survives restart', async () => {
    if (fixture === undefined || lease === undefined || master === undefined
      || upstreamA?.port === undefined || upstreamB?.port === undefined || upstreamD?.port === undefined) {
      testFailed = true;
      throw new Error('real-process fixture did not initialize');
    }
    const currentFixture = fixture;
    const currentLease = lease;
    const firstMaster = master;
    const management = `http://127.0.0.1:${currentLease.base}`;
    const proxy = `http://127.0.0.1:${currentLease.block.ports[1]}`;
    const streamAbort = new AbortController();
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let restartedMaster: OwnedMaster | undefined;
    let nextSave: ReturnType<typeof saveConfiguration> | undefined;
    let nextGate: ReturnType<typeof Bun.serve> | undefined;
    let nextStartedBeforeDrain = false;
    const nextHits: GateHit[] = [];

    try {
      const revisionA = baselineRevision;
      const operationA = await waitForOperation(management, baselineMutation, ['converged'], currentFixture);
      expect(operationA.operation).toMatchObject({ mutation_id: baselineMutation, expected_revision: revisionA - 1, committed_revision: revisionA, state: 'converged' });
      const workersA = await waitForServing(management, revisionA, firstMaster, currentFixture);
      await recordOwnedWorkers(firstMaster, workersA);
      expect(await probe(proxy, currentFixture)).toBe('A');

      const streamResponse = await fetch(`${proxy}/stream`, {
        signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(60_000)]),
      });
      expect(streamResponse.status).toBe(200);
      if (streamResponse.body === null) throw new Error('stream response body is missing');
      streamReader = streamResponse.body.getReader();
      const firstChunk = await readBounded(streamReader, 10_000);
      if (firstChunk.done || firstChunk.value === undefined) throw new Error('stream ended before its first chunk');
      expect(new TextDecoder().decode(firstChunk.value)).toContain('first');

      const mutationB = randomUUID();
      // A non-default WebSocket message limit is a global change, so this publication
      // must replace the workers instead of cutting over in place.
      await commit(management, revisionA, mutationB,
        aggregate(upstreamB.port!, undefined, { websocketMaxMessageBytes: 8 * 1024 * 1024 }), currentFixture);
      const revisionB = revisionA + 1;
      const workersB = await waitForServing(management, revisionB, firstMaster, currentFixture);
      await recordOwnedWorkers(firstMaster, workersB);
      expectDisjoint(workersB.map((worker) => worker.worker_instance_id), workersA.map((worker) => worker.worker_instance_id));
      const operationB = await waitForOperation(management, mutationB, ['draining'], currentFixture);
      expect(operationB.operation).toMatchObject({ mutation_id: mutationB, expected_revision: revisionA, committed_revision: revisionB, state: 'draining' });
      expectStartedWorkers(operationB, revisionB);
      expect(await probe(proxy, currentFixture)).toBe('B');
      await waitUntil(async () => await exactWorkerCount(firstMaster, workersA.map((worker) => worker.worker_instance_id)) > 0,
        'the old streaming generation exited before the held request was released', 10_000);

      const workerIdsA = workersA.map((worker) => worker.worker_instance_id);
      nextGate = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async (request) => {
          nextHits.push(await readGateHit(request));
          if (await exactWorkerCount(firstMaster, workerIdsA) > 0) nextStartedBeforeDrain = true;
          return new Response('ready');
        },
      });
      const mutationD = randomUUID();
      nextSave = saveConfiguration(management, revisionB, mutationD,
        aggregate(upstreamD.port!, `http://127.0.0.1:${nextGate.port}/gate`));
      void nextSave.catch(() => undefined);
      const revisionD = revisionB + 1;

      const heldRuntime = await runtime(management, currentFixture);
      expect(heldRuntime.revision).toBe(revisionB);
      expect(heldRuntime.publication?.serving_revision).toBe(revisionB);
      expect(heldRuntime.workers?.map((worker) => worker.worker_instance_id).sort())
        .toEqual(workersB.map((worker) => worker.worker_instance_id).sort());
      await expectUnsaved(management, mutationD, currentFixture);
      expect(nextHits).toHaveLength(0);
      expect(await probe(proxy, currentFixture)).toBe('B');

      releaseStream();
      const tail = await readRemaining(streamReader, 20_000);
      expect(tail).toContain('last');
      streamReader = undefined;

      expect((await nextSave).status).toBe(202);
      expect(nextHits).toHaveLength(2);
      expect(nextStartedBeforeDrain).toBe(false);
      await waitForWorkersExited(firstMaster, workerIdsA,
        'old A worker processes did not exit after the held request completed');

      const convergedD = await waitForOperation(management, mutationD, ['converged'], currentFixture);
      expect(convergedD.operation).toMatchObject({ mutation_id: mutationD, committed_revision: revisionD, state: 'converged' });
      expectStartedWorkers(convergedD, revisionD);
      const workersD = await waitForServing(management, revisionD, firstMaster, currentFixture);
      await recordOwnedWorkers(firstMaster, workersD);
      expectDisjoint(workersD.map((worker) => worker.worker_instance_id), workersB.map((worker) => worker.worker_instance_id));
      const finalSnapshot = await snapshot(management, currentFixture);
      expect(finalSnapshot.revision).toBe(revisionD);
      expect(finalSnapshot.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(workersD.every((worker) => worker.content_hash === finalSnapshot.content_hash)).toBe(true);
      expect(await probe(proxy, currentFixture)).toBe('D');
      await waitForWorkersExited(firstMaster, workersB.map((worker) => worker.worker_instance_id),
        'old B worker processes did not exit after D became serving');
      expect(await exactWorkerCount(firstMaster, workersD.map((worker) => worker.worker_instance_id))).toBe(2);

      await stopOwnedMaster(firstMaster);
      master = undefined;
      await ensureTestPortBlockClosed(currentLease.block);

      const restarted = await startMaster(currentFixture, currentLease);
      restartedMaster = restarted;
      await waitForHealth(restarted, currentLease.base, currentFixture);
      const restartedWorkers = await waitForServing(management, revisionD, restarted, currentFixture);
      await recordOwnedWorkers(restarted, restartedWorkers);
      expectDisjoint(restartedWorkers.map((worker) => worker.worker_instance_id), workersD.map((worker) => worker.worker_instance_id));
      const restartedSnapshot = await snapshot(management, currentFixture);
      expect(restartedSnapshot).toEqual(finalSnapshot);
      expect(restartedWorkers.every((worker) => worker.content_hash === finalSnapshot.content_hash)).toBe(true);
      expect(await probe(proxy, currentFixture)).toBe('D');
    } catch (error) {
      testFailed = true;
      const activeMaster = master ?? restartedMaster;
      const diagnostics = (await activeMaster?.diagnostics?.().catch((cause) => safeGatewayError(cause, currentFixture)) ?? '').slice(-12_000);
      throw new Error(safeGatewayError(new Error(`${safeGatewayError(error, currentFixture)}; master exit=${activeMaster?.child.exitCode ?? activeMaster?.child.signalCode ?? 'running'}; diagnostics=${diagnostics}`), currentFixture, 24_576));
    } finally {
      releaseStream();
      streamAbort.abort();
      if (streamReader !== undefined) await streamReader.cancel().catch(() => undefined);
      await nextSave?.catch(() => undefined);
      await nextGate?.stop(true);
    }
  }, 120_000);

  test('master SIGKILL during drain keeps the saved revision serving and leaves the queued write unsaved', async () => {
    if (fixture === undefined || lease === undefined || master === undefined
      || upstreamB?.port === undefined || upstreamD?.port === undefined) {
      testFailed = true;
      throw new Error('real-process fixture did not initialize');
    }
    const currentFixture = fixture;
    const currentLease = lease;
    const firstMaster = master;
    const management = `http://127.0.0.1:${currentLease.base}`;
    const proxy = `http://127.0.0.1:${currentLease.block.ports[1]}`;
    const released = Promise.withResolvers<void>();
    const streamAbort = new AbortController();
    let heldUpstream: ReturnType<typeof Bun.serve> | undefined;
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let restartedMaster: OwnedMaster | undefined;
    let retirementDb: Database | undefined;
    let queuedSave: ReturnType<typeof saveConfiguration> | undefined;

    try {
      heldUpstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request) => {
          const path = new URL(request.url).pathname;
          if (path === '/probe') return new Response('A', { headers: { 'content-type': 'text/plain' } });
          if (path !== '/stream') return new Response('fixture not found', { status: 404 });
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('first\n'));
              void released.promise.then(() => {
                try {
                  controller.enqueue(encoder.encode('last\n'));
                  controller.close();
                } catch {
                  // The client cancelled or the test already failed.
                }
              });
            },
          }), { headers: { 'content-type': 'text/plain' } });
        },
      });
      if (heldUpstream.port === undefined) throw new Error('held stream upstream did not bind');

      const initial = await snapshot(management, currentFixture);
      const mutationA = randomUUID();
      await commit(management, initial.revision, mutationA, aggregate(heldUpstream.port), currentFixture);
      const revisionA = initial.revision + 1;
      const operationA = await waitForOperation(management, mutationA, ['converged'], currentFixture);
      expect(operationA.operation).toMatchObject({
        mutation_id: mutationA, expected_revision: initial.revision, committed_revision: revisionA, state: 'converged',
      });
      const workersA = await waitForServing(management, revisionA, firstMaster, currentFixture);
      await recordOwnedWorkers(firstMaster, workersA);
      const workerIdsA = workersA.map((worker) => worker.worker_instance_id);
      expect(await probe(proxy, currentFixture)).toBe('A');

      const streamResponse = await fetch(`${proxy}/stream`, {
        signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(120_000)]),
      });
      expect(streamResponse.status).toBe(200);
      if (streamResponse.body === null) throw new Error('stream response body is missing');
      streamReader = streamResponse.body.getReader();
      const firstChunk = await readBounded(streamReader, 10_000);
      if (firstChunk.done || firstChunk.value === undefined) throw new Error('stream ended before its first chunk');
      expect(new TextDecoder().decode(firstChunk.value)).toContain('first');

      const mutationB = randomUUID();
      // A non-default WebSocket message limit is a global change, so this publication
      // must replace the workers instead of cutting over in place.
      await commit(management, revisionA, mutationB,
        aggregate(upstreamB.port!, undefined, { websocketMaxMessageBytes: 8 * 1024 * 1024 }), currentFixture);
      const revisionB = revisionA + 1;
      const workersB = await waitForServing(management, revisionB, firstMaster, currentFixture);
      await recordOwnedWorkers(firstMaster, workersB);
      const workerIdsB = workersB.map((worker) => worker.worker_instance_id);
      expectDisjoint(workerIdsB, workerIdsA);
      const operationB = await waitForOperation(management, mutationB, ['draining'], currentFixture);
      expect(operationB.operation).toMatchObject({
        mutation_id: mutationB, expected_revision: revisionA, committed_revision: revisionB, state: 'draining',
      });
      expectStartedWorkers(operationB, revisionB);
      expect(await probe(proxy, currentFixture)).toBe('B');
      await waitUntil(async () => await exactWorkerCount(firstMaster, workerIdsA) > 0,
        'the old streaming generation exited before the held request was released', 10_000);

      const mutationD = randomUUID();
      const next = aggregate(upstreamD.port!);
      queuedSave = saveConfiguration(management, revisionB, mutationD, next);
      void queuedSave.catch(() => undefined);
      await expectUnsaved(management, mutationD, currentFixture);
      expect((await snapshot(management, currentFixture)).revision).toBe(revisionB);
      expect(await probe(proxy, currentFixture)).toBe('B');

      const inheritedIngress = firstMaster.ingress;
      if (inheritedIngress?.identity === undefined) throw new Error('owned ingress identity is unavailable before the crash');
      expect(await probeProcessIdentity(inheritedIngress.identity)).toBe('exact');

      const crashStartedAt = Date.now();
      firstMaster.child.kill('SIGKILL');
      await waitUntil(() => firstMaster.child.signalCode === 'SIGKILL',
        'old master did not exit after SIGKILL', 10_000);
      expect(await queuedSave.then(() => 'response', () => 'connection_lost')).toBe('connection_lost');
      expect(await exactWorkerCount(firstMaster, workerIdsA)).toBeGreaterThan(0);
      expect(await exactWorkerCount(firstMaster, workerIdsB)).toBe(2);

      master = undefined;
      const restarted = await startMaster(currentFixture, currentLease);
      restartedMaster = restarted;
      restarted.ingress = inheritedIngress;
      for (const workerId of [...workerIdsA, ...workerIdsB]) {
        const owned = firstMaster.workers.get(workerId);
        if (owned?.identity === undefined) throw new Error(`worker identity ${workerId} was not captured`);
        restarted.workers.set(workerId, { pid: owned.pid, workerInstanceId: workerId, identity: owned.identity });
      }
      await waitForHealth(restarted, currentLease.base, currentFixture);

      if (restarted.ingress === undefined || restarted.ingress.identity === undefined) {
        throw new Error('restarted master did not reuse the owned ingress identity');
      }
      expect(restarted.ingress.workerInstanceId).toBe(inheritedIngress.workerInstanceId);
      expect(await probeProcessIdentity(restarted.ingress.identity)).toBe('exact');

      expect((await snapshot(management, currentFixture)).revision).toBe(revisionB);
      expect(await probe(proxy, currentFixture)).toBe('B');
      expect(await exactWorkerCount(restarted, workerIdsA)).toBeGreaterThan(0);
      expect(await exactWorkerCount(restarted, workerIdsB)).toBe(2);
      await expectUnsaved(management, mutationD, currentFixture);
      const heldB = await requestJson(`${management}/api/config/operations/${mutationB}`, {}, currentFixture);
      expect(heldB.response.status).toBe(202);
      expect((heldB.body as OperationBody).operation).toMatchObject({
        mutation_id: mutationB, committed_revision: revisionB, state: 'draining',
      });

      retirementDb = new Database(currentFixture.configDbPath, { readonly: true });
      retirementDb.exec('PRAGMA busy_timeout = 5000');
      await waitUntil(() => {
        const retirement = retirementDb!.query(
          'SELECT state, reason_code, updated_at FROM configuration_retirements WHERE mutation_id = ?',
        ).get(mutationB) as { state: string; reason_code: string | null; updated_at: number } | null;
        if (retirement?.state !== 'stopped' || retirement.reason_code !== 'exit_unknown'
          || retirement.updated_at < crashStartedAt) return false;
        const evidence = retirementDb!.query(
          'SELECT member_id, exit_state, cleanup_state FROM configuration_retirement_evidence WHERE mutation_id = ?',
        ).all(mutationB) as Array<{ member_id: string; exit_state: string; cleanup_state: string }>;
        const oldA = evidence.filter((row) => workerIdsA.includes(row.member_id));
        return oldA.length === workerIdsA.length
          && oldA.some((row) => row.exit_state === 'live' && row.cleanup_state === 'unknown');
      }, `retirement for ${mutationB} did not stop with an unproven old-A exit`, 30_000);
      expect(await exactWorkerCount(restarted, workerIdsA)).toBeGreaterThan(0);
      await expectUnsaved(management, mutationD, currentFixture);

      released.resolve();
      const tail = await readRemaining(streamReader, 20_000);
      expect(tail).toContain('last');
      streamReader = undefined;

      await waitForWorkersExited(restarted, workerIdsA,
        'old A worker processes did not exit after the held request completed');
      expect(await exactWorkerCount(restarted, workerIdsA)).toBe(0);
      const drainedB = await waitForOperation(management, mutationB, ['degraded'], currentFixture);
      expect(drainedB.operation).toMatchObject({
        mutation_id: mutationB, expected_revision: revisionA, committed_revision: revisionB,
        state: 'degraded', result_status: 202, error_code: 'old_worker_drain_failed',
      });

      expect((await snapshot(management, currentFixture)).revision).toBe(revisionB);
      expect(await probe(proxy, currentFixture)).toBe('B');
      await commitWhenReady(management, revisionB, mutationD, next, currentFixture);
      const revisionD = revisionB + 1;
      const convergedD = await waitForOperation(management, mutationD, ['converged'], currentFixture);
      expect(convergedD.operation).toMatchObject({ mutation_id: mutationD, committed_revision: revisionD, state: 'converged' });
      expectStartedWorkers(convergedD, revisionD);
      const workersD = await waitForServing(management, revisionD, restarted, currentFixture);
      await recordOwnedWorkers(restarted, workersD);
      const workerIdsD = workersD.map((worker) => worker.worker_instance_id);
      expectDisjoint(workerIdsD, workerIdsA);
      expectDisjoint(workerIdsD, workerIdsB);
      const finalSnapshot = await snapshot(management, currentFixture);
      expect(finalSnapshot.revision).toBe(revisionD);
      expect(finalSnapshot.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(workersD.every((worker) => worker.content_hash === finalSnapshot.content_hash)).toBe(true);
      expect(await probe(proxy, currentFixture)).toBe('D');
      await waitForWorkersExited(restarted, workerIdsB,
        'old B worker processes did not exit after D became serving');
      expect(await exactWorkerCount(restarted, workerIdsB)).toBe(0);
      expect(await exactWorkerCount(restarted, workerIdsD)).toBe(2);
    } catch (error) {
      testFailed = true;
      const activeMaster = master ?? restartedMaster ?? firstMaster;
      const diagnostics = (await activeMaster.diagnostics?.().catch((cause) => safeGatewayError(cause, currentFixture)) ?? '').slice(-12_000);
      throw new Error(safeGatewayError(new Error(`${safeGatewayError(error, currentFixture)}; master exit=${activeMaster.child.exitCode ?? activeMaster.child.signalCode ?? 'running'}; diagnostics=${diagnostics}`), currentFixture, 24_576));
    } finally {
      released.resolve();
      await queuedSave?.catch(() => undefined);
      retirementDb?.close();
      streamAbort.abort();
      if (streamReader !== undefined) await streamReader.cancel().catch(() => undefined);
      try {
        await heldUpstream?.stop(true);
      } catch (error) {
        testFailed = true;
        throw error;
      }
    }
  }, 150_000);

  test('pure configuration change hot-swaps in place while keeping worker PIDs and active HTTP/WebSocket streams', async () => {
    if (fixture === undefined || lease === undefined || master === undefined) {
      testFailed = true;
      throw new Error('real-process fixture did not initialize');
    }
    const currentFixture = fixture;
    const currentLease = lease;
    const currentMaster = master;
    const management = `http://127.0.0.1:${currentLease.base}`;
    const proxy = `http://127.0.0.1:${currentLease.block.ports[1]}`;
    const proxyPort = currentLease.block.ports[1];
    const streamAbort = new AbortController();
    const released = Promise.withResolvers<void>();
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let inPlaceDb: Database | undefined;
    let oldSocket: WebSocket | undefined;
    let newSocket: WebSocket | undefined;
    let oldUpstream: ReturnType<typeof Bun.serve> | undefined;
    let newUpstream: ReturnType<typeof Bun.serve> | undefined;
    /** Reads the next text frame; a socket failure rejects instead of hanging. */
    const nextText = (socket: WebSocket, timeoutMs: number): Promise<string> => new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void): void => { clearTimeout(timer); socket.removeEventListener('message', onMessage); socket.removeEventListener('close', onClose); settle(); };
      const onMessage = (event: MessageEvent): void => {
        if (typeof event.data !== 'string') return;
        finish(() => resolve(event.data));
      };
      const onClose = (): void => finish(() => reject(new Error('fixture WebSocket closed before it answered')));
      timer = setTimeout(() => finish(() => reject(new Error(`fixture WebSocket did not answer within ${timeoutMs}ms`))), timeoutMs);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
    });
    const opened = (url: string): Promise<WebSocket> => new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(socket), { once: true });
      socket.addEventListener('error', () => reject(new Error(`fixture WebSocket ${url} failed to open`)), { once: true });
    });
    const send = async (socket: WebSocket, text: string, timeoutMs = 10_000): Promise<string> => {
      const answer = nextText(socket, timeoutMs);
      socket.send(text);
      return await answer;
    };
    const closed = (socket: WebSocket): Promise<void> => new Promise((resolve) => {
      if (socket.readyState === WebSocket.CLOSED) { resolve(); return; }
      socket.addEventListener('close', () => resolve(), { once: true });
      socket.close(1000, 'fixture release');
    });
    const physicalBatch = (workers: readonly RuntimeWorker[]) => workers
      .map(({ worker_instance_id, pid, boot_nonce }) => ({ worker_instance_id, pid, boot_nonce }))
      .sort((left, right) => left.worker_instance_id.localeCompare(right.worker_instance_id));
    const inPlaceState = (mutationId: string): string | null => (inPlaceDb!.query(
      'SELECT state FROM configuration_in_place_publications WHERE mutation_id = ?',
    ).get(mutationId) as { state: string } | null)?.state ?? null;
    const upstream = (marker: string, holdStream: boolean) => Bun.serve<{ marker: string }>({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, server) => {
        const url = new URL(request.url);
        if (url.pathname === '/probe') return new Response(marker, { headers: { 'content-type': 'text/plain' } });
        if (url.pathname === '/ws') {
          if (server.upgrade(request, { data: { marker } })) return undefined as never;
          return new Response('fixture WebSocket upgrade failed', { status: 500 });
        }
        if (url.pathname !== '/stream') return new Response('fixture not found', { status: 404 });
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('first\n'));
            void (holdStream ? released.promise : Promise.resolve()).then(() => {
              try {
                controller.enqueue(encoder.encode('last\n'));
                controller.close();
              } catch {
                // The client cancelled or the test already failed.
              }
            });
          },
        }), { headers: { 'content-type': 'text/plain' } });
      },
      websocket: {
        message(socket, text) { socket.send(`${socket.data.marker}:${String(text)}`); },
      },
    });

    try {
      oldUpstream = upstream('old', true);
      newUpstream = upstream('new', false);
      if (oldUpstream.port === undefined || newUpstream.port === undefined) {
        throw new Error('in-place fixture upstreams did not bind');
      }

      const initial = await snapshot(management, currentFixture);
      const mutationSetup = randomUUID();
      await commitWhenReady(management, initial.revision, mutationSetup, aggregate(oldUpstream.port), currentFixture);
      const revisionSetup = initial.revision + 1;
      expect((await waitForOperation(management, mutationSetup, ['converged'], currentFixture)).operation)
        .toMatchObject({ mutation_id: mutationSetup, committed_revision: revisionSetup, state: 'converged' });
      const workersBefore = await waitForServing(management, revisionSetup, currentMaster, currentFixture);
      await recordOwnedWorkers(currentMaster, workersBefore);
      const workerIdsBefore = workersBefore.map((worker) => worker.worker_instance_id);
      const batchBefore = physicalBatch(workersBefore);
      expect(await probe(proxy, currentFixture)).toBe('old');

      const streamResponse = await fetch(`${proxy}/stream`, {
        signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(60_000)]),
      });
      expect(streamResponse.status).toBe(200);
      if (streamResponse.body === null) throw new Error('stream response body is missing');
      streamReader = streamResponse.body.getReader();
      const firstChunk = await readBounded(streamReader, 10_000);
      if (firstChunk.done || firstChunk.value === undefined) throw new Error('stream ended before its first chunk');
      expect(new TextDecoder().decode(firstChunk.value)).toContain('first');
      oldSocket = await opened(`ws://127.0.0.1:${proxyPort}/ws`);
      expect(await send(oldSocket, 'before')).toBe('old:before');

      // Only the endpoint target changes: the serving processes keep their identity.
      const mutationHotSwap = randomUUID();
      await commit(management, revisionSetup, mutationHotSwap, aggregate(newUpstream.port), currentFixture);
      const revisionHotSwap = revisionSetup + 1;
      const workersAfter = await waitForServing(management, revisionHotSwap, currentMaster, currentFixture);
      await recordOwnedWorkers(currentMaster, workersAfter);
      expect(physicalBatch(workersAfter)).toEqual(batchBefore);
      expect(await exactWorkerCount(currentMaster, workerIdsBefore)).toBe(2);

      // Every new request reaches the new version on both workers, while the streams that
      // the previous version already accepted keep their serving target.
      for (let attempt = 0; attempt < 4; attempt += 1) expect(await probe(proxy, currentFixture)).toBe('new');
      newSocket = await opened(`ws://127.0.0.1:${proxyPort}/ws`);
      expect(await send(newSocket, 'fresh')).toBe('new:fresh');
      await closed(newSocket);
      newSocket = undefined;
      expect(await send(oldSocket, 'during')).toBe('old:during');

      expect((await waitForOperation(management, mutationHotSwap, ['draining'], currentFixture)).operation)
        .toMatchObject({ mutation_id: mutationHotSwap, committed_revision: revisionHotSwap, state: 'draining' });
      inPlaceDb = new Database(currentFixture.configDbPath, { readonly: true });
      inPlaceDb.exec('PRAGMA busy_timeout = 5000');
      // The previous version is sealed but cannot be reclaimed while its streams are open.
      await waitUntil(() => inPlaceState(mutationHotSwap) === 'sealed',
        'in-place ledger did not reach sealed while the previous streams were open', 20_000);
      expect(await exactWorkerCount(currentMaster, workerIdsBefore)).toBe(2);

      released.resolve();
      const tail = await readRemaining(streamReader, 20_000);
      expect(tail).toContain('last');
      streamReader = undefined;
      await closed(oldSocket);
      oldSocket = undefined;

      expect((await waitForOperation(management, mutationHotSwap, ['converged'], currentFixture)).operation)
        .toMatchObject({ mutation_id: mutationHotSwap, committed_revision: revisionHotSwap, state: 'converged', result_status: 200 });
      expect(inPlaceState(mutationHotSwap)).toBe('released');
      expect(inPlaceDb.query('SELECT mutation_id FROM configuration_retirements WHERE mutation_id = ?')
        .get(mutationHotSwap)).toBeNull();
      expect(physicalBatch(await waitForServing(management, revisionHotSwap, currentMaster, currentFixture))).toEqual(batchBefore);
      expect(await probe(proxy, currentFixture)).toBe('new');
    } catch (error) {
      testFailed = true;
      const diagnostics = (await currentMaster.diagnostics?.().catch((cause) => safeGatewayError(cause, currentFixture)) ?? '').slice(-12_000);
      throw new Error(safeGatewayError(new Error(`${safeGatewayError(error, currentFixture)}; master exit=${currentMaster.child.exitCode ?? currentMaster.child.signalCode ?? 'running'}; diagnostics=${diagnostics}`), currentFixture, 24_576));
    } finally {
      released.resolve();
      streamAbort.abort();
      if (streamReader !== undefined) await streamReader.cancel().catch(() => undefined);
      for (const socket of [oldSocket, newSocket]) {
        if (socket === undefined) continue;
        socket.close(1000, 'fixture cleanup');
        await closed(socket).catch(() => undefined);
      }
      inPlaceDb?.close();
      let upstreamsClosed = true;
      for (const server of [oldUpstream, newUpstream]) {
        try { await server?.stop(true); } catch { upstreamsClosed = false; }
      }
      if (!upstreamsClosed) { testFailed = true; throw new Error('in-place fixture upstreams did not stop'); }
    }
  }, 120_000);
});
