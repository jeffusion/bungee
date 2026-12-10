import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deriveWorkerSupervisionCredential,
  deriveWorkerSupervisionSeed,
  signWorkerDescriptor,
  WorkerSupervisionHttpServer,
  type WorkerDescriptorBody,
} from '../../../src/supervision';
import { discoverSupervisedWorkers } from '../../../src/master-runtime/supervised-worker-discovery';
import { WorkerControllerClient, type WorkerStatusPayload } from '../../../src/master-runtime/supervised-worker-client';
import type { ConfigWorkerRuntimeController } from '../../../src/config-publication';
import { startCurrentMessage, PLUGIN_CATALOG_HASH } from '../../helpers/config-publication-worker-runtime';

const ROOT = new Uint8Array(32).fill(8);
const AUTHORITY = { controller_epoch: 3, controller_id: '80000000-0000-4000-8000-000000000001' } as const;
const GENERATION = '10000000-0000-4000-8000-000000000001';
const HASH = `sha256:${'a'.repeat(64)}` as const;
const CATALOG = `sha256:${'b'.repeat(64)}` as const;

function worker(workerInstanceId: string, bootNonce: string, controlPort: number, pid: number, privatePort: number) {
  const credential = deriveWorkerSupervisionCredential(
    deriveWorkerSupervisionSeed(ROOT, GENERATION, workerInstanceId, 0), bootNonce,
  );
  const message = {
    status: 'config-ready' as const, master_generation: GENERATION, worker_instance_id: workerInstanceId,
    worker_slot: 0, boot_nonce: bootNonce, pid, revision: 1, content_hash: HASH,
    plugin_catalog_hash: CATALOG, private_port: privatePort, plugin_runtime_generation: 1,
    required_plugins: [], serving_plugins: [], publication: null,
  };
  const body: WorkerDescriptorBody = {
    schema: 'bungee-worker-descriptor-v1', role: 'worker', master_generation: GENERATION,
    worker_instance_id: workerInstanceId, worker_slot: 0, boot_nonce: bootNonce, pid, control_port: controlPort,
    master_control_port: 3011, phase: 'serving', frozen: false, private_port: privatePort, revision: 1, content_hash: HASH,
    plugin_catalog_hash: CATALOG, started_at: 1, evidence: { kind: 'ready', message },
  };
  const status = {
    schema: 'bungee-worker-status-v1' as const, role: 'worker' as const, master_generation: GENERATION,
    worker_instance_id: workerInstanceId, worker_slot: 0, boot_nonce: bootNonce, pid, control_port: controlPort,
    master_control_port: 3011, phase: 'serving' as const, frozen: false, private_port: privatePort, revision: 1, content_hash: HASH,
    plugin_catalog_hash: CATALOG, started_at: 1, evidence: { kind: 'ready' as const, message }, authority: AUTHORITY,
    snapshot_hash: HASH, request_correlation: '90000000-0000-4000-8000-000000000001', replay: { sequence: 1, request_id: 'a0000000-0000-4000-8000-000000000001' },
  } as WorkerStatusPayload;
  return { credential, descriptor: signWorkerDescriptor(body, credential.process_key), status };
}

