import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppConfig } from '@jeffusion/bungee-types';
import type { FinallyContext, StreamChunkContext } from '../../../src/hooks';
const { createPluginHooks } = await import('../../../src/hooks');
import type { PhaseAwareHooks, PrecompiledHooks, ScopedPluginRegistry } from '../../../src/scoped-plugin-registry';
const { setScopedPluginRegistry } = await import('../../../src/scoped-plugin-registry');
const { handleRequest } = await import('../../../src/worker/request/handler');
const { createRuntimeStateStore } = await import('../../../src/worker/state/runtime-state');
const runtimeState = createRuntimeStateStore();

const originalFetch = global.fetch;

interface FinallyRecord {
  success: boolean;
  statusCode?: number;
  latencyMs: number;
  requestId: string;
  routeId?: string;
  upstreamId?: string;
}

function createPrecompiledHooks(options?: {
  onFinally?: (ctx: FinallyContext) => void | Promise<void>;
  onStreamChunk?: (chunk: any, ctx: StreamChunkContext) => any[] | Promise<any[]>;
  onFlushStream?: (chunks: any[], ctx: StreamChunkContext) => any[] | Promise<any[]>;
}): PrecompiledHooks {
  const hooks = createPluginHooks();

  if (options?.onStreamChunk) {
    hooks.onStreamChunk.tapPromise({ name: 'test-stream-chunk', stage: 0 }, async (chunk, ctx) => {
      return await options.onStreamChunk!(chunk, ctx);
    });
  }

  if (options?.onFlushStream) {
    hooks.onFlushStream.tapPromise({ name: 'test-flush-stream' }, async (chunks, ctx) => {
      return await options.onFlushStream!(chunks, ctx);
    });
  }

  if (options?.onFinally) {
    hooks.onFinally.tapPromise({ name: 'test-finally' }, async (ctx) => {
      await options.onFinally!(ctx);
    });
  }

  return {
    handlers: [{pluginName:'test-plugin',config:{},bodyRequirements(){return {request:'none',response:options?.onStreamChunk || options?.onFlushStream ? ['sse-json'] : []};},register(){}}],
    hooks,
    hasInterceptCallbacks: false,
    hasResponseCallbacks: false,
    hasStreamCallbacks: hooks.onStreamChunk.hasCallbacks() || hooks.onFlushStream.hasCallbacks(),
    metadata: {
      createdAt: Date.now(),
      pluginCount: 1,
      pluginNames: ['test-plugin'],
      scope: 'test',
    },
  };
}

function installPrecompiledHooks(precompiledHooks: PrecompiledHooks): void {
  const phaseAwareHooks: PhaseAwareHooks = {
    routePhase: precompiledHooks,
    servicePhase: null,
    upstreamPhase: createPrecompiledHooks(),
    globalPrecompiled: null,
    routePrecompiled: precompiledHooks,
    inbound: {
      onResponse: async (res, ctx) => await precompiledHooks.hooks.onResponse.promise(res, ctx),
      onStreamChunk: async (chunk, ctx) => await precompiledHooks.hooks.onStreamChunk.promise(chunk, ctx),
      onFlushStream: async (chunks, ctx) => await precompiledHooks.hooks.onFlushStream.promise(chunks, ctx),
      onError: async (ctx) => { await precompiledHooks.hooks.onError.promise(ctx); },
    },
  };

  setScopedPluginRegistry({
    collectRoutingConditionBodyDemand: () => 'none',
    evaluateRouteConditions: () => ({ allowed: true }),
    evaluateRoutingCondition: () => false,
    shouldIncludeRoutingCandidate: () => true,
    runWithRequestLeases<T>(_leases: ReadonlyMap<string, () => void>, run: () => T): T { return run(); },
    async dispatchRequest() { return undefined; },
    getPrecompiledHooks: () => phaseAwareHooks,
  } as unknown as ScopedPluginRegistry);
}

function createBaseConfig(): AppConfig {
  return {
    routes: [
      {
        path: '/api',
        endpoints: [
          { id: 'primary', target: 'http://primary.test' },
        ],
      },
    ],
  };
}

function setFetchMock(mock: (...args: any[]) => Promise<Response>): void {
  global.fetch = mock as typeof fetch;
}

function createSSEStream(chunks: string[], options?: { error?: Error }): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }

      if (options?.error) {
        controller.error(options.error);
        return;
      }

      controller.close();
    },
  });
}

beforeEach(() => {
  runtimeState.cleanup();
  setScopedPluginRegistry(null);
  global.fetch = originalFetch;
});

afterEach(() => {
  runtimeState.cleanup();
  setScopedPluginRegistry(null);
  global.fetch = originalFetch;
});

