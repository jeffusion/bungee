import { configurationRepositoryFixture } from '../helpers/config-repository';
import { createManagementAuthFixture } from '../helpers/management-auth';
import { afterEach, describe, expect, test } from 'bun:test';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import { ConfigRepository, ConfigRepositoryError, hashConfigurationContent, parseNormalizeCompileAggregate } from '../../src/config-storage';
import { createConfigControlApi, type ConfigControlApiOptions } from '../../src/master-runtime/control-api';
import { PublicationTaskManager } from '../../src/master-runtime/publication-task-manager';
import { createManagementListener } from '../../src/management-listener';
import { WorkerAdmissionRegistry } from '../../src/public-listener';
import {
  INTERNAL_TRANSPORT_TOKEN_HEADER,
  restoreWorkerTransportRequest,
} from '../../src/config-worker/private-transport';
import { TEST_WORKER_TRANSPORT_SECRET } from '../fixtures/config-worker-private-transport';
import { servingWorker } from '../fixtures/public-listener';


const repositories: ConfigRepository[] = [];
const publicationManagers: PublicationTaskManager[] = [];
let TOKEN = '';
let NEXT_TOKEN = '';
const credentials: ReturnType<typeof createManagementAuthFixture>[] = [];
function aggregate(logLevel: 'info' | 'debug' = 'info'): ConfigurationAggregate {
  return {
    logical_configuration: {
      log_level: logLevel,
      auth: { enabled: true, tokens: [TOKEN] },
      services: [], routes: [], plugins: [],
    },
    plugin_activations: [],
  };
}

function aggregateWithToken(token: string, logLevel: 'info' | 'debug' = 'info'): ConfigurationAggregate {
  const value = aggregate(logLevel);
  return {
    ...value,
    logical_configuration: { ...value.logical_configuration, auth: { enabled: true, tokens: [token] } },
  };
}

function fixture(
  workerCount = 2,
  publication: 'deferred' | 'converged' | 'degraded' = 'deferred',
  resolveAuthToken: (value: string) => unknown = (value) => value,
  isMutationReady: ConfigControlApiOptions['isMutationReady'] = () => true,
  pluginControlPreflight?: ConfigControlApiOptions['pluginControlPreflight'],
  useProvider = true,
  overrides: Pick<ConfigControlApiOptions, 'publicationBlockingReason' | 'prepareConfiguration'> = {},
) {
  let publicationMode = publication;
  const repository = ConfigRepository.open(':memory:');
  repositories.push(repository);
  const admission = new WorkerAdmissionRegistry();
  const publishCalls: string[] = [];
  let clockNow = 1_700_000_000_000;
  const monotonicNow = () => {
    const value = clockNow;
    clockNow += 100;
    return value;
  };
  const publicationTasks = new PublicationTaskManager({
    async publish() {
      let active: ReturnType<ConfigRepository['getActivePublication']>;
      try {
        active = repository.claimPublicationTarget(hashConfigurationContent(aggregate()), monotonicNow());
      } catch (error) {
        if (error instanceof ConfigRepositoryError && error.code === 'recovery_in_progress') return null;
        throw error;
      }
      if (active === null) return null;
      publishCalls.push(active.operation.mutation_id);
      if (publicationMode === 'deferred') return { kind: 'outcome_unknown', fatal: false,
        code: 'recovery_replacements_failed', error: new Error('deferred by test'), serving: [], pending: [] };
      const mutationId = active.operation.mutation_id;
      repository.beginPublication(mutationId, monotonicNow());
      for (const target of active.targets) {
        repository.beginWorkerAttempt(mutationId, target.worker_slot, 0, 'initial', monotonicNow());
        // This control fixture simulates the publisher without forking a process.
        repository.fenceWorkerLaunchNotStarted(mutationId, target.worker_slot, 1, monotonicNow());
        if (publicationMode === 'converged') {
          repository.recordWorkerResult(mutationId, target.worker_slot,
            { kind: 'converged', attempt_no: 1, applied_revision: active.snapshot.revision }, monotonicNow());
        } else {
          repository.recordWorkerResult(mutationId, target.worker_slot,
            { kind: 'failed', attempt_no: 1, error: 'worker rejected configuration' }, monotonicNow());
        }
      }
      if (publicationMode === 'converged') {
        repository.markDraining(mutationId, monotonicNow());
        repository.finalizePublication(mutationId, { outcome: 'converged', old_workers_exited: true }, monotonicNow());
        return { kind: 'converged', http_status: 200, operation: repository.getOperation(mutationId)!, serving: [] };
      }
      repository.finalizePublication(mutationId, {
        outcome: 'degraded', error_code: 'replacement_convergence_failed', error_detail: 'worker rejected configuration', recovery_disposition: 'retryable',
      }, monotonicNow());
      return { kind: 'degraded', http_status: 202, error_code: 'replacement_convergence_failed', recovery_disposition: 'retryable', failures: [],
        operation: repository.getOperation(mutationId)!, serving: [] };
    },
  });
  publicationTasks.setFatalHandler((error) => { throw error; });
  publicationManagers.push(publicationTasks);
  const credential = createManagementAuthFixture(() => repository.getSnapshot().aggregate, {provider:useProvider});
  credentials.push(credential); TOKEN = credential.current.token; NEXT_TOKEN = credential.next.token;
  const apiOptions = { managementAuth: credential.managementAuth, repository: configurationRepositoryFixture(repository), admission, workerCount,
    clock: { now: monotonicNow }, resolveAuthToken,
    parseAggregate: parseNormalizeCompileAggregate, publicationTasks, isMutationReady, pluginControlPreflight,
    ...overrides,
    statsApi: {
      matches: (path: string) => ['/api/stats'].includes(path),
      async handle() { return Response.json({ error: 'not_found' }, { status: 404 }); },
    },
  };
  const api = createConfigControlApi(apiOptions);
  return {
    api,
    credential,
    repository,
    admission,
    publicationTasks,
    publishCalls,
    setPublicationMode(mode: typeof publicationMode) {
      publicationMode = mode;
    },
  };
}

async function waitForNoActivePublication(repository: ConfigRepository): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (repository.getActivePublication() === null) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('publication did not converge');
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://control.test${path}`, init);
}

function authorized(path: string, init: RequestInit = {}): Request {
  return request(path, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...init.headers },
  });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return response.json();
}

function importBody(envelope: unknown, expected_revision: number, mutation_id: string): string {
  return JSON.stringify({ expected_revision, mutation_id, envelope });
}

afterEach(async () => {
  await Promise.all(publicationManagers.splice(0).map((manager) => manager.stop()));
  for (const credential of credentials.splice(0)) credential.dispose();
  for (const repository of repositories.splice(0)) repository.close();
});

