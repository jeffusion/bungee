import { configurationRepositoryFixture } from '../helpers/config-repository';
import { createManagementAuthFixture } from '../helpers/management-auth';
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import { ConfigRepository, ConfigRepositoryError, parseNormalizeCompileAggregate } from '../../src/config-storage';
import { hashConfigurationContent, hashConfigurationRequest } from '../../src/config-storage/content-hash';
import { createConfigControlApi, type ConfigControlApiOptions } from '../../src/master-runtime/control-api';
import { WorkerAdmissionRegistry } from '../../src/public-listener';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../helpers/test-budgets';

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

let OLD = '';
let NEXT = '';
const credentials: ReturnType<typeof createManagementAuthFixture>[] = [];
const repositories: ConfigRepository[] = [];

function aggregate(token: string, log_level: 'info' | 'debug' = 'info'): ConfigurationAggregate {
  return { logical_configuration: { log_level, auth: { enabled: true, tokens: [token] },
    services: [], routes: [], plugins: [] }, plugin_activations: [] };
}

function disabledAggregate(): ConfigurationAggregate {
  return { logical_configuration: { auth: { enabled: false, tokens: [] },
    services: [], routes: [], plugins: [] }, plugin_activations: [] };
}

const UPSTREAM_ID = 'b0000000-0000-4000-8000-000000000002';
function upstreamAggregate(token: string): ConfigurationAggregate {
  return { logical_configuration: { auth: { enabled: true, tokens: [token] }, services: [{
    id: 'a0000000-0000-4000-8000-000000000001', position: 1, name: 'slow-auth', plugins: [],
    endpoints: [{ id: UPSTREAM_ID, position: 1, target: 'http://127.0.0.1:9', weight: 100,
      priority: 1, is_disabled: false, plugins: [] }],
  }], routes: [], plugins: [] }, plugin_activations: [] };
}

function finalize(repository: ConfigRepository, active: ReturnType<ConfigRepository['getActivePublication']>): void {
  if (active === null) throw new Error('active publication missing');
  const id = active.operation.mutation_id;
  repository.beginPublication(id, 2);
  repository.beginWorkerAttempt(id, 0, 0, 'initial', 3);
  // This control fixture simulates the publisher without forking a process.
  repository.fenceWorkerLaunchNotStarted(id, 0, 1, 3);
  repository.recordWorkerResult(id, 0, { kind: 'converged', attempt_no: 1,
    applied_revision: active.snapshot.revision }, 4);
  repository.markDraining(id, 5);
  repository.finalizePublication(id, { outcome: 'converged', old_workers_exited: true }, 6);
}

function fixture(
  preflight?: ConfigControlApiOptions['pluginControlPreflight'],
  isMutationReady: () => boolean = () => true,
  isRecoveryReady: () => boolean = () => true,
  useProvider = true,
  dispatchAuthorization?: ConfigControlApiOptions['dispatchAuthorization'],
) {
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  const publishedOperationIds: string[] = [];
  const wake = () => {
    const active = repository.claimPublicationTarget(hashConfigurationContent(repository.getSnapshot().aggregate), 2);
    if (active === null) return;
    publishedOperationIds.push(active.operation.mutation_id);
    finalize(repository, active);
  };
  const credential = createManagementAuthFixture(() => repository.getSnapshot().aggregate, {provider:useProvider});
  credentials.push(credential); OLD = credential.current.token; NEXT = credential.next.token;
  const apiOptions = { managementAuth: credential.managementAuth, repository: configurationRepositoryFixture(repository), admission: new WorkerAdmissionRegistry(), workerCount: 1,
    clock: { now: () => 1 }, resolveAuthToken: (value: string) => value,
    parseAggregate: parseNormalizeCompileAggregate,
    publicationTasks: { wake }, pluginControlPreflight: preflight, isMutationReady, isRecoveryReady, dispatchAuthorization,
  };
  const api = createConfigControlApi(apiOptions);
  return { api, repository, publishedOperationIds, credential };
}

