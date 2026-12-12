import { describe, expect, spyOn, test } from 'bun:test';
import type { AppConfig } from '@jeffusion/bungee-types';
import {
  createConfigWorkerLifecycle,
  type ProductionResources,
  type ServingRequestContext,
  type WorkerRuntimeStateResolver,
} from '../../../src/config-worker/lifecycle';
import { executeHttpRequest } from '../../../src/gateway/request-plugin';
import { createGatewayHooks, runWithGatewayHooks } from '../../../src/gateway/runtime';
import type { BodySettlementOutcome } from '../../../src/gateway/body-observation-stream';
import { getScopedPluginRegistry, setScopedPluginRegistry } from '../../../src/scoped-plugin-registry';
import { createRuntimeStateStore } from '../../../src/worker/state/runtime-state';
import { ConfigWorkerLifecycleCleanupError } from '../../../src/config-publication/worker-runtime-contract';
import { PluginRuntimeInitializationCleanupError } from '../../../src/plugin-runtime-orchestrator';
import { startCurrentMessage } from '../../helpers/config-publication-worker-runtime';
import {
  privateWorkerHeaders,
  TEST_WORKER_BOOT_NONCE,
  TEST_WORKER_TRANSPORT_SECRET,
  workerServingTarget,
} from '../../fixtures/config-worker-private-transport';
import type { StartWorkerCommand } from '../../../src/config-publication/types';
import type { TrustedServingTarget } from '../../../src/config-worker/private-transport';
import { MAX_SERVING_VERSION_SLOTS, ServingVersionSlotError } from '../../../src/config-worker/serving-version-slots';
import type { RuntimeStateStore } from '../../../src/worker/state/runtime-state';

const config: AppConfig = { config_version: 4, routes: [] };
const emptyStatus = {
  generation: 1,
  appliedAt: '2026-08-20T00:00:00.000Z',
  plugins: [],
  summary: { total: 0, serving: 0, disabled: 0, degraded: 0, quarantined: 0 },
};

function createTestLifecycle(loadResources: () => Promise<ProductionResources>) {
  const options = {
    transportSecret: TEST_WORKER_TRANSPORT_SECRET,
    bootNonce: TEST_WORKER_BOOT_NONCE,
    loadResources,
  };
  return createConfigWorkerLifecycle(options);
}

/** Signed private-transport headers addressed to this worker for the applied command. */
function servingHeaders(
  command: StartWorkerCommand,
  originalUrl: string,
  options: { readonly initial?: HeadersInit; readonly method?: string;
    readonly target?: Partial<TrustedServingTarget> } = {},
): Headers {
  return privateWorkerHeaders(originalUrl, options.initial, {
    method: options.method ?? 'GET',
    servingTarget: workerServingTarget(command, options.target),
  });
}

/** Marks signed headers as a valid WebSocket upgrade request. */
function upgradeHeaders(headers: Headers): Headers {
  headers.set('upgrade', 'websocket');
  headers.set('connection', 'upgrade');
  headers.set('sec-websocket-version', '13');
  headers.set('sec-websocket-key', 'dGhlIHNhbXBsZSBub25jZQ==');
  return headers;
}

function fixture(options: {
  failPluginRuntime?: boolean;
  failForceStop?: boolean;
  invalidPort?: boolean;
  failCleanup?: boolean;
} = {}) {
  const calls: string[] = [];
  let resolveDrain: (() => void) | undefined;
  let fetchHandler: ((request: Request) => Response | Promise<Response>) | undefined;
  let requestHandlerCalls = 0;
  let requestServingRevision: number | undefined;
  let observationEnded: boolean | undefined;
  const drain = new Promise<void>((resolve) => { resolveDrain = resolve; });
  const resources: ProductionResources = {
    configureBodyStorage() { calls.push('body'); },
    createRuntimeState(config) { calls.push('runtime'); return createRuntimeStateStore(config); },
    cleanupRuntimeState(state) { calls.push('cleanup-runtime'); state.cleanup(); },
    initializePluginContext() { calls.push('context'); },
    async cleanupPluginContexts() {
      calls.push('cleanup-context');
      if (options.failCleanup) throw new Error('context cleanup failed');
    },
    async initializePluginRuntime() {
      calls.push('plugins');
      if (options.failPluginRuntime) throw new Error('plugin failure');
      return { generation: 1, status: emptyStatus };
    },
    async cleanupPluginRuntime() {
      calls.push('cleanup-plugins');
      if (options.failCleanup) throw new Error('plugin cleanup failed');
    },
    async handleRequest(request: Request, _config: AppConfig, context: { servingRevision: number }) {
      requestHandlerCalls += 1;
      requestServingRevision = context.servingRevision;
      return new Response(request.url);
    },
    serve(fetch: (request: Request) => Response | Promise<Response>) {
      fetchHandler = fetch;
      calls.push('serve');
      return {
        port: options.invalidPort ? 0 : 41_234,
        stop(force?: boolean) {
          calls.push(`stop:${String(force)}`);
          if (force === true && options.failForceStop) return Promise.reject(new Error('force stop failed'));
          return force === false ? drain : Promise.resolve();
        },
      };
    },
    async closeAccessLog(ended) { observationEnded = ended; calls.push('cleanup-access-log'); },
  };
  return {
    calls,
    resources,
    resolveDrain: () => resolveDrain?.(),
    requestHandlerCalls: () => requestHandlerCalls,
    requestServingRevision: () => requestServingRevision,
    observationEnded: () => observationEnded,
    async dispatch(request: Request) {
      if (fetchHandler === undefined) throw new Error('server fetch handler is unavailable');
      return fetchHandler(request);
    },
  };
}

