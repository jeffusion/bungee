import {pluginStateFixturePath} from '../helpers/plugin-state-fixture';
/**
 * Real production-entry plugin RPC acceptance: a REAL master plus its two supervised
 * workers launched through DaemonManager
 * activate a control-plane provider plugin and a worker consumer plugin through real
 * manifests. The consumer consumes the control-provided RPC service during worker
 * bootstrap over the authenticated peer transport, then repeats an idempotent
 * local-transaction command.
 *
 * Proven here:
 *  - the bootstrap query is served by the control provider for BOTH supervised worker
 *    PIDs (real per-worker evidence, matched against `/api/config/runtime`);
 *  - the same stable operation id is not re-executed (one host atomic planner run, one
 *    stored result) and `queryResult` returns that durable result;
 *  - the journal survives a full master restart: the restarted workers read the same
 *    committed result with zero planner runs in the new control instance;
 *  - a management-only method is refused from the bootstrap frame (`wrong_purpose`);
 *  - a caller-cancelled gated query never yields a business result (`cancelled`).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { captureProcessIdentity, probeProcessIdentity, probeProcessInstance } from '../../packages/core/src/master-runtime/process-identity';
import { ConfigRepository } from '../../packages/core/src/config-storage';
import { hashConfigurationContent } from '../../packages/core/src/config-storage/content-hash';
import { buildPluginManifestCatalog } from '../../packages/core/src/plugin-manifest-catalog';
import {
  cleanupGatewayFixture,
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
import { createRpcGatewayFixture, RPC_PROBE_CONSUMER, RPC_PROBE_PROVIDER } from '../helpers/plugin-rpc-gateway-fixture';
import { ensureTestPortBlockClosed } from '../helpers/test-port-block-broker';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';

const SERVICE_ID = '10000000-0000-4000-8000-000000000201';
const UPSTREAM_ID = '20000000-0000-4000-8000-000000000201';
const ROUTE_ID = '30000000-0000-4000-8000-000000000201';

function probeAggregate(): ConfigurationAggregate {
  const serviceId = '10000000-0000-4000-8000-000000000202';
  return {
    plugin_activations: [
      { plugin_name: RPC_PROBE_PROVIDER },
      { plugin_name: RPC_PROBE_CONSUMER },
    ],
    logical_configuration: {
      plugins: [],
      services: [{
        id: serviceId, position: 2, name: 'rpc-probe-noop', plugins: [],
        endpoints: [{
          id: '20000000-0000-4000-8000-000000000202', position: 1, target: 'http://127.0.0.1:9/', weight: 100, priority: 1, is_disabled: false, plugins: [],
        }],
      }],
      routes: [{
        id: '30000000-0000-4000-8000-000000000202', position: 2, path: '/rpc-probe-noop', service_references: [{ id: crypto.randomUUID(), position: 0, service_id: serviceId, weight: 100, priority: 1, is_disabled: false }], plugins: [],
      }],
    },
  };
}

type ProbeReport = { purpose: string | null; payload: Record<string, any> };
type ProbeState = {
  crashEntered: Array<{pid: number; kind: string}>;
  plannerRuns: number;
  shutdownActivePids: number[];
  calls: Array<{ method: string; purpose: string | null; pid: number | null }>;
  reports: ProbeReport[];
  slow: { entered: boolean; aborted: boolean };
};

type RuntimeWorker = { pid: number; worker_instance_id: string; boot_nonce: string };

describe('plugin RPC gateway real-process integration (control provider ↔ supervised workers)', () => {
  let fixture: GatewayFixture | undefined;
  let lease: PortLease | undefined;
  let master: OwnedMaster | undefined;
  let probeRevision: number;
  const masterStartup: GatewayMasterStartupState = { attempted: false, errors: [] };
  // Only the last case sets this; a failed run must keep its fixture for diagnosis.
  let preserveFixtureOnFailure = false;

  async function startGatewayMaster(currentFixture: GatewayFixture, currentLease: PortLease): Promise<OwnedMaster> {
    try {
      master = await startTrackedGatewayMaster(masterStartup, currentFixture, currentLease);
      return master;
    } catch (error) {
      master = masterStartup.master;
      throw error;
    }
  }

  beforeAll(async () => {
    fixture = await createRpcGatewayFixture();
    lease = await reservePortBlock();
    const mutationId = randomUUID();
    const catalog = await buildPluginManifestCatalog({ scanDirectories: [fixture.pluginsPath] });
    const repository = ConfigRepository.open(fixture.configDbPath, { compileOptions: catalog.toCompileOptions() });
    try {
      const initialRevision = repository.getSnapshot().revision;
      expect(initialRevision).toBeGreaterThan(0);
      expect(repository.commit({ expected_revision: initialRevision, mutation_id: mutationId, aggregate: probeAggregate(), kind: 'config',
        created_at: Date.now(), target_worker_slots: [0, 1] }).kind).toBe('committed');
      probeRevision = initialRevision + 1;
    } finally { repository.close(); }
    master = await startGatewayMaster(fixture, lease);
    await waitForHealth(master, lease.base, fixture);
    const management = `http://127.0.0.1:${lease.base}`;
    await waitForOperation(management, mutationId, fixture);
    await recordOwnedWorkers(master, await waitForWorkers(management, probeRevision, fixture));
  }, 90_000);

  afterAll(async () => {
    const evidenceFixture = fixture;
    const cleanupErrors: unknown[] = [...masterStartup.errors];
    let shutdownVerified = false;
    if (master !== undefined) {
      try {
        await stopOwnedMaster(master);
        shutdownVerified = true;
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    let leaseReleased = !masterStartup.attempted;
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
    const portsVerifiedClosed = !masterStartup.attempted || leaseReleased;
    if (fixture !== undefined) {
      if (preserveFixtureOnFailure) {
        console.error(`preserving fixture of failed case at ${fixture.root}`);
      } else {
        try {
          const removed = await cleanupGatewayFixture(fixture, {
            startupAttempted: masterStartup.attempted,
            master,
            shutdownVerified,
            portsVerifiedClosed,
          });
          if (!removed) cleanupErrors.push(new Error(`startup, process ownership, or port closure is unverified; preserving fixture and logs at ${fixture.root}`));
        } catch (error) { cleanupErrors.push(error); }
      }
      fixture = undefined;
    }
    if (cleanupErrors.length) {
      const summaries = cleanupErrors.map((error) => evidenceFixture === undefined
        ? error instanceof Error ? error.message : 'unknown cleanup error'
        : safeGatewayError(error, evidenceFixture, 4_096));
      throw new Error(`gateway startup/cleanup failures: ${summaries.join('\n').slice(-24_576)}`);
    }
  }, 45_000);

  test('a control provider serves both supervised workers and its journal survives restart', async () => {
    if (fixture === undefined || lease === undefined || master === undefined) {
      throw new Error('real-process fixture did not initialize');
    }
    const currentFixture = fixture;
    const currentLease = lease;
    const management = `http://127.0.0.1:${currentLease.base}`;

    try {
      const revision = probeRevision;
      const firstWorkers = await waitForWorkers(management, revision, currentFixture);
      await recordOwnedWorkers(master, firstWorkers);
      expect(firstWorkers).toHaveLength(2);
      const firstPids = firstWorkers.map((worker) => worker.pid).sort((left, right) => left - right);
      const firstInstances = firstWorkers.map((worker) => worker.worker_instance_id).sort();

      // ---- bootstrap: both workers must have used the control RPC during initialization.
      const bootstrapState = await waitForProbeState(management, currentFixture, (state) => {
        const boot = bootstrapReports(state);
        if (boot.length < 2 || new Set(boot.map((report) => report.payload.pid)).size !== 2) return false;
        if (state.plannerRuns < 1) return false;
        return boot.every((report) => report.payload.adminCode === 'wrong_purpose'
          && numberOrNull(report.payload.commandValue?.value) !== null
          && report.payload.commandValue?.value === report.payload.commandRepeat?.value
          && report.payload.commandValue?.value === report.payload.persisted?.value);
      }, 'two supervised workers did not complete the bootstrap control RPC sequence');

      const bootReports = bootstrapReports(bootstrapState);
      expect(bootReports.map((report) => report.payload.pid).sort((left, right) => left - right)).toEqual(firstPids);
      for (const report of bootReports) {
        expect(report.purpose).toBe('bootstrap');
        expect(report.payload.echoPurpose).toBe('bootstrap');
        expect(report.payload.adminCode).toBe('wrong_purpose');
        expect(report.payload.commandValue).toMatchObject({ plannerRuns: 1 });
        expect(report.payload.persisted).toEqual(report.payload.commandValue);
      }
      // CAS preparation may invoke a pure planner concurrently. Only one durable
      // mutation may commit, regardless of the number of prepared plans.
      const stateDb = new Database(pluginStateFixturePath(currentFixture.configDbPath), { readonly: true });
      try {
        expect(stateDb.query('SELECT version, value_json FROM plugin_durable_records WHERE key = ?')
          .all('rpc-probe-allocate')).toEqual([{ version: 1, value_json: '{"value":1}' }]);
      } finally { stateDb.close(); }
      const expectedCommandValue = bootReports[0]!.payload.commandValue.value as number;
      expect([...new Set(bootstrapState.calls
        .filter((call) => call.method === 'echo' && call.purpose === 'bootstrap')
        .map((call) => call.pid))]
        .sort((left, right) => (left ?? 0) - (right ?? 0))).toEqual(firstPids);

      // ---- background: a genuine (non-inherited) background-purpose round.
      const backgroundState = await waitForProbeState(management, currentFixture, (state) => {
        const background = backgroundReports(state);
        if (background.length < 2 || new Set(background.map((report) => report.payload.pid)).size !== 2) return false;
        return background.every((report) => report.purpose === 'background'
          && report.payload.pulsePurpose === 'background'
          && numberOrNull(report.payload.commandValue?.value) !== null
          && report.payload.commandValue?.value === report.payload.persisted?.value
          && report.payload.cancelCode === 'cancelled');
      }, 'workers did not complete the background control RPC sequence');
      const bgReports = backgroundReports(backgroundState);
      expect(bgReports.map((report) => report.payload.pid).sort((left, right) => left - right)).toEqual(firstPids);
      for (const report of bgReports) {
        expect(report.payload.commandValue.value).toBe(expectedCommandValue);
        expect(report.payload.persisted.value).toBe(expectedCommandValue);
        expect(report.payload.cancelCode).toBe('cancelled');
        expect(report.payload.calleeEntered).toBe(true);
        expect(report.payload.calleeAborted).toBe(true);
      }

      // ---- restart: the durable journal must serve the same committed result.
      // Both workers still have accepted business work when authenticated shutdown freezes authority.
      await requestJson(`${management}/api/plugins/${RPC_PROBE_PROVIDER}/control/crash`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shutdownGate: true }),
      }, currentFixture);
      const shutdownState = await waitForProbeState(management, currentFixture,
        state => firstPids.every(pid => state.shutdownActivePids.includes(pid)),
        'both workers did not have active shutdown-gated queries');
      expect(shutdownState.shutdownActivePids.sort((left, right) => left - right)).toEqual(firstPids);
      await stopOwnedMaster(master);
      master = undefined;
      await waitUntil(async () => firstPids.every((pid) => !isPidAlive(pid)), 'old serving workers did not exit', 15_000);
      await ensureTestPortBlockClosed(currentLease.block);

      master = await startGatewayMaster(currentFixture, currentLease);
      await waitForHealth(master, currentLease.base, currentFixture);
      const afterWorkers = await waitForWorkers(management, revision, currentFixture);
      await recordOwnedWorkers(master, afterWorkers);
      expect(afterWorkers).toHaveLength(2);
      expect(afterWorkers.map((worker) => worker.worker_instance_id).sort()).not.toEqual(firstInstances);
      const afterPids = afterWorkers.map((worker) => worker.pid).sort((left, right) => left - right);

      const restartState = await waitForProbeState(management, currentFixture, (state) => {
        const boot = bootstrapReports(state);
        if (boot.length < 2 || new Set(boot.map((report) => report.payload.pid)).size !== 2) return false;
        if (state.plannerRuns !== 0) return false;
        return boot.every((report) => report.payload.commandValue?.value === expectedCommandValue
          && report.payload.persisted?.value === expectedCommandValue);
      }, 'the durable command journal did not survive the master restart');

      expect(restartState.plannerRuns).toBe(0);
      const restartBoot = bootstrapReports(restartState);
      expect(restartBoot.map((report) => report.payload.pid).sort((left, right) => left - right)).toEqual(afterPids);
      for (const report of restartBoot) {
        expect(report.payload.commandValue.value).toBe(expectedCommandValue);
        expect(report.payload.persisted.value).toBe(expectedCommandValue);
      }
    } catch (error) {
      const runtime = await requestJson(`${management}/api/config/runtime`, { signal: AbortSignal.timeout(2_000) }, currentFixture)
        .then(result => result.body, () => null);
      const provider = await readProbeState(management, currentFixture);
      console.error(scrub(JSON.stringify({ event: 'rpc_probe_failure_snapshot', runtime, provider,
        workerDiagnostics: await readWorkerDiagnostics(currentFixture) }), currentFixture));
      const diagnostics = (await master?.diagnostics?.().catch((cause) => safeGatewayError(cause, currentFixture)) ?? '').slice(-12_000);
      throw new Error(safeGatewayError(new Error(`${safeGatewayError(error, currentFixture)}; master exit=${master?.child.exitCode ?? master?.child.signalCode ?? 'running'}; diagnostics=${diagnostics}`), currentFixture, 24_576));
    }
  }, 120_000);

  test('SIGKILL of an entered control callee preserves workers, releases old barriers and recovers pending external commands', async () => {
    if (!fixture || !lease || !master) throw new Error('fixture unavailable');
    const currentFixture = fixture, currentLease = lease;
    const management = `http://127.0.0.1:${lease.base}`;
    const oldMaster = master;
    let evidence: Record<string, unknown> = {};
    const evidenceRoot = join(currentFixture.root, 'crash-evidence');
    try {
      const initial = await requestJson(`${management}/api/config`, {}, currentFixture);
      const revision = (initial.body as any).revision;
      const oldWorkers = await waitForWorkers(management, revision, currentFixture);
      await recordOwnedWorkers(oldMaster, oldWorkers);
      const marker = oldMaster.child.spawnargs.find(arg => arg.startsWith('--bungee-process-identity='))?.split('=')[1];
      if (!marker || !oldMaster.child.pid) throw new Error('owned master physical marker missing');
      const identity = await captureProcessIdentity(oldMaster.child.pid, marker);
      expect(await probeProcessIdentity(identity)).toBe('exact');
      const targetWorker = oldWorkers[0]!;
      const armed = await requestJson(`${management}/api/plugins/${RPC_PROBE_PROVIDER}/control/crash`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({pid: targetWorker.pid})}, currentFixture);
      expect(armed.response.status).toBe(200);
      const entered = await waitForProbeState(management, currentFixture, state =>
        state.crashEntered.some(call => call.pid === targetWorker.pid && call.kind === 'command')
        && state.crashEntered.some(call => call.pid === targetWorker.pid && call.kind === 'query'),
      'the old control did not enter both calls from the target worker');
      const db = new Database(pluginStateFixturePath(currentFixture.configDbPath), {readonly: true});
      let pending: Array<{payload: string}>;
      let savedProof: any;
      try {
        pending = db.query<{payload: string}, []>(`SELECT CAST(payload AS TEXT) AS payload FROM plugin_communication_records
          WHERE namespace LIKE 'rpc.%' AND key LIKE 'j.%' AND json_valid(CAST(payload AS TEXT))
          AND json_extract(CAST(payload AS TEXT), '$.state') = 'pending'`).all();
        const proofs = db.query<{payload: string}, []>(`SELECT CAST(payload AS TEXT) AS payload FROM plugin_communication_records WHERE namespace = 'host:rpc:executors'`).all();
        savedProof = proofs.map(row => JSON.parse(row.payload)).find(proof => proof.physical.pid === identity.pid);
      } finally {db.close();}
      expect(savedProof.physical).toEqual(identity);
      expect(JSON.parse(pending[0]!.payload).source).toEqual(savedProof.source);
      expect(pending).toHaveLength(1);
      expect(entered.crashEntered).toHaveLength(2);
      evidence = {masterPid: identity.pid, workers: oldWorkers, entered: entered.crashEntered, pending: pending.length, executor: savedProof};
      // Kill only the captured executor, after its REAL business handler entered.
      expect(await probeProcessIdentity(identity)).toBe('exact');
      const exited = once(oldMaster.child, 'exit');
      oldMaster.child.kill('SIGKILL'); await exited;
      expect(await probeProcessIdentity(identity)).toBe('dead');
      for (const worker of oldWorkers) expect(await probeProcessInstance(worker.pid, worker.worker_instance_id)).toBe('exact');
      master = await startGatewayMaster(currentFixture, currentLease);
      await waitForHealth(master, currentLease.base, currentFixture);
      const adopted = await waitForWorkers(management, revision, currentFixture);
      await recordOwnedWorkers(master, adopted);
      expect(adopted.map(worker => `${worker.pid}:${worker.worker_instance_id}:${worker.boot_nonce}`).sort())
        .toEqual(oldWorkers.map(worker => `${worker.pid}:${worker.worker_instance_id}:${worker.boot_nonce}`).sort());
      const recovered = await waitForProbeState(management, currentFixture, state => {
        const reports = state.reports.filter(report => report.payload.phase === 'crash-recovered');
        return reports.some(report => report.payload.pid === targetWorker.pid);
      }, 'the surviving worker did not report recovery', 40000);
      const report = recovered.reports.find(({payload}) => payload.phase === 'crash-recovered' && payload.pid === targetWorker.pid)!;
      expect(report.payload).toMatchObject({commandCode: 'unknown', persisted: 'unknown'});
      expect(['failed', 'revoked']).toContain(report.payload.queryCode);
      // No accepted query or command is automatically resent to the replacement executor.
      expect(recovered.crashEntered).toEqual([]);
      const recoveredDb = new Database(pluginStateFixturePath(currentFixture.configDbPath), {readonly: true});
      try {
        const terminal = recoveredDb.query<{state: string}, []>(`SELECT json_extract(CAST(payload AS TEXT), '$.state') AS state
          FROM plugin_communication_records WHERE namespace LIKE 'rpc.%' AND key LIKE 'j.%'
          AND json_valid(CAST(payload AS TEXT)) AND json_extract(CAST(payload AS TEXT), '$.operationId') LIKE 'rpc-probe.crash.%'`).all();
        expect(terminal.map(row => row.state)).toEqual(['unknown']);
      } finally {recoveredDb.close();}
      const mutationId = randomUUID();
      const changed = await requestJson(`${management}/api/config`, {method: 'PUT', headers: {'content-type': 'application/json'},
        body: JSON.stringify({expected_revision: revision, mutation_id: mutationId,
          aggregate: { ...(initial.body as any).config, plugin_activations: [] }})}, currentFixture);
      expect(changed.response.status).toBe(202);
      await waitForOperation(management, mutationId, currentFixture);
      await waitForWorkers(management, revision + 1, currentFixture);
      // This joins the genuine owner lease/terminal drain; a blocked old RPC would prevent it.
      await waitUntil(async () => {
        const states = await Promise.all([...oldMaster.workers.values()].filter(worker => oldWorkers.some(old => old.pid === worker.pid))
          .map(worker => probeProcessIdentity(worker.identity!)));
        return states.every(state => state === 'dead' || state === 'mismatch');
      }, 'original worker owners failed to drain after executor exit', 15000);
      evidence = {...evidence, adopted, reports: recovered.reports.filter(report => report.payload.phase === 'crash-recovered'), drain: 'converged'};
      await mkdir(evidenceRoot, {recursive: true});
      await writeFile(`${evidenceRoot}/control-exit-recovery.json`, JSON.stringify(evidence, null, 2));
    } catch (error) {
      await mkdir(evidenceRoot, {recursive: true});
      const runtime = await requestJson(`${management}/api/config/runtime`, {signal: AbortSignal.timeout(2_000)}, currentFixture)
        .then(result => result.body, () => null);
      const failure = scrub(JSON.stringify({...evidence, fixture: currentFixture.root, runtime,
        workerDiagnostics: await readWorkerDiagnostics(currentFixture),
        error: safeGatewayError(error, currentFixture), diagnostics: await master?.diagnostics?.()}), currentFixture);
      await writeFile(`${evidenceRoot}/control-exit-failure.json`, failure);
      console.error(`rpc_control_exit_failure ${failure}`);
      throw error;
    }
  }, 120000);

  test('real protected requests prepare and settle the budget through peer Host RPC', async () => {
    if (!fixture || !lease || !master) throw new Error('fixture unavailable');
    preserveFixtureOnFailure = true;
    const currentFixture = fixture, currentLease = lease, currentMaster = master;
    const management = `http://127.0.0.1:${lease.base}`;
    let upstreamCalls = 0, heldEntered = false, releaseHold = () => {};
    const holdGate = new Promise<void>(resolve => { releaseHold = resolve; });
    let drainingSocket: WebSocket | undefined;
    let heldRequest: Promise<{status: number; text: string}> | undefined;
    const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: async (request, server) => {
      if (request.headers.get('upgrade') === 'websocket') {
        if (new URL(request.url).pathname === '/v1/responses' && server.upgrade(request)) return;
        return new Response(null, {status: 400});
      }
      if (request.method === 'GET' && new URL(request.url).pathname.endsWith('/models')) return Response.json({data: []});
      if (request.headers.get('content-type') === 'application/octet-stream') return new Response(request.body);
      await request.json(); upstreamCalls++;
      if (request.headers.get('x-hold') === '1') { heldEntered = true; await holdGate; }
      return Response.json({id: 'chatcmpl-budget', object: 'chat.completion', model: 'gpt-4o-mini', choices: [{index: 0, message: {role: 'assistant', content: 'ok'}, finish_reason: 'stop'}], usage: {prompt_tokens: 4, completion_tokens: 6, total_tokens: 10}});
    }, websocket: {
      message(socket, message) {
        const { model, input } = JSON.parse(String(message));
        const response = { id: 'resp_' + input, object: 'response', model, output: [] };
        socket.send(JSON.stringify({ type: 'response.created', response }));
        const terminal = JSON.stringify({ type: 'response.completed', response: { ...response, status: 'completed', usage: { input_tokens: 2, output_tokens: 3 } } });
        socket.send(terminal);
        socket.send(terminal);
      },
    }});
    try {
      const publishAggregate = async (aggregate: ConfigurationAggregate) => {
        const initial = await requestJson(`${management}/api/config`, {}, currentFixture);
        expect(initial.response.status).toBe(200);
        const revision = Number((initial.body as { revision: number }).revision);
        const mutationId = randomUUID();
        const changed = await requestJson(`${management}/api/config`, {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify({expected_revision: revision, mutation_id: mutationId, aggregate})}, currentFixture);
        expect(changed.response.status, changed.text).toBe(202);
        await waitForOperation(management, mutationId, currentFixture);
        const workers = await waitForWorkers(management, revision + 1, currentFixture);
        await recordOwnedWorkers(currentMaster, workers);
        return { revision: revision + 1, workers };
      };
      const aggregate: ConfigurationAggregate = {
        plugin_activations: ['token-budget', 'token-metering', 'token-stats', 'models-dev', 'key-access'].map(plugin_name => ({plugin_name})),
        logical_configuration: {plugins: [], services: [{id: SERVICE_ID, position: 1, name: 'budget-rpc', plugins: [], endpoints: [{id: UPSTREAM_ID, position: 1, target: `http://127.0.0.1:${upstream.port}/v1/`, weight: 100, priority: 1, is_disabled: false, plugins: []}]}], routes: [{id: ROUTE_ID, position: 1, path: '/budget-rpc', path_rewrite: {'^/budget-rpc': ''}, websocket: { enabled: true }, service_references: [{ id: crypto.randomUUID(), position: 0, service_id: SERVICE_ID, weight: 100, priority: 1, is_disabled: false }], plugins: []}]},
      };
      await publishAggregate(aggregate);
      const issued = await requestJson(`${management}/api/plugins/key-access/control/credentials`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({name: 'Peer Budget'})}, currentFixture);
      expect(issued.response.status).toBe(201);
      const keyId = (issued.body as any).key.id, token = (issued.body as any).token;
      const binding = await requestJson(`${management}/api/plugins/key-access/control/route-key`, {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify({keyId, routeId: ROUTE_ID})}, currentFixture);
      expect(binding.response.status).toBe(200);
      const protection = await requestJson(`${management}/api/plugins/key-access/control/routes`, {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify({protectedRouteIds: [ROUTE_ID]})}, currentFixture);
      expect(protection.response.status).toBe(200);
      expect((protection.body as any).protectedRouteIds).toEqual([ROUTE_ID]);
      const rulesUrl = `${management}/api/plugins/token-budget/control/rules`;
      const ruleId = 'peer-budget';
      const ruleUrl = `${rulesUrl}/${ruleId}`;
      const rulePayload = (limit: number, models: string[] | null = ['gpt-4o-mini']) => ({
        id: ruleId, name: 'Peer Budget', enabled: true, match: { routes: [ROUTE_ID], services: [SERVICE_ID], models },
        subject: { scope: 'keys', keyIds: [keyId], isolation: 'per_key' }, unit: 'tokens', mode: 'cumulative', limit,
      });
      const created = await requestJson(rulesUrl, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(rulePayload(30))}, currentFixture);
      expect(created.response.status, created.text).toBe(201);
      const createdVersion = Number((created.body as { version: number }).version);
      const route = aggregate.logical_configuration.routes[0]!;
      const boundRoute = { ...route, plugins: [{ id: randomUUID(), position: 0, name: 'token-budget', options: { ruleIds: [ruleId] }, enabled: true }] };
      const publishBoundRoute = (description?: string) => publishAggregate({
        ...aggregate,
        logical_configuration: {
          ...aggregate.logical_configuration, routes: [boundRoute],
          services: aggregate.logical_configuration.services.map(service => ({
            ...service, endpoints: service.endpoints.map(endpoint => ({ ...endpoint, ...(description === undefined ? {} : { description }) })),
          })),
        },
      });
      await publishBoundRoute();
      const publicUrl = `http://127.0.0.1:${currentLease.block.ports[1]}/budget-rpc/chat/completions`;
      const input = {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${token}`}, body: JSON.stringify({model: 'gpt-4o-mini', messages: [{role: 'user', content: 'hello'}]})};
      const modelsUrl = publicUrl.replace('chat/completions', 'models');
      const models = await fetch(modelsUrl, { headers: input.headers });
      expect(models.status).toBe(200);
      expect(await models.json()).toEqual({data: []});
      const binary = await fetch(publicUrl, { ...input, headers: { ...input.headers, 'content-type': 'application/octet-stream' }, body: 'opaque' });
      expect(binary.status).toBe(200);
      expect(await binary.text()).toBe('opaque');
      const malformed = await fetch(publicUrl, {...input, body: '{'});
      expect(malformed.status).toBe(400);
      await malformed.text();
      const socket = new WebSocket(publicUrl.replace('http:', 'ws:').replace('chat/completions', 'responses'),
        { headers: { authorization: input.headers.authorization } });
      try {
        await waitUntil(() => socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSED, 'budget WS handshake did not finish', 3000);
        expect(socket.readyState).toBe(WebSocket.OPEN);
        for (const id of ['first', 'second']) socket.send(JSON.stringify({type: 'response.create', model: 'gpt-4o-mini', input: id}));
        await waitUntil(async () => {
          const ledger = await requestJson(ruleUrl + '/usage', {}, currentFixture);
          const usage = ledger.body as { attempts?: {status: string}[]; buckets?: {cumulative: number}[] };
          return usage.buckets?.[0]?.cumulative === 10 && usage.attempts?.length === 2 && usage.attempts.every(a => a.status === 'settled');
        }, 'two WS responses should settle once each', 5000);
      } finally { socket.close(); }
      const concurrent = await Promise.all([fetch(publicUrl, input), fetch(publicUrl, input)]);
      for (const response of concurrent) {
        const text = await response.text();
        expect(response.status, text).toBe(200);
      }
      await waitUntil(async () => {
        const ledger = await requestJson(`${ruleUrl}/usage`, {}, currentFixture);
        const usage = ledger.body as { version?: number; buckets?: { bucketKey: string; cumulative: number }[]; attempts?: { status: string }[] };
        return ledger.response.ok && Number(usage.version) > createdVersion
          && usage.buckets?.find(bucket => bucket.bucketKey === keyId)?.cumulative === 30
          && usage.attempts?.[0]?.status === 'settled';
      }, 'peer budget settlement did not become durable', 10000);
      expect(upstreamCalls).toBe(2);
      // New workers reconcile in bootstrap before these single-shot budget checks.
      const allModels = await requestJson(ruleUrl, {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify(rulePayload(30, null))}, currentFixture);
      expect(allModels.response.status).toBe(200);
      await publishBoundRoute('budget-exhausted-check');
      const catalog = await fetch(modelsUrl, { headers: input.headers });
      expect(catalog.status).toBe(200);
      expect(await catalog.json()).toEqual({data: []});
      const denied = await fetch(publicUrl, input);
      expect(denied.status).toBe(429); await denied.text();
      expect(upstreamCalls).toBe(2);
      // Independent transports are no longer installed on master-control.
      for (const path of ['/__bungee/internal/plugin-state/v1', '/__bungee/internal/plugin-control/v1', '/__bungee/internal/worker-state/v1']) {
        const old = await fetch(`http://127.0.0.1:${currentLease.block.ports[3]}${path}`, {method: 'POST', body: '{}'});
        expect(old.status).toBe(404); await old.text();
      }

      // ---- a newer request is held upstream while its credential is revoked
      // and the budget's only control generation is asked to stop.
      const raised = await requestJson(ruleUrl, {method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify(rulePayload(40))}, currentFixture);
      expect(raised.response.status, raised.text).toBe(200);
      const { workers: servingWorkers } = await publishBoundRoute('budget-raised-check');
      drainingSocket = new WebSocket(publicUrl.replace('http:', 'ws:').replace('chat/completions', 'responses'),
        { headers: { authorization: input.headers.authorization } });
      await once(drainingSocket, 'open', { signal: AbortSignal.timeout(3000) });
      const held = fetch(publicUrl, {...input, headers: {...input.headers, 'x-hold': '1'}})
        .then(async response => ({status: response.status, text: await response.text()}));
      // Observe only: the main path still awaits the original promise and propagates failures.
      void held.catch(() => undefined);
      heldRequest = held;
      await waitUntil(() => heldEntered, 'held upstream request did not enter', 10_000);

      const revoked = await requestJson(`${management}/api/plugins/key-access/control/credentials/${encodeURIComponent(keyId)}`, {method: 'DELETE'}, currentFixture);
      expect(revoked.response.status).toBe(200);
      expect(revoked.body).toMatchObject({deleted: true, id: keyId, published: true, ready: true});
      const revokedAttempt = await fetch(publicUrl, input);
      expect(revokedAttempt.status).toBe(401); await revokedAttempt.text();
      expect(upstreamCalls).toBe(3);

      const disableSnapshot = await requestJson(`${management}/api/config`, {}, currentFixture);
      const disableRevision = Number((disableSnapshot.body as any).revision);
      const disableId = randomUUID();
      const disabled = await requestJson(`${management}/api/plugins/token-budget/disable`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({expected_revision: disableRevision, mutation_id: disableId})}, currentFixture);
      expect(disabled.response.status).toBe(202);
      await waitForOperation(management, disableId, currentFixture, ['draining']);
      // The operation's draining state can precede admission commit; wait for the
      // ingress to actually serve the new revision before reading retired state.
      const disabledWorkers = await waitForWorkers(management, disableRevision + 1, currentFixture);
      await recordOwnedWorkers(master, disabledWorkers);
      const drainingCatalog = await requestJson(`${management}/api/plugins`, {}, currentFixture);
      expect(drainingCatalog.response.status).toBe(200);
      expect((drainingCatalog.body as any[]).find(plugin => plugin.name === 'token-budget')).toMatchObject({
        enabled: false, lifecycle: 'draining', blockedReason: 'in_flight_requests',
      });

      expect(drainingSocket.readyState).toBe(WebSocket.OPEN);
      drainingSocket.send(JSON.stringify({type: 'response.create', model: 'gpt-4o-mini', input: 'draining'}));
      releaseHold();
      const heldResult = await held;
      expect(heldResult.status).toBe(200);
      const durableDb = new Database(pluginStateFixturePath(currentFixture.configDbPath), {readonly: true});
      let durableCumulative = -1, durableSettled = 0;
      try {
        await waitUntil(() => {
          const record = durableDb.query<{value_json: string}, [string, string]>(`SELECT value_json FROM plugin_durable_records
            WHERE namespace = 'token-budget' AND key LIKE 'bucket:%'
            AND json_extract(value_json, '$.ruleId') = ? AND json_extract(value_json, '$.bucketKey') = ?`).get(ruleId, keyId);
          if (!record) return false;
          durableCumulative = (JSON.parse(record.value_json) as {cumulative?: number}).cumulative ?? -1;
          durableSettled = durableDb.query<{value_json: string}, []>("SELECT value_json FROM plugin_durable_records WHERE namespace = 'token-budget' AND key LIKE 'attempt:%'").all()
            .map(row => JSON.parse(row.value_json) as { snapshot?: { principal?: { keyId?: string } }; status?: string })
            .filter(attempt => attempt.snapshot?.principal?.keyId === keyId && attempt.status === 'settled').length;
          return durableCumulative === 45 && durableSettled === 6;
        }, 'in-flight HTTP and WS usage did not both settle during drain', 10_000);
      } finally { durableDb.close(); }
      drainingSocket.close();
      expect(durableCumulative).toBe(45);
      expect(durableSettled).toBe(6);

      await waitForOperation(management, disableId, currentFixture);
      const stoppedCatalog = await requestJson(`${management}/api/plugins`, {}, currentFixture);
      expect((stoppedCatalog.body as any[]).find(plugin => plugin.name === 'token-budget')).toMatchObject({enabled: false, lifecycle: 'stopped'});
      for (const worker of disabledWorkers) {
        expect(servingWorkers.some(serving => serving.worker_instance_id === worker.worker_instance_id)).toBe(false);
      }
      await waitUntil(async () => (await Promise.all(servingWorkers.map(worker => probeProcessInstance(worker.pid, worker.worker_instance_id))))
        .every(state => state === 'dead'), 'old budget workers did not physically exit', 15_000);

      // With token-budget stopped, route protection itself must reject these writes.
      const configUrl = `${management}/api/config`;
      const { body: beforeProtectionChecks } = await requestJson(configUrl, {}, currentFixture);
      const snapshot = beforeProtectionChecks as { revision: number; config: typeof aggregate };
      const unprotected = { ...snapshot.config, plugin_activations: snapshot.config.plugin_activations.filter(
        ({ plugin_name }) => plugin_name !== 'key-access',
      ) };
      const envelope = { format: 'bungee-config-snapshot', format_version: 1, schema_version: 1,
        exported_at: Date.now(), source_revision: snapshot.revision,
        content_hash: hashConfigurationContent(unprotected), aggregate: unprotected };
      const rejectedWrites = [
        ['/api/routes/duplicate', 'POST', { path: '/budget-rpc', expected_revision: snapshot.revision }, 'route_copy_protected'],
        ['/api/plugins/key-access/disable', 'POST', { expected_revision: snapshot.revision }, 'protected_routes_require_plugin'],
        ['/api/config', 'PUT', { expected_revision: snapshot.revision, aggregate: unprotected }, 'protected_routes_require_plugin'],
        ['/api/config/import', 'POST', { expected_revision: snapshot.revision, envelope: { ...envelope, envelope_hash: hashConfigurationContent(envelope) } },
          'protected_routes_require_plugin'],
      ] as const;
      for (const [path, method, body, error] of rejectedWrites) {
        const rejected = await fetch(`${management}${path}`, { method, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mutation_id: randomUUID(), ...body }), signal: AbortSignal.timeout(5_000),
        });
        const rejection = await rejected.json();
        expect(rejected.status, path).toBe(422);
        expect(rejection, path).toMatchObject({ error });
      }
      expect((await requestJson(configUrl, {}, currentFixture)).body).toEqual(beforeProtectionChecks);
    } finally {
      drainingSocket?.close();
      releaseHold();
      await heldRequest?.catch(() => undefined);
      await upstream.stop(true);
    }
    preserveFixtureOnFailure = false;
  }, 90000);
});

async function readWorkerDiagnostics(fixture: GatewayFixture) {
  // Read only this test's private descriptors. Diagnostic fields never serve as exit proof.
  const directory = join(dirname(fixture.configDbPath), 'runtime', 'workers');
  const names = (await readdir(directory).catch(() => []))
    .filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).sort();
  return await Promise.all(names.slice(0, 32).map(async name => {
    try {
      const file = Bun.file(join(directory, name));
      if (file.size > 64 * 1024) return { name, error: 'descriptor_too_large' };
      const descriptor = await file.json();
      const message = descriptor.evidence?.message;
      const started = performance.now();
      const probe = await probeProcessInstance(descriptor.pid, descriptor.worker_instance_id);
      return { name, pid: descriptor.pid, instance: descriptor.worker_instance_id,
        phase: descriptor.phase, revision: descriptor.revision, evidence: descriptor.evidence?.kind,
        status: message?.status, drainId: message?.drain_id, cleanupState: message?.cleanup_state,
        httpStopped: message?.http_stopped, drainRemainingMs: message?.remaining_ms,
        exitRemainingMs: message?.exit_remaining_ms, probe, probeElapsedMs: Math.round(performance.now() - started) };
    } catch { return { name, error: 'descriptor_unavailable' }; }
  }));
}

function bootstrapReports(state: ProbeState): ProbeReport[] {
  return state.reports.filter((report) => report.payload?.phase === 'bootstrap');
}

function backgroundReports(state: ProbeState): ProbeReport[] {
  return state.reports.filter((report) => report.payload?.phase === 'background');
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function waitForOperation(portBaseUrl: string, mutationId: string, fixture: GatewayFixture, states: readonly string[] = ['converged']): Promise<void> {
  await waitUntil(async () => {
    const result = await requestJson(`${portBaseUrl}/api/config/operations/${mutationId}`, {}, fixture);
    const body = result.body as { operation?: { state?: string } };
    if (body.operation?.state === 'degraded' || body.operation?.state === 'failed') {
      throw new Error(`config operation ${body.operation.state}: ${scrub(result.text, fixture)}`);
    }
    return (result.response.status === 200 || result.response.status === 202) && states.includes(body.operation?.state ?? '');
  }, `configuration mutation ${mutationId} did not converge`, 30_000);
}

async function waitForWorkers(portBaseUrl: string, expectedRevision: number, fixture: GatewayFixture): Promise<RuntimeWorker[]> {
  let workers: RuntimeWorker[] = [];
  await waitUntil(async () => {
    const result = await requestJson(`${portBaseUrl}/api/config/runtime`, {}, fixture);
    if (!result.response.ok) return false;
    const body = result.body as {
      revision?: number;
      workers?: RuntimeWorker[];
      publication?: { serving_complete?: boolean; serving_revision?: number | null };
    };
    workers = body.workers ?? [];
    return body.revision === expectedRevision && body.publication?.serving_complete === true
      && body.publication.serving_revision === expectedRevision && workers.length === 2
      && workers.every((worker) => Number.isSafeInteger(worker.pid)
        && typeof worker.worker_instance_id === 'string' && typeof worker.boot_nonce === 'string');
  }, `two workers did not serve revision ${expectedRevision}`, 30_000);
  return workers;
}

async function readProbeState(portBaseUrl: string, fixture: GatewayFixture): Promise<ProbeState | null> {
  try {
    const result = await requestJson(
      `${portBaseUrl}/api/plugins/${RPC_PROBE_PROVIDER}/control/state`,
      { signal: AbortSignal.timeout(2_000) },
      fixture,
    );
    if (!result.response.ok) return null;
    return result.body as ProbeState;
  } catch {
    return null;
  }
}

async function waitForProbeState(
  portBaseUrl: string,
  fixture: GatewayFixture,
  predicate: (state: ProbeState) => boolean,
  message: string,
  timeoutMs = 30_000,
): Promise<ProbeState> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'provider control API not reachable';
  let pollMs = 10;
  for (;;) {
    const state = await readProbeState(portBaseUrl, fixture);
    if (state !== null) {
      try {
        if (predicate(state)) return state;
        lastReason = `predicate not satisfied: ${JSON.stringify(state).slice(-4_096)}`;
      } catch (error) {
        lastReason = `predicate threw: ${safeGatewayError(error, fixture, 2_048)}`;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`${message}; ${lastReason}`);
    }
    await Bun.sleep(pollMs);
    pollMs = Math.min(100, pollMs * 2);
  }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
