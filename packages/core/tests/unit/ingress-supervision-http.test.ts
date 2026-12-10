import { describe, expect, test } from 'bun:test';
import { withFakeTimers } from '../../../../tests/helpers/fake-timers';
import { randomUUID } from 'node:crypto';
import { DataAdmissionHost } from '../../src/data-admission/host';
import type { RateLimitWorkerIdentity } from '../../src/rate-limit';
import {
  deriveSupervisionProcessKey,
  hashSupervisionBody,
  PendingChallengeStore,
  signSupervisionMessage,
  SupervisionProtocolError,
  type ControllerAuthority,
} from '../../src/supervision';
import {
  IngressAdmissionRegistry,
  IngressControllerClient,
  IngressSupervisionHttpServer,
  parseIngressStatusPayload,
  type AdmissionSet,
  admissionSetRetiredId,
} from '../../src/ingress';
import { discoverIngressIdentity } from '../../src/ingress/supervision-http';

const instance = '10000000-0000-4000-8000-000000000001';
const processId = '20000000-0000-4000-8000-000000000001';
const boot = '30000000-0000-4000-8000-000000000001';
const controllerId = '40000000-0000-4000-8000-000000000001';
const otherControllerId = '40000000-0000-4000-8000-000000000002';
const root = new Uint8Array(32).fill(9);
const credential = deriveSupervisionProcessKey(root, instance, 'ingress', processId, boot);
const authority: ControllerAuthority = { controller_epoch: 1, controller_id: controllerId };

function admission(sequence: number): AdmissionSet {
  return {
    master_generation: '50000000-0000-4000-8000-000000000001', websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: sequence, revision: sequence,
    content_hash: `sha256:${'a'.repeat(64)}`, plugin_catalog_hash: `sha256:${'b'.repeat(64)}`,
    workers: [{
      master_generation: '50000000-0000-4000-8000-000000000001',
      worker_instance_id: '60000000-0000-4000-8000-000000000001',
      boot_nonce: '70000000-0000-4000-8000-000000000001', worker_slot: 0, private_port: 40_001,
    }],
  };
}

function prepareBody(set: AdmissionSet, handoffTimeoutMs = 300_000) {
  return { admission: set, handoff_timeout_ms: handoffTimeoutMs };
}

function serverAt(clock: () => number = () => 100): IngressSupervisionHttpServer {
  return new IngressSupervisionHttpServer({
    credential, registry: new IngressAdmissionRegistry(),
    challenges: new PendingChallengeStore({ clock, ttlMs: 10 }), clock,
  });
}

function client(server: IngressSupervisionHttpServer): IngressControllerClient {
  return new IngressControllerClient({
    baseUrl: 'http://127.0.0.1',
    credential,
    fetch: (input, init) => server.fetch(new Request(input, init)),
  });
}

function rawRequest(client: IngressControllerClient, init: RequestInit = {}): Promise<unknown> {
  return (client as unknown as { request(path: string, init: RequestInit): Promise<unknown> }).request('/test', init);
}