describe('config worker Bun lifecycle', () => {
  test('optional topology storage may be unavailable, but cannot leave an unowned worker', async () => {
    const unavailable = fixture();
    unavailable.resources.initializeRequestLogging = async () => { throw new Error('storage unavailable'); };
    const lifecycle = createTestLifecycle(async () => unavailable.resources);
    const started = await lifecycle.start(config, startCurrentMessage());
    await lifecycle.stop(started.handle);

    const unreleased = fixture();
    unreleased.resources.initializeRequestLogging = async () => {
      throw Object.assign(new Error('worker exit unknown'), { resourceUnreleased: true });
    };
    const blocked = createTestLifecycle(async () => unreleased.resources);
    await expect(blocked.start(config, startCurrentMessage())).rejects.toBeInstanceOf(ConfigWorkerLifecycleCleanupError);
    expect(unreleased.calls).not.toContain('serve');
    expect(unreleased.calls).toContain('cleanup-runtime');
  });

  test('initializes resources in order before publishing the loopback port', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);

    const started = await lifecycle.start(config, startCurrentMessage());

    expect(testFixture.calls).toEqual(['body', 'runtime', 'context', 'plugins', 'serve']);
    expect(started.private_port).toBe(41_234);
    expect(started.plugin_runtime_generation).toBe(1);
  });

  test('passes the ACKed serving revision into every request', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);

    const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: servingHeaders(command, 'https://public.example/private'),
    }));
    expect(response.status).toBe(200);
    expect(testFixture.requestServingRevision()).toBe(command.revision);
    await lifecycle.stop(started.handle);
  });

  test('resolves only the exact runtime target until the worker is cleaned up', async () => {
    const testFixture = fixture();
    let resolveRuntimeState: WorkerRuntimeStateResolver | undefined;
    const lifecycle = createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
      bootNonce: TEST_WORKER_BOOT_NONCE,
      loadResources: async () => testFixture.resources,
      onRuntimeStateResolver: resolver => { resolveRuntimeState = resolver; },
    });
    const command = startCurrentMessage();
    const { handle } = await lifecycle.start(config, command);
    try {
      expect(resolveRuntimeState?.(command)).toBe(handle.runtimeState);
      expect(resolveRuntimeState?.({ ...command, revision: command.revision + 1 })).toBeNull();
      expect(resolveRuntimeState?.({ ...command, content_hash: command.plugin_catalog_hash })).toBeNull();
      expect(resolveRuntimeState?.({ ...command, plugin_catalog_hash: command.content_hash })).toBeNull();
    } finally { await lifecycle.stop(handle); }
    expect(resolveRuntimeState?.(command)).toBeNull();
  });

  test('stops accepting once without awaiting drain, then drain waits for requests', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());

    await lifecycle.stopAccepting(started.handle);
    await lifecycle.stopAccepting(started.handle);
    let drained = false;
    const drainResult = lifecycle.drain(started.handle).then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(testFixture.calls.filter((call) => call === 'stop:false')).toHaveLength(1);

    testFixture.resolveDrain();
    await drainResult;
    await lifecycle.stop(started.handle);
    expect(testFixture.calls).not.toContain('stop:true');
    expect(testFixture.observationEnded()).toBe(true);
  });

  test('D force path explicitly stops HTTP and completes resource cleanup', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());

    await lifecycle.stopAccepting(started.handle);
    if (lifecycle.forceStop === undefined) throw new Error('lifecycle force path is unavailable');
    await lifecycle.forceStop(started.handle);
    await lifecycle.stop(started.handle);

    expect(testFixture.calls.filter((call) => call === 'stop:true')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-plugins')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-runtime')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-context')).toHaveLength(1);
    expect(testFixture.observationEnded()).toBe(true);
  });

  test('force stops and cleans resources idempotently', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());

    await lifecycle.stop(started.handle);
    await lifecycle.stop(started.handle);

    expect(testFixture.calls.filter((call) => call === 'stop:true')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-plugins')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-runtime')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-context')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-access-log')).toHaveLength(1);
  });

  test('cleans resources when force stop rejects', async () => {
    const testFixture = fixture({ failForceStop: true });
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());

    await lifecycle.stop(started.handle).then(
      () => { throw new Error('expected force stop to fail'); },
      (error: unknown) => expect(String(error)).toContain('force stop failed'),
    );

    expect(testFixture.calls).toContain('cleanup-plugins');
    expect(testFixture.calls).toContain('cleanup-access-log');
    expect(testFixture.observationEnded()).toBe(false);
  });

  test('cleans every partially initialized resource when start fails', async () => {
    const testFixture = fixture({ failPluginRuntime: true });
    const lifecycle = createTestLifecycle(async () => testFixture.resources);

    await lifecycle.start(config, startCurrentMessage()).then(
      () => { throw new Error('expected lifecycle start to fail'); },
      (error: unknown) => expect(String(error)).toContain('plugin failure'),
    );

    expect(testFixture.calls).toContain('cleanup-plugins');
    expect(testFixture.calls).toContain('cleanup-runtime');
    expect(testFixture.calls).toContain('cleanup-context');
    expect(testFixture.calls).toContain('cleanup-access-log');
    expect(testFixture.calls).not.toContain('serve');
  });

  test('retains invalid-port, stop, and every cleanup failure from startup', async () => {
    const testFixture = fixture({ invalidPort: true, failForceStop: true, failCleanup: true });
    const lifecycle = createTestLifecycle(async () => testFixture.resources);

    const error = await lifecycle.start(config, startCurrentMessage()).then(
      () => { throw new Error('expected lifecycle start to fail'); },
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(ConfigWorkerLifecycleCleanupError);
    if (!(error instanceof ConfigWorkerLifecycleCleanupError)) throw new Error('expected cleanup failure');
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect((error.cause as AggregateError).errors.map(String)).toEqual([
      'Error: Bun server did not bind a positive port',
      'Error: force stop failed',
      'Error: plugin cleanup failed',
      'Error: context cleanup failed',
    ]);
    expect(testFixture.calls.filter((call) => call === 'cleanup-plugins')).toHaveLength(1);
    expect(testFixture.calls.filter((call) => call === 'cleanup-context')).toHaveLength(1);
  });

  test('does not downgrade injected file or access close failures to optional data loss', async () => {
    const testFixture = fixture();
    const accessFailure = Object.assign(new Error('access close failed'), { resourceUnreleased: true });
    const fileFailure = Object.assign(new Error('file close failed'), { code: 'EISDIR', resourcesReleased: true });
    const closeFailure = new AggregateError([accessFailure, fileFailure], 'access and file close failed');
    testFixture.resources.closeAccessLog = async () => { throw closeFailure; };
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());
    const failure = await lifecycle.stop(started.handle).catch(error => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([closeFailure]);
    expect(started.handle.stopped).toBe(false);
    expect(await lifecycle.stop(started.handle).catch(error => error)).toBe(failure);
  });

  test('propagates loadResources failure before resource ownership begins', async () => {
    const lifecycle = createTestLifecycle(async () => { throw new Error('resource import failed'); });
    await lifecycle.start(config, startCurrentMessage()).then(
      () => { throw new Error('expected resource loading to fail'); },
      (error: unknown) => expect(String(error)).toContain('resource import failed'),
    );
  });

  test('rejects missing required plugin readiness before binding', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const configWithPlugin = { ...config, plugins: [{ name: 'required-plugin', enabled: true }] };

    await lifecycle.start(configWithPlugin, startCurrentMessage()).then(
      () => { throw new Error('expected lifecycle readiness to fail'); },
      (error: unknown) => expect(String(error)).toContain('required plugins are not serving'),
    );

    expect(testFixture.calls).not.toContain('serve');
    expect(testFixture.calls).toContain('cleanup-plugins');
  });

  test('does not let an orphan service plugin block lifecycle start', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const configWithOrphan: AppConfig = {
      routes: [{ path: '/direct', endpoints: [{ target: 'http://direct.test' }] }],
      services: [{
        id:'orphan', name: 'orphan',
        plugins: [{ name: 'orphan-plugin', enabled: true }],
        endpoints: [{ target: 'http://orphan.test' }],
      }],
    };

    const started = await lifecycle.start(configWithOrphan, startCurrentMessage());

    expect(started.private_port).toBe(41_234);
    expect(testFixture.calls).toContain('serve');
  });

  test('requires private transport proof before the injected handler', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);

    const rejected = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health'));
    expect(rejected.status).toBe(403);
    expect(testFixture.requestHandlerCalls()).toBe(0);

    const accepted = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: servingHeaders(command, 'https://public.example/health'),
    }));
    expect(accepted.status).toBe(200);
    expect(testFixture.requestHandlerCalls()).toBe(1);
    await lifecycle.stop(started.handle);
  });

  test('forwards auth and management paths to the injected handler after private transport proof', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);

    const verification = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: servingHeaders(command, 'https://public.example/api/auth/verify'),
    }));
    const login = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      method: 'POST',
      headers: servingHeaders(command, 'https://public.example/api/auth/login', {
        initial: { 'content-type': 'application/json' }, method: 'POST',
      }),
      body: JSON.stringify({ token: 'configured-token' }),
    }));
    const management = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: servingHeaders(command, 'https://public.example/api/routes'),
    }));

    expect([verification.status, login.status, management.status]).toEqual([200, 200, 200]);
    expect(testFixture.requestHandlerCalls()).toBe(3);
    await lifecycle.stop(started.handle);
  });

  test('trusts a master-authenticated management marker only after private transport validation', async () => {
    // Given
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);
    const marker = 'x-bungee-internal-authenticated-management';

    // When
    const approved = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: servingHeaders(command, 'https://public.example/api/plugins', {
        initial: {
          authorization: 'Bearer final-token-unknown-to-stale-worker',
          [marker]: '1',
        },
      }),
    }));
    const forged = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: { [marker]: '1' },
    }));
    const proxy = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: servingHeaders(command, 'https://public.example/api/test'),
    }));

    // Then
    expect(approved.status).toBe(200);
    expect(forged.status).toBe(403);
    expect(proxy.status).toBe(200);
    expect(testFixture.requestHandlerCalls()).toBe(2);
    await lifecycle.stop(started.handle);
  });
});