test('orphan-inventory returns authenticated overlapping workers while exact-admission fails closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-discovery-'));
  const a = worker('40000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001', 43101, 101, 44101);
  const b = worker('40000000-0000-4000-8000-000000000002', '50000000-0000-4000-8000-000000000002', 43102, 102, 44102);
  const files = [
    [join(directory, 'a.json'), a], [join(directory, 'b.json'), b],
  ] as const;
  for (const [file, value] of files) await writeFile(file, JSON.stringify(value.descriptor));
  const clientFor = (identity: { readonly worker_instance_id: string }) => ({
    attach: async () => identity.worker_instance_id === a.status.worker_instance_id ? a.status : b.status,
  } as unknown as WorkerControllerClient);
  try {
    const inventory = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'orphan-inventory', clientFor,
    });
    expect(inventory.workers).toHaveLength(2);
    expect(inventory.issues.some((item) => item.kind === 'duplicate')).toBe(true);

    const exact = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'exact-admission',
      expectedAdmission: {
        master_generation: GENERATION, websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: 1, revision: 1, content_hash: HASH, plugin_catalog_hash: CATALOG,
        workers: [{ master_generation: GENERATION, worker_instance_id: a.status.worker_instance_id, worker_slot: 0,
          boot_nonce: a.status.boot_nonce, private_port: a.status.private_port! }],
      }, clientFor,
    });
    expect(exact.workers).toHaveLength(1);
    expect(exact.workers[0]!.status.worker_instance_id).toBe(a.status.worker_instance_id);

    for (const [label, status, expectedKind] of [
      ['same-port-other-evidence', { ...a.status, revision: 2 }, 'malformed'],
      ['missing-master-port', { ...a.status, master_control_port: undefined }, 'master_control_mismatch'],
      ['different-master-port', { ...a.status, master_control_port: 3012 }, 'master_control_mismatch'],
    ] as const) {
      const result = await discoverSupervisedWorkers({
        runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'exact-admission',
        expectedAdmission: {
          master_generation: GENERATION, websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: 1, revision: 1, content_hash: HASH, plugin_catalog_hash: CATALOG,
          workers: [{ master_generation: GENERATION, worker_instance_id: a.status.worker_instance_id, worker_slot: 0,
            boot_nonce: a.status.boot_nonce, private_port: a.status.private_port! }],
        },
        clientFor: (identity) => ({ attach: async () => identity.worker_instance_id === a.status.worker_instance_id ? status : b.status } as unknown as WorkerControllerClient),
      });
      expect(result.issues.some((issue) => issue.kind === expectedKind), label).toBe(true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('orphan-inventory reports tampered descriptors without authenticating or returning them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-discovery-tampered-'));
  const value = worker('40000000-0000-4000-8000-000000000003', '50000000-0000-4000-8000-000000000003', 43103, 103, 44103);
  const tampered = { ...value.descriptor, pid: value.descriptor.pid + 1 };
  await writeFile(join(directory, 'tampered.json'), JSON.stringify(tampered));
  let attaches = 0;
  try {
    const result = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'orphan-inventory',
      clientFor: () => { attaches += 1; throw new Error('must not attach'); },
    });
    expect(result.workers).toHaveLength(0);
    expect(result.issues[0]?.kind).toBe('tampered');
    expect(attaches).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('discovery preserves a leased worker authority and reattaches only a frozen session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-discovery-authority-'));
  const value = worker('40000000-0000-4000-8000-000000000004', '50000000-0000-4000-8000-000000000004', 43104, process.pid, 44104);
  const identity = { master_generation: GENERATION, worker_instance_id: value.status.worker_instance_id, worker_slot: 0 };
  let now = Date.now();
  const server = new WorkerSupervisionHttpServer({
    credential: value.credential, identity, controlPort: 43104, masterControlPort: 3011,
    descriptorPath: join(directory, 'worker.json'), clock: () => now,
    runtime: { async apply() { return { ok: true, message: value.status.evidence.message! }; }, async failClosed() {} } as ConfigWorkerRuntimeController,
  });
  const client = new WorkerControllerClient({
    baseUrl: 'http://127.0.0.1:43104', credential: value.credential, authority: AUTHORITY,
    fetch: (async (input, init) => server.fetch(new Request(String(input), init))) as typeof globalThis.fetch,
  });
  const authorities: Array<WorkerStatusPayload['authority'] | null> = [];
  try {
    await client.attach();
    await client.start({ ...startCurrentMessage(1), ...identity });
    server.subscribeControllerAuthority(authority => { authorities.push(authority); });
    const discover = () => discoverSupervisedWorkers({
      runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011,
      mode: 'orphan-inventory', clientFor: () => client,
    });
    const active = await discover();
    expect(active.issues).toEqual([]);
    expect(active.workers).toHaveLength(1);
    expect(authorities).toEqual([]);
    expect(server.currentControllerAuthorityIfLeased()).toEqual(AUTHORITY);

    now += 20_000;
    expect(server.currentControllerAuthorityIfLeased()).toBeNull();
    now = Date.now();
    const frozen = await discover();
    expect(frozen.issues).toEqual([]);
    expect(frozen.workers).toHaveLength(1);
    expect(frozen.workers[0]!.status.frozen).toBe(false);
    expect(authorities).toEqual([null, AUTHORITY]);
  } finally {
    client.disconnect(false);
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

const CANDIDATE_HASH = `sha256:${'c'.repeat(64)}` as const;
const PROMOTED_REVISION = 2;

function candidateAdmission(workerInstanceId: string, bootNonce: string, privatePort: number, sequence = 2) {
  return {
    master_generation: GENERATION, websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024,
    admission_sequence: sequence, revision: PROMOTED_REVISION, content_hash: CANDIDATE_HASH, plugin_catalog_hash: PLUGIN_CATALOG_HASH,
    workers: [{ master_generation: GENERATION, worker_instance_id: workerInstanceId, worker_slot: 0,
      boot_nonce: bootNonce, private_port: privatePort }],
  };
}

type SlotSnapshot = NonNullable<WorkerStatusPayload['version_slots']>[number];

/** A serving worker whose version-slot registry is driven by the signed version commands. */
function versionSlotRuntime() {
  const snapshot = (revision: number, contentHash: string, state: SlotSnapshot['state'], sequence: number | null): SlotSnapshot => ({
    revision, content_hash: contentHash, plugin_catalog_hash: PLUGIN_CATALOG_HASH, state, admission_sequence: sequence,
    active_requests: 0, active_websockets: 0, active_auxiliaries: 0, reclaim_blocked: false, health_checks_active: 0,
  });
  let slots: SlotSnapshot[] = [];
  return {
    get slots() { return slots; },
    async apply(command: { command: string; revision: number; content_hash: string; plugin_catalog_hash: string }) {
      if (command.command !== 'start-current-config-worker' && command.command !== 'start-config-worker') {
        return { ok: false as const, error: new Error('unsupported') };
      }
      slots = [snapshot(command.revision, command.content_hash, 'active', null)];
      return { ok: true as const, message: {
        status: 'config-ready' as const, master_generation: GENERATION, worker_instance_id: '40000000-0000-4000-8000-000000000005',
        worker_slot: 0, boot_nonce: '50000000-0000-4000-8000-000000000005', pid: process.pid, revision: command.revision,
        content_hash: command.content_hash, plugin_catalog_hash: command.plugin_catalog_hash, private_port: 44105,
        plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [], publication: command.publication ?? null,
      } };
    },
    async prepareVersion(command: { revision: number; content_hash: string; admission_sequence?: number }) {
      slots = [...slots, snapshot(command.revision, command.content_hash, 'prepared', command.admission_sequence ?? null)];
      return slots;
    },
    async promoteVersion(command: { revision: number; content_hash: string; admission_sequence?: number }) {
      const held = slots.find(entry => entry.revision === command.revision);
      if (held === undefined) throw new Error('slot_not_found');
      slots = slots.map(entry => entry.revision === command.revision
        ? snapshot(entry.revision, entry.content_hash, 'active', command.admission_sequence ?? null) : entry);
      return slots;
    },
    async sealVersion(command: { revision: number }) {
      slots = slots.filter(entry => entry.revision !== command.revision);
      return { outcome: 'reclaimed' as const, slots };
    },
    async abortPreparedVersion(command: { revision: number }) {
      slots = slots.filter(entry => entry.revision !== command.revision);
      return slots;
    },
    versionSlots() { return slots; },
    drainStatus() { return null; },
    async failClosed() {},
  };
}

test('a promoted worker is adopted by the candidate admission through its refreshed signed facts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-discovery-promoted-'));
  const value = worker('40000000-0000-4000-8000-000000000005', '50000000-0000-4000-8000-000000000005', 43105, process.pid, 44105);
  const identity = { master_generation: GENERATION, worker_instance_id: value.status.worker_instance_id, worker_slot: 0 };
  const runtime = versionSlotRuntime();
  const server = new WorkerSupervisionHttpServer({
    credential: value.credential, identity, controlPort: 43105, masterControlPort: 3011,
    descriptorPath: join(directory, 'worker.json'), runtime: runtime as unknown as ConfigWorkerRuntimeController,
  });
  const client = new WorkerControllerClient({
    baseUrl: 'http://127.0.0.1:43105', credential: value.credential, authority: AUTHORITY,
    fetch: (async (input, init) => server.fetch(new Request(String(input), init))) as typeof globalThis.fetch,
  });
  try {
    await client.attach();
    await client.start({ ...startCurrentMessage(1), ...identity });
    await client.prepareVersion({ ...identity, revision: PROMOTED_REVISION, content_hash: CANDIDATE_HASH,
      plugin_catalog_hash: PLUGIN_CATALOG_HASH, admission_sequence: 2, activated_plugin_names: [],
      aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] } });
    const promoted = await client.promoteVersion({ ...identity, revision: PROMOTED_REVISION, content_hash: CANDIDATE_HASH,
      plugin_catalog_hash: PLUGIN_CATALOG_HASH, admission_sequence: 2 });
    expect(promoted.revision).toBe(PROMOTED_REVISION);
    expect(promoted.content_hash).toBe(CANDIDATE_HASH);
    expect(promoted.evidence.message?.revision).toBe(PROMOTED_REVISION);
    expect(promoted.evidence.message?.content_hash).toBe(CANDIDATE_HASH);
    const discovered = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'exact-admission',
      expectedAdmission: candidateAdmission(value.status.worker_instance_id, value.status.boot_nonce!, 44105), clientFor: () => client,
    });
    expect(discovered.issues).toEqual([]);
    expect(discovered.workers).toHaveLength(1);
    expect(discovered.workers[0]!.status.revision).toBe(PROMOTED_REVISION);
  } finally {
    client.disconnect(false);
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('only in-place recovery may adopt a worker whose candidate slot is still prepared', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-discovery-prepared-'));
  const value = worker('40000000-0000-4000-8000-000000000006', '50000000-0000-4000-8000-000000000006', 43106, process.pid, 44106);
  const preparedSlot: SlotSnapshot = {
    revision: PROMOTED_REVISION, content_hash: CANDIDATE_HASH, plugin_catalog_hash: PLUGIN_CATALOG_HASH, state: 'prepared', admission_sequence: 2,
    active_requests: 0, active_websockets: 0, active_auxiliaries: 0, reclaim_blocked: false, health_checks_active: 0,
  };
  const staleClient = { attach: async () => ({ ...value.status, version_slots: [preparedSlot] }) } as unknown as WorkerControllerClient;
  const discover = (expectedPrivatePort: number, allowPreparedInPlaceCandidate?: boolean) => discoverSupervisedWorkers({
    runtimeWorkersDirectory: directory, rootKey: ROOT, authority: AUTHORITY, masterControlPort: 3011, mode: 'exact-admission',
    expectedAdmission: candidateAdmission(value.status.worker_instance_id, value.status.boot_nonce!, expectedPrivatePort),
    clientFor: () => staleClient,
    ...(allowPreparedInPlaceCandidate === undefined ? {} : { allowPreparedInPlaceCandidate }),
  });
  try {
    await writeFile(join(directory, 'worker.json'), JSON.stringify(value.descriptor));

    const refused = await discover(44106);
    expect(refused.workers).toHaveLength(0);
    expect(refused.issues.some((item) => item.kind === 'stale')).toBe(true);

    const admitted = await discover(44106, true);
    expect(admitted.issues).toEqual([]);
    expect(admitted.workers).toHaveLength(1);

    const wrongPort = await discover(44199, true);
    expect(wrongPort.workers).toHaveLength(0);
    expect(wrongPort.issues.some((item) => item.kind === 'stale')).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