describe('configuration control with an explicit management provider', () => {
  test('route duplication rebuilds owned identities and preserves policies, references and provider bindings', async () => {
    const { api, repository, publishCalls } = fixture(1, 'converged');
    const id = (value: number) => `a0000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
    const plugin = { id: id(4), position: 0, name: 'fixture-plugin', enabled: true, options: { nested: { id: 'business-id' } } };
    const source = {
      id: id(1), position: 0, path: '/source/', path_rewrite: { '^/source': '' },
      timeouts: { request_ms: 12345 }, plugins: [plugin],
      service_references: [{ id: id(6), position: 1, service_id: id(5), weight: 30, priority: 2, is_disabled: true }],
      // The provider plugin owns the resource; a provider plugin is never bound on the same endpoint.
      endpoints: [{ id: id(2), position: 0, target: 'https://example.test', weight: 70, priority: 1,
        is_disabled: false, plugins: [{ ...plugin, id: id(3) }],
        provider: { plugin: 'account-provider', provider: 'account', profile: 'default', ref: 'account-1' } }],
    };
    const seeded = { ...aggregate(), logical_configuration: { ...aggregate().logical_configuration,
      services: [{ id: id(5), position: 0, name: 'shared', endpoints: [{ ...source.endpoints[0]!, id: id(9), plugins: [], provider: undefined }], plugins: [] }],
      routes: [source, { id: id(7), position: 1, path: '/source/-copy', direct_response: { enabled: true, status: 200, body: 'ok' }, endpoints: [], plugins: [] },
        { id: id(8), position: 2, path: '/source/-copy-2', direct_response: { enabled: true, status: 200, body: 'ok' }, endpoints: [], plugins: [] }],
    } };
    expect((await api.handle(authorized('/api/config', { method: 'PUT', body: JSON.stringify({
      expected_revision: 1, mutation_id: 'copy-seed', aggregate: seeded,
    }) })))?.status).toBe(202);
    await waitForNoActivePublication(repository);
    const before = repository.getSnapshot();
    const send = (mutation_id: string, expected_revision: number) => api.handle(authorized('/api/routes/duplicate', {
      method: 'POST', body: JSON.stringify({ path: source.path, mutation_id, expected_revision }),
    }));
    const response = await send('copy-first', before.revision);
    expect(response?.status).toBe(202);
    expect(await response!.json()).toMatchObject({ operation_id: 'copy-first', revision: 3 });
    await waitForNoActivePublication(repository);
    const after = repository.getSnapshot();
    const copy = after.aggregate.logical_configuration.routes.at(-1)!;
    expect(copy.path).toBe('/source/-copy-3');
    expect(copy.position).toBe(3);
    expect(copy.id).not.toBe(source.id);
    expect(copy.plugins[0]!.id).not.toBe(plugin.id);
    expect(copy.service_references![0].id).not.toBe(source.service_references[0]!.id);
    expect(copy.endpoints![0]!.id).not.toBe(source.endpoints[0]!.id);
    expect(copy.endpoints![0]!.plugins[0]!.id).not.toBe(id(3));
    // The provider reference is immutable config; only owned binding identities are rebuilt.
    expect(copy.endpoints![0]!.provider).toEqual(source.endpoints[0]!.provider);
    expect(copy).toEqual({ ...before.aggregate.logical_configuration.routes[0]!,
      id: copy.id, position: 3, path: copy.path,
      plugins: [{ ...plugin, id: copy.plugins[0]!.id }],
      service_references: [{ ...source.service_references[0]!, id: copy.service_references![0].id }],
      endpoints: [{ ...source.endpoints[0]!, id: copy.endpoints![0]!.id,
        plugins: [{ ...plugin, id: copy.endpoints![0]!.plugins[0]!.id }] }],
    });
    expect([...after.aggregate.logical_configuration.routes].slice(0, -1)).toEqual([...before.aggregate.logical_configuration.routes]);
    expect(after.aggregate.logical_configuration.services).toEqual(before.aggregate.logical_configuration.services);
    expect(after.aggregate.plugin_activations).toEqual(before.aggregate.plugin_activations);
    expect(parseNormalizeCompileAggregate(after.aggregate).ok).toBe(true);
    expect((await send('copy-first', after.revision))?.status).toBe(409);
    expect(repository.getSnapshot()).toEqual(after);
    // A copy is not idempotent on its own: a revision the caller no longer holds must be refused.
    const stale = await send('copy-stale', before.revision);
    expect(stale?.status).toBe(409);
    expect(await stale!.json()).toMatchObject({ error: 'stale_revision', active: { revision: after.revision } });
    expect(repository.getSnapshot()).toEqual(after);
    expect((await send('copy-second', after.revision))?.status).toBe(202);
    await waitForNoActivePublication(repository);
    expect(repository.getSnapshot().aggregate.logical_configuration.routes.at(-1)!.path).toBe('/source/-copy-4');
    expect(publishCalls).toEqual(['copy-seed', 'copy-first', 'copy-second']);
  });

  test('route duplication rejects invalid requests, missing sources and unavailable writes without changes', async () => {
    let ready = true;
    const { api, repository } = fixture(1, 'converged', undefined, () => ready);
    const source = { id: 'a0000000-0000-4000-8000-000000000001', position: 0, path: '/plain', direct_response: { enabled: true, status: 200, body: 'ok' }, endpoints: [], plugins: [] };
    expect((await api.handle(authorized('/api/config', { method: 'PUT', body: JSON.stringify({
      expected_revision: 1, mutation_id: 'plain-seed',
      aggregate: { ...aggregate(), logical_configuration: { ...aggregate().logical_configuration, routes: [source] } },
    }) })))?.status).toBe(202);
    await waitForNoActivePublication(repository);
    const before = repository.getSnapshot();
    const path = '/api/routes/duplicate';
    expect((await api.handle(request(path, { method: 'POST', body: '{}' })))?.status).toBe(401);
    expect((await api.handle(authorized(path)))?.status).toBe(405);
    for (const body of [{}, { path: '/plain' }, { path: 1, mutation_id: 'invalid', expected_revision: before.revision },
      { path: '/plain', mutation_id: 'bad key', expected_revision: before.revision },
      { path: '/plain', mutation_id: 'extra', expected_revision: before.revision, aggregate: {} },
      { path: '/plain', mutation_id: 'no-revision' }, { path: '/plain', mutation_id: 'zero-revision', expected_revision: 0 },
      { path: '/plain', mutation_id: 'fraction-revision', expected_revision: 1.5 },
      { path: '/plain', mutation_id: 'string-revision', expected_revision: '2' }]) {
      expect((await api.handle(authorized(path, { method: 'POST', body: JSON.stringify(body) })))?.status).toBe(400);
    }
    const missing = await api.handle(authorized(path, { method: 'POST', body: JSON.stringify({ path: '/missing', mutation_id: 'missing', expected_revision: before.revision }) }));
    expect(missing?.status).toBe(404);
    expect(await missing!.json()).toEqual({ error: 'route_not_found' });
    ready = false;
    expect((await api.handle(authorized(path, { method: 'POST', body: JSON.stringify({ path: '/plain', mutation_id: 'not-ready', expected_revision: before.revision }) })))?.status).toBe(503);
    expect(repository.getSnapshot()).toEqual(before);
    ready = true;
    expect((await api.handle(authorized(path, { method: 'POST', body: JSON.stringify({ path: '/plain', mutation_id: 'plain-copy', expected_revision: before.revision }) })))?.status).toBe(202);
    expect(repository.getSnapshot().aggregate.logical_configuration.routes.at(-1)).toMatchObject({ path: '/plain-copy', endpoints: [], plugins: [] });
  });

  test('default anonymous management reads and writes without tokens', async () => {
    const {api}=fixture(1,'converged',undefined,undefined,undefined,false);
    expect((await api.handle(request('/api/config')))?.status).toBe(200);
    const response=await api.handle(request('/api/config',{method:'PUT',body:JSON.stringify({expected_revision:1,aggregate:aggregate(),mutation_id:'anonymous-default'})}));
    expect(response?.status).toBe(202);
  });
  test('returns structured readiness reasons once and preserves legacy boolean responses', async () => {
    const disabled = { logical_configuration: { auth: { enabled: false, tokens: [] }, services: [], routes: [], plugins: [] }, plugin_activations: [] };
    let structuredCalls = 0;
    const structured = fixture(1, 'converged', (value) => value, () => {
      structuredCalls += 1;
      return { ready: false, reason: 'active_operation' };
    });
    const structuredResponse = await structured.api.handle(authorized('/api/config', {
      method: 'PUT', body: JSON.stringify({ expected_revision: 1, aggregate: disabled, mutation_id: 'structured-readiness' }),
    }));
    expect(structuredResponse?.status).toBe(503);
    expect(await json(structuredResponse as Response)).toEqual({ error: 'control_recovering', reason: 'active_operation' });
    expect(structuredCalls).toBe(1);
    expect(structured.repository.getSnapshot().revision).toBe(1);
    expect(structured.repository.getOperationState('structured-readiness')).toBeNull();

    let legacyCalls = 0;
    const legacy = fixture(1, 'converged', (value) => value, () => { legacyCalls += 1; return false; });
    const legacyResponse = await legacy.api.handle(authorized('/api/config', {
      method: 'PUT', body: JSON.stringify({ expected_revision: 1, aggregate: disabled, mutation_id: 'legacy-readiness' }),
    }));
    expect(legacyResponse?.status).toBe(503);
    expect(await json(legacyResponse as Response)).toEqual({ error: 'control_recovering' });
    expect(legacyCalls).toBe(1);
    expect(legacy.repository.getSnapshot().revision).toBe(1);
    expect(legacy.repository.getOperationState('legacy-readiness')).toBeNull();
  });

  test('explains cancelled requests and failed prepared verification without writing configuration', async () => {
    let preparations = 0;
    const { api, repository } = fixture(1, 'converged', undefined, undefined, undefined, false, {
      prepareConfiguration: async (snapshot, _mutationId, signal, commit) => {
        preparations += 1;
        return commit({ pluginCatalogHash: snapshot.content_hash, workers: [], retired: [] }, signal, async () => false);
      },
    });
    const save = (mutationId: string, signal?: AbortSignal) => api.handle(authorized('/api/config', {
      method: 'PUT', signal, body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: mutationId }),
    }));
    const aborted = await save('aborted-save', AbortSignal.abort());
    expect(aborted?.status).toBe(503);
    expect(await aborted?.json()).toEqual({ error: 'control_recovering', reason: 'request_aborted' });
    expect(preparations).toBe(0);
    const failed = await save('failed-verification');
    expect(failed?.status).toBe(503);
    expect(await failed?.json()).toEqual({ error: 'control_recovering', reason: 'prepared_verification_failed' });
    expect(preparations).toBe(1);
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.getOperationState('aborted-save')).toBeNull();
    expect(repository.getOperationState('failed-verification')).toBeNull();
  });

  test('authenticates before body parsing and gates valid mutations before preflight work', async () => {
    const { api, repository } = fixture(1, 'converged', (value) => value, () => false);
    const mutationRequests = [
      request('/api/config', { method: 'PUT' }),
      request('/api/config/import', { method: 'POST' }),
      request('/api/upstreams/00000000-0000-0000-0000-000000000000/enabled', { method: 'POST' }),
      request('/api/upstreams/00000000-0000-0000-0000-000000000000/enabled', { method: 'PUT' }),
      request('/api/plugins/example/enable', { method: 'POST' }),
      request('/api/plugins/example/disable', { method: 'POST' }),
    ];

    const expectedStatuses = [400, 400, 400, 400, 503, 200];
    for (const [index, mutationRequest] of mutationRequests.entries()) {
      expect((await api.handle(mutationRequest.clone()))?.status).toBe(401);
      const response = await api.handle(new Request(mutationRequest, { headers: { authorization: `Bearer ${TOKEN}` } }));
      expect(response?.status).toBe(expectedStatuses[index]);
      const body = await response?.json();
      expect(body).toEqual(expectedStatuses[index] === 503
        ? { error: 'control_recovering' }
        : expectedStatuses[index] === 200 ? { revision: 1, unchanged: true } : { error: 'invalid_json' });
    }
    expect(repository.getSnapshot().revision).toBe(1);
    expect(repository.getActivePublication()).toBeNull();
    expect((await api.handle(authorized('/api/config')))?.status).toBe(200);
  });

  test('serves auth-disabled snapshot metadata with a administrator session and validates aggregates without committing', async () => {
    const { api, repository } = fixture();

    const getResponse = await api.handle(authorized('/api/config'));
    const validResponse = await api.handle(authorized('/api/config/validate', {
      method: 'POST', body: JSON.stringify({ aggregate: aggregate() }),
    }));
    const invalidResponse = await api.handle(authorized('/api/config/validate', {
      method: 'POST', body: JSON.stringify({ aggregate: { logical_configuration: {} } }),
    }));
    const invalidPut = await api.handle(authorized('/api/config', {
      method: 'PUT', body: JSON.stringify({ expected_revision: 1, aggregate: { logical_configuration: {} } }),
    }));
    const malformedPut = await api.handle(authorized('/api/config', { method: 'PUT', body: '{' }));
    const oversizedPut = await api.handle(authorized('/api/config', { method: 'PUT', body: 'x'.repeat(1_048_577) }));
    const exportResponse = await api.handle(authorized('/api/config/export'));

    expect(getResponse?.status).toBe(200);
    expect(await json(getResponse as Response)).toEqual({
      config: repository.getSnapshot().aggregate,
      revision: 1,
      content_hash: repository.getSnapshot().content_hash,
    });
    expect(await json(validResponse as Response)).toEqual({ valid: true, errors: [] });
    expect(await json(invalidResponse as Response)).toMatchObject({ valid: false, errors: expect.any(Array) });
    expect(invalidPut?.status).toBe(422);
    expect(malformedPut?.status).toBe(400);
    expect(oversizedPut?.status).toBe(413);
    expect(exportResponse?.status).toBe(200);
    expect(repository.getSnapshot().revision).toBe(1);
  });

  test('persists a new target instead of blocking on a scheduled recovery', async () => {
    const { api, repository, publicationTasks } = fixture(1, 'degraded');
    const recoveryAggregate = (logLevel: 'debug' | 'info'): ConfigurationAggregate => ({
      logical_configuration: { log_level: logLevel, auth: { enabled: false, tokens: [] }, services: [], routes: [], plugins: [] },
      plugin_activations: [],
    });
    const first = await api.handle(authorized('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ expected_revision: 1, aggregate: recoveryAggregate('debug'), mutation_id: 'recovery-api-first' }),
    }));
    await waitForNoActivePublication(repository);
    const second = await api.handle(authorized('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ expected_revision: 2, aggregate: recoveryAggregate('info'), mutation_id: 'recovery-api-second' }),
    }));
    const body = await json(second as Response);
    await publicationTasks.stop();
    expect(first?.status).toBe(202);
    expect(second?.status).toBe(202);
    expect(body).toMatchObject({ operation_id: 'recovery-api-second', revision: 3 });
    expect(repository.getOperation('recovery-api-second')?.committed_revision).toBe(3);
  });

  test('rejects anonymous writes and candidate-only proof while administrator session commits config', async () => {
    const { api, publicationTasks } = fixture(1, 'converged');

    const anonymousBeforeCommit = await api.handle(request('/api/config'));
    const missingProof = await api.handle(request('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'enable-missing-proof' }),
    }));
    const wrongProof = await api.handle(request('/api/config', {
      method: 'PUT',
      headers: { 'x-bungee-next-authorization': 'Bearer wrong-token' },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'enable-wrong-proof' }),
    }));
    const commit = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: { 'x-bungee-next-authorization': `Bearer ${TOKEN}` },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'enable-configured-auth' }),
    }));
    await publicationTasks.stop();
    const anonymousAfterCommit = await api.handle(request('/api/config'));
    const configuredAfterCommit = await api.handle(authorized('/api/config'));

    expect(anonymousBeforeCommit?.status).toBe(401);
    expect(missingProof?.status).toBe(401);
    expect(wrongProof?.status).toBe(401);
    expect(commit?.status).toBe(202);
    expect(anonymousAfterCommit?.status).toBe(401);
    expect(configuredAfterCommit?.status).toBe(200);
  });

  test('keeps auth-absent and disabled revisions protected by independent administrator sessions', async () => {
    // Given
    const { api, repository, publicationTasks } = fixture(1, 'converged');
    const commit = (value: ConfigurationAggregate, revision: number, mutationId: string, next?: string) =>
      api.handle(authorized('/api/config', {
        method: 'PUT',
        headers: {
          ...(next === undefined ? {} : { 'x-bungee-next-authorization': `Bearer ${next}` }),
        },
        body: JSON.stringify({ expected_revision: revision, aggregate: value, mutation_id: mutationId }),
      }));
    const authLess: ConfigurationAggregate = {
      logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [],
    };
    const disabled: ConfigurationAggregate = {
      logical_configuration: { auth: { enabled: false, tokens: [] }, services: [], routes: [], plugins: [] },
      plugin_activations: [],
    };

    // When
    const authLessResponse = await commit(authLess, 1, 'setup-auth-less');
    await waitForNoActivePublication(repository);
    const anonymousAfterAuthLess = await api.handle(request('/api/config'));
    const disabledResponse = await commit(disabled, 2, 'setup-disabled');
    await waitForNoActivePublication(repository);
    const anonymousAfterDisabled = await api.handle(request('/api/config'));
    const missingProof = await api.handle(request('/api/config', { method: 'PUT', body: '{}' }));
    const wrongProof = await api.handle(request('/api/config', { method: 'PUT', headers: { 'x-bungee-next-authorization': 'Bearer wrong' }, body: '{}' }));
    const enabledResponse = await commit(aggregate(), 3, 'enable-proven', TOKEN);

    // Then
    expect([authLessResponse?.status, disabledResponse?.status]).toEqual([202, 202]);
    expect(anonymousAfterAuthLess?.status).toBe(401);
    expect(anonymousAfterDisabled?.status).toBe(401);
    expect(missingProof?.status).toBe(401);
    expect(wrongProof?.status).toBe(401);
    expect(enabledResponse?.status).toBe(202);
    expect(repository.getSnapshot()).toMatchObject({ revision: 4 });
    expect((await api.handle(authorized('/api/config')))?.status).toBe(200);
    await publicationTasks.stop();
  });

  test('allows plugin, upstream, and export operations with administrator session while legacy auth is disabled', async () => {
    // Given
    const { api, repository, publicationTasks } = fixture(1, 'converged');
    const endpointId = 'b0000000-0000-4000-8000-000000000002';
    const setup: ConfigurationAggregate = {
      logical_configuration: {
        services: [{
          id: 'a0000000-0000-4000-8000-000000000001', position: 1, name: 'setup', plugins: [],
          endpoints: [{ id: endpointId, position: 1, target: 'http://127.0.0.1:9', weight: 100,
            priority: 1, is_disabled: false, plugins: [] }],
        }],
        routes: [], plugins: [],
      },
      plugin_activations: [],
    };
    const setupResponse = await api.handle(authorized('/api/config', {
      method: 'PUT', headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ expected_revision: 1, aggregate: setup, mutation_id: 'anonymous-admin-setup' }),
    }));
    await waitForNoActivePublication(repository);

    // When
    const plugin = await api.handle(authorized('/api/plugins/llm-protocol-adapter/enable', {
      method: 'POST',
    }));
    await waitForNoActivePublication(repository);
    const upstream = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT', body: JSON.stringify({ enabled: false }),
    }));
    await waitForNoActivePublication(repository);
    const exported = await api.handle(authorized('/api/config/export', {
      headers: { authorization: `Bearer ${TOKEN}` },
    }));

    // Then
    expect(setupResponse?.status).toBe(202);
    expect(exported?.status).toBe(200);
    expect(plugin?.status).toBe(202);
    expect(upstream?.status).toBe(202);
    expect(repository.getSnapshot()).toMatchObject({ revision: 4 });
    expect(repository.getSnapshot().aggregate.plugin_activations).toEqual([{ plugin_name: 'llm-protocol-adapter' }]);
    expect(repository.getSnapshot().aggregate.logical_configuration.services[0]?.endpoints[0]?.is_disabled).toBe(true);
    await publicationTasks.stop();
  });

  for (const mutation of [
    { name: 'plugin activation', path: '/api/plugins/llm-protocol-adapter/enable', method: 'POST', body: undefined },
    { name: 'upstream toggle', path: '/api/upstreams/b0000000-0000-4000-8000-000000000002/enabled',
      method: 'PUT', body: JSON.stringify({ enabled: false }) },
  ] as const) {
    test(`requires current administrator session for ${mutation.name} without candidate proof`, async () => {
      // Given
      const { api, repository, publicationTasks, publishCalls } = fixture(1, 'converged');
      const endpointId = 'b0000000-0000-4000-8000-000000000002';
      const setup: ConfigurationAggregate = {
        logical_configuration: {
          auth: { enabled: true, tokens: [TOKEN] },
          services: [{
            id: 'a0000000-0000-4000-8000-000000000001', position: 1, name: 'delayed-auth', plugins: [],
            endpoints: [{ id: endpointId, position: 1, target: 'http://127.0.0.1:9', weight: 100,
              priority: 1, is_disabled: false, plugins: [] }],
          }],
          routes: [], plugins: [],
        },
        plugin_activations: [],
      };
      const setupResponse = await api.handle(authorized('/api/config', {
        method: 'PUT', headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-bungee-next-authorization': `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({ expected_revision: 1, aggregate: setup, mutation_id: `setup-${mutation.method}` }),
      }));
      await waitForNoActivePublication(repository);
      const operationCount = () => repository['db'].query<{ count: number }, []>(
        'SELECT count(*) AS count FROM configuration_operations',
      ).get()?.count;

      // When
      const rejected = await api.handle(authorized(mutation.path, {
        method: mutation.method, headers: { authorization: 'Bearer stale-token' }, body: mutation.body,
      }));
      const revisionAfterReject = repository.getSnapshot().revision;
      const operationsAfterReject = operationCount();
      const publicationsAfterReject = publishCalls.length;
      const accepted = await api.handle(authorized(mutation.path, {
        method: mutation.method,
        headers: { authorization: `Bearer ${TOKEN}` },
        body: mutation.body,
      }));
      await waitForNoActivePublication(repository);

      // Then
      expect(setupResponse?.status).toBe(202);
      expect(rejected?.status).toBe(401);
      expect(await json(rejected as Response)).toEqual({ error: 'unauthorized' });
      expect(revisionAfterReject).toBe(2);
      expect(operationsAfterReject).toBe(1);
      expect(publicationsAfterReject).toBe(1);
      expect(accepted?.status).toBe(202);
      expect(repository.getSnapshot()).toMatchObject({ revision: 3 });
      expect(operationCount()).toBe(2);
      expect(publishCalls).toHaveLength(2);
      await publicationTasks.stop();
    });
  }

  test('commits configuration with master-owned targets and returns durable 202 polling state', async () => {
    const { api, repository, publicationTasks, publishCalls } = fixture(2);
    const next = aggregate();

    const response = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: next, mutation_id: 'api-mutation-1' }),
    }));
    const poll = await api.handle(authorized('/api/config/operations/api-mutation-1'));

    expect(response?.status).toBe(202);
    expect(await json(response as Response)).toMatchObject({ operation_id: 'api-mutation-1', revision: 2 });
    await publicationTasks.stop();
    expect(publishCalls).toEqual(['api-mutation-1']);
    expect(repository.getSnapshot()).toMatchObject({ revision: 2, content_hash: hashConfigurationContent(next) });
    expect(poll?.status).toBe(202);
    expect(await json(poll as Response)).toMatchObject({
      operation: { mutation_id: 'api-mutation-1', state: 'committed', target_worker_count: 2 },
      workers: [{ worker_slot: 0, state: 'pending' }, { worker_slot: 1, state: 'pending' }],
    });
  });

  test('imports only through the revision-bound mutation wrapper', async () => {
    const { api, publicationTasks } = fixture(1, 'converged');
    const exported = await api.handle(authorized('/api/config/export'));
    const envelope = await exported!.json();

    const response = await api.handle(authorized('/api/config/import', {
      method: 'POST',
      body: JSON.stringify({ expected_revision: 1, mutation_id: 'wrapped-import', envelope }),
    }));

    expect(response?.status).toBe(202);
    expect(await response!.json()).toMatchObject({ operation_id: 'wrapped-import', revision: 2 });
    await publicationTasks.stop();
  });

  test('rejects bare imports and invalid wrapper metadata without committing', async () => {
    const { api, repository } = fixture(1, 'converged');
    const exported = await api.handle(authorized('/api/config/export'));
    const envelope = await exported!.json();
    const invalidBodies = [
      envelope,
      { expected_revision: 1, mutation_id: 'wrapper-extra', envelope, extra: true },
      { expected_revision: 0, mutation_id: 'invalid-revision', envelope },
      { expected_revision: 1.5, mutation_id: 'invalid-revision', envelope },
      { expected_revision: 1, mutation_id: 'invalid mutation id', envelope },
    ];

    for (const body of invalidBodies) {
      const response = await api.handle(authorized('/api/config/import', {
        method: 'POST', body: JSON.stringify(body),
      }));
      expect(response?.status).toBe(400);
      expect(await json(response as Response)).toEqual({ error: 'invalid_request' });
    }
    expect(repository.getSnapshot().revision).toBe(1);
  });

  test('rejects a stale import before preflight, publication, or plugin activation', async () => {
    const controlCalls: string[] = [];
    const { api, repository, publishCalls } = fixture(1, 'converged', undefined, undefined, {
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate(name) { controlCalls.push(`activate:${name}`); },
      async deactivate(name) { controlCalls.push(`deactivate:${name}`); },
    });
    const imported = { ...aggregate(), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const baseEnvelope = {
      format: 'bungee-config-snapshot' as const, format_version: 1 as const, schema_version: 1 as const,
      exported_at: 1, source_revision: 1, content_hash: hashConfigurationContent(imported), aggregate: imported,
    };
    const envelope = { ...baseEnvelope, envelope_hash: hashConfigurationContent(baseEnvelope) };
    const advanced = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: { 'x-bungee-next-authorization': `Bearer ${TOKEN}` },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate('debug'), mutation_id: 'advance-before-import' }),
    }));
    expect(advanced?.status).toBe(202);

    const stale = await api.handle(authorized('/api/config/import', {
      method: 'POST', body: importBody(envelope, 1, 'stale-import'),
    }));

    expect(stale?.status).toBe(409);
    expect(await json(stale as Response)).toMatchObject({ error: 'stale_revision', active: { revision: 2 } });
    expect(repository.getSnapshot().revision).toBe(2);
    expect(controlCalls).toEqual([]);
    expect(publishCalls).toEqual(['advance-before-import']);
  });

  test('replays the original import operation and rejects a changed payload for the same mutation', async () => {
    const { api, repository, publicationTasks } = fixture(1, 'deferred');
    const exported = await api.handle(authorized('/api/config/export'));
    const envelope = await exported!.json();
    const body = importBody(envelope, 1, 'replay-import');

    const first = await api.handle(authorized('/api/config/import', { method: 'POST', body }));
    const replay = await api.handle(authorized('/api/config/import', { method: 'POST', body }));
    const changedAggregate = aggregate('debug');
    const { envelope_hash: _oldHash, ...envelopeBase } = envelope;
    const changedBase = { ...envelopeBase, content_hash: hashConfigurationContent(changedAggregate), aggregate: changedAggregate };
    const changedEnvelope = { ...changedBase, envelope_hash: hashConfigurationContent(changedBase) };
    const changed = await api.handle(authorized('/api/config/import', {
      method: 'POST', body: importBody(changedEnvelope, 1, 'replay-import'),
    }));

    expect(first?.status).toBe(202);
    expect(replay?.status).toBe(202);
    expect(await json(replay as Response)).toMatchObject({ operation_id: 'replay-import', revision: 2 });
    expect(changed?.status).toBe(409);
    expect(await json(changed as Response)).toEqual({ error: 'idempotency_key_reused', mutation_id: 'replay-import' });
    expect(repository.getSnapshot().revision).toBe(2);
    await publicationTasks.stop();
  });

  test('replays an import after administrator session revocation with the new credential without repeating side effects', async () => {
    const controlCalls: string[] = [];
    const { api, credential, repository, publicationTasks, publishCalls } = fixture(1, 'converged', undefined, undefined, {
      controlNames: new Set(['fake-control']), managementNames: new Set(['fake-control']),
      async activate(name) { controlCalls.push(`activate:${name}`); },
      async deactivate(name) { controlCalls.push(`deactivate:${name}`); },
    });
    const seed = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-bungee-next-authorization': `Bearer ${TOKEN}` },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregateWithToken(TOKEN), mutation_id: 'auth-rotation-seed' }),
    }));
    expect(seed?.status).toBe(202);
    await waitForNoActivePublication(repository);

    const imported = { ...aggregateWithToken(NEXT_TOKEN, 'debug'), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const envelopeBase = {
      format: 'bungee-config-snapshot' as const, format_version: 1 as const, schema_version: 1 as const,
      exported_at: 1, source_revision: 2, content_hash: hashConfigurationContent(imported), aggregate: imported,
    };
    const envelope = { ...envelopeBase, envelope_hash: hashConfigurationContent(envelopeBase) };
    const wrapper = importBody(envelope, 2, 'auth-rotation-import');
    const accepted = await api.handle(authorized('/api/config/import', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'x-bungee-next-authorization': `Bearer ${NEXT_TOKEN}` },
      body: wrapper,
    }));
    await waitForNoActivePublication(repository);

    credential.sessions.revoke(credential.current.id);
    const replay = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { authorization: `Bearer ${NEXT_TOKEN}` }, body: wrapper,
    }));
    const oldCredentialReplay = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: wrapper,
    }));
    const queried = await api.handle(authorized('/api/config/operations/auth-rotation-import', {
      headers: { authorization: `Bearer ${NEXT_TOKEN}` },
    }));

    const changed = { ...aggregateWithToken(NEXT_TOKEN, 'info'), plugin_activations: [{ plugin_name: 'fake-control' }] };
    const changedBase = { ...envelopeBase, content_hash: hashConfigurationContent(changed), aggregate: changed };
    const changedEnvelope = { ...changedBase, envelope_hash: hashConfigurationContent(changedBase) };
    const changedReplay = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { authorization: `Bearer ${NEXT_TOKEN}` },
      body: importBody(changedEnvelope, 2, 'auth-rotation-import'),
    }));

    const acceptedBody = await json(accepted as Response);
    expect(accepted?.status).toBe(202);
    expect(replay?.status).toBe(202);
    expect(await json(replay as Response)).toMatchObject({
      operation_id: acceptedBody.operation_id, revision: acceptedBody.revision,
    });
    expect(oldCredentialReplay?.status).toBe(401);
    expect(await json(oldCredentialReplay as Response)).toEqual({ error: 'unauthorized' });
    expect(queried?.status).toBe(200);
    expect(await json(queried as Response)).toMatchObject({ operation: { mutation_id: 'auth-rotation-import' } });
    expect(changedReplay?.status).toBe(409);
    expect(await json(changedReplay as Response)).toEqual({
      error: 'idempotency_key_reused', mutation_id: 'auth-rotation-import',
    });
    expect(repository.getSnapshot()).toMatchObject({ revision: 3, aggregate: imported });
    expect(controlCalls).toEqual(['activate:fake-control']);
    expect(publishCalls).toEqual(['auth-rotation-seed', 'auth-rotation-import']);
    await publicationTasks.stop();
  });

  test('maps stale, duplicate replay, changed replay, and concurrent CAS outcomes exactly', async () => {
    const { api } = fixture(1);
    const first = { expected_revision: 1, aggregate: aggregate(), mutation_id: 'replay-key' };
    const send = (body: object) => api.handle(authorized('/api/config', {
      method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}` }, body: JSON.stringify(body),
    }));
    const committed = await send(first);

    const duplicate = await send(first);
    const changed = await send({ ...first, aggregate: aggregate('debug') });
    const stale = await send({ ...first, mutation_id: 'stale-key' });
    const concurrent = await Promise.all([
      send({ expected_revision: 2, aggregate: aggregate('debug'), mutation_id: 'cas-a' }),
      send({ expected_revision: 2, aggregate: aggregate('debug'), mutation_id: 'cas-b' }),
    ]);

    expect(committed?.status).toBe(202);
    expect(duplicate?.status).toBe(202);
    expect(changed?.status).toBe(409);
    expect(await json(changed as Response)).toMatchObject({ error: 'idempotency_key_reused' });
    expect(stale?.status).toBe(409);
    expect(await json(stale as Response)).toMatchObject({ error: 'stale_revision', active: { revision: 2 } });
    expect(concurrent.map((item) => item?.status)).toEqual([202, 409]);
    expect(await json(concurrent[1] as Response)).toMatchObject({
      error: 'stale_revision', active: { revision: 3 },
    });
  });

  test('authenticates through independent administrator sessions and internal transport headers cannot bypass it', async () => {
    const { api } = fixture(1);
    await api.handle(authorized('/api/config', {
      method: 'PUT', headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'auth-enabled' }),
    }));

    const missing = await api.handle(request('/api/config'));
    const internal = await api.handle(request('/api/config', {
      headers: { [INTERNAL_TRANSPORT_TOKEN_HEADER]: TEST_WORKER_TRANSPORT_SECRET },
    }));
    const valid = await api.handle(authorized('/api/config/runtime'));

    expect(missing?.status).toBe(401);
    expect(internal?.status).toBe(401);
    expect(valid?.status).toBe(200);
    expect(await json(valid as Response)).toMatchObject({ revision: 2, workers: [] });
  });

  test('returns the complete runtime worker identity DTO', async () => {
    const { api, admission, repository } = fixture(1);
    const worker = servingWorker(0, 41_000);
    const bootNonce = '92000000-0000-4000-8000-000000000001';
    (worker.process as typeof worker.process & { bootNonce: string }).bootNonce = bootNonce;
    await (await admission.prepare([worker])).commit();

    const response = await api.handle(authorized('/api/config/runtime'));
    const snapshot = repository.getSnapshot();
    expect(await json(response as Response)).toEqual({
      revision: snapshot.revision,
      content_hash: snapshot.content_hash,
      config: snapshot.aggregate,
      health: null,
      workers: [{
        master_generation: worker.process.identity.master_generation,
        worker_instance_id: worker.process.identity.worker_instance_id,
        boot_nonce: bootNonce,
        slot: worker.process.identity.worker_slot,
        pid: worker.process.pid,
        private_port: worker.private_port,
        revision: worker.revision,
        content_hash: worker.content_hash,
        plugin_catalog_hash: worker.plugin_catalog_hash,
        publication: worker.publication,
      }],
      publication: {
        operation: null,
        owner: null,
        cleanup: null,
        recovery: null,
        retryable: false,
        serving_complete: false,
        serving_revision: null,
        target_revision: snapshot.revision,
        blocking_reason: null,
      },
    });
  });

  test('reports the current publication gate in runtime status', async () => {
    const { api } = fixture(1, 'deferred', undefined, undefined, undefined, true, {
      publicationBlockingReason: () => 'ingress_registry_stale',
    });
    const response = await api.handle(authorized('/api/config/runtime'));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ publication: { blocking_reason: 'ingress_registry_stale' } });
  });

  test('separates latest desired, publication owner, and serving evidence', async () => {
    const { api, repository, publicationTasks } = fixture(1, 'deferred');
    const save = (expectedRevision: number, mutationId: string) => api.handle(authorized('/api/config', {
      method: 'PUT', body: JSON.stringify({ expected_revision: expectedRevision,
        aggregate: aggregate(), mutation_id: mutationId }),
    }));
    expect((await save(1, 'owner-b'))?.status).toBe(202);
    for (let turn = 0; turn < 20 && repository.getActivePublication() === null; turn += 1) {
      await Promise.resolve();
    }
    expect(repository.getActivePublication()?.operation.mutation_id).toBe('owner-b');
    expect((await save(2, 'desired-d'))?.status).toBe(202);

    const response = await api.handle(authorized('/api/config/runtime'));
    const body = await json(response as Response);
    await publicationTasks.stop();

    expect(body).toMatchObject({
      revision: 3,
      publication: {
        operation: { operation_id: 'desired-d', committed_revision: 3, state: 'pending' },
        owner: { operation_id: 'owner-b', committed_revision: 2, state: 'committed' },
        serving_complete: false,
        serving_revision: null,
        target_revision: 3,
        blocking_reason: 'active_publication_in_progress',
      },
    });
  });

  test('returns a superseded operation as an honest 409 terminal record', async () => {
    const { api, repository, publicationTasks } = fixture(1, 'deferred');
    const saved = await api.handle(authorized('/api/config', {
      method: 'PUT', body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'superseded-get' }),
    }));
    expect(saved?.status).toBe(202);
    for (let turn = 0; turn < 20 && repository.getActivePublication() === null; turn += 1) {
      await Promise.resolve();
    }
    const owner = repository.getActivePublication();
    if (owner === null) throw new Error('owner missing');
    const now = owner.operation.updated_at + 1;
    repository.requestPublicationCancellation('superseded-get', 2, now);
    repository.confirmPublicationCandidateExited('superseded-get', 2, now + 1);

    const response = await api.handle(authorized('/api/config/operations/superseded-get'));
    const body = await json(response as Response);
    await publicationTasks.stop();

    expect(response?.status).toBe(409);
    expect(body).toMatchObject({ operation: {
      mutation_id: 'superseded-get', state: 'superseded',
      result_status: 409, error_code: 'revision_superseded',
    } });
  });

  test('requires a valid administrator session and exposes exact terminal publication states', async () => {
    const deniedFixture = fixture(1);
    const convergedFixture = fixture(1, 'converged');
    const degradedFixture = fixture(1, 'degraded');
    const commit = (api: ReturnType<typeof createConfigControlApi>, token: string, mutationId: string) => api.handle(authorized('/api/config', {
      method: 'PUT', headers: {
        authorization: `Bearer ${token}`,
        'x-bungee-next-authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: mutationId }),
    }));

    const denied = await commit(deniedFixture.api, 'wrong-token', 'denied-auth');
    const converged = await commit(convergedFixture.api, convergedFixture.credential.current.token, 'converged-operation');
    const degraded = await commit(degradedFixture.api, degradedFixture.credential.current.token, 'degraded-operation');
    await Promise.all([convergedFixture.publicationTasks.stop(), degradedFixture.publicationTasks.stop()]);
    const convergedPoll = await convergedFixture.api.handle(authorized('/api/config/operations/converged-operation', { headers: { authorization: `Bearer ${convergedFixture.credential.current.token}` } }));
    const degradedPoll = await degradedFixture.api.handle(authorized('/api/config/operations/degraded-operation'));

    expect(denied?.status).toBe(401);
    expect(await json(denied as Response)).toEqual({ error: 'unauthorized' });
    expect(converged?.status).toBe(202);
    expect(convergedPoll?.status).toBe(200);
    expect(await json(convergedPoll as Response)).toMatchObject({
      operation: { state: 'converged', result_status: 200 },
      workers: [{ state: 'converged', applied_revision: 2 }],
    });
    expect(degraded?.status).toBe(202);
    expect(await json(degradedPoll as Response)).toMatchObject({
      operation: { state: 'degraded', result_status: 202, error_code: 'replacement_convergence_failed' },
      workers: [{ state: 'failed', last_error: 'worker rejected configuration' }],
    });
  });

  test('exports and imports with administrator session while legacy authentication is disabled', async () => {
    const { api, repository, publicationTasks } = fixture(2, 'converged');

    const enabledResponse = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        expected_revision: 1, aggregate: aggregate(), mutation_id: 'anonymous-import-seed',
      }),
    }));
    expect(enabledResponse?.status).toBe(202);
    await waitForNoActivePublication(repository);
    const disabled = await api.handle(authorized('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ expected_revision: 2, aggregate: {
        logical_configuration: { auth: { enabled: false, tokens: [] }, services: [], routes: [], plugins: [] },
        plugin_activations: [],
      }, mutation_id: 'disable-before-export' }),
    }));
    expect(disabled?.status).toBe(202);
    await waitForNoActivePublication(repository);

    const exportResponse = await api.handle(authorized('/api/config/export', { method: 'GET' }));
    expect(exportResponse?.status).toBe(200);
    const contentDisposition = exportResponse?.headers.get('content-disposition');
    expect(contentDisposition).toContain('attachment');
    expect(contentDisposition).toContain('.json');

    const envelope = await exportResponse!.json() as Record<string, unknown>;
    expect(envelope).toMatchObject({
      format: 'bungee-config-snapshot',
      format_version: 1,
      schema_version: 1,
      source_revision: 3,
    });
    expect(typeof envelope.aggregate).toBe('object');
    expect(Object.keys(envelope).sort()).toEqual(
      ['aggregate', 'content_hash', 'envelope_hash', 'exported_at', 'format', 'format_version', 'schema_version', 'source_revision'],
    );
    const exportedEnvelopeHash = String(envelope.envelope_hash);
    expect(exportedEnvelopeHash).toBeString();
    const { envelope_hash: _sealed, ...envelopeBase } = envelope;
    expect(String(hashConfigurationContent(envelopeBase))).toBe(exportedEnvelopeHash);

    function sealedEnvelope(base: Record<string, unknown>): string {
      return JSON.stringify({ ...base, envelope_hash: hashConfigurationContent(base) });
    }

    const exportedAggregate = envelope.aggregate as ConfigurationAggregate;
    const modified: ConfigurationAggregate = {
      ...exportedAggregate,
      logical_configuration: { ...exportedAggregate.logical_configuration, log_level: 'debug' },
    };
    const modifiedBase = {
      format: 'bungee-config-snapshot',
      format_version: 1,
      schema_version: 1,
      exported_at: envelope.exported_at,
      source_revision: envelope.source_revision,
      content_hash: hashConfigurationContent(modified),
      aggregate: modified,
    };
    const importResponse = await api.handle(authorized('/api/config/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: importBody(JSON.parse(sealedEnvelope(modifiedBase)), 3, 'anonymous-import'),
    }));
    expect(importResponse?.status).toBe(202);
    const accepted = await importResponse!.json() as Record<string, unknown>;
    expect(accepted.operation_id).toBeString();

    await publicationTasks.stop();
    const after = repository.getSnapshot();
    expect(after.revision).toBe(4);
    expect(after.aggregate.logical_configuration.log_level).toBe('debug');

    const staleSeal = JSON.stringify({ ...modifiedBase });
    const staleResponse = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: importBody(JSON.parse(staleSeal), 4, 'stale-seal'),
    }));
    expect(staleResponse?.status).toBe(400);
    expect((await staleResponse!.json() as Record<string, unknown>).error).toBe('invalid_snapshot');

    const badAggregate = { logical_configuration: {} } as unknown as ConfigurationAggregate;
    const tamperedAggregateBase = {
      format: 'bungee-config-snapshot',
      format_version: 1,
      schema_version: 1,
      exported_at: 1,
      source_revision: 2,
      content_hash: envelope.content_hash,
      aggregate: modified,
    };
    const contentTamperedBody = JSON.stringify({
      ...tamperedAggregateBase,
      aggregate: badAggregate,
      envelope_hash: hashConfigurationContent(tamperedAggregateBase),
    });
    const contentTamperedResponse = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: importBody(JSON.parse(contentTamperedBody), 4, 'tampered-content'),
    }));
    expect(contentTamperedResponse?.status).toBe(400);

    const structurallyInvalidBase = {
      format: 'bungee-config-snapshot',
      format_version: 1,
      schema_version: 1,
      exported_at: 1,
      source_revision: 2,
      content_hash: hashConfigurationContent(badAggregate),
      aggregate: badAggregate,
    };
    const badResponse = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: importBody(JSON.parse(sealedEnvelope(structurallyInvalidBase)), 4, 'invalid-aggregate'),
    }));
    expect(badResponse?.status).toBe(422);

    const legacyShape = JSON.stringify({ config_version: 4, routes: [] });
    const legacyResponse = await api.handle(authorized('/api/config/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: importBody(JSON.parse(legacyShape), 4, 'legacy-shape'),
    }));
    expect(legacyResponse?.status).toBe(400);
    expect((await legacyResponse!.json() as Record<string, unknown>).error).toBe('invalid_snapshot');
  });

  test('sealed preview and import reject noncurrent modification fields without rewriting or committing', async () => {
    const { api, repository } = fixture(1, 'converged', value => value, () => true, undefined, false);
    const before = repository.getSnapshot();
    const unsupported = {
      ...before.aggregate,
      logical_configuration: { ...before.aggregate.logical_configuration, routes: [{
        id: '10000000-0000-4000-8000-000000000001', position: 0, path: '/api', plugins: [],
        headers: { add: { 'x-old': 'value' } },
        endpoints: [{ id: '20000000-0000-4000-8000-000000000001', position: 0,
          target: 'https://example.com', weight: 100, priority: 1, is_disabled: false, plugins: [] }],
      }] },
    };
    const base = { format: 'bungee-config-snapshot', format_version: 1, schema_version: 1,
      exported_at: 1, source_revision: before.revision,
      content_hash: hashConfigurationContent(unsupported), aggregate: unsupported };
    const envelope = { ...base, envelope_hash: hashConfigurationContent(base) };
    for (const path of ['validate', 'import']) {
      const body = path === 'validate' ? { envelope }
        : { expected_revision: before.revision, mutation_id: 'reject-old-modifications', envelope };
      const response = await api.handle(authorized(`/api/config/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }));
      expect(response?.status).toBe(422);
      const error = await response!.json();
      expect(error.error).toBe('invalid_configuration');
      expect(error.errors).toContainEqual(expect.objectContaining({
        code: 'unknown_field', path: 'logical_configuration.routes[0].headers',
      }));
      expect(error).not.toHaveProperty('warnings');
      expect(repository.getSnapshot()).toEqual(before);
    }
  });

  test('rejects missing, extra, wrong-type, and unsafe snapshot metadata before commit', async () => {
    const { api, repository, publicationTasks } = fixture(1, 'converged');
    const seed = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'metadata-validation-seed' }),
    }));
    expect(seed?.status).toBe(202);
    await waitForNoActivePublication(repository);

    const contentHash = hashConfigurationContent(repository.getSnapshot().aggregate);
    const base: Record<string, unknown> = {
      format: 'bungee-config-snapshot',
      format_version: 1,
      schema_version: 1,
      exported_at: 0,
      source_revision: 2,
      content_hash: contentHash,
      aggregate: repository.getSnapshot().aggregate,
    };
    const seal = (candidate: Record<string, unknown>): string => JSON.stringify({
      ...candidate,
      envelope_hash: hashConfigurationContent(candidate),
    });
    const requiredMetadata = [
      'format', 'format_version', 'schema_version', 'exported_at',
      'source_revision', 'content_hash', 'envelope_hash',
    ] as const;
    const invalidBodies: string[] = requiredMetadata.map((field) => {
      const candidate: Record<string, unknown> = { ...base, envelope_hash: hashConfigurationContent(base) };
      delete candidate[field];
      return JSON.stringify(candidate);
    });
    const legacyKind: Record<string, unknown> = { ...base, kind: 'bungee-config-snapshot' };
    delete legacyKind.format;
    invalidBodies.push(
      seal(legacyKind),
      seal({ ...base, unexpected: true }),
      seal({ ...base, format: 1 }),
      seal({ ...base, format: 'other-format' }),
      seal({ ...base, format_version: '1' }),
      seal({ ...base, format_version: 2 }),
      seal({ ...base, schema_version: '2' }),
      seal({ ...base, schema_version: 999 }),
      seal({ ...base, exported_at: 'invalid' }),
      seal({ ...base, exported_at: -1 }),
      seal({ ...base, exported_at: 1.5 }),
      seal({ ...base, exported_at: Number.MAX_SAFE_INTEGER + 1 }),
      seal({ ...base, source_revision: null }),
      seal({ ...base, source_revision: 0 }),
      seal({ ...base, source_revision: 1.5 }),
      seal({ ...base, source_revision: Number.MAX_SAFE_INTEGER + 1 }),
      seal({ ...base, content_hash: null }),
      seal({ ...base, content_hash: 'sha256:ABCDEF' }),
      JSON.stringify({ ...base, envelope_hash: null }),
      JSON.stringify({ ...base, envelope_hash: 'sha256:ABCDEF' }),
    );

    for (const [index, body] of invalidBodies.entries()) {
      const response = await api.handle(authorized('/api/config/import', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: importBody(JSON.parse(body), 2, `metadata-${index}`),
      }));
      expect(response?.status).toBe(400);
      expect(await json(response as Response)).toEqual({ error: 'invalid_snapshot' });
    }
    expect(repository.getSnapshot().revision).toBe(2);
    await publicationTasks.stop();
  });

  test('plugin activation toggles commit config revisions through the control plane', async () => {
    const { api, repository, publicationTasks, publishCalls } = fixture(2, 'converged');

    const setup = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'plugin-toggle-seed' }),
    }));
    expect(setup?.status).toBe(202);
    await waitForNoActivePublication(repository);

    const enable = await api.handle(authorized('/api/plugins/llm-protocol-adapter/enable', { method: 'POST' }));
    expect(enable?.status).toBe(202);
    const enabledOperation = await json(enable as Response);
    expect(enabledOperation).toMatchObject({ revision: 3 });
    expect(repository.getSnapshot().aggregate.plugin_activations).toEqual([{ plugin_name: 'llm-protocol-adapter' }]);

    await waitForNoActivePublication(repository);

    const reEnable = await api.handle(authorized('/api/plugins/llm-protocol-adapter/enable', { method: 'POST' }));
    expect(reEnable?.status).toBe(200);
    expect((await reEnable!.json() as Record<string, unknown>).unchanged).toBe(true);

    const disable = await api.handle(authorized('/api/plugins/llm-protocol-adapter/disable', { method: 'POST' }));
    expect(disable?.status).toBe(202);
    expect(await json(disable as Response)).toMatchObject({ revision: 4 });

    await publicationTasks.stop();
    const after = repository.getSnapshot();
    expect(after.aggregate.plugin_activations).toEqual([]);
    expect(after.revision).toBe(4);
    expect(publishCalls).toHaveLength(3);

    const invalidName = await api.handle(authorized('/api/plugins/bad%2Fname/enable', { method: 'POST' }));
    expect(invalidName?.status).toBe(400);
  });

  test('returns the active plugin operation for a repeated no-op toggle', async () => {
    const { api, repository, publicationTasks, setPublicationMode } = fixture(2, 'converged');
    const setup = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: aggregate(), mutation_id: 'plugin-repeat-seed' }),
    }));
    expect(setup?.status).toBe(202);
    await waitForNoActivePublication(repository);
    setPublicationMode('deferred');

    const enable = await api.handle(authorized('/api/plugins/llm-protocol-adapter/enable', { method: 'POST' }));
    expect(enable?.status).toBe(202);
    const enabledOperation = await json(enable as Response);
    const repeated = await api.handle(authorized('/api/plugins/llm-protocol-adapter/enable', { method: 'POST' }));
    expect(repeated?.status).toBe(202);
    expect(await json(repeated as Response)).toMatchObject({
      operation_id: enabledOperation.operation_id, revision: enabledOperation.revision,
    });
    await publicationTasks.stop();
  });

  test('rejects malformed encoded plugin and upstream path segments as JSON 400', async () => {
    const { api } = fixture();
    for (const path of ['/api/plugins/%E0%A4%A/enable', '/api/upstreams/%E0%A4%A/enabled']) {
      const response = await api.handle(authorized(path, {
        method: 'POST', body: JSON.stringify({ enabled: false }),
      }));
      expect(response?.status).toBe(400);
      expect(await json(response as Response)).toEqual({ error: 'invalid_request' });
    }
  });

  test('upstream enabled toggles commit admin_state revisions keyed by stable UUID', async () => {
    const { api, repository, publicationTasks, publishCalls } = fixture(2, 'converged');
    const serviceId = 'a0000000-0000-4000-8000-000000000001';
    const endpointId = 'b0000000-0000-4000-8000-000000000002';
    const upstreamAggregate: ConfigurationAggregate = {
      logical_configuration: {
        log_level: 'info',
        auth: { enabled: true, tokens: [TOKEN] },
        services: [{
          id: serviceId, position: 1, name: 'toggle-svc', plugins: [],
          endpoints: [{
            id: endpointId, position: 1, target: 'http://127.0.0.1:9',
            weight: 100, priority: 1, is_disabled: false, plugins: [],
          }],
        }],
        routes: [], plugins: [],
      },
      plugin_activations: [],
    };

    const setup = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: upstreamAggregate, mutation_id: 'upstream-toggle-seed' }),
    }));
    expect(setup?.status).toBe(202);
    await waitForNoActivePublication(repository);

    const disable = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(disable?.status).toBe(202);
    const disabledOperation = await json(disable as Response);
    expect(disabledOperation).toMatchObject({ revision: 3 });
    const disabledSnapshot = repository.getSnapshot();
    expect(disabledSnapshot.revision).toBe(3);
    expect(disabledSnapshot.aggregate.logical_configuration.services[0]?.endpoints[0]?.is_disabled).toBe(true);

    await waitForNoActivePublication(repository);

    const noOp = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(noOp?.status).toBe(200);
    expect((await noOp!.json() as Record<string, unknown>).unchanged).toBe(true);

    const reEnable = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }));
    expect(reEnable?.status).toBe(202);
    expect(await json(reEnable as Response)).toMatchObject({ revision: 4 });
    expect(repository.getSnapshot().aggregate.logical_configuration.services[0]?.endpoints[0]?.is_disabled).toBe(false);

    const unknown = await api.handle(authorized('/api/upstreams/c0000000-0000-4000-8000-000000000003/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(unknown?.status).toBe(404);
    expect((await unknown!.json() as Record<string, unknown>).error).toBe('upstream_not_found');

    const malformed = await api.handle(authorized('/api/upstreams/not-a-uuid/enabled', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(malformed?.status).toBe(400);

    await publicationTasks.stop();
    expect(publishCalls).toHaveLength(3);
  });

  test('returns the active upstream operation for a repeated no-op toggle', async () => {
    const { api, repository, publicationTasks, setPublicationMode } = fixture(2, 'converged');
    const endpointId = 'b0000000-0000-4000-8000-000000000002';
    const upstreamAggregate: ConfigurationAggregate = {
      logical_configuration: {
        log_level: 'info',
        auth: { enabled: true, tokens: [TOKEN] },
        services: [{
          id: 'a0000000-0000-4000-8000-000000000001', position: 1, name: 'toggle-svc', plugins: [],
          endpoints: [{
            id: endpointId, position: 1, target: 'http://127.0.0.1:9',
            weight: 100, priority: 1, is_disabled: false, plugins: [],
          }],
        }],
        routes: [], plugins: [],
      },
      plugin_activations: [],
    };
    const setup = await api.handle(authorized('/api/config', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${TOKEN}`,
        'x-bungee-next-authorization': `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ expected_revision: 1, aggregate: upstreamAggregate, mutation_id: 'upstream-repeat-seed' }),
    }));
    expect(setup?.status).toBe(202);
    await waitForNoActivePublication(repository);
    setPublicationMode('deferred');

    const disable = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    }));
    expect(disable?.status).toBe(202);
    const disabledOperation = await json(disable as Response);
    const repeated = await api.handle(authorized(`/api/upstreams/${endpointId}/enabled`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    }));
    expect(repeated?.status).toBe(202);
    expect(await json(repeated as Response)).toMatchObject({
      operation_id: disabledOperation.operation_id, revision: disabledOperation.revision,
    });
    await publicationTasks.stop();
  });

  test('serves provider-session protected auth-disabled commits and exports over the management listener while proxy traffic remains unavailable', async () => {
    const { api } = fixture();
    const listener = createManagementListener({ profile: 'management',
      hostname: '127.0.0.1',
      port: 0,
      controlApi: api,
      shutdownTimeoutMs: 100,
    });
    listener.start();
    listener.ready();
    if (listener.port === null) throw new Error('listener did not expose its port');

    try {
      const setup = await fetch(`http://127.0.0.1:${listener.port}/api/config`, {
        method: 'PUT', headers: { connection: 'close', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          expected_revision: 1,
          aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] },
          mutation_id: 'listener-anonymous-setup',
        }),
      });
      const config = await fetch(`http://127.0.0.1:${listener.port}/api/config`, { headers: { connection: 'close', authorization: `Bearer ${TOKEN}` } });
      const exported = await fetch(`http://127.0.0.1:${listener.port}/api/config/export`, { headers: { connection: 'close', authorization: `Bearer ${TOKEN}` } });
      const proxy = await fetch(`http://127.0.0.1:${listener.port}/proxy`, { headers: { connection: 'close' } });

      expect(setup.status).toBe(202);
      expect(config.status).toBe(200);
      const snapshot = await json(config);
      const aggregate = {
        logical_configuration: { services: [], routes: [], plugins: [] },
        plugin_activations: [],
      };
      expect(snapshot).toEqual({
        config: aggregate,
        revision: 2,
        content_hash: hashConfigurationContent(aggregate),
      });
      expect(exported.status).toBe(200);
      expect(proxy.status).toBe(404);
      await Promise.all([setup.arrayBuffer(), exported.arrayBuffer(), proxy.arrayBuffer()]);
    } finally {
      await listener.stop();
    }
  });

  test('fences revoked administrator session immediately and accepts the candidate for polling', async () => {
    // Given
    const { api, credential, admission, repository, publicationTasks } = fixture(1, 'converged');
    const listener = createManagementListener({ profile: 'management',
      hostname: '127.0.0.1',
      port: 0,
      controlApi: api,
      shutdownTimeoutMs: 100,
    });
    listener.start();
    listener.ready();
    if (listener.port === null) throw new Error('listener did not expose its port');
    const base = `http://127.0.0.1:${listener.port}`;

    try {
      const enabled = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers: {
          connection: 'close',
          authorization: `Bearer ${TOKEN}`,
          'x-bungee-next-authorization': `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({
          expected_revision: 1,
          aggregate: aggregate(),
          mutation_id: 'enable-auth-before-rotation',
        }),
      });
      await waitForNoActivePublication(repository);
      const committed = await fetch(`${base}/api/config`, {
        method: 'PUT',
        headers: {
          connection: 'close',
          authorization: `Bearer ${TOKEN}`,
          'x-bungee-next-authorization': `Bearer ${NEXT_TOKEN}`,
        },
        body: JSON.stringify({
          expected_revision: 2,
          aggregate: { ...aggregate(), logical_configuration: {
            ...aggregate().logical_configuration,
            auth: { enabled: true, tokens: [NEXT_TOKEN] },
          } },
          mutation_id: 'rotate-configured-auth',
        }),
      });

      credential.sessions.revoke(credential.current.id);
      // When
      const candidatePoll = await fetch(`${base}/api/config/operations/rotate-configured-auth`, {
        headers: { connection: 'close', authorization: `Bearer ${NEXT_TOKEN}` },
      });
      const anonymousVerify = await fetch(`${base}/api/auth/verify`, { headers: { connection: 'close' } });
      const staleLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST', headers: { connection: 'close' }, body: JSON.stringify({ token: TOKEN }),
      });
      const currentLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST', headers: { connection: 'close' }, body: JSON.stringify({ token: NEXT_TOKEN }),
      });
      const proxy = await fetch(`${base}/api/test`, {
        headers: { connection: 'close', 'x-bungee-internal-authenticated-management': 'spoofed' },
      });
      const namespacedAnonymous = await fetch(`${base}/api/stats/not-a-management-endpoint`, { headers: { connection: 'close' } });
      const namespacedUnknown = await fetch(`${base}/api/stats/not-a-management-endpoint`, {
        headers: { connection: 'close', authorization: `Bearer ${NEXT_TOKEN}` },
      });
      const legacyLastUsed = await fetch(`${base}/api/stats/upstreams/last-used`, {
        headers: { connection: 'close', authorization: `Bearer ${NEXT_TOKEN}` },
      });

      // Then
      expect(enabled.status).toBe(202);
      expect(committed.status).toBe(202);
      expect(candidatePoll.status).toBe(200);
      expect(await candidatePoll.json()).toMatchObject({ operation: { mutation_id: 'rotate-configured-auth' } });
      expect(anonymousVerify.status).toBe(200);
      expect(await anonymousVerify.json()).toEqual({ success: false, mode: 'plugin' });
      expect(staleLogin.status).toBe(401);
      expect(currentLogin.status).toBe(200);
      expect(await currentLogin.json()).toEqual({ success: true, mode: 'plugin' });
      expect(proxy.status).toBe(404);
      expect(await proxy.json()).toEqual({ error: 'not_found' });
      expect(namespacedAnonymous.status).toBe(404);
      expect(namespacedUnknown.status).toBe(404);
      expect(legacyLastUsed.status).toBe(404);
      await Promise.all([enabled, committed, staleLogin, namespacedAnonymous, namespacedUnknown, legacyLastUsed]
        .map(response => response.arrayBuffer()));
    } finally {
      await listener.stop();
      await publicationTasks.stop();
    }
  });
});