test('aborts in-flight plugin initialization on the shutdown signal and still cleans up', async () => {
  const testFixture = fixture();
  let receivedSignal: AbortSignal | undefined;
  testFixture.resources.initializePluginRuntime = async (...args: any[]) => {
    receivedSignal = args[4] as AbortSignal | undefined;
    await new Promise<void>((_resolve, reject) => {
      if (receivedSignal === undefined) return reject(new Error('initialization signal is missing'));
      receivedSignal.addEventListener('abort', () => reject(receivedSignal!.reason), { once: true });
    });
    return { generation: 1, status: emptyStatus };
  };
  const lifecycle = createTestLifecycle(async () => testFixture.resources);
  const controller = new AbortController();
  const pending = lifecycle.start(config, startCurrentMessage(), controller.signal);
  while (receivedSignal === undefined) await Bun.sleep(1);

  controller.abort(new Error('worker shutdown'));

  await expect(pending).rejects.toThrow('worker shutdown');
  expect(receivedSignal.aborted).toBe(true);
  expect(testFixture.calls).toContain('cleanup-plugins');
  expect(testFixture.calls).not.toContain('serve');
});

test('initialization cleanup failure is reported, not hidden behind the abort', async () => {
  const testFixture = fixture({ failCleanup: true });
  testFixture.resources.initializePluginRuntime = async (_config, _names, _services, _before, signal?: AbortSignal) => {
    await new Promise<void>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return { generation: 1, status: emptyStatus };
  };
  const lifecycle = createTestLifecycle(async () => testFixture.resources);
  const controller = new AbortController();
  const pending = lifecycle.start(config, startCurrentMessage(), controller.signal);
  await Bun.sleep(1);
  controller.abort(new Error('worker shutdown'));

  await expect(pending).rejects.toBeInstanceOf(ConfigWorkerLifecycleCleanupError);
});