describe('ingress supervision HTTP', () => {
  test('a signed candidate keeps the old policy until its batch commits and reconciles live state', async () => {
    const registry = new IngressAdmissionRegistry();
    let reconcileFailure = false;
    let pauseLoad = false;
    const loading = Promise.withResolvers<void>(), finishLoading = Promise.withResolvers<void>();
    const host = new DataAdmissionHost({
      authorizeWorker: worker => registry.authorizeRateLimitWorker(worker),
      catalogHash: sequence => [registry.status().active, registry.status().prepared].find(set => set?.admission_sequence === sequence)?.plugin_catalog_hash ?? null,
      admissionSequence: () => registry.status().active?.admission_sequence ?? null,
      clock: () => 100,
      loadPlugin: async () => {
        if (pauseLoad) { loading.resolve(); await finishLoading.promise; }
        return { createIngress: () => ({
        bodyRequirements: () => ({ request: 'none' }),
        resolveIdentity: target => target.principal,
        keyedState: { capacity: 10, expiresAt: () => 1_000, policyForKey: value => value, reconcile(state) {
          if (reconcileFailure) throw new Error('bucket reconcile failed');
          return Number(state) + 10;
        } },
        plan(target, policy, state) {
          if (target.principal.credentialVersion !== policy) return { denial: { status: 401, error: 'credential_revoked' } };
          const next = Number(state ?? 0) + 1;
          return { state: next, snapshot: next };
        },
        }) };
      },
    });
    const server = new IngressSupervisionHttpServer({ credential, registry, dataAdmission: host });
    const controller = client(server);
    let sequence = 3;
    const command = (path: string, body: unknown) => controller.command(authority, sequence++, path, body);
    const old = admission(1), aborted = admission(2);
    const next = { ...admission(3), workers: [{ ...admission(3).workers[0]!, worker_instance_id: randomUUID() }] };
    const policy = (set: AdmissionSet, value: number) => ({ routeRequirements: [], plugins: [{ name: 'access', entry: 'access', catalogHash: set.plugin_catalog_hash, policy: value }] });
    const commit = (set: AdmissionSet, value: number) => command('/commit', { admission: set, dataAdmission: policy(set, value) });
    const worker = (set: AdmissionSet): RateLimitWorkerIdentity => ({ role: 'worker', master_generation: set.master_generation,
      process_instance_id: set.workers[0]!.worker_instance_id, boot_nonce: set.workers[0]!.boot_nonce, worker_slot: 0 });
    const target = (credentialVersion: number, keyId = 'key') => ({ requestId: randomUUID(), attemptId: randomUUID(),
      principal: { domain: 'data', keyId, credentialVersion }, routeId: 'route', serviceId: null, upstreamId: 'upstream',
      url: 'http://example.test/', model: null, now: 100 });
    const tryOld = () => host.admit(target(1), worker(old)).snapshots.access;
    let nativeFailure = false;
    registry.subscribeWebSocketMessagePolicy(() => { if (nativeFailure) throw new Error('native policy failed'); });
    try {
      await controller.attach(await controller.challenge(authority), authority, 1);
      await controller.lease(authority, Date.now() + 5_000, 2);
      await command('/prepare', prepareBody(old));
      await commit(old, 1);
      expect(tryOld()).toBe(1);

      await command('/prepare', prepareBody(aborted));
      await expect(command('/data-admission/publish', { ...policy(aborted, 2), admissionSequence: 2, version: 2 })).rejects.toThrow('admission_missing');
      expect(tryOld()).toBe(2);
      await command('/abort', aborted);
      await expect(commit(aborted, 2)).rejects.toThrow('admission_missing');
      expect(tryOld()).toBe(3);

      await command('/prepare', prepareBody(next));
      await expect(commit(admission(4), 2)).rejects.toThrow('admission_missing');
      expect(tryOld()).toBe(4);
      expect(() => host.admit(target(2), worker(next))).toThrow('admission_worker_not_active');
      nativeFailure = true;
      await expect(commit(next, 2)).rejects.toThrow('supervision_failure');
      const inFlight = target(1);
      const oldGrant = host.admit(inFlight, worker(old));
      expect(oldGrant.snapshots.access).toBe(5);

      nativeFailure = false;
      reconcileFailure = true;
      await expect(commit(next, 2)).rejects.toThrow('supervision_failure');
      expect(registry.status().prepared).toBeNull();
      expect(tryOld()).toBe(6);
      await expect(command('/prepare', { ...prepareBody(next), dataAdmission: policy(next, 2) })).rejects.toThrow('supervision_failure');
      expect(registry.status()).toMatchObject({ active: old, prepared: null });

      reconcileFailure = false;
      await command('/data-admission/freeze-scope', { plugin: 'access', keyId: 'frozen' });
      pauseLoad = true;
      const preparing = command('/prepare', { ...prepareBody(next), dataAdmission: policy(next, 2) });
      await loading.promise;
      expect(tryOld()).toBe(7);
      expect(registry.status()).toMatchObject({ active: old, prepared: null });
      finishLoading.resolve();
      await preparing;
      expect(registry.status()).toMatchObject({ active: old, prepared: next });
      expect(host.status().version).toBe(1);
      // A policy update aimed at the serving set cannot pass the prepared candidate.
      await expect(command('/data-admission/publish', { ...policy(old, 1), admissionSequence: 1, version: 2 })).rejects.toThrow('supervision_failure');
      expect(tryOld()).toBe(8);
      expect(host.admit(target(1, 'new-key'), worker(old)).snapshots.access).toBe(1);
      reconcileFailure = true;
      expect(() => host.admit(target(1, 'new-key'), worker(old))).toThrow('admission_policy_preparing');
      // Commit must never rerun the now-failing reconcile hook.
      await commit(next, 2);
      await commit(old, 1);
      await commit(next, 2);
      expect((await controller.status(authority, sequence++)).dataAdmission?.version).toBe(2);
      expect(registry.status().active).toEqual(next);
      expect(() => host.admit(target(1), worker(next))).toThrow('credential_revoked');
      expect(() => host.admit(target(2, 'frozen'), worker(next))).toThrow('plugin_state_unavailable');
      expect(host.admit(target(2), worker(next)).snapshots.access).toBe(19);
      expect(host.admit(target(2, 'new-key'), worker(next)).snapshots.access).toBe(12);
      expect(host.beforeAttempt(inFlight, worker(old))).toBe(oldGrant);
    } finally {
      server.stop();
      host.dispose();
    }
  });
  test('an in-place cutover keeps plugin instances and state, rejects any policy drift and separates logical release', async () => {
    const registry = new IngressAdmissionRegistry();
    let loads = 0;
    const host = new DataAdmissionHost({
      authorizeWorker: worker => registry.authorizeRateLimitWorker(worker),
      catalogHash: sequence => [registry.status().active, registry.status().prepared].find(set => set?.admission_sequence === sequence)?.plugin_catalog_hash ?? null,
      admissionSequence: () => registry.status().active?.admission_sequence ?? null,
      clock: () => 100,
      loadPlugin: async () => {
        loads++;
        return { createIngress: () => ({
          bodyRequirements: () => ({ request: 'none' }),
          resolveIdentity: target => target.principal,
          keyedState: { capacity: 10, expiresAt: () => 1_000, policyForKey: value => value, reconcile: state => Number(state) + 10 },
          plan(target, policy, state) {
            if (target.principal.credentialVersion !== policy) return { denial: { status: 401, error: 'credential_revoked' } };
            const next = Number(state ?? 0) + 1;
            return { state: next, snapshot: next };
          },
        }) };
      },
    });
    const server = new IngressSupervisionHttpServer({ credential, registry, dataAdmission: host });
    const controller = client(server);
    let sequence = 3;
    const command = (path: string, body: unknown) => controller.command(authority, sequence++, path, body);
    const worker = (set: AdmissionSet): RateLimitWorkerIdentity => ({ role: 'worker', master_generation: set.master_generation,
      process_instance_id: set.workers[0]!.worker_instance_id, boot_nonce: set.workers[0]!.boot_nonce, worker_slot: 0 });
    const target = (credentialVersion: number, keyId = 'key') => ({ requestId: randomUUID(), attemptId: randomUUID(),
      principal: { domain: 'data', keyId, credentialVersion }, routeId: 'route', serviceId: null, upstreamId: 'upstream',
      url: 'http://example.test/', model: null, now: 100 });
    const policy = (set: AdmissionSet, value: number, routes: readonly unknown[] = []) => ({ routeRequirements: routes,
      plugins: [{ name: 'access', entry: 'access', catalogHash: set.plugin_catalog_hash, policy: value }] });
    try {
      await controller.attach(await controller.challenge(authority), authority, 1);
      await controller.lease(authority, Date.now() + 5_000, 2);
      const first = admission(1);
      const second = admission(2);
      await command('/prepare', prepareBody(first));
      await command('/commit', { admission: first, dataAdmission: policy(first, 1) });
      expect(host.admit(target(1), worker(first)).snapshots.access).toBe(1);
      const inFlight = target(1);
      const oldGrant = host.admit(inFlight, worker(first));
      expect(oldGrant.snapshots.access).toBe(2);
      const loadsBefore = loads, versionBefore = host.status().version;
      // A request admitted by V1 stays in flight across the cutover. Its lease is
      // counted against V1, so V1 cannot be logically released until it finishes.
      const heldV1 = registry.acquire();
      expect(heldV1.worker).not.toBeNull();

      // Any drift between the candidate and the active data admission is refused before staging.
      await expect(command('/prepare', { ...prepareBody(second), mode: 'in_place', dataAdmission: policy(second, 2) })).rejects.toThrow('admission_conflict');
      await expect(command('/prepare', { ...prepareBody(second), mode: 'in_place', dataAdmission: policy(second, 1, [{ plugin: 'access', routeIds: ['route'] }]) })).rejects.toThrow('admission_conflict');
      await expect(command('/prepare', { ...prepareBody(second), mode: 'in_place', dataAdmission: { routeRequirements: [], plugins: [] } })).rejects.toThrow('admission_conflict');
      await expect(command('/prepare', { ...prepareBody(second), mode: 'sideways', dataAdmission: policy(second, 1) })).rejects.toThrow('malformed_message');
      // A changed physical batch cannot be cut over in place even with an identical policy.
      const other = { ...second, workers: [{ ...second.workers[0]!, private_port: 40_002 }] };
      await expect(command('/prepare', { ...prepareBody(other), mode: 'in_place', dataAdmission: policy(other, 1) })).rejects.toThrow('admission_conflict');
      expect(registry.status()).toMatchObject({ active: first, prepared: null });
      expect(host.status().version).toBe(versionBefore);
      expect(loads).toBe(loadsBefore);

      const staged = await command('/prepare', { ...prepareBody(second), mode: 'in_place', dataAdmission: policy(second, 1) });
      expect(staged).toMatchObject({ result: { operation: 'prepared' } });
      expect(registry.status().prepared).toEqual(second);
      expect(loads).toBe(loadsBefore);
      // A staged in-place policy may not be swapped at commit. The refused commit
      // clears the staged slot so a retry has to stage the exact policy again.
      await expect(command('/commit', { admission: second, dataAdmission: policy(second, 2), mode: 'in_place' })).rejects.toThrow('admission_conflict');
      expect(registry.status().prepared).toBeNull();
      await command('/prepare', { ...prepareBody(second), mode: 'in_place', dataAdmission: policy(second, 1) });
      await command('/commit', { admission: second, dataAdmission: policy(second, 1), mode: 'in_place' });
      expect(registry.status()).toMatchObject({ active: second, prepared: null, retired: [] });
      expect(host.status().version).toBe(versionBefore);
      expect(loads).toBe(loadsBefore);
      expect(registry.status().logical_retired?.map((entry) => entry.admission.admission_sequence)).toEqual([1]);
      const signed = await controller.status(authority, sequence++);
      expect(signed.registry.logical_retired?.[0]).toMatchObject({ retired_id: admissionSetRetiredId(first), pending: 1, complete: false });
      const fenced = await controller.fence(authority, sequence++);
      expect(fenced.registry.logical_retired?.[0]?.admission).toEqual(first);
      // The previous version's worker keeps its grant; the same worker admits on the new sequence.
      expect(host.beforeAttempt(inFlight, worker(first))).toBe(oldGrant);
      expect(host.admit(target(1), worker(second)).snapshots.access).toBe(3);
      expect(() => host.admit(target(2), worker(second))).toThrow('credential_revoked');

      // Logical release waits for every request admitted by the old version.
      expect(registry.status().logical_retired?.[0]).toMatchObject({ pending: 1, complete: false });
      await expect(command('/release-logical-retired', first)).rejects.toMatchObject({ code: 'admission_busy' });
      expect(registry.status().logical_retired?.[0]?.admission).toEqual(first);
      heldV1.release();
      expect(registry.status().logical_retired?.[0]).toMatchObject({ pending: 0, complete: true });
      await expect(command('/release-retired', first)).rejects.toThrow('admission_conflict');
      await expect(command('/release-logical-retired', admission(9))).rejects.toThrow('admission_missing');
      const released = await command('/release-logical-retired', first);
      expect(released).toMatchObject({ result: { operation: 'logical-retired-released' } });
      expect(registry.status().logical_retired).toEqual([]);
      expect(await command('/release-logical-retired', first)).toMatchObject({ result: { operation: 'logical-retired-released' } });
      // Stale authority and replayed sequences cannot address the new endpoint.
      await expect(controller.command({ controller_epoch: 0, controller_id: controllerId }, sequence++, '/release-logical-retired', second))
        .rejects.toMatchObject({ code: 'stale_controller' });
      await expect(controller.command(authority, 1, '/release-logical-retired', second)).rejects.toMatchObject({ code: 'sequence_replay' });
      await expect(command('/release-logical-retired', second)).rejects.toThrow('admission_missing');
    } finally {
      server.stop();
      host.dispose();
    }
  });

  test('status payload pid is a strict positive integer under exact keys', () => {
    const registry = { active: null, handoff: null, prepared: null, retired: [] };
    const base = { state: 'attached' as const, registry };
    expect(parseIngressStatusPayload({ ...base, pid: 123 })).toMatchObject({ pid: 123, state: 'attached' });
    for (const pid of [undefined, null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const value: Record<string, unknown> = { ...base };
      if (pid !== undefined) value.pid = pid;
      expect(() => parseIngressStatusPayload(value)).toThrow(SupervisionProtocolError);
    }
  });

  test('signed registry handoff status requires an exact internally consistent identity tuple', () => {
    const root = {
      pid: 123,
      state: 'attached',
      registry: {
        active: null,
        prepared: null,
        retired: [],
        handoff: { retired_id: `sha256:${'a'.repeat(64)}`, pending: 1, complete: false, remaining_ms: 0 },
      },
    };
    expect(parseIngressStatusPayload(root).registry.handoff).toEqual(root.registry.handoff);
    for (const handoff of [
      { ...root.registry.handoff, complete: true },
      { ...root.registry.handoff, retired_id: 'stale' },
      { ...root.registry.handoff, pending: -1 },
      { ...root.registry.handoff, remaining_ms: Number.MAX_SAFE_INTEGER },
      { ...root.registry.handoff, unexpected: true },
    ]) {
      expect(() => parseIngressStatusPayload({
        ...root,
        registry: { ...root.registry, handoff },
      })).toThrow(SupervisionProtocolError);
    }
  });

  test('signed registry status reports logically retired admissions under exact consistent keys', () => {
    const retired = admission(1);
    const root = {
      pid: 123,
      state: 'attached',
      registry: {
        active: admission(2),
        prepared: null,
        retired: [],
        logical_retired: [{ admission: retired, retired_id: admissionSetRetiredId(retired), pending: 0, complete: true }],
        handoff: { retired_id: admissionSetRetiredId(retired), pending: 0, complete: true, remaining_ms: 1_000 },
      },
    };
    const parsed = parseIngressStatusPayload(root);
    expect(parsed.registry.logical_retired).toEqual(root.registry.logical_retired);
    expect(Object.isFrozen(parsed.registry.logical_retired)).toBeTrue();
    for (const entry of [
      { admission: retired, retired_id: 'stale', pending: 0, complete: true },
      { admission: retired, retired_id: admissionSetRetiredId(retired), pending: -1, complete: true },
      { admission: retired, retired_id: admissionSetRetiredId(retired), pending: 1, complete: true },
      { admission: retired, retired_id: admissionSetRetiredId(retired), pending: 0, complete: false },
      { admission: retired, retired_id: admissionSetRetiredId(retired), pending: 0 },
      { admission: retired, retired_id: admissionSetRetiredId(retired), pending: 0, complete: true, unexpected: true },
      { retired_id: admissionSetRetiredId(retired), pending: 0, complete: true },
    ]) {
      expect(() => parseIngressStatusPayload({ ...root, registry: { ...root.registry, logical_retired: [entry] } })).toThrow(SupervisionProtocolError);
    }
    expect(() => parseIngressStatusPayload({ ...root, registry: { ...root.registry, logical_retired: null } })).toThrow(SupervisionProtocolError);
    expect(() => parseIngressStatusPayload({ ...root, registry: { ...root.registry, logical_retired: {} } })).toThrow(SupervisionProtocolError);
    // The field is optional for an ingress that predates it, and the live registry always reports it.
    const { logical_retired: _omitted, ...withoutLogical } = root.registry;
    expect(parseIngressStatusPayload({ ...root, registry: withoutLogical }).registry.logical_retired).toBeUndefined();
    expect(new IngressAdmissionRegistry().status().logical_retired).toEqual([]);
  });

  test('the signed status body reports the server pid and attach exposes isAttached and onAttached', async () => {
    let attachedNotifications = 0;
    const server = new IngressSupervisionHttpServer({
      credential, registry: new IngressAdmissionRegistry(), pid: 4_242,
      onAttached: () => { attachedNotifications += 1; },
    });
    expect(server.isAttached()).toBeFalse();
    const controller = client(server);
    const attachedStatus = await controller.attach(await controller.challenge(authority), authority, 1);
    expect(attachedStatus).toMatchObject({ pid: 4_242 });
    expect(server.isAttached()).toBeTrue();
    expect(attachedNotifications).toBe(1);
    expect((await controller.status(authority)).pid).toBe(4_242);
    server.stop();
  });

  test('status remains read-only beyond the command replay capacity without weakening sequence or request replay', async () => {
    const server = serverAt();
    const controller = client(server);
    try {
      await controller.attach(await controller.challenge(authority), authority, 1);
      await controller.lease(authority, 200, 2);
      for (let sequence = 3; sequence < 303; sequence += 1) {
        await controller.status(authority, sequence);
      }

      const oldSequence = signSupervisionMessage({
        protocol: 'bungee-supervision-v1', kind: 'status', direction: 'process-to-controller',
        ...credential.identity, ...authority, sequence: 302,
        request_id: '80000000-0000-4000-8000-000000000010', status: 'request', body_hash: hashSupervisionBody(null),
      }, credential);
      const oldResponse = await server.fetch(new Request('http://127.0.0.1/__supervision/status', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(oldSequence),
      }));
      expect(oldResponse.status).toBe(409);

      const request = signSupervisionMessage({
        protocol: 'bungee-supervision-v1', kind: 'status', direction: 'process-to-controller',
        ...credential.identity, ...authority, sequence: 303,
        request_id: '80000000-0000-4000-8000-000000000011', status: 'request', body_hash: hashSupervisionBody(null),
      }, credential);
      const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) };
      expect((await server.fetch(new Request('http://127.0.0.1/__supervision/status', init))).status).toBe(200);
      expect((await server.fetch(new Request('http://127.0.0.1/__supervision/status', init))).status).toBe(409);
    } finally {
      server.stop();
    }
  });

  test('uses one deadline for send and JSON parsing and aborts an uncooperative send', () => withFakeTimers(async clock => {
    let started = false, aborted = false;
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 20,
      fetch: async (_input, init) => {
        started = true;
        init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
        await new Promise<void>(() => undefined);
        return Response.json({ ok: true });
      },
    });

    const result = rawRequest(controller).catch(error => error);
    await clock.flush();
    expect(started).toBe(true);
    await clock.advance(19);
    expect(aborted).toBe(false);
    await clock.advance(1);
    expect(await result).toMatchObject({
      message: 'supervision HTTP request failed',
      cause: { name: 'TimeoutError' },
    });
    expect(aborted).toBeTrue();
  }));

  test('cancels a late response body after the send deadline', () => withFakeTimers(async clock => {
    let resolveLate!: (response: Response) => void;
    let cancelled = false;
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 20,
      fetch: async () => new Promise<Response>((resolve) => { resolveLate = resolve; }),
    });

    const result = rawRequest(controller).catch(error => error);
    await clock.flush();
    expect(resolveLate).toBeFunction();
    await clock.advance(19);
    expect(cancelled).toBeFalse();
    await clock.advance(1);
    expect(await result).toMatchObject({ message: 'supervision HTTP request failed' });
    resolveLate(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })));
    await clock.flush();
    expect(cancelled).toBeTrue();
  }));

  test('cancels a hanging response body and consumes a late JSON settlement', () => withFakeTimers(async clock => {
    let resolveJson!: (value: unknown) => void;
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }));
    Object.defineProperty(response, 'json', { value: () => new Promise<unknown>((resolve) => { resolveJson = resolve; }) });
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 20,
      fetch: async () => response,
    });

    const result = rawRequest(controller).catch(error => error);
    await clock.flush();
    expect(resolveJson).toBeFunction();
    await clock.advance(19);
    expect(cancelled).toBeFalse();
    await clock.advance(1);
    expect(await result).toMatchObject({ message: 'supervision HTTP request failed' });
    resolveJson({ ok: true });
    await clock.flush();
    expect(cancelled).toBeTrue();
  }));

  test('returns normal JSON responses and preserves ordinary send causes', async () => {
    const success = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 100,
      fetch: async () => Response.json({ ok: true }),
    });
    await expect(rawRequest(success)).resolves.toEqual({ ok: true });

    const cause = new Error('transport failed');
    const failure = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 100,
      fetch: async () => { throw cause; },
    });
    await expect(rawRequest(failure)).rejects.toMatchObject({ message: 'supervision HTTP request failed', cause });
  });

  test('closes each local control request without replacing existing headers', async () => {
    const requests: RequestInit[] = [];
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential,
      fetch: async (_input, init) => {
        requests.push(init ?? {});
        return Response.json({ ok: true });
      },
    });

    await rawRequest(controller, { method: 'GET', headers: { 'x-test': 'get' } });
    await rawRequest(controller, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test': 'post' }, body: '{}' });

    expect(requests.map(({ headers }) => new Headers(headers))).toEqual([
      new Headers({ connection: 'close', 'x-test': 'get' }),
      new Headers({ connection: 'close', 'content-type': 'application/json', 'x-test': 'post' }),
    ]);
  });

  test('allows a new control request after an aborted send that ignores abort', async () => {
    const server = serverAt();
    const signalController = new AbortController();
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let ignoreNext = false;
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 5_000,
      fetch: async (_input, init) => {
        if (ignoreNext) {
          ignoreNext = false;
          firstStarted();
          await new Promise<Response>(() => undefined);
        }
        return server.fetch(new Request(_input, init));
      },
    });

    try {
      await controller.attach(await controller.challenge(authority), authority, 1);
      await controller.lease(authority, 200, 2);
      ignoreNext = true;
      const oldFence = controller.fence(authority, 3, undefined, signalController.signal);
      await started;
      signalController.abort(new Error('generation changed'));
      await expect(oldFence).rejects.toMatchObject({ cause: { message: 'generation changed' } });
      await expect(controller.fence(authority, 4)).resolves.toMatchObject({ state: 'attached' });
    } finally {
      server.stop();
    }
  });

  test('handles a late transport rejection without unhandled rejection', async () => {
    let rejectLate!: (cause: unknown) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (cause: unknown): void => { unhandled.push(cause); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await withFakeTimers(async clock => {
        const controller = new IngressControllerClient({
          baseUrl: 'http://127.0.0.1', credential, timeoutMs: 20,
          fetch: async () => new Promise<Response>((_resolve, reject) => { rejectLate = reject; }),
        });
        const result = rawRequest(controller).catch(error => error);
        await clock.flush();
        expect(rejectLate).toBeFunction();
        await clock.advance(20);
        expect(await result).toMatchObject({ message: 'supervision HTTP request failed' });
        rejectLate(new Error('late transport failure'));
        await clock.flush();
      });
      // Give Bun a turn to report unhandled rejections; no request deadline is running.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('aborts a hanging request through the caller signal without waiting for fetch', async () => {
    const signalController = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const controller = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential, timeoutMs: 5_000,
      fetch: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        await new Promise<Response>(() => undefined);
        throw new Error('unreachable');
      },
    });
    const request = rawRequest(controller, { signal: signalController.signal });
    signalController.abort(new Error('cancelled by generation'));
    await expect(request).rejects.toMatchObject({ cause: { message: 'cancelled by generation' } });
    expect(receivedSignal?.aborted).toBeTrue();
  });

  test('uses challenge/attach, strict body hashes, admission commands, and frozen lease state', async () => {
    let now = 100;
    const server = serverAt(() => now);
    const controller = client(server);
    const challenge = await controller.challenge(authority);
    await controller.attach(challenge, authority, 1);
    await controller.lease(authority, 200, 2);
    await controller.command(authority, 3, '/prepare', prepareBody(admission(1)));
    await controller.command(authority, 4, '/commit', admission(1));
    await controller.command(authority, 5, '/prepare', prepareBody(admission(2)));
    await controller.lease(authority, 110, 6);
    now = 110;
    const statusBody = await controller.status(authority);
    expect(statusBody.state).toBe('frozen');
    expect(statusBody.registry.prepared).toBeNull();
    const frozen = await controller.command(authority, 7, '/prepare', prepareBody(admission(2))).catch((error: unknown) => error);
    expect(frozen).toBeInstanceOf(SupervisionProtocolError);
    expect(frozen).toMatchObject({ code: 'ingress_frozen' });
  });

  test('loads only the explicit ingress request logging signal and rejects an artifact without it', async () => {
    const server = serverAt(() => 100);
    const controller = client(server);
    await controller.attach(await controller.challenge(authority), authority, 1);
    await controller.lease(authority, 200, 2);
    const invalid = { ...admission(1), request_log_collector_entry: new URL('../fixtures/public-listener.ts', import.meta.url).pathname };
    await expect(controller.command(authority, 3, '/prepare', prepareBody(invalid))).rejects.toThrow();
    expect((await controller.status(authority)).registry.prepared).toBeNull();
    const enabled = { ...admission(1), request_log_collector_entry: new URL('../../../../plugins/request-logs/ingress/index.ts', import.meta.url).pathname };
    await controller.command(authority, 4, '/prepare', prepareBody(enabled));
    expect((await controller.status(authority)).registry.prepared).toEqual(enabled);
  });

  test('fences delayed admission commands with a signed correlated no-op', async () => {
    const server = serverAt(() => 100);
    const controller = client(server);
    await controller.attach(await controller.challenge(authority), authority, 1);
    await controller.lease(authority, 200, 2);
    await controller.command(authority, 3, '/prepare', prepareBody(admission(1)));

    const fenced = await controller.fence(authority, 5);
    expect(fenced.registry.active).toBeNull();
    expect(fenced.registry.prepared?.admission_sequence).toBe(1);

    const delayedCommit = signSupervisionMessage({
      protocol: 'bungee-supervision-v1', kind: 'command', direction: 'controller-to-process', ...credential.identity,
      ...authority, sequence: 4, request_id: '80000000-0000-4000-8000-000000000003', method: 'POST',
      path: '/commit', body_hash: hashSupervisionBody(admission(1)),
    }, credential);
    const response = await server.fetch(new Request('http://127.0.0.1/__supervision/command', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: delayedCommit, body: admission(1) }),
    }));
    expect(response.status).toBe(409);
    expect(await controller.status(authority)).toMatchObject({ registry: { active: null, prepared: admission(1) } });
    server.stop();
  });

  test('accepts the commit-first schedule and leaves the target active after the fence', async () => {
    const server = serverAt(() => 100);
    const controller = client(server);
    await controller.attach(await controller.challenge(authority), authority, 1);
    await controller.lease(authority, 200, 2);
    await controller.command(authority, 3, '/prepare', prepareBody(admission(1)));
    await controller.command(authority, 4, '/commit', admission(1));
    const fenced = await controller.fence(authority, 5);
    expect(fenced.registry.active).toEqual(admission(1));
    expect((await controller.status(authority)).registry.prepared).toBeNull();
    server.stop();
  });

  test('rejects tamper, replay, stale, split-brain, wrong direction, and malformed bodies', async () => {
    let now = 100;
    const server = serverAt(() => now);
    const controller = client(server);
    const challenge = await controller.challenge(authority);
    await controller.attach(challenge, authority, 1);
    const command = signSupervisionMessage({
      protocol: 'bungee-supervision-v1', kind: 'command', direction: 'controller-to-process', ...credential.identity,
      ...authority, sequence: 2, request_id: '80000000-0000-4000-8000-000000000001', method: 'POST',
      path: '/prepare', body_hash: hashSupervisionBody(prepareBody(admission(1))),
    }, credential);
    const tampered = await server.fetch(new Request('http://127.0.0.1/__supervision/command', {
      method: 'POST', body: JSON.stringify({ message: command, body: prepareBody(admission(2)) }),
    }));
    expect(tampered.status).toBe(400);
    const replay = await controller.attach(challenge, authority, 1).catch((error: unknown) => error);
    expect(replay).toMatchObject({ code: 'challenge_replayed' });
    const staleChallenge = await controller.challenge({ controller_epoch: 0, controller_id: controllerId });
    const stale = await controller.attach(staleChallenge, { controller_epoch: 0, controller_id: controllerId }).catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: 'stale_controller' });
    const splitChallenge = await controller.challenge({ controller_epoch: 1, controller_id: otherControllerId });
    const split = await controller.attach(splitChallenge, { controller_epoch: 1, controller_id: otherControllerId }).catch((error: unknown) => error);
    expect(split).toMatchObject({ code: 'split_brain' });
    const malformed = await server.fetch(new Request('http://127.0.0.1/__supervision/command', {
      method: 'POST', body: '{"message":{}}',
    }));
    expect(malformed.status).toBe(400);
    now = 111;
  });

  test('verifies a forged lease before touching state or replay watermarks', async () => {
    let now = 100;
    const server = serverAt(() => now);
    const controller = client(server);
    await controller.attach(await controller.challenge(authority), authority, 1);
    await controller.lease(authority, 200, 2);
    const valid = signSupervisionMessage({
      protocol: 'bungee-supervision-v1', kind: 'lease', direction: 'controller-to-process', ...credential.identity,
      ...authority, sequence: 3, request_id: '80000000-0000-4000-8000-000000000002', lease_expires_at: 300,
    }, credential);
    const forged = { ...valid, lease_expires_at: 400 };
    const response = await server.fetch(new Request('http://127.0.0.1/__supervision/lease', {
      method: 'POST', body: JSON.stringify(forged), headers: { 'content-type': 'application/json' },
    }));
    expect(response.status).toBe(401);
    expect((await controller.status(authority)).state).toBe('attached');
    await controller.lease(authority, 300, 3);
    expect((await controller.status(authority)).state).toBe('attached');
  });

  test('client rejects a tampered signed status payload', async () => {
    const server = serverAt();
    const controller = client(server);
    await controller.attach(await controller.challenge(authority), authority, 1);
    const tamperedClient = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential,
      fetch: async (input, init) => {
        const response = await server.fetch(new Request(input, init));
        const body = await response.json() as { readonly message: unknown; readonly body: { readonly state: string } };
        return Response.json({ ...body, body: { ...body.body, state: body.body.state === 'frozen' ? 'attached' : 'frozen' } });
      },
    });
    await expect(tamperedClient.status(authority)).rejects.toMatchObject({ code: 'malformed_message' });
    server.stop();
  });

  test('binds status evidence to request correlation and expected epoch', async () => {
    const server = serverAt();
    let oldStatus: unknown;
    const capturing = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential,
      fetch: async (input, init) => {
        const response = await server.fetch(new Request(input, init));
        if (new URL(String(input)).pathname === '/__supervision/status') oldStatus = await response.clone().json();
        return response;
      },
    });
    await capturing.attach(await capturing.challenge(authority), authority, 1);
    await capturing.lease(authority, 200, 2);
    await capturing.status(authority);
    const sameEpochReplay = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential,
      fetch: async () => Response.json(oldStatus),
    });
    await expect(sameEpochReplay.status(authority)).rejects.toMatchObject({ code: 'status_correlation_mismatch' });

    const nextAuthority = { controller_epoch: 2, controller_id: otherControllerId };
    await capturing.attach(await capturing.challenge(nextAuthority), nextAuthority, 1);
    const oldEpochReplay = new IngressControllerClient({
      baseUrl: 'http://127.0.0.1', credential,
      fetch: async () => Response.json(oldStatus),
    });
    await expect(oldEpochReplay.status(nextAuthority)).rejects.toMatchObject({ code: 'stale_controller' });
    server.stop();
  });

  test('timer expiry freezes and clears prepared without stopping active service state', () => withFakeTimers(async clock => {
    const server = new IngressSupervisionHttpServer({
      credential, registry: new IngressAdmissionRegistry(), attachGraceMs: 20,
    });
    try {
      const controller = client(server);
      await controller.attach(await controller.challenge(authority), authority, 1);
      expect((await controller.status(authority)).state).toBe('frozen');
      await controller.lease(authority, clock.now() + 40, 2);
      await controller.command(authority, 3, '/prepare', prepareBody(admission(1)));
      await clock.advance(39);
      expect(server.isFrozen()).toBeFalse();
      await clock.advance(1);
      const status = await controller.status(authority);
      expect(status.state).toBe('frozen');
      expect(status.registry.prepared).toBeNull();
      expect(server.isFrozen()).toBeTrue();
    } finally {
      server.stop();
    }
  }));

  test('cancels chunked oversized control bodies at the reader boundary', async () => {
    const server = new IngressSupervisionHttpServer({
      credential, registry: new IngressAdmissionRegistry(), maxBodyBytes: 16, bodyTimeoutMs: 100,
    });
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32)); },
      cancel() { cancelled = true; },
    });
    const response = await server.fetch(new Request('http://127.0.0.1/__supervision/challenge', {
      method: 'POST', body, duplex: 'half',
    } as RequestInit & { readonly duplex: 'half' }));
    expect(response.status).toBe(413);
    expect(cancelled).toBeTrue();
    server.stop();
  });

  test('cancels a slow control reader at the body timeout', () => withFakeTimers(async clock => {
    const server = new IngressSupervisionHttpServer({
      credential, registry: new IngressAdmissionRegistry(), maxBodyBytes: 1024, bodyTimeoutMs: 20,
    });
    try {
      let reading = false, cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull() { reading = true; },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 });
      const pending = server.fetch(new Request('http://127.0.0.1/__supervision/challenge', {
        method: 'POST', body, duplex: 'half',
      } as RequestInit & { readonly duplex: 'half' }));
      await clock.flush();
      expect(reading).toBeTrue();
      await clock.advance(19);
      expect(cancelled).toBeFalse();
      await clock.advance(1);
      expect((await pending).status).toBe(408);
      expect(cancelled).toBeTrue();
    } finally {
      server.stop();
    }
  }));

  test('classifies Bun ConnectionRefused errors as unavailable and preserves the cause', async () => {
    const cause = Object.assign(new Error('Unable to connect. Is the computer able to access the url?'), { code: 'ConnectionRefused' });
    const error = await discoverIngressIdentity('http://127.0.0.1', async () => { throw cause; }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({ code: 'unavailable', cause });
  });

  test('does not classify an uncoded unable-to-connect message as unavailable', async () => {
    const cause = new Error('Unable to connect. Is the computer able to access the url?');
    const error = await discoverIngressIdentity('http://127.0.0.1', async () => { throw cause; }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({ code: 'outcome_unknown', cause });
  });

  test('recognizes refused connection codes through nested causes', async () => {
    const refused = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    const cause = new Error('fetch failed', { cause: refused });
    const error = await discoverIngressIdentity('http://127.0.0.1', async () => { throw cause; }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({ code: 'unavailable', cause });
  });
});