function put(api: ReturnType<typeof createConfigControlApi>, expected_revision: number,
  value: ConfigurationAggregate, mutation_id: string, headers: HeadersInit) {
  return api.handle(new Request('http://control.test/api/config', { method: 'PUT', headers: { authorization: `Bearer ${OLD}`, ...headers },
    body: JSON.stringify({ expected_revision, aggregate: value, mutation_id }) }));
}

afterEach(() => {
  for (const credential of credentials.splice(0)) credential.dispose();
  for (const repository of repositories.splice(0)) repository.close();
});

describe('asynchronous configuration control with an explicit management provider', () => {
  test('default anonymous writes require no credential', async () => {
    const {api}=fixture(undefined,undefined,undefined,false);
    expect((await put(api,1,disabledAggregate(),'anonymous-default',{authorization:''}))?.status).toBe(202);
  });
  test('dispatch authorization checks the committed revision and passes only valid route pairs to its authority', async () => {
    const entryRouteId = 'a0000000-0000-4000-8000-000000000001';
    const targetRouteId = 'b0000000-0000-4000-8000-000000000002';
    const calls: unknown[] = [];
    const {api, repository} = fixture(undefined, undefined, undefined, true, async (snapshot, entry, targets, mode, canGrant) => {
      calls.push({revision: snapshot.revision, entry, targets, mode, canGrant});
      return Response.json({});
    });
    const path = 'http://control.test/api/routes/dispatch-authorization';
    const revision = repository.getSnapshot().revision;
    const grant = (expectedRevision: number, target: string, authorization = `Bearer ${OLD}`) => api.handle(new Request(path, {
      method:'POST', headers:{authorization, 'content-type':'application/json'},
      body: JSON.stringify({entryRouteId, targetRouteIds:[target], expectedRevision}),
    }));
    expect((await grant(revision, targetRouteId, ''))?.status).toBe(401);
    expect((await grant(revision, entryRouteId))?.status).toBe(422);
    expect((await grant(revision + 1, targetRouteId))?.status).toBe(409);
    expect(calls).toEqual([]);
    expect((await grant(revision, targetRouteId))?.status).toBe(200);
    expect(calls).toEqual([{revision, entry:entryRouteId, targets:[targetRouteId], mode:'grant', canGrant:true}]);
  });
  test('rechecks readiness around preflight and never commits after recovery begins', async () => {
    let checks = 0;
    const controlCalls: string[] = [];
    const preflight: ConfigControlApiOptions['pluginControlPreflight'] = {
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate(name) { controlCalls.push(`activate:${name}`); },
      async deactivate(name) { controlCalls.push(`deactivate:${name}`); },
    };
    const { api, repository } = fixture(preflight, () => {
      checks += 1;
      return checks < 2;
    });
    const next = { ...disabledAggregate(), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const response = await put(api, 1, next, 'readiness-race', {});

    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'control_recovering' });
    expect(checks).toBe(2);
    expect(controlCalls).toEqual(['activate:fake-control', 'deactivate:fake-control']);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.getCurrentOperationState()).toBeNull();
  });

  test('preflight failure leaves revision, operation, and publication queue unchanged at every commit entry', async () => {
    const activated: string[] = [];
    const preflight: ConfigControlApiOptions['pluginControlPreflight'] = {
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate(name) { activated.push(name); throw new Error('control unavailable'); },
      async deactivate() { throw new Error('must not rollback a failed activation'); },
    };
    const { api, repository, publishedOperationIds } = fixture(preflight);
    const next = { ...disabledAggregate(), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const baseEnvelope = {
      format: 'bungee-config-snapshot' as const, format_version: 1 as const, schema_version: 1 as const,
      exported_at: 1, source_revision: 1, content_hash: hashConfigurationContent(next), aggregate: next,
    };
    const envelope = { ...baseEnvelope, envelope_hash: hashConfigurationContent(baseEnvelope) };

    const putResponse = await put(api, 1, next, 'preflight-put', {});
    const toggleResponse = await api.handle(new Request('http://control.test/api/plugins/fake-control/enable', {
      method: 'POST', body: '{}', headers: { authorization: `Bearer ${OLD}`, 'content-type': 'application/json' },
    }));
    const importResponse = await api.handle(new Request('http://control.test/api/config/import', {
      method: 'POST', body: JSON.stringify({ expected_revision: 1, mutation_id: 'preflight-import', envelope }),
      headers: { authorization: `Bearer ${OLD}`, 'content-type': 'application/json' },
    }));

    expect([putResponse?.status, toggleResponse?.status, importResponse?.status]).toEqual([503, 503, 503]);
    expect(activated).toEqual(['fake-control', 'fake-control', 'fake-control']);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.getCurrentOperationState()).toBeNull();
    expect(publishedOperationIds).toEqual([]);
  });

  test('rolls back only control activations created by a rejected commit', async () => {
    const calls: string[] = [];
    const { api, repository, publishedOperationIds } = fixture({
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate(name) { calls.push(`activate:${name}`); },
      async deactivate(name) { calls.push(`deactivate:${name}`); },
    });
    const next = { ...disabledAggregate(), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const response = await put(api, 99, next, 'preflight-stale', {});

    expect(response?.status).toBe(409);
    expect(calls).toEqual([]);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(publishedOperationIds).toEqual([]);
  });

  test('serializes the current administrator session behind a preflight barrier', async () => {
    let preflightStarted = false;
    let signalPreflightStarted!: () => void;
    const preflightStartedPromise = new Promise<void>((resolve) => { signalPreflightStarted = resolve; });
    let releasePreflight!: () => void;
    const { api, repository, credential } = fixture({
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate() {
        preflightStarted = true;
        signalPreflightStarted();
        await new Promise<void>((resolve) => { releasePreflight = resolve; });
      },
      async deactivate() {},
    });
    await put(api, 1, aggregate(OLD), 'seed-auth', {
      authorization: `Bearer ${OLD}`, 'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    const next = { ...aggregate(NEXT), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const rotating = put(api, 2, next, 'rotate-auth', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    await preflightStartedPromise;
    expect(preflightStarted).toBe(true);
    const queuedOld = put(api, 2, aggregate(OLD, 'debug'), 'queued-old', {
      authorization: `Bearer ${OLD}`, 'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    // Let the initial provider authentication finish before revoking the queued session.
    await new Promise(resolve=>setTimeout(resolve,0));
    credential.sessions.revoke(credential.current.id);
    releasePreflight();

    expect((await rotating)?.status).toBe(202);
    expect((await queuedOld)?.status).toBe(401);
    expect(repository.getSnapshot()).toMatchObject({ revision: 3, aggregate: next });
  });

  test('serializes same-revision PUTs before operation creation and preflight', async () => {
    const operationA = 'serial-put-a';
    const operationB = 'serial-put-b';
    const controlA = 'serial-control-a';
    const controlB = 'serial-control-b';
    const preflightCalls: string[] = [];
    let signalPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => { signalPreflightStarted = resolve; });
    let releasePreflight!: () => void;
    const { api, repository, publishedOperationIds } = fixture({
      controlNames: new Set([controlA, controlB]), managementNames: new Set([controlA, controlB]),
      async activate(name) {
        preflightCalls.push(name);
        if (name === controlA) {
          signalPreflightStarted();
          await new Promise<void>((resolve) => { releasePreflight = resolve; });
        }
      },
      async deactivate() {},
    });
    const revision = repository.getSnapshot().revision;
    const aggregateA = { ...disabledAggregate(), plugin_activations: [{ plugin_name: controlA }] };
    const aggregateB = { ...disabledAggregate(), plugin_activations: [{ plugin_name: controlB }] };

    const first = put(api, revision, aggregateA, operationA, {});
    await preflightStarted;

    const operationBeforeCommit = await api.handle(new Request(
      `http://control.test/api/config/operations/${operationA}`, { headers: { authorization: `Bearer ${OLD}` } },
    ));
    const snapshotBeforeCommit = await api.handle(new Request('http://control.test/api/config', { headers: { authorization: `Bearer ${OLD}` } }));
    expect(operationBeforeCommit?.status).toBe(404);
    expect(await operationBeforeCommit?.json()).toEqual({ error: 'operation_not_found' });
    expect(snapshotBeforeCommit?.status).toBe(200);
    expect(await snapshotBeforeCommit?.json()).toMatchObject({ revision });
    expect(preflightCalls).toEqual([controlA]);
    expect(publishedOperationIds).toEqual([]);

    let secondCompleted = false;
    const second = put(api, revision, aggregateB, operationB, {});
    void second.then(() => { secondCompleted = true; });
    await Promise.resolve();
    expect(secondCompleted).toBe(false);
    expect(preflightCalls).toEqual([controlA]);
    expect(publishedOperationIds).toEqual([]);
    expect(repository.getSnapshot().revision).toBe(revision);

    releasePreflight();
    const firstResponse = await first;
    expect(firstResponse?.status).toBe(202);
    expect(repository.getSnapshot().revision).toBe(revision + 1);

    const secondResponse = await second;
    expect(secondResponse?.status).toBe(409);
    expect(await secondResponse?.json()).toMatchObject({
      error: 'stale_revision',
      active: { revision: revision + 1, config: aggregateA },
    });

    const operationAfterCommit = await api.handle(new Request(
      `http://control.test/api/config/operations/${operationA}`, { headers: { authorization: `Bearer ${OLD}` } },
    ));
    expect(operationAfterCommit?.status).toBe(200);
    expect(await operationAfterCommit?.json()).toMatchObject({
      operation: { mutation_id: operationA, committed_revision: revision + 1 },
    });
    expect(repository.getOperationState(operationB)).toBeNull();
    expect(repository.getSnapshot().revision).toBe(revision + 1);
    expect(publishedOperationIds).toEqual([operationA]);
    expect(preflightCalls).toEqual([controlA]);
  });

  test('preserves a committed PUT when acceptCommitted cannot read its operation', async () => {
    const mutationId = 'post-commit-operation-read-failure';
    const next = disabledAggregate();
    const { api, repository, publishedOperationIds, credential } = fixture();
    const originalCommit = repository.commit.bind(repository);
    const originalGetOperationState = repository.getOperationState.bind(repository);
    let commitCalls = 0;
    let committed = false;
    let failAcceptCommittedRead = true;
    repository.commit = (command) => {
      commitCalls += 1;
      const result = originalCommit(command);
      if (result.kind === 'committed') committed = true;
      return result;
    };
    repository.getOperationState = (id) => {
      if (committed && failAcceptCommittedRead && id === mutationId) {
        failAcceptCommittedRead = false;
        throw new ConfigRepositoryError('repository_failure', 'operation read failed after commit');
      }
      return originalGetOperationState(id);
    };

    const response = await put(api, 1, next, mutationId, {});

    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'repository_unavailable' });
    expect(commitCalls).toBe(1);
    expect(repository.getSnapshot()).toMatchObject({ revision: 2, aggregate: next });
    const operation = repository.getOperation(mutationId);
    expect(operation).toMatchObject({
      mutation_id: mutationId, expected_revision: 1, committed_revision: 2,
      kind: 'config', state: 'pending', target_worker_count: 1,
      request_hash: hashConfigurationRequest({ kind: 'config', expected_revision: 1,
        aggregate: next, target_worker_slots: [0] }),
    });
    if (operation === null) throw new Error('committed operation missing after recovered read');
    expect(repository.getOperationState(mutationId)?.operation).toEqual(operation);
    expect(repository.getActivePublication()).toBeNull();
    expect(publishedOperationIds).toEqual([]);
    expect(commitCalls).toBe(1);
  });

  test('queued plugin toggle rejects after administrator session revocation without activation or readiness work', async () => {
    const calls: string[] = [];
    let readinessCalls = 0;
    let recoveryReadinessCalls = 0;
    let releasePreflight!: () => void;
    let signalPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => { signalPreflightStarted = resolve; });
    const { api, repository, credential } = fixture({
      controlNames: new Set(['rotation-control', 'queued-control']), managementNames: new Set(['rotation-control', 'queued-control']),
      async activate(name) {
        calls.push(`activate:${name}`);
        if (name === 'rotation-control') {
          signalPreflightStarted();
          await new Promise<void>((resolve) => { releasePreflight = resolve; });
        }
      },
      async deactivate(name) { calls.push(`deactivate:${name}`); },
    }, () => { readinessCalls += 1; return true; }, () => {
      recoveryReadinessCalls += 1;
      return true;
    });
    const next = { ...aggregate(NEXT), plugin_activations: [{ plugin_name: 'rotation-control' }] };
    const rotating = put(api, 1, next, 'rotate-before-plugin-toggle', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    await preflightStarted;
    const queued = api.handle(new Request('http://control.test/api/plugins/queued-control/enable', {
      method: 'POST', headers: { authorization: `Bearer ${OLD}` }, body: '{}',
    }));
    await new Promise(resolve=>setTimeout(resolve,0));
    credential.sessions.revoke(credential.current.id);
    releasePreflight();

    expect((await rotating)?.status).toBe(202);
    expect((await queued)?.status).toBe(401);
    expect(calls).toEqual(['activate:rotation-control']);
    expect(readinessCalls).toBe(2);
    expect(recoveryReadinessCalls).toBe(0);
    expect(repository.getSnapshot().aggregate).toEqual(next);
  });

  test('queued retry rejects after administrator session revocation before recovery-sensitive reads', async () => {
    const calls: string[] = [];
    let recoveryReadinessCalls = 0;
    let sourceOperationReads = 0;
    let recoveryReads = 0;
    const sourceMutationId = '10000000-0000-4000-8000-000000000001';
    let releasePreflight!: () => void;
    let signalPreflightStarted!: () => void;
    const preflightStarted = new Promise<void>((resolve) => { signalPreflightStarted = resolve; });
    const { api, repository, credential } = fixture({
      controlNames: new Set(['rotation-control']), managementNames: new Set(['rotation-control']),
      async activate(name) {
        calls.push(`activate:${name}`);
        signalPreflightStarted();
        await new Promise<void>((resolve) => { releasePreflight = resolve; });
      },
      async deactivate(name) { calls.push(`deactivate:${name}`); },
    }, () => true, () => { recoveryReadinessCalls += 1; return true; });
    const originalGetOperationState = repository.getOperationState.bind(repository);
    repository.getOperationState = (mutationId) => {
      if (mutationId === sourceMutationId) sourceOperationReads += 1;
      return originalGetOperationState(mutationId);
    };
    const originalGetRecovery = repository.getRecovery.bind(repository);
    repository.getRecovery = (recoveryId) => {
      recoveryReads += 1;
      return originalGetRecovery(recoveryId);
    };

    const next = { ...aggregate(NEXT), plugin_activations: [{ plugin_name: 'rotation-control' }] };
    const rotating = put(api, 1, next, 'rotate-before-retry', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    await preflightStarted;
    const retry = api.handle(new Request(`http://control.test/api/config/operations/${sourceMutationId}/retry`, {
      method: 'POST', headers: { authorization: `Bearer ${OLD}`, 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: '20000000-0000-4000-8000-000000000001', expected_revision: 1 }),
    }));
    await new Promise(resolve=>setTimeout(resolve,0));
    credential.sessions.revoke(credential.current.id);
    releasePreflight();

    expect((await rotating)?.status).toBe(202);
    expect((await retry)?.status).toBe(401);
    expect(calls).toEqual(['activate:rotation-control']);
    expect(sourceOperationReads).toBe(0);
    expect(recoveryReads).toBe(0);
    expect(recoveryReadinessCalls).toBe(0);
  });

  test('configuration auth cannot rotate administrator sessions or make candidate headers authenticate', async () => {
    const { api, repository, credential } = fixture();
    const missing = await put(api, 1, aggregate(NEXT), 'missing-current', {
      authorization: '', 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    expect(missing?.status).toBe(401);
    expect(repository.getSnapshot().revision).toBe(1);
    const committed = await put(api, 1, aggregate(NEXT), 'independent-key', { authorization: `Bearer ${OLD}` });
    expect(committed?.status).toBe(202);
    expect(credential.sessions.authenticate(OLD)).not.toBeNull();
    credential.sessions.revoke(credential.current.id);
    const stale = await api.handle(new Request('http://control.test/api/config/operations/independent-key', {
      headers: { authorization: `Bearer ${OLD}` },
    }));
    const next = await api.handle(new Request('http://control.test/api/config/operations/independent-key', {
      headers: { authorization: `Bearer ${NEXT}` },
    }));
    expect(stale?.status).toBe(401);
    expect(next?.status).toBe(200);
  });

  test('concurrent CAS commits one revision and terminal replay mismatch remains 409', async () => {
    const { api, repository, credential } = fixture();
    const headers = { authorization: `Bearer ${OLD}`,
      'x-bungee-next-authorization': `Bearer ${OLD}` };
    const [first, stale] = await Promise.all([
      put(api, 1, aggregate(OLD), 'cas-first', headers),
      put(api, 1, aggregate(OLD, 'debug'), 'cas-second', headers),
    ]);
    expect([first?.status, stale?.status].sort()).toEqual([202, 409]);
    const replay = await put(api, 1, aggregate(OLD, 'debug'), 'cas-first', headers);
    expect(replay?.status).toBe(409);
    expect(await replay?.json()).toMatchObject({ error: 'idempotency_key_reused' });
    expect(repository.getSnapshot().revision).toBe(2);
  });

  test('rechecks the current administrator session after a slow PUT body finishes', async () => {
    // Given
    const { api, repository, credential } = fixture();
    await put(api, 1, aggregate(OLD), 'enable-old', {
      authorization: `Bearer ${OLD}`,
      'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    const encoder = new TextEncoder();
    let finishBody: (() => void) | undefined;
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        finishBody = () => {
          controller.enqueue(encoder.encode(JSON.stringify({
            expected_revision: 3,
            aggregate: aggregate(OLD, 'debug'),
            mutation_id: 'slow-old-regain',
          })));
          controller.close();
        };
      },
    });
    const slow = api.handle(new Request('http://control.test/api/config', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${OLD}`,
        'x-bungee-next-authorization': `Bearer ${OLD}`,
      },
      body: slowBody,
    }));

    // When
    const rotated = await put(api, 2, aggregate(NEXT), 'rotate-to-next', {
      authorization: `Bearer ${OLD}`,
      'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    credential.sessions.revoke(credential.current.id);
    finishBody?.();
    const denied = await slow;

    // Then
    expect(rotated?.status).toBe(202);
    expect(denied?.status).toBe(401);
    expect(await denied?.json()).toEqual({ error: 'unauthorized' });
    expect(repository.getSnapshot()).toMatchObject({ revision: 3, aggregate: aggregate(NEXT) });
  });

  test('rechecks the current administrator session after a slow import body finishes', async () => {
    const { api, repository, credential } = fixture();
    await put(api, 1, aggregate(OLD), 'enable-old-import', {
      authorization: `Bearer ${OLD}`, 'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    const imported = aggregate(OLD, 'debug');
    const baseEnvelope = {
      format: 'bungee-config-snapshot' as const, format_version: 1 as const, schema_version: 1 as const,
      exported_at: 1, source_revision: 2, content_hash: hashConfigurationContent(imported), aggregate: imported,
    };
    const envelope = { ...baseEnvelope, envelope_hash: hashConfigurationContent(baseEnvelope) };
    const encoder = new TextEncoder();
    let finishBody: (() => void) | undefined;
    const slow = api.handle(new Request('http://control.test/api/config/import', {
      method: 'POST', headers: { authorization: `Bearer ${OLD}` },
      body: new ReadableStream<Uint8Array>({ start(controller) {
        finishBody = () => {
          controller.enqueue(encoder.encode(JSON.stringify({
            expected_revision: 2, mutation_id: 'slow-old-import', envelope,
          })));
          controller.close();
        };
      } }),
    }));

    const rotated = await put(api, 2, aggregate(NEXT), 'rotate-before-import', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    credential.sessions.revoke(credential.current.id);
    finishBody?.();
    const denied = await slow;

    expect(rotated?.status).toBe(202);
    expect(denied?.status).toBe(401);
    expect(await denied?.json()).toEqual({ error: 'unauthorized' });
    expect(repository.getSnapshot()).toMatchObject({ revision: 3, aggregate: aggregate(NEXT) });
  });

  test('rejects a slow upstream toggle when administrator session is revoked before its body finishes', async () => {
    // Given
    const { api, repository, publishedOperationIds, credential } = fixture();
    await put(api, 1, upstreamAggregate(OLD), 'enable-old-upstream', {
      authorization: `Bearer ${OLD}`, 'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    const encoder = new TextEncoder();
    let finishBody: (() => void) | undefined;
    const slow = api.handle(new Request(`http://control.test/api/upstreams/${UPSTREAM_ID}/enabled`, {
      method: 'PUT', headers: { authorization: `Bearer ${OLD}` },
      body: new ReadableStream<Uint8Array>({ start(controller) {
        finishBody = () => { controller.enqueue(encoder.encode('{"enabled":false}')); controller.close(); };
      } }),
    }));

    // When
    const rotated = await put(api, 2, upstreamAggregate(NEXT), 'rotate-upstream-auth', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });
    credential.sessions.revoke(credential.current.id);
    finishBody?.();
    const denied = await slow;

    // Then
    expect(rotated?.status).toBe(202);
    expect(denied?.status).toBe(401);
    expect(await denied?.json()).toEqual({ error: 'unauthorized' });
    expect(repository.getSnapshot()).toMatchObject({ revision: 3, aggregate: upstreamAggregate(NEXT) });
    expect(publishedOperationIds).toEqual(['enable-old-upstream', 'rotate-upstream-auth']);
  });

  test('rejects invalid auth before reading any streaming mutation body', async () => {
    const calls: string[] = [];
    let mutationReadinessCalls = 0;
    let recoveryReadinessCalls = 0;
    const { api } = fixture({
      controlNames: new Set(['control']), managementNames: new Set(['control']),
      async activate(name) { calls.push(`activate:${name}`); },
      async deactivate(name) { calls.push(`deactivate:${name}`); },
    }, () => { mutationReadinessCalls += 1; return true; }, () => {
      recoveryReadinessCalls += 1;
      return true;
    });
    await put(api, 1, aggregate(OLD), 'stream-auth-seed', {
      authorization: `Bearer ${OLD}`, 'x-bungee-next-authorization': `Bearer ${OLD}`,
    });
    mutationReadinessCalls = 0;
    recoveryReadinessCalls = 0;
    calls.length = 0;
    const stream = (body: string): { readonly body: ReadableStream<Uint8Array>; pulls: () => number } => {
      const encoder = new TextEncoder();
      let pulls = 0;
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(body));
          },
          pull(controller) {
            pulls += 1;
            controller.close();
          },
        }),
        pulls: () => pulls,
      };
    };
    const requests = [
      stream(JSON.stringify({ expected_revision: 2, aggregate: aggregate(OLD), mutation_id: 'stream-put' })),
      stream('{}'),
      stream('{"enabled":false}'),
      stream('{}'),
      stream(JSON.stringify({ request_id: '20000000-0000-4000-8000-000000000001', expected_revision: 2 })),
    ];
    const responses = await Promise.all([
      api.handle(new Request('http://control.test/api/config', {
        method: 'PUT', headers: { authorization: 'Bearer invalid' }, body: requests[0]!.body,
      })),
      api.handle(new Request('http://control.test/api/config/import', {
        method: 'POST', headers: { authorization: 'Bearer invalid' }, body: requests[1]!.body,
      })),
      api.handle(new Request(`http://control.test/api/upstreams/${UPSTREAM_ID}/enabled`, {
        method: 'POST', headers: { authorization: 'Bearer invalid' }, body: requests[2]!.body,
      })),
      api.handle(new Request('http://control.test/api/plugins/control/enable', {
        method: 'POST', headers: { authorization: 'Bearer invalid' }, body: requests[3]!.body,
      })),
      api.handle(new Request('http://control.test/api/config/operations/10000000-0000-4000-8000-000000000001/retry', {
        method: 'POST', headers: { authorization: 'Bearer invalid' }, body: requests[4]!.body,
      })),
    ]);
    expect(responses.map((response) => response?.status)).toEqual([401, 401, 401, 401, 401]);
    expect(requests.map(({ pulls }) => pulls())).toEqual([0, 0, 0, 0, 0]);
    expect(mutationReadinessCalls).toBe(0);
    expect(recoveryReadinessCalls).toBe(0);
    expect(calls).toEqual([]);
  });

  test('legacy auth-disabled configuration still requires an independent administrator session', async () => {
    // Given
    const { api, repository, credential } = fixture();
    await put(api, 1, aggregate(OLD), 'enable-auth', {
      authorization: `Bearer ${OLD}`,
      'x-bungee-next-authorization': `Bearer ${OLD}`,
    });

    // When
    const missingCurrent = await put(api, 2, disabledAggregate(), 'disable-without-current', { authorization: '' });
    const disabled = await put(api, 2, disabledAggregate(), 'disable-auth', {
      authorization: `Bearer ${OLD}`,
    });
    const enabledWithoutProof = await put(api, 3, aggregate(NEXT), 'enable-without-proof', { authorization: '' });
    const enabled = await put(api, 3, aggregate(NEXT), 'enable-with-proof', {
      authorization: `Bearer ${NEXT}`, 'x-bungee-next-authorization': `Bearer ${NEXT}`,
    });

    // Then
    expect(missingCurrent?.status).toBe(401);
    expect(disabled?.status).toBe(202);
    expect(enabledWithoutProof?.status).toBe(401);
    expect(enabled?.status).toBe(202);
    expect(repository.getSnapshot()).toMatchObject({ revision: 4, aggregate: aggregate(NEXT) });
  });

  test('repository snapshot failure is stable JSON 503', async () => {
    const credential = createManagementAuthFixture(disabledAggregate);
    credentials.push(credential); OLD = credential.current.token;
    const broken = createConfigControlApi({
      managementAuth: credential.managementAuth,
      repository: { getSnapshot() { throw new ConfigRepositoryError('repository_failure', 'closed'); } },
      admission: new WorkerAdmissionRegistry(), workerCount: 1, clock: { now: () => 1 },
      resolveAuthToken: (value: string) => value, parseAggregate: parseNormalizeCompileAggregate,
      publicationTasks: { wake() {} }, isMutationReady: () => true,
    } as unknown as Parameters<typeof createConfigControlApi>[0]);
    const response = await broken.handle(new Request('http://control.test/api/config', { headers: { authorization: `Bearer ${OLD}` } }));
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'repository_unavailable' });
  });

  test('serialized mutation snapshot failure is stable JSON 503', async () => {
    const { api, repository } = fixture();
    const readSnapshot = repository.getSnapshot.bind(repository);
    let bodyRead = false, failed = false;
    repository.getSnapshot = () => {
      if (bodyRead && !failed) { failed = true; throw new Error('closed during serialization'); }
      return readSnapshot();
    };
    const request = new Request('http://control.test/api/config', {method:'PUT',headers:{authorization:`Bearer ${OLD}`},
      body:JSON.stringify({expected_revision:1,aggregate:disabledAggregate(),mutation_id:'serialized-snapshot-failure'})});
    const body = request.body;
    Object.defineProperty(request,'body',{get(){bodyRead=true;return body;}});
    const response = await api.handle(request);
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'repository_unavailable' });
  });
});