test('plugin runtime teardown failure is reported as cleanup failure', async () => {
  const testFixture = fixture();
  testFixture.resources.initializePluginRuntime = async () => {
    throw new PluginRuntimeInitializationCleanupError(new Error('init failed'), new Error('teardown failed'));
  };
  const lifecycle = createTestLifecycle(async () => testFixture.resources);

  await expect(lifecycle.start(config, startCurrentMessage()))
    .rejects.toBeInstanceOf(ConfigWorkerLifecycleCleanupError);
});

test('worker lifecycle leaves client admission to ingress and retains buffer budgets', async () => {
  const testFixture = fixture();
  const lifecycle = createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
    bootNonce: TEST_WORKER_BOOT_NONCE,
    loadResources: async () => testFixture.resources });
  const started = await lifecycle.start(config, startCurrentMessage());
  try {
    expect(started.handle.websocket?.limits).toMatchObject({ maxConnections: null, maxHandshakes: null,
      maxMessageBytes: 16 * 1024 * 1024, maxBufferedBytes: 32 * 1024 * 1024 + 64 * 1024, maxTotalBufferedBytes: 64 * 1024 * 1024 });
  } finally { await lifecycle.stop(started.handle); }
});

describe('serving target enforcement', () => {
  const INGRESS_BOOT_NONCE = '93000000-0000-4000-8000-000000000001';

  test('refuses requests that are not signed for this exact worker and ingress', async () => {
    const testFixture = fixture();
    const lifecycle = createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
      bootNonce: TEST_WORKER_BOOT_NONCE, expectedIngressBootNonce: INGRESS_BOOT_NONCE,
      loadResources: async () => testFixture.resources });
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);
    const exact = workerServingTarget(command, { ingress_boot_nonce: INGRESS_BOOT_NONCE });
    const url = 'https://public.example/private';
    try {
      const rejected: Array<[string, Headers]> = [
        ['no target', privateWorkerHeaders(url)],
        ['forged MAC', (() => {
          const headers = servingHeaders(command, url);
          headers.set('x-bungee-internal-serving-target-mac', 'f'.repeat(64));
          return headers;
        })()],
        ['signed by another secret', privateWorkerHeaders(url, undefined,
          { servingTarget: exact, secret: `${'B'.repeat(42)}A` })],
        ['another boot nonce', servingHeaders(command, url,
          { target: { boot_nonce: '92000000-0000-4000-8000-000000000002' } })],
        ['another slot', servingHeaders(command, url, { target: { worker_slot: command.worker_slot + 1 } })],
        ['another master generation', servingHeaders(command, url,
          { target: { master_generation: '90000000-0000-4000-8000-000000000009' } })],
        ['another worker instance', servingHeaders(command, url,
          { target: { worker_instance_id: '60000000-0000-4000-8000-000000000009' } })],
        ['missing ingress boot', servingHeaders(command, url)],
        ['another ingress boot', servingHeaders(command, url,
          { target: { ingress_boot_nonce: '93000000-0000-4000-8000-000000000002' } })],
      ];
      for (const [label, headers] of rejected) {
        const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', { headers }));
        expect([label, response.status]).toEqual([label, 403]);
      }
      expect(testFixture.requestHandlerCalls()).toBe(0);

      const accepted = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders(command, url, { target: { ingress_boot_nonce: INGRESS_BOOT_NONCE } }),
      }));
      expect(accepted.status).toBe(200);
      expect(testFixture.requestHandlerCalls()).toBe(1);
    } finally { await lifecycle.stop(started.handle); }
  });

  test('refuses to serve a version this slot does not hold, without falling back', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);
    const url = 'https://public.example/private';
    try {
      const stale: Array<[string, Partial<TrustedServingTarget>]> = [
        ['another revision', { revision: command.revision + 1 }],
        ['another content hash', { content_hash: `sha256:${'c'.repeat(64)}` as const }],
        ['another catalog hash', { plugin_catalog_hash: `sha256:${'d'.repeat(64)}` as const }],
      ];
      for (const [label, override] of stale) {
        const get = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
          headers: servingHeaders(command, url, { target: override }),
        }));
        expect([label, get.status, await get.json()]).toEqual([label, 503, { error: 'serving_target_unavailable' }]);

        const head = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
          method: 'HEAD', headers: servingHeaders(command, url, { method: 'HEAD', target: override }),
        }));
        expect([label, head.status, await head.text()]).toEqual([label, 503, '']);
      }
      expect(testFixture.requestHandlerCalls()).toBe(0);
    } finally { await lifecycle.stop(started.handle); }
  });

  test('refuses a WebSocket upgrade before the handshake', async () => {
    const testFixture = fixture();
    let wsFetch: ((request: Request, server?: unknown) => Response | undefined | Promise<Response | undefined>) | undefined;
    testFixture.resources.serveWebSocket = (fetch) => {
      wsFetch = fetch;
      return { port: 41_234, stop: () => Promise.resolve() };
    };
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const command = startCurrentMessage();
    const started = await lifecycle.start(config, command);
    const url = 'https://public.example/socket';
    let upgradeCalls = 0;
    const nativeServer = { upgrade: () => { upgradeCalls += 1; return true; } };
    try {
      const unsigned = await wsFetch!(new Request('http://127.0.0.1:41234/socket', {
        headers: upgradeHeaders(privateWorkerHeaders(url)),
      }), nativeServer as never);
      expect([unsigned?.status, upgradeCalls, testFixture.requestHandlerCalls()]).toEqual([403, 0, 0]);

      const stale = await wsFetch!(new Request('http://127.0.0.1:41234/socket', {
        headers: upgradeHeaders(servingHeaders(command, url, { target: { revision: command.revision + 1 } })),
      }), nativeServer as never);
      expect([stale?.status, upgradeCalls, testFixture.requestHandlerCalls()]).toEqual([503, 0, 0]);
    } finally { await lifecycle.stop(started.handle); }
  });
});

