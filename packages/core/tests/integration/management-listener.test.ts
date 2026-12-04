import { describe, expect, test, spyOn } from 'bun:test';
import { logger } from '../../src/logger';
import { createManagementListener, handleManagementRequest, mergeManagementRequestSignals } from '../../src/management-listener';
import { closeForNormalShutdown } from '../../src/master-runtime/runtime-cleanup';
import type { MasterRuntimeOptions } from '../../src/master-runtime/runtime-contracts';
import { PLUGIN_STORAGE_RPC_PATH } from '../../src/data-admission/rpc';

function request(path: string): Request {
  return new Request(`http://management.test${path}`);
}

describe('management listener routing', () => {
  test('rejects the removed business transport on master control', async () => {
    let controlCalls = 0;
    const response = await handleManagementRequest(request('/__bungee/internal/plugin-control/v1'), {
      profile: 'master-control',
      controlApi: { async handle() { controlCalls += 1; return null; } },
    });

    expect(response.status).toBe(404);
    expect(controlCalls).toBe(0);
  });

  test('returns a fixed 404 for the internal path when no plugin control handler exists', async () => {
    let controlCalls = 0;
    const response = await handleManagementRequest(request('/__bungee/internal/plugin-control/v1'), {
      profile: 'management',
      controlApi: { async handle() { controlCalls += 1; return new Response('control'); } },
    });

    expect(response.status).toBe(404);
    expect(controlCalls).toBe(0);
  });

  test('returns a local 404 for /v1/data', async () => {
    const response = await handleManagementRequest(request('/v1/data'), {
      profile: 'management',
      controlApi: { async handle() { return null; } },
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });

  test('runs health before the control API', async () => {
    let controlCalls = 0;
    const response = await handleManagementRequest(request('/health'), {
      profile: 'management',
      health: () => ({live:true,management:true,data:false,degraded:true}),
      controlApi: { async handle() { controlCalls += 1; return null; } },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'degraded',live:true,management:true,data:false,degraded:true });
    expect(controlCalls).toBe(0);
  });

  test('runs the master UI handler after the control API', async () => {
    const calls: string[] = [];
    const response = await handleManagementRequest(request('/'), {
      profile: 'management',
      controlApi: { async handle() { calls.push('control'); return null; } },
      masterUIHandler: async () => { calls.push('ui'); return new Response('<html>'); },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<html>');
    expect(calls).toEqual(['control', 'ui']);
  });

  test.each(['/api/unknown', '/api/unknown/sub'])('returns JSON 404 for %s without invoking the UI handler',
    async (path) => {
      let uiCalls = 0;
      const response = await handleManagementRequest(request(path), {
        profile: 'management',
        controlApi: { async handle() { return Response.json({ error: 'not_found' }, { status: 404 }); } },
        masterUIHandler: async () => { uiCalls += 1; return new Response('<html>'); },
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
      expect(uiCalls).toBe(0);
    });

  test('rejects the removed /__ui alias', async () => {
    const response = await handleManagementRequest(request('/__ui/apiary'), {
      profile: 'management',
      controlApi: { async handle() { return null; } },
      masterUIHandler: async () => new Response('<html>'),
    });

    expect(response.status).toBe(404);
  });

  test('management profile keeps control routes off the public listener', async () => {
    const calls: string[] = [];
    const options = {
      profile: 'management' as const,
      controlApi: { async handle() { calls.push('api'); return null; } },
      daemonControl: { accepted: false, async handle() { calls.push('daemon'); return new Response('internal'); } },
      masterUIHandler: async () => { calls.push('ui'); return null; },
    };
    expect((await handleManagementRequest(request('/__bungee/internal/plugin-control/v1'), options)).status).toBe(404);
    expect((await handleManagementRequest(request('/__bungee/internal/daemon/shutdown'), options)).status).toBe(404);
    expect((await handleManagementRequest(request('/__ui/'), options)).status).toBe(404);
    expect(calls).toEqual([]);
  });

  test('master-control profile rejects removed business transport', async () => {
    const options = {
      profile: 'master-control' as const,
      controlApi: { async handle() { return new Response('api'); } },
      daemonControl: { accepted: false, async handle() { return new Response('daemon'); } },
    };
    expect((await handleManagementRequest(request('/__bungee/internal/plugin-control/v1'), options)).status).toBe(404);
    expect((await handleManagementRequest(request('/api/config'), options)).status).toBe(404);
    expect((await handleManagementRequest(request('/health'), options)).status).toBe(404);
  });

  test('master control dispatches only the exact signed storage path', async () => {
    const calls: string[] = [];
    const options = {profile:'master-control' as const,controlApi:{async handle(value:Request){calls.push(new URL(value.url).pathname);return new Response('storage');}}};
    const accepted = await handleManagementRequest(request(PLUGIN_STORAGE_RPC_PATH),options);
    expect(await accepted.text()).toBe('storage');
    for (const path of [PLUGIN_STORAGE_RPC_PATH+'/',PLUGIN_STORAGE_RPC_PATH+'/other','/__bungee/internal/plugin-storage/%76%31','/__bungee/internal/plugin-control/v1','/api/config','/health']) {
      expect((await handleManagementRequest(request(path),options)).status).toBe(404);
    }
    expect(calls).toEqual([PLUGIN_STORAGE_RPC_PATH]);
    expect((await handleManagementRequest(request(PLUGIN_STORAGE_RPC_PATH),{...options,profile:'management'})).status).toBe(404);
    expect(calls).toEqual([PLUGIN_STORAGE_RPC_PATH]);
  });
});

test('merges an already-aborted request signal without retaining fallback listeners', () => {
  const shutdown = new AbortController();
  const merged = mergeManagementRequestSignals(AbortSignal.abort('client cancelled'), shutdown.signal);
  expect(merged.signal.aborted).toBeTrue();
  merged.dispose();
});

test('handler rejections return safe JSON and release their request lifetime',async()=>{
  const diagnostic=spyOn(logger,'error').mockImplementation(()=>{});
  let signal:AbortSignal|undefined;
  let unavailable=false;
  const listener=createManagementListener({
    profile:'management',hostname:'127.0.0.1',port:0,shutdownTimeoutMs:25,
    controlApi:{async handle(request){
      signal=request.signal;
      throw Object.assign(new Error('private query and credentials'),unavailable?{code:'observability_unavailable'}:{});
    }},
  });
  listener.start();listener.ready();
  try {
    for(const status of [500,503]){
      unavailable=status===503;
      const response=await fetch(`http://127.0.0.1:${listener.port}/api/logs`);
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({error:unavailable?'observability_unavailable':'internal_server_error'});
      expect(diagnostic.mock.calls.at(-1)).toEqual([
        {code:unavailable?'observability_unavailable':'internal_server_error',status},
        'management_request_failed',
      ]);
    }
    expect(diagnostic).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/private|query|credentials/);
    diagnostic.mockImplementation(()=>{throw new Error('logger failed');});
    const response=await fetch(`http://127.0.0.1:${listener.port}/api/logs`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:'observability_unavailable'});
    await listener.stop();
    expect(signal!.aborted).toBe(false);
  } finally {diagnostic.mockRestore();await listener.stop();}
});

test('the real management server extends idle time only for the cleanup POST', async () => {
  const timeouts: { method: string; path: string; seconds: number }[] = [];
  const nativeServe = Bun.serve;
  const serve = spyOn(Bun, 'serve').mockImplementation(new Proxy(nativeServe, {
    apply(target, thisArg, args) {
      const server = Reflect.apply(target, thisArg, args);
      const timeout = server.timeout.bind(server);
      server.timeout = (request: Request, seconds: number) => {
        timeouts.push({ method: request.method, path: new URL(request.url).pathname, seconds });
        timeout(request, seconds);
      };
      return server;
    },
  }));
  const listener = createManagementListener({
    profile: 'management', hostname: '127.0.0.1', port: 0,
    controlApi: {
      async handle(request) {
        return Response.json({ method: request.method, path: new URL(request.url).pathname });
      },
    },
  });
  try {
    listener.start();
    listener.ready();
    for (const [method, path] of [
      ['GET', '/api/logs/cleanup'],
      ['GET', '/api/logs/cleanup/config'],
      ['POST', '/api/logs/cleanup/other'],
      ['POST', '/api/logs/cleanup'],
    ]) {
      const response = await fetch(`http://127.0.0.1:${listener.port}${path}`, { method });
      expect(await response.json()).toEqual({ method, path });
    }
    expect(timeouts).toEqual([{ method: 'POST', path: '/api/logs/cleanup', seconds: 125 }]);
  } finally {
    serve.mockRestore();
    await listener.stop();
  }
});

test('forces a long-lived management stream to settle within its shutdown grace period', async () => {
  let aborted = false;
  const events: string[] = [];
  const listener = createManagementListener({ profile: 'management',
    hostname: '127.0.0.1',
    port: 0,
    shutdownTimeoutMs: 25,
    controlApi: { async handle() { return null; } },
    masterUIHandler: async (request) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: connected\n\n'));
        request.signal.addEventListener('abort', () => {
          aborted = true;
        }, { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  listener.start();
  listener.ready();
  const response = await fetch(`http://127.0.0.1:${listener.port}/stream`);
  expect(response.status).toBe(200);
  await response.body!.getReader().read();

  const started = Date.now();
  const errors = await closeForNormalShutdown({
    workerCount: 1,
    publicListener: listener,
    alwaysClose: async () => { events.push('stats.close'); },
    repository: { getSnapshot() { throw new Error('unused'); }, close() { events.push('repository.close'); } },
    coordinator: { async recoverAndPublish() { return null; }, async startCurrent() { throw new Error('unused'); } },
    publicationTasks: { async stop() { events.push('publication.stop'); } },
    admission: { prepare() { throw new Error('unused'); }, adoptCommitted() {}, snapshot() { return []; }, clear() { events.push('admission.clear'); } },
    workerPool: {
      pids() { return []; }, owns() { return false; }, subscribeExit() { return () => undefined; },
      subscribeUnavailable() { return () => undefined; }, markCommitted() {}, disconnectAll() {},
      async shutdownAll() { events.push('workers.shutdown'); return []; },
    },
    instanceLock: { async release() { events.push('lock.release'); } },
    onWorkerUnavailable() {},
  } as unknown as MasterRuntimeOptions, null, Promise.resolve());
  expect(Date.now() - started).toBeLessThan(500);
  expect(aborted).toBeTrue();
  expect(errors).toEqual([]);
  expect(events.indexOf('workers.shutdown')).toBeLessThan(events.indexOf('stats.close'));
});

test('retains the instance lock when management listener stop is unconfirmed', async () => {
  const events: string[] = [];
  const errors = await closeForNormalShutdown({
    workerCount: 1,
    publicListener: {
      port: null, start() {}, stopAccepting() { events.push('listener.reject'); },
      async stop() { events.push('listener.stop'); throw new Error('force stop failed'); },
    },
    alwaysClose: async () => { events.push('stats.close'); },
    repository: { getSnapshot() { throw new Error('unused'); }, close() { events.push('repository.close'); } },
    coordinator: { async recoverAndPublish() { return null; }, async startCurrent() { throw new Error('unused'); } },
    publicationTasks: { async stop() { events.push('publication.stop'); } },
    admission: { prepare() { throw new Error('unused'); }, adoptCommitted() {}, snapshot() { return []; }, clear() { events.push('admission.clear'); } },
    workerPool: {
      pids() { return []; }, owns() { return false; }, subscribeExit() { return () => undefined; },
      subscribeUnavailable() { return () => undefined; }, markCommitted() {}, disconnectAll() {},
      async shutdownAll() { events.push('workers.shutdown'); return []; },
    },
    instanceLock: { async release() { events.push('lock.release'); } },
    onWorkerUnavailable() {},
  } as unknown as MasterRuntimeOptions, null, Promise.resolve());

  expect(errors.length).toBeGreaterThan(0);
  expect(events).toContain('stats.close');
  expect(events).toContain('workers.shutdown');
  expect(events).toContain('repository.close');
  expect(events).not.toContain('lock.release');
});

test('rejects new management requests before a hanging beforeStop settles', async () => {
  const listener = createManagementListener({ profile: 'management',
    hostname: '127.0.0.1', port: 0,
    controlApi: { async handle() { return new Response('stats'); } },
  });
  listener.start();
  listener.ready();
  let releaseBeforeStop: () => void = () => { throw new Error('beforeStop was not entered'); };
  const cleanup = closeForNormalShutdown({
    workerCount: 1,
    publicListener: listener,
    repository: { getSnapshot() { throw new Error('unused'); }, close() {} },
    coordinator: { async recoverAndPublish() { return null; }, async startCurrent() { throw new Error('unused'); } },
    publicationTasks: { async stop() {} },
    admission: { prepare() { throw new Error('unused'); }, adoptCommitted() {}, snapshot() { return []; }, clear() {} },
    workerPool: {
      pids() { return []; }, owns() { return false; }, subscribeExit() { return () => undefined; },
      subscribeUnavailable() { return () => undefined; }, markCommitted() {}, disconnectAll() {}, async shutdownAll() { return []; },
    },
    instanceLock: { async release() {} },
    onWorkerUnavailable() {},
    ancillary: {
      beforeStop() { return new Promise<void>((resolve) => { releaseBeforeStop = resolve; }); },
      closeForNormalShutdown() {},
    },
  } as unknown as MasterRuntimeOptions, null, Promise.resolve());

  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseBeforeStop();
  expect(await cleanup).toEqual([]);
});

test('binds closed and returns 503 until explicitly ready', async () => {
  const listener = createManagementListener({ profile: 'management',
    hostname: '127.0.0.1',
    port: 0,
    controlApi: { async handle() { return new Response('unexpected'); } },
  });
  listener.start();
  try {
    if (listener.port === null) throw new Error('listener did not bind');
    const beforeReady = await fetch(`http://127.0.0.1:${listener.port}/health`);
    expect(beforeReady.status).toBe(503);
    listener.ready();
    const afterReady = await fetch(`http://127.0.0.1:${listener.port}/health`);
    expect(afterReady.status).toBe(200);
  } finally {
    await listener.stop();
  }
});

test('fails deterministically when the management port is occupied', async () => {
  const occupied = createManagementListener({ profile: 'management', hostname: '127.0.0.1', port: 0, controlApi: { async handle() { return null; } } });
  occupied.start();
  const port = occupied.port;
  if (port === null) throw new Error('occupied listener did not bind');
  const contender = createManagementListener({ profile: 'management', hostname: '127.0.0.1', port, controlApi: { async handle() { return null; } } });
  try {
    expect(() => contender.start()).toThrow();
  } finally {
    await contender.stop();
    await occupied.stop();
  }
});

test('propagates an original request cancellation to a waiting forwarded request', async () => {
  const original = new AbortController();
  const shutdown = new AbortController();
  const merged = mergeManagementRequestSignals(original.signal, shutdown.signal);
  const forwarded = new Request('http://management.test/api/stats', { signal: merged.signal });
  const aborted = new Promise<void>((resolve) => forwarded.signal.addEventListener('abort', () => resolve(), { once: true }));

  original.abort('client cancelled');
  await aborted;
  expect(forwarded.signal.aborted).toBeTrue();
  merged.dispose();
});