describe('plugin onFinally lifecycle', () => {
  test('在非流式成功响应时只触发一次 finally，并带上完整上下文', async () => {
    const records: FinallyRecord[] = [];
    installPrecompiledHooks(createPrecompiledHooks({
      onFinally: (ctx) => {
        records.push({
          success: ctx.success,
          statusCode: ctx.statusCode,
          latencyMs: ctx.latencyMs,
          requestId: ctx.requestId,
          routeId: ctx.routeId,
          upstreamId: ctx.upstreamId,
        });
      },
    }));

    setFetchMock(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const config = createBaseConfig();
    runtimeState.initialize(config);

    const response = await handleRequest(new Request('http://localhost:8088/api/success'), config, { runtimeState });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      statusCode: 200,
      routeId: '/api',
      upstreamId: 'primary',
    });
    expect(records[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(records[0]?.requestId).toBeTruthy();
  });

  test('在流式成功结束时先 flush 再 finally，且 finally 不会重复触发', async () => {
    const events: string[] = [];
    const records: FinallyRecord[] = [];
    installPrecompiledHooks(createPrecompiledHooks({
      onStreamChunk: async (chunk) => [chunk],
      onFlushStream: async (chunks) => {
        events.push('flush');
        return chunks;
      },
      onFinally: (ctx) => {
        events.push('finally');
        records.push({
          success: ctx.success,
          statusCode: ctx.statusCode,
          latencyMs: ctx.latencyMs,
          requestId: ctx.requestId,
          routeId: ctx.routeId,
          upstreamId: ctx.upstreamId,
        });
      },
    }));

    setFetchMock(async () => new Response(
      createSSEStream([
        'data: {"type":"message_start"}\n\n',
        'data: [DONE]\n\n',
      ]),
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }
    ));

    const config = createBaseConfig();
    runtimeState.initialize(config);

    const request = new Request('http://localhost:8088/api/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    });

    let completion: Promise<unknown> | undefined;
    const response = await handleRequest(request, config, { runtimeState, onCompletion: value => { completion = value; } });
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText.includes('data: [DONE]')).toBeTrue();
    expect(completion).toBeDefined();
    await completion;

    expect(events).toEqual(['flush', 'finally']);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      statusCode: 200,
      routeId: '/api',
      upstreamId: 'primary',
    });
  });

  test('在流中断时仍触发 finally，并标记为失败', async () => {
    const records: FinallyRecord[] = [];
    installPrecompiledHooks(createPrecompiledHooks({
      onStreamChunk: async (chunk) => [chunk],
      onFinally: (ctx) => {
        records.push({
          success: ctx.success,
          statusCode: ctx.statusCode,
          latencyMs: ctx.latencyMs,
          requestId: ctx.requestId,
          routeId: ctx.routeId,
          upstreamId: ctx.upstreamId,
        });
      },
    }));

    setFetchMock(async () => new Response(
      createSSEStream([
        'data: {"type":"message_start"}\n\n',
      ], { error: new Error('upstream stream aborted') }),
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }
    ));

    const config = createBaseConfig();
    runtimeState.initialize(config);

    const request = new Request('http://localhost:8088/api/stream-abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stream: true }),
    });

    const response = await handleRequest(request, config, { runtimeState });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: false,
      statusCode: 200,
      routeId: '/api',
      upstreamId: 'primary',
    });
  });

  test('在 failover 后最终成功时只对最终成功的请求触发一次 finally', async () => {
    const records: FinallyRecord[] = [];
    installPrecompiledHooks(createPrecompiledHooks({
      onFinally: (ctx) => {
        records.push({
          success: ctx.success,
          statusCode: ctx.statusCode,
          latencyMs: ctx.latencyMs,
          requestId: ctx.requestId,
          routeId: ctx.routeId,
          upstreamId: ctx.upstreamId,
        });
      },
    }));

    setFetchMock(async (input) => {
      const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
      if (url.includes('primary.test')) {
        return new Response(JSON.stringify({ error: 'retry-me' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ upstream: 'secondary' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const config: AppConfig = {
      services: [
        {
          id:'api-service', name: 'api-service',
          failover: {
            enabled: true,
            retry_on: [503],
          },
          endpoints: [
            { id: 'primary', target: 'http://primary.test' },
            { id: 'secondary', target: 'http://secondary.test' },
          ],
        },
      ],
      routes: [
        {
          path: '/api',
          service_references:[{id:'ref-'+('api-service'),service_id:'api-service',position:0,weight:100,priority:1,is_disabled:false}],
        },
      ],
    };
    runtimeState.initialize(config);

    let completion: Promise<unknown> | undefined;
    const response = await handleRequest(new Request('http://localhost:8088/api/failover'), config, { runtimeState, onCompletion: value => { completion = value; } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ upstream: 'secondary' });
    expect(completion).toBeDefined();
    await completion;

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      statusCode: 200,
      routeId: '/api',
      upstreamId: 'secondary',
    });
  });

  test('在异常返回 503 时也会触发 finally', async () => {
    const records: FinallyRecord[] = [];
    installPrecompiledHooks(createPrecompiledHooks({
      onFinally: (ctx) => {
        records.push({
          success: ctx.success,
          statusCode: ctx.statusCode,
          latencyMs: ctx.latencyMs,
          requestId: ctx.requestId,
          routeId: ctx.routeId,
          upstreamId: ctx.upstreamId,
        });
      },
    }));

    setFetchMock(async () => {
      throw new Error('socket hang up');
    });

    const config: AppConfig = {
      services: [
        {
          id:'api-service', name: 'api-service',
          failover: {
            enabled: true,
          },
          endpoints: [
            { id: 'primary', target: 'http://primary.test' },
          ],
        },
      ],
      routes: [
        {
          path: '/api',
          service_references:[{id:'ref-'+('api-service'),service_id:'api-service',position:0,weight:100,priority:1,is_disabled:false}],
        },
      ],
    };
    runtimeState.initialize(config);

    const response = await handleRequest(new Request('http://localhost:8088/api/error'), config, { runtimeState });
    expect(response.status).toBe(503);

    const payload = await response.json();
    expect(payload).toEqual({ error: 'Service Unavailable' });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: false,
      statusCode: 503,
      routeId: '/api',
      upstreamId: 'primary',
    });
  });
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