describe('bounded multi-version slots and reclamation', () => {
  const TARGET_V2_SEQUENCE = 2;

  function versionSlotFixture() {
    const calls: string[] = [];
    let fetchHandler: ((request: Request, server?: unknown) => Response | undefined | Promise<Response | undefined>) | undefined;
    let handlerCalls = 0;
    const created: RuntimeStateStore[] = [];
    const cleanups: RuntimeStateStore[] = [];
    const receivedConfigs: AppConfig[] = [];
    const resources: ProductionResources = {
      configureBodyStorage() { calls.push('body'); },
      createRuntimeState(targetConfig, stateOptions) {
        calls.push('runtime');
        const state = createRuntimeStateStore(targetConfig, stateOptions);
        created.push(state);
        return state;
      },
      cleanupRuntimeState(state) { calls.push('cleanup-runtime'); cleanups.push(state); state.cleanup(); },
      initializePluginContext() { calls.push('context'); },
      async cleanupPluginContexts() {},
      async initializePluginRuntime() { return { generation: 2, status: emptyStatus }; },
      async cleanupPluginRuntime() {},
      async handleRequest(request, targetConfig) { handlerCalls += 1; receivedConfigs.push(targetConfig); return new Response(request.url); },
      serve(fetch) { fetchHandler = fetch; return { port: 41_234, stop: () => Promise.resolve() }; },
      async closeAccessLog() {},
    };
    return {
      calls, resources, created, cleanups, receivedConfigs,
      handlerCalls: () => handlerCalls,
      dispatch(request: Request, server?: unknown) {
        if (fetchHandler === undefined) throw new Error('server fetch handler is unavailable');
        return fetchHandler(request, server as never);
      },
    };
  }

  function healthConfig(label: string): AppConfig {
    return {
      config_version: 4,
      routes: [{ path: `/${label}`, endpoints: [{ target: `http://${label}.test` }] }],
      services: [{ id: `svc-${label}`, name: label, endpoints: [{ target: `http://${label}.test` }],
        health_check: { enabled: true, interval_ms: 3_600_000, timeout_ms: 1_000 } }],
    };
  }

  test('prepared versions stay isolated until promoted, and a sealed version is reclaimed only when idle', async () => {
    const testFixture = versionSlotFixture();
    let resolver: WorkerRuntimeStateResolver | undefined;
    const lifecycle = createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
      bootNonce: TEST_WORKER_BOOT_NONCE, loadResources: async () => testFixture.resources,
      onRuntimeStateResolver: received => { resolver = received; } });
    const command = startCurrentMessage();
    const v1Config = healthConfig('v1');
    const started = await lifecycle.start(v1Config, command);
    const handle = started.handle;
    const targetV1 = { revision: command.revision, content_hash: command.content_hash,
      plugin_catalog_hash: command.plugin_catalog_hash };
    const targetV2 = { ...targetV1, revision: command.revision + 1 };
    const v2Exact = { ...targetV2, admission_sequence: TARGET_V2_SEQUENCE };
    try {
      expect(handle.versionSlotSnapshots()).toEqual([expect.objectContaining({
        revision: command.revision, state: 'active', admission_sequence: null, health_checks_active: 1 })]);
      expect(testFixture.receivedConfigs).toEqual([]);

      const prepared = handle.prepareVersion({ ...targetV2, config: healthConfig('v2'),
        admission_sequence: TARGET_V2_SEQUENCE });
      expect(prepared.state).toBe('prepared');
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === targetV2.revision)).toMatchObject({
        state: 'prepared', admission_sequence: TARGET_V2_SEQUENCE, health_checks_active: 0 });
      // The initial active version keeps probing; the candidate does not.
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === targetV1.revision)?.health_checks_active).toBe(1);

      // Repeating the preparation is idempotent and allocates nothing.
      expect(handle.prepareVersion({ ...targetV2, config: healthConfig('v2'),
        admission_sequence: TARGET_V2_SEQUENCE }).runtimeState).toBe(prepared.runtimeState);
      expect(testFixture.created).toHaveLength(2);
      // The same version bound to another admission sequence is a conflict, never a replacement.
      expect(() => handle.prepareVersion({ ...targetV2, config: healthConfig('v2'),
        admission_sequence: TARGET_V2_SEQUENCE + 1 })).toThrow(ServingVersionSlotError);
      expect(testFixture.created).toHaveLength(2);

      // A prepared version is not addressable without its exact admission sequence.
      const unaddressed = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders({ ...command, ...targetV2 }, 'https://public.example/private'),
      }));
      expect(unaddressed.status).toBe(503);
      // A wrong admission sequence is refused as well; neither reaches a handler.
      const wrongSequence = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders({ ...command, ...targetV2 }, 'https://public.example/private',
          { target: { admission_sequence: 99 } }),
      }));
      expect(wrongSequence.status).toBe(503);
      expect(testFixture.handlerCalls()).toBe(0);
      expect(testFixture.receivedConfigs).toEqual([]);

      const addressed = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders({ ...command, ...targetV2 }, 'https://public.example/private',
          { target: { admission_sequence: TARGET_V2_SEQUENCE } }),
      }));
      expect(addressed.status).toBe(200);
      expect(testFixture.handlerCalls()).toBe(1);
      // The request is served by the exact version it was addressed to.
      expect(testFixture.receivedConfigs[0]).toBe(prepared.config);
      await addressed.text();

      // The runtime-state resolver is exact: a sequence matches its bound slot, the
      // unaddressed lookup prefers the active version.
      expect(resolver?.(targetV1)).toBe(handle.runtimeState);
      expect(resolver?.(v2Exact)).toBe(prepared.runtimeState);

      handle.promoteVersion(v2Exact);
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === targetV2.revision)).toMatchObject({
        state: 'active', health_checks_active: 1 });
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === targetV1.revision)).toMatchObject({
        state: 'handoff_draining', health_checks_active: 0 });
      // Promoting the active version again is idempotent; promoting a handed-off one is refused.
      expect(handle.promoteVersion(v2Exact).runtimeState).toBe(prepared.runtimeState);
      expect(() => handle.promoteVersion(targetV1)).toThrow(ServingVersionSlotError);

      const old = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders(command, 'https://public.example/private'),
      }));
      expect(old.status).toBe(200);
      expect(testFixture.receivedConfigs[1]).toBe(v1Config);
      await old.text();

      expect(handle.sealVersion(targetV1)).toBe('reclaimed');
      expect(testFixture.cleanups).toContain(handle.runtimeState);
      expect(handle.versionSlotSnapshots().some(slot => slot.revision === targetV1.revision)).toBe(false);
      expect(handle.sealVersion(targetV1)).toBe('reclaimed');
      // A reclaimed version no longer resolves.
      expect(resolver?.(targetV1)).toBeNull();
      expect(resolver?.(v2Exact)).toBe(prepared.runtimeState);

      const reclaimed = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
        headers: servingHeaders(command, 'https://public.example/private'),
      }));
      expect(reclaimed.status).toBe(503);

      // A prepared version that will never be promoted is discarded exactly once.
      const targetV3 = { ...targetV1, revision: command.revision + 2 };
      const v3Prepared = handle.prepareVersion({ ...targetV3, config: healthConfig('v3') });
      handle.abortPreparedVersion(targetV3);
      expect(testFixture.cleanups).toContain(v3Prepared.runtimeState);
      expect(handle.abortPreparedVersion(targetV3)).toBeUndefined();
      expect(testFixture.created).toHaveLength(3);

      // Illegal transitions: sealing an active version, aborting a non-prepared version.
      expect(() => handle.sealVersion(v2Exact)).toThrow(ServingVersionSlotError);
      expect(() => handle.abortPreparedVersion(v2Exact)).toThrow(ServingVersionSlotError);
    } finally { await lifecycle.stop(handle); }
  });

  test('capacity is bounded and a full registry never evicts a live version', async () => {
    const testFixture = versionSlotFixture();
    const lifecycle = createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
      bootNonce: TEST_WORKER_BOOT_NONCE, loadResources: async () => testFixture.resources });
    const command = startCurrentMessage();
    const started = await lifecycle.start(healthConfig('v1'), command);
    const handle = started.handle;
    const target = { revision: command.revision, content_hash: command.content_hash,
      plugin_catalog_hash: command.plugin_catalog_hash };
    try {
      for (let index = 1; index < MAX_SERVING_VERSION_SLOTS; index += 1) {
        handle.prepareVersion({ ...target, revision: command.revision + index, config: healthConfig(`p${index}`) });
      }
      expect(handle.versionSlotSnapshots()).toHaveLength(MAX_SERVING_VERSION_SLOTS);
      expect(testFixture.created).toHaveLength(MAX_SERVING_VERSION_SLOTS);

      expect(() => handle.prepareVersion({ ...target, revision: command.revision + MAX_SERVING_VERSION_SLOTS,
        config: healthConfig('overflow') })).toThrow(ServingVersionSlotError);
      // A refused preparation never allocates a runtime state store.
      expect(testFixture.created).toHaveLength(MAX_SERVING_VERSION_SLOTS);
      expect(handle.versionSlotSnapshots()).toHaveLength(MAX_SERVING_VERSION_SLOTS);
    } finally { await lifecycle.stop(handle); }
  });
});

