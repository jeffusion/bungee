import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { AppConfig, RedactionRule } from '@jeffusion/bungee-types';
import type { ControlHostContext, PluginStorage } from '@jeffusion/bungee-core/plugin';
import type { PrecompiledHooks, ScopedPluginRegistry } from '../../../../packages/core/src/scoped-plugin-registry';
import { createDataPlaneRuntime } from '../../../../packages/core/tests/helpers/data-plane-runtime';

function unexpectedCapability(): never {
  throw new Error('redaction must use observation storage only');
}

test('redacts compressed JSON on the bound route and records the completed run', async () => {
  const runtime = await createDataPlaneRuntime();
  const cleanup: Array<() => unknown> = [() => runtime.close()];
  const errors: unknown[] = [];
  try {
    const { createPluginHooks } = await import('../../../../packages/core/src/hooks');
    const { getScopedPluginRegistry, setScopedPluginRegistry } = await import('../../../../packages/core/src/scoped-plugin-registry');
    const { handleRequest } = await import('../../../../packages/core/src/worker/request/handler');
    const { default: Redaction } = await import('../../server');
    const { default: control, createObservationAdapter } = await import('../../server/control');
    const db = new Database(runtime.dataPlaneAccessDb, { strict: true });
    cleanup.unshift(() => db.close());
    const observation = createObservationAdapter({ withDatabase: run => run(db) });
    const storage: PluginStorage = {
      get: unexpectedCapability, set: unexpectedCapability, delete: unexpectedCapability,
      keys: unexpectedCapability, clear: unexpectedCapability, increment: unexpectedCapability, compareAndSet: unexpectedCapability,
      async invokeObservation<T>(operation: string, args: readonly unknown[]): Promise<T> {
        if (operation === 'read' && args.length === 0) return await observation.read() as T;
        if (operation === 'record' && args.length === 4) {
          return await observation.record(...args as Parameters<typeof observation.record>) as T;
        }
        throw new Error(`Unexpected observation operation: ${operation}`);
      },
    };
    const host: ControlHostContext = {
      signal: new AbortController().signal, storage,
      secretStore: { namespace: Redaction.name, get: unexpectedCapability, compareAndSet: unexpectedCapability, delete: unexpectedCapability },
    };
    const statsHandler = control.createControl(host).api.find(entry => entry.path === '/stats' && entry.methods.includes('GET'))!;
    const readStats = async () => {
      const request = new Request('http://localhost/stats');
      const response = await statsHandler.invoke({ ...host, request, requestSignal: request.signal });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await readStats()).toEqual({ processedRequests: 0, redactedRequests: 0, replacements: 0, reportingIncomplete: false });

    const ruleId = 'cb4eacc4-06c6-43e0-ad86-f445ee29d0cc';
    const plugin = new Redaction({ actions: [{ ruleId }] });
    let destruction: Promise<void> | undefined;
    const destroyPlugin = () => destruction ??= plugin.onDestroy();
    cleanup.unshift(destroyPlugin);
    await plugin.init({
      config: {}, storage, logger: console,
      redactionCatalog: { rules: [{ id: ruleId, name: '内部代号', type: 'literal', pattern: 'case.sensitive' }], logRuleIds: [] },
    });
    const hooks = createPluginHooks();
    plugin.register(hooks);
    const emptyPhase: PrecompiledHooks = {
      handlers: [], hooks: createPluginHooks(), hasStreamCallbacks: false, hasResponseCallbacks: false, hasInterceptCallbacks: false,
      metadata: { createdAt: 0, pluginCount: 0, pluginNames: [], scope: 'route' },
    };
    const redactedPhase: PrecompiledHooks = {
      ...emptyPhase, hooks,
      handlers: [{ pluginName: Redaction.name, config: {}, bodyRequirements: plugin.bodyRequirements.bind(plugin), register: plugin.register.bind(plugin) }],
      metadata: { ...emptyPhase.metadata, pluginCount: 1, pluginNames: [Redaction.name] },
    };
    const inbound = {
      async onResponse(response: Response) { return response; },
      async onError() {},
      async onStreamChunk(chunk: unknown) { return [chunk]; },
      async onFlushStream(chunks: unknown[]) { return chunks; },
    };
    const previousRegistry = getScopedPluginRegistry();
    cleanup.unshift(() => setScopedPluginRegistry(previousRegistry));
    setScopedPluginRegistry({
      collectRoutingConditionBodyDemand: () => 'none',
      evaluateRouteConditions: () => ({ allowed: true }),
      evaluateRoutingCondition: () => false,
      shouldIncludeRoutingCandidate: () => true,
      getPrecompiledHooks(routeId: string) {
        const routePhase = routeId === '/redacted' ? redactedPhase : emptyPhase;
        return { routePhase, routePrecompiled: routePhase, upstreamPhase: emptyPhase, servicePhase: null, globalPrecompiled: null, inbound };
      },
      runWithRequestLeases(_leases: unknown, run: () => unknown) { return run(); },
      async dispatchRequest() { return undefined; },
      getGlobalAdmissionHandlers() { return []; },
      getAttemptObservationOwners() { return []; },
    } as unknown as ScopedPluginRegistry);

    const received: { body: unknown; encoding: string | null }[] = [];
    const upstreamPath = '/v1/chat/completions';
    const upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== upstreamPath) {
          return new Response('Unexpected upstream request', { status: 400 });
        }
        received.push({ body: await request.json(), encoding: request.headers.get('content-encoding') });
        return Response.json({ object: 'chat.completion' });
      },
    });
    cleanup.unshift(() => upstream.stop(true));
    const config: AppConfig = {
      routes: ['/redacted', '/unbound'].map(path => ({
        path, path_rewrite: { [`^${path}`]: '' }, endpoints: [{ target: upstream.url.origin }],
      })),
    };
    const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleRequest(request, config) });
    cleanup.unshift(() => gateway.stop(true));

    const input = { model: 'local-test', messages: [{ role: 'user', content: 'secret case.sensitive' }] };
    const body = JSON.stringify(input);
    const redacted = await fetch(new URL(`/redacted${upstreamPath}`, gateway.url), {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: Bun.gzipSync(body),
    });
    expect(redacted.status).toBe(200);
    expect(await redacted.json()).toEqual({ object: 'chat.completion' });
    const passthrough = await fetch(new URL(`/unbound${upstreamPath}`, gateway.url), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    expect(passthrough.status).toBe(200);
    expect(await passthrough.json()).toEqual({ object: 'chat.completion' });
    expect(received).toEqual([
      { encoding: null, body: { ...input, messages: [{ role: 'user', content: 'secret [REDACTED]' }] } },
      { encoding: null, body: input },
    ]);
    await destroyPlugin();
    expect(await readStats()).toEqual({ processedRequests: 1, redactedRequests: 1, replacements: 1, reportingIncomplete: false });
  } catch (error) {
    errors.push(error);
  } finally {
    for (const release of cleanup) {
      try { await release(); } catch (error) { if (!errors.includes(error)) errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Request redaction integration failed');
});

test('redacts on a service binding and cascades route rules into the service phase', async () => {
  const runtime = await createDataPlaneRuntime();
  const cleanup: Array<() => unknown> = [() => runtime.close()];
  const errors: unknown[] = [];
  try {
    const { createPluginHooks } = await import('../../../../packages/core/src/hooks');
    const { getScopedPluginRegistry, setScopedPluginRegistry } = await import('../../../../packages/core/src/scoped-plugin-registry');
    const { handleRequest } = await import('../../../../packages/core/src/worker/request/handler');
    const { default: Redaction } = await import('../../server');
    const { default: control, createObservationAdapter } = await import('../../server/control');
    const db = new Database(runtime.dataPlaneAccessDb, { strict: true });
    cleanup.unshift(() => db.close());
    const observation = createObservationAdapter({ withDatabase: run => run(db) });
    const storage: PluginStorage = {
      get: unexpectedCapability, set: unexpectedCapability, delete: unexpectedCapability,
      keys: unexpectedCapability, clear: unexpectedCapability, increment: unexpectedCapability, compareAndSet: unexpectedCapability,
      async invokeObservation<T>(operation: string, args: readonly unknown[]): Promise<T> {
        if (operation === 'read' && args.length === 0) return await observation.read() as T;
        if (operation === 'record' && args.length === 4) {
          return await observation.record(...args as Parameters<typeof observation.record>) as T;
        }
        throw new Error(`Unexpected observation operation: ${operation}`);
      },
    };
    const host: ControlHostContext = {
      signal: new AbortController().signal, storage,
      secretStore: { namespace: Redaction.name, get: unexpectedCapability, compareAndSet: unexpectedCapability, delete: unexpectedCapability },
    };
    const statsHandler = control.createControl(host).api.find(entry => entry.path === '/stats' && entry.methods.includes('GET'))!;
    const readStats = async () => {
      const request = new Request('http://localhost/stats');
      const response = await statsHandler.invoke({ ...host, request, requestSignal: request.signal });
      expect(response.status).toBe(200);
      return response.json();
    };

    // Each binding receives only the definitions it references and carries its own ordered actions.
    const routeRule: RedactionRule = { id: '3f2a9c14-5b6d-4e7f-9a80-1c2d3e4f5a61', name: 'route', type: 'literal', pattern: 'route.secret' };
    const serviceRule: RedactionRule = { id: '7b8c9d0e-1f2a-4b3c-8d4e-5f60718293a4', name: 'service', type: 'literal', pattern: 'service.secret' };
    const routePlugin = new Redaction({ actions: [{ ruleId: routeRule.id, replacement: 'service.secret' }] });
    const servicePlugin = new Redaction({ actions: [{ ruleId: serviceRule.id, replacement: '[SVC]' }] });
    let destruction: Promise<void[]> | undefined;
    const destroyPlugins = () => destruction ??= Promise.all([routePlugin.onDestroy(), servicePlugin.onDestroy()]);
    cleanup.unshift(destroyPlugins);
    await routePlugin.init({ config: {}, storage, logger: console, redactionCatalog: { rules: [routeRule], logRuleIds: [] } });
    await servicePlugin.init({ config: {}, storage, logger: console, redactionCatalog: { rules: [serviceRule], logRuleIds: [] } });
    const emptyPhase: PrecompiledHooks = {
      handlers: [], hooks: createPluginHooks(), hasStreamCallbacks: false, hasResponseCallbacks: false, hasInterceptCallbacks: false,
      metadata: { createdAt: 0, pluginCount: 0, pluginNames: [], scope: 'route' },
    };
    const phaseFor = (plugin: InstanceType<typeof Redaction>, scope: 'route' | 'service'): PrecompiledHooks => {
      const hooks = createPluginHooks();
      plugin.register(hooks);
      return {
        ...emptyPhase, hooks,
        handlers: [{ pluginName: Redaction.name, config: {}, bodyRequirements: plugin.bodyRequirements.bind(plugin), register: plugin.register.bind(plugin) }],
        metadata: { ...emptyPhase.metadata, pluginCount: 1, pluginNames: [Redaction.name], scope },
      };
    };
    const routePhase = phaseFor(routePlugin, 'route');
    const servicePhase = phaseFor(servicePlugin, 'service');
    const inbound = {
      async onResponse(response: Response) { return response; },
      async onError() {},
      async onStreamChunk(chunk: unknown) { return [chunk]; },
      async onFlushStream(chunks: unknown[]) { return chunks; },
    };
    const previousRegistry = getScopedPluginRegistry();
    cleanup.unshift(() => setScopedPluginRegistry(previousRegistry));
    setScopedPluginRegistry({
      collectRoutingConditionBodyDemand: () => 'none',
      evaluateRouteConditions: () => ({ allowed: true }),
      evaluateRoutingCondition: () => false,
      shouldIncludeRoutingCandidate: () => true,
      getPrecompiledHooks(routeId: string, _upstreamId?: string, serviceName?: string | readonly string[]) {
        const serviceNames = typeof serviceName === 'string' ? [serviceName] : [...(serviceName ?? [])];
        const servicePhases = serviceNames.filter(name => name === 'svc-redacted').map(() => servicePhase);
        const routePrecompiled = routeId === '/cascade' ? routePhase : emptyPhase;
        return {
          routePhase: routePrecompiled, routePrecompiled, upstreamPhase: emptyPhase,
          servicePhase: servicePhases.at(-1) ?? null, servicePhases, globalPrecompiled: null, inbound,
        };
      },
      runWithRequestLeases(_leases: unknown, run: () => unknown) { return run(); },
      async dispatchRequest() { return undefined; },
      getGlobalAdmissionHandlers() { return []; },
      getAttemptObservationOwners() { return []; },
    } as unknown as ScopedPluginRegistry);

    const received: unknown[] = [];
    const upstreamPath = '/v1/chat/completions';
    const upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== upstreamPath) {
          return new Response('Unexpected upstream request', { status: 400 });
        }
        received.push(await request.json());
        return Response.json({ object: 'chat.completion' });
      },
    });
    cleanup.unshift(() => upstream.stop(true));
    const reference = (route: string, service: string) => ({
      id: `ref-${route.slice(1)}`, position: 0, service_id: service, weight: 100, priority: 1, is_disabled: false,
    });
    const config: AppConfig = {
      services: [
        { id: 'svc-redacted', name: 'svc-redacted', endpoints: [{ target: upstream.url.origin }] },
        { id: 'svc-unbound', name: 'svc-unbound', endpoints: [{ target: upstream.url.origin }] },
      ],
      routes: [
        { path: '/svc-only', path_rewrite: { '^/svc-only': '' }, service_references: [reference('/svc-only', 'svc-redacted')] },
        { path: '/cascade', path_rewrite: { '^/cascade': '' }, service_references: [reference('/cascade', 'svc-redacted')] },
        { path: '/svc-unbound', path_rewrite: { '^/svc-unbound': '' }, service_references: [reference('/svc-unbound', 'svc-unbound')] },
      ],
    };
    const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleRequest(request, config) });
    cleanup.unshift(() => gateway.stop(true));

    const send = async (route: string, content: string) => {
      const response = await fetch(new URL(`${route}${upstreamPath}`, gateway.url), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'local-test', messages: [{ role: 'user', content }] }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ object: 'chat.completion' });
    };

    await send('/svc-only', 'token service.secret');
    await send('/cascade', 'token route.secret');
    await send('/svc-unbound', 'token service.secret');
    expect(received).toEqual([
      { model: 'local-test', messages: [{ role: 'user', content: 'token [SVC]' }] },
      { model: 'local-test', messages: [{ role: 'user', content: 'token [SVC]' }] },
      { model: 'local-test', messages: [{ role: 'user', content: 'token service.secret' }] },
    ]);
    await destroyPlugins();
    expect(await readStats()).toEqual({ processedRequests: 3, redactedRequests: 3, replacements: 3, reportingIncomplete: false });
  } catch (error) {
    errors.push(error);
  } finally {
    for (const release of cleanup) {
      try { await release(); } catch (error) { if (!errors.includes(error)) errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Request redaction service-scope integration failed');
});
