import { describe, expect, test } from 'bun:test';
import type { AppConfig } from '@jeffusion/bungee-types';
import {
  createConfigWorkerLifecycle,
  type ProductionResources,
} from '../../../src/config-worker/lifecycle';
import { ConfigWorkerLifecycleCleanupError } from '../../../src/config-publication/worker-runtime-contract';
import { PluginRuntimeInitializationCleanupError } from '../../../src/plugin-runtime-orchestrator';
import { startCurrentMessage } from '../../helpers/config-publication-worker-runtime';
import {
  privateWorkerHeaders,
  TEST_WORKER_TRANSPORT_SECRET,
} from '../../fixtures/config-worker-private-transport';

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
    loadResources,
  };
  return createConfigWorkerLifecycle(options);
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
    initializeRuntimeState() { calls.push('runtime'); },
    cleanupRuntimeState() { calls.push('cleanup-runtime'); },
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
      headers: privateWorkerHeaders('https://public.example/private'),
    }));
    expect(response.status).toBe(200);
    expect(testFixture.requestServingRevision()).toBe(command.revision);
    await lifecycle.stop(started.handle);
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
    const started = await lifecycle.start(config, startCurrentMessage());

    const rejected = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health'));
    expect(rejected.status).toBe(403);
    expect(testFixture.requestHandlerCalls()).toBe(0);

    const accepted = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: privateWorkerHeaders('https://public.example/health'),
    }));
    expect(accepted.status).toBe(200);
    expect(testFixture.requestHandlerCalls()).toBe(1);
    await lifecycle.stop(started.handle);
  });

  test('forwards auth and management paths to the injected handler after private transport proof', async () => {
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());

    const verification = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: privateWorkerHeaders('https://public.example/api/auth/verify'),
    }));
    const login = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      method: 'POST',
      headers: privateWorkerHeaders('https://public.example/api/auth/login', {
        'content-type': 'application/json',
      }),
      body: JSON.stringify({ token: 'configured-token' }),
    }));
    const management = await testFixture.dispatch(new Request('http://127.0.0.1:41234/health', {
      headers: privateWorkerHeaders('https://public.example/api/routes'),
    }));

    expect([verification.status, login.status, management.status]).toEqual([200, 200, 200]);
    expect(testFixture.requestHandlerCalls()).toBe(3);
    await lifecycle.stop(started.handle);
  });

  test('trusts a master-authenticated management marker only after private transport validation', async () => {
    // Given
    const testFixture = fixture();
    const lifecycle = createTestLifecycle(async () => testFixture.resources);
    const started = await lifecycle.start(config, startCurrentMessage());
    const marker = 'x-bungee-internal-authenticated-management';

    // When
    const approved = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: privateWorkerHeaders('https://public.example/api/plugins', {
        authorization: 'Bearer final-token-unknown-to-stale-worker',
        [marker]: '1',
      }),
    }));
    const forged = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: { [marker]: '1' },
    }));
    const proxy = await testFixture.dispatch(new Request('http://127.0.0.1:41234/private', {
      headers: privateWorkerHeaders('https://public.example/api/test'),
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
    loadResources: async () => testFixture.resources });
  const started = await lifecycle.start(config, startCurrentMessage());
  try {
    expect(started.handle.websocket?.limits).toMatchObject({ maxConnections: null, maxHandshakes: null,
      maxMessageBytes: 16 * 1024 * 1024, maxBufferedBytes: 32 * 1024 * 1024 + 64 * 1024, maxTotalBufferedBytes: 64 * 1024 * 1024 });
  } finally { await lifecycle.stop(started.handle); }
});