describe('request settlement barrier over the real gateway pipeline', () => {
  /**
   * Risk: a version is reclaimed while its response body is still streaming or
   * while an auxiliary body it registered is still open. The lifecycle tests
   * above inject a bare handler; streaming, HEAD and auxiliary settlement are
   * proven here against the real executeHttpRequest pipeline.
   */
  /** Runs body with the real gateway pipeline selected as the plugin hooks. */
  async function withGatewayHooks<T>(body: () => Promise<T>): Promise<T> {
    const previous = getScopedPluginRegistry();
    setScopedPluginRegistry(null);
    try { return await runWithGatewayHooks(createGatewayHooks(), body); }
    finally { setScopedPluginRegistry(previous); }
  }

  function gatewayFixture(options: {
    readonly routePath?: string;
    readonly handleRequest?: ProductionResources['handleRequest'];
    readonly cleanupRuntimeState?: (state: RuntimeStateStore) => void;
    readonly enableWebSocket?: boolean;
  } = {}) {
    let fetchHandler: ((request: Request) => Response | Promise<Response>) | undefined;
    let wsFetch: ((request: Request, server?: unknown) => Response | undefined | Promise<Response | undefined>) | undefined;
    const created: RuntimeStateStore[] = [];
    const cleanups: RuntimeStateStore[] = [];
    const routePath = options.routePath ?? '/stream';
    const resources: ProductionResources = {
      configureBodyStorage() {},
      createRuntimeState(targetConfig, stateOptions) { const state = createRuntimeStateStore(targetConfig, stateOptions); created.push(state); return state; },
      cleanupRuntimeState(state) {
        cleanups.push(state);
        (options.cleanupRuntimeState ?? ((owned: RuntimeStateStore) => owned.cleanup()))(state);
      },
      initializePluginContext() {},
      async cleanupPluginContexts() {},
      async initializePluginRuntime() { return { generation: 1, status: emptyStatus }; },
      async cleanupPluginRuntime() {},
      async handleRequest(request, targetConfig, context) {
        if (options.handleRequest !== undefined) return options.handleRequest(request, targetConfig, context);
        return (executeHttpRequest as unknown as (request: Request, config: AppConfig, context: ServingRequestContext) => Promise<Response>)(request, targetConfig, context);
      },
      serve(fetch) { fetchHandler = fetch; return { port: 41_234, stop: () => Promise.resolve() }; },
      serveWebSocket(fetch) {
        wsFetch = fetch;
        return { port: 41_234, stop: () => Promise.resolve() };
      },
      async closeAccessLog() {},
    };
    if (!options.enableWebSocket) delete (resources as { serveWebSocket?: unknown }).serveWebSocket;
    return {
      resources, created, cleanups, routePath,
      dispatch(request: Request) {
        if (fetchHandler === undefined) throw new Error('server fetch handler is unavailable');
        return fetchHandler(request);
      },
      async dispatchWebSocket(request: Request, nativeServer?: unknown) {
        if (wsFetch === undefined) throw new Error('server websocket handler is unavailable');
        return wsFetch(request, nativeServer);
      },
    };
  }

  function proxiedConfig(routePath: string, upstreamPort: number): AppConfig {
    return { config_version: 4, routes: [{ path: routePath, endpoints: [{ target: `http://127.0.0.1:${upstreamPort}` }] }] };
  }

  function slotTargetOf(command: StartWorkerCommand, revision = command.revision) {
    return { revision, content_hash: command.content_hash, plugin_catalog_hash: command.plugin_catalog_hash };
  }

  /**
   * Resolves when the version that owns the watched store is reclaimed. The real
   * cleanup still runs through here, so the gate observes instead of replacing.
   */
  function reclaimGate() {
    const gate = Promise.withResolvers<void>();
    let watched: RuntimeStateStore | undefined;
    return {
      gate: gate.promise,
      watch(state: RuntimeStateStore) { watched = state; },
      cleanup(state: RuntimeStateStore) {
        state.cleanup();
        if (watched === state) gate.resolve();
      },
    };
  }

  function startLifecycle(testFixture: ReturnType<typeof gatewayFixture>) {
    return createConfigWorkerLifecycle({ transportSecret: TEST_WORKER_TRANSPORT_SECRET,
      bootNonce: TEST_WORKER_BOOT_NONCE, loadResources: async () => testFixture.resources });
  }

  test('a streaming body keeps its version alive until the body is fully read', () => withGatewayHooks(async () => {
    // The tail is withheld until the test releases it, so the body provably
    // stays open while the version is sealed.
    const releaseTail = Promise.withResolvers<void>();
    let first = true;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (first) { first = false; controller.enqueue(new TextEncoder().encode('first')); return; }
        await releaseTail.promise;
        controller.enqueue(new TextEncoder().encode('second'));
        controller.close();
      },
    });
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(stream, { headers: { 'content-type': 'text/plain' } }));
    const gate = reclaimGate();
    const testFixture = gatewayFixture({ routePath: '/stream', cleanupRuntimeState: gate.cleanup });
    const lifecycle = startLifecycle(testFixture);
    const command = startCurrentMessage();
    const started = await lifecycle.start(proxiedConfig('/stream', 8080), command);
    const handle = started.handle;
    const url = 'https://public.example/stream';
    try {
      const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/stream', {
        headers: servingHeaders(command, url),
      }));
      expect(response.status).toBe(200);
      gate.watch(handle.runtimeState);
      const reader = response.body!.getReader();
      // Read only the first chunk: the body is still open.
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
      // Hand the version off and seal it while the response is still streaming.
      handle.prepareVersion({ ...slotTargetOf(command, command.revision + 1), config: proxiedConfig('/stream', 8080) });
      handle.promoteVersion(slotTargetOf(command, command.revision + 1));
      expect(handle.sealVersion(slotTargetOf(command))).toBe('draining');
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === command.revision))
        .toMatchObject({ state: 'draining', active_requests: 1 });
      expect(testFixture.cleanups).not.toContain(handle.runtimeState);
      // Reading the rest of the body releases the lease and reclaims the version.
      releaseTail.resolve();
      let remainder = '';
      for (;;) { const part = await reader.read(); if (part.done) break; remainder += new TextDecoder().decode(part.value); }
      expect(remainder).toBe('second');
      await gate.gate;
      expect(handle.sealVersion(slotTargetOf(command))).toBe('reclaimed');
      expect(testFixture.cleanups).toContain(handle.runtimeState);
    } finally {
      fetchSpy.mockRestore();
      await lifecycle.stop(handle);
    }
  }));

  test('a HEAD response settles immediately and cancels the upstream body', () => withGatewayHooks(async () => {
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled += 1; } });
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } }));
    const gate = reclaimGate();
    const testFixture = gatewayFixture({ routePath: '/head', cleanupRuntimeState: gate.cleanup });
    const lifecycle = startLifecycle(testFixture);
    const command = startCurrentMessage();
    const started = await lifecycle.start(proxiedConfig('/head', 8080), command);
    const handle = started.handle;
    try {
      const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/head', {
        method: 'HEAD',
        headers: servingHeaders(command, 'https://public.example/head', { method: 'HEAD' }),
      }));
      expect(response.status).toBe(200);
      // A HEAD response never carries a body over the wire.
      expect(response.body).toBeNull();
      // The upstream body was cancelled inside the request's own settlement.
      expect(cancelled).toBe(1);
      handle.prepareVersion({ ...slotTargetOf(command, command.revision + 1), config: proxiedConfig('/head', 8080) });
      handle.promoteVersion(slotTargetOf(command, command.revision + 1));
      // No lease is left: the version is reclaimed immediately.
      expect(handle.sealVersion(slotTargetOf(command))).toBe('reclaimed');
      expect(testFixture.cleanups).toContain(handle.runtimeState);
    } finally {
      fetchSpy.mockRestore();
      await lifecycle.stop(handle);
    }
  }));

  test('an auxiliary body keeps its version alive and rejects late registration', async () => {
    const aux = Promise.withResolvers<BodySettlementOutcome>();
    let capturedTrack: ((settlement: Promise<BodySettlementOutcome>) => void) | undefined;
    const gate = reclaimGate();
    const testFixture = gatewayFixture({ routePath: '/aux', cleanupRuntimeState: gate.cleanup,
      handleRequest: async (_request, _config, context) => {
        capturedTrack = context.trackAuxiliary;
        context.trackAuxiliary?.(aux.promise);
        return new Response('ok');
      } });
    const lifecycle = startLifecycle(testFixture);
    const command = startCurrentMessage();
    const started = await lifecycle.start(proxiedConfig('/aux', 8080), command);
    const handle = started.handle;
    try {
      const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/aux', {
        headers: servingHeaders(command, 'https://public.example/aux'),
      }));
      expect(await response.text()).toBe('ok');
      // The request itself settled, but the auxiliary body it registered is still open.
      expect(handle.versionSlotSnapshots()[0])
        .toMatchObject({ state: 'active', active_requests: 0, active_auxiliaries: 1 });
      gate.watch(handle.runtimeState);
      handle.prepareVersion({ ...slotTargetOf(command, command.revision + 1), config: proxiedConfig('/aux', 8080) });
      handle.promoteVersion(slotTargetOf(command, command.revision + 1));
      expect(handle.sealVersion(slotTargetOf(command))).toBe('draining');
      expect(testFixture.cleanups).not.toContain(handle.runtimeState);
      // The slot stopped accepting: a settlement can no longer be registered.
      let lateError: unknown;
      try { capturedTrack!(Promise.resolve({ clean: true })); } catch (error) { lateError = error; }
      expect(lateError).toBeInstanceOf(ServingVersionSlotError);
      expect((lateError as InstanceType<typeof ServingVersionSlotError>).code).toBe('slot_closed');
      aux.resolve({ clean: true });
      await gate.gate;
      expect(handle.sealVersion(slotTargetOf(command))).toBe('reclaimed');
      expect(testFixture.cleanups).toContain(handle.runtimeState);
    } finally {
      await lifecycle.stop(handle);
    }
  });

  test('an unclean auxiliary settlement blocks reclamation and keeps occupying capacity', async () => {
    const gate = reclaimGate();
    const testFixture = gatewayFixture({ routePath: '/dirty', cleanupRuntimeState: gate.cleanup,
      handleRequest: async (_request, _config, context) => {
        context.trackAuxiliary?.(Promise.resolve({ clean: false, error: new Error('unclean_aux') }));
        return new Response('ok');
      } });
    const lifecycle = startLifecycle(testFixture);
    const command = startCurrentMessage();
    const started = await lifecycle.start(proxiedConfig('/dirty', 8080), command);
    const handle = started.handle;
    try {
      const response = await testFixture.dispatch(new Request('http://127.0.0.1:41234/dirty', {
        headers: servingHeaders(command, 'https://public.example/dirty'),
      }));
      await response.text();
      handle.prepareVersion({ ...slotTargetOf(command, command.revision + 1), config: proxiedConfig('/dirty', 8080) });
      handle.promoteVersion(slotTargetOf(command, command.revision + 1));
      // Every counter reached zero, but a lease reported an unclean outcome: the
      // resources are kept for terminal cleanup instead of being reclaimed now.
      expect(handle.sealVersion(slotTargetOf(command))).toBe('reclaim_blocked');
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === command.revision))
        .toMatchObject({ state: 'draining', reclaim_blocked: true, active_requests: 0, active_auxiliaries: 0 });
      expect(testFixture.cleanups).not.toContain(handle.runtimeState);
      // The blocked slot still occupies capacity: three more versions fill the registry.
      for (let index = 2; index < MAX_SERVING_VERSION_SLOTS; index += 1) {
        handle.prepareVersion({ ...slotTargetOf(command, command.revision + index), config: proxiedConfig('/dirty', 8080) });
      }
      expect(handle.versionSlotSnapshots()).toHaveLength(MAX_SERVING_VERSION_SLOTS);
      let overflow: unknown;
      try {
        handle.prepareVersion({ ...slotTargetOf(command, command.revision + MAX_SERVING_VERSION_SLOTS),
          config: proxiedConfig('/dirty', 8080) });
      } catch (error) { overflow = error; }
      expect(overflow).toBeInstanceOf(ServingVersionSlotError);
      expect((overflow as InstanceType<typeof ServingVersionSlotError>).code).toBe('capacity_exhausted');
    } finally {
      await lifecycle.stop(handle);
    }
    // Terminal cleanup releases the blocked version exactly once.
    expect(testFixture.cleanups).toContain(handle.runtimeState);
  });

  test('a rejected websocket response body keeps its version alive until the body is read', () => withGatewayHooks(async () => {
    const gate = reclaimGate();
    const testFixture = gatewayFixture({ routePath: '/socket', cleanupRuntimeState: gate.cleanup, enableWebSocket: true });
    const lifecycle = startLifecycle(testFixture);
    const command = startCurrentMessage();
    // The route does not enable websockets: the gateway refuses the upgrade with 426.
    const socketConfig = proxiedConfig('/socket', 8080);
    const started = await lifecycle.start(socketConfig, command);
    const handle = started.handle;
    try {
      const rejected = await testFixture.dispatchWebSocket(new Request('http://127.0.0.1:41234/socket', {
        headers: upgradeHeaders(servingHeaders(command, 'https://public.example/socket')),
      }), { upgrade: () => true });
      expect(rejected?.status).toBe(426);
      gate.watch(handle.runtimeState);
      handle.prepareVersion({ ...slotTargetOf(command, command.revision + 1), config: socketConfig });
      handle.promoteVersion(slotTargetOf(command, command.revision + 1));
      // The rejected response body still owns the websocket lease.
      expect(handle.sealVersion(slotTargetOf(command))).toBe('draining');
      expect(handle.versionSlotSnapshots().find(slot => slot.revision === command.revision))
        .toMatchObject({ state: 'draining', active_websockets: 1 });
      expect(testFixture.cleanups).not.toContain(handle.runtimeState);
      await rejected!.text();
      await gate.gate;
      expect(handle.sealVersion(slotTargetOf(command))).toBe('reclaimed');
      expect(testFixture.cleanups).toContain(handle.runtimeState);
    } finally {
      await lifecycle.stop(handle);
    }
  }));
});
