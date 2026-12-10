import { describe, expect, test } from 'bun:test';
import { generateWorkerTransportSecret } from '../../src/config-worker/private-transport';
import {
  INTERNAL_SERVING_TARGET_HEADER,
  INTERNAL_SERVING_TARGET_MAC_HEADER,
  getTrustedServingTarget,
  restoreWorkerTransportRequest,
  type TrustedServingTarget,
} from '../../src/config-worker/private-transport';
import { admissionSetRetiredId, IngressAdmissionRegistry, AdmissionRegistryError, parseAdmissionSet, type AdmissionSet } from '../../src/ingress';
import { createIngressPublicListener } from '../../src/public-listener';
import { createWebSocketBridge } from '../../src/websocket';

const generation = '90000000-0000-4000-8000-000000000001';
const hash = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const catalog = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;

function admission(sequence: number, revision = sequence): AdmissionSet {
  return {
    master_generation: generation,
    websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: sequence,
    revision,
    content_hash: hash,
    plugin_catalog_hash: catalog,
    workers: [0, 1].map((slot) => ({
      master_generation: generation,
      worker_instance_id: `91000000-0000-4000-8000-${String(slot + 1).padStart(12, '0')}`,
      boot_nonce: `92000000-0000-4000-8000-${String(slot + 1).padStart(12, '0')}`,
      worker_slot: slot,
      private_port: 40_000 + slot,
    })),
  };
}

describe('ingress admission set and registry', () => {
  test('requires an exact boolean logging capability matching its artifact and switches it only at commit', () => {
    const registry = new IngressAdmissionRegistry();
    const enabled = { ...admission(1), request_log_collector_entry: new URL('../../../../plugins/request-logs/ingress/index.ts', import.meta.url).pathname };
    expect(registry.requestLoggingEnabled).toBe(false);
    expect(() => registry.prepare(enabled)).toThrow(AdmissionRegistryError);
    expect(() => registry.prepare(admission(1), 1000, true)).toThrow(AdmissionRegistryError);
    expect(() => registry.prepare(enabled, 1000, 'true' as unknown as boolean)).toThrow(AdmissionRegistryError);
    registry.prepare(enabled, 1000, true);
    expect(registry.requestLoggingEnabled).toBe(false);
    registry.commit(enabled);
    expect(registry.requestLoggingEnabled).toBe(true);
    const disabled = admission(2);
    registry.prepare(disabled);
    expect(registry.requestLoggingEnabled).toBe(true);
    registry.commit(disabled);
    expect(registry.requestLoggingEnabled).toBe(false);
  });

  test('strictly parses, sorts, and deep freezes a complete set', () => {
    const parsed = parseAdmissionSet(admission(1));
    expect(Object.isFrozen(parsed)).toBeTrue();
    expect(Object.isFrozen(parsed.workers)).toBeTrue();
    expect(Object.isFrozen(parsed.workers[0])).toBeTrue();
    expect(parseAdmissionSet({ ...admission(1), websocket_max_connections: null }).websocket_max_connections).toBeNull();
    for (const value of [undefined, 0, -1, 1.5, 2147483648, '512', true]) {
      expect(() => parseAdmissionSet({ ...admission(1), websocket_max_connections: value })).toThrow();
    }
    for (const value of [undefined, null, 0, -1, 1.5, 2147483648, '16']) {
      expect(() => parseAdmissionSet({ ...admission(1), websocket_max_message_bytes: value })).toThrow();
    }
    expect(() => parseAdmissionSet({ ...admission(1), extra: true })).toThrow();
    expect(() => parseAdmissionSet({ ...admission(1), workers: [admission(1).workers[0], { ...admission(1).workers[1], worker_slot: 2 }] })).toThrow();
    expect(() => parseAdmissionSet({ ...admission(1), workers: [{ ...admission(1).workers[0], master_generation: '90000000-0000-4000-8000-000000000002' }, admission(1).workers[1]] })).toThrow();
  });

  test('prepare does not cut traffic, commit is exact and retires the old active set', () => {
    const registry = new IngressAdmissionRegistry();
    const first = admission(1);
    const second = admission(2);
    registry.prepare(first);
    expect(registry.select()).toBeNull();
    expect(registry.status().prepared?.admission_sequence).toBe(1);
    registry.prepare(second);
    expect(registry.status().prepared?.admission_sequence).toBe(2);
    expect(() => registry.prepare(first)).toThrow(AdmissionRegistryError);
    registry.abort(second);
    registry.prepare(first);
    registry.commit(first);
    expect(registry.select()?.private_port).toBe(40_000);
    registry.prepare(second);
    expect(registry.select()?.private_port).toBe(40_001);
    registry.commit(second);
    expect(registry.status().retired.map((set) => set.admission_sequence)).toEqual([1]);
    expect(registry.select()?.private_port).toBe(40_000);
  });

  test('supports exact prepare idempotency, abort, and rejects stale or mixed identity', () => {
    const registry = new IngressAdmissionRegistry();
    const first = admission(1);
    expect(registry.prepare(first)).toEqual(registry.prepare(first));
    registry.abort(first);
    expect(() => registry.abort(first)).not.toThrow();
    expect(registry.status().prepared).toBeNull();
    registry.prepare(first);
    expect(() => registry.prepare({ ...first, websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: 1, revision: 2 })).toThrow(AdmissionRegistryError);
    registry.commit(first);
    expect(() => registry.commit(first)).not.toThrow();
    expect(() => registry.prepare(first)).toThrow(AdmissionRegistryError);
    const third = admission(3);
    const fourth = admission(4);
    const second = admission(2);
    registry.prepare(second);
    registry.commit(second);
    registry.prepare(third);
    registry.commit(third);
    registry.prepare(fourth);
    expect(() => registry.commit(fourth)).toThrow(AdmissionRegistryError);
    registry.releaseRetired(second);
    expect(() => registry.releaseRetired(second)).not.toThrow();
  });

  test('keeps commit retries idempotent across prepared, active, retired, and released history', () => {
    const registry = new IngressAdmissionRegistry();
    const first = admission(1);
    const second = admission(2);
    registry.prepare(first);
    registry.commit(first);
    registry.prepare(second);
    registry.commit(first);
    expect(registry.status().prepared?.admission_sequence).toBe(2);
    registry.commit(second);
    expect(() => registry.commit(first)).not.toThrow();
    registry.releaseRetired(first);
    expect(() => registry.commit(first)).not.toThrow();
    expect(registry.status().active?.admission_sequence).toBe(2);
  });

  test('keeps an old in-flight request on the old active worker during commit', async () => {
    const requestControl: { release?: () => void } = {};
    let requestStartedResolve!: () => void;
    const requestStarted = new Promise<void>((resolve) => { requestStartedResolve = resolve; });
    const releasePending = () => { requestControl.release?.(); };
    const worker = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => new Promise<Response>((resolve) => {
        requestControl.release = () => resolve(new Response('old'));
        requestStartedResolve();
      }),
    });
    let monotonicNow = 0;
    const registry = new IngressAdmissionRegistry(() => monotonicNow);
    let newRequests = 0;
    const newWorker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => {
      newRequests += 1;
      return new Response('new');
    } });
    const first = admission(1);
    const second = admission(2);
    const firstWithPort = { ...first, workers: [{ ...first.workers[0]!, private_port: worker.port! }] };
    const secondWithPort = { ...second, workers: [{ ...second.workers[0]!, private_port: newWorker.port! }] };
    registry.prepare(firstWithPort);
    registry.commit(firstWithPort);
    const listener = createIngressPublicListener({
      admission: registry,
      transportSecret: generateWorkerTransportSecret(),
      hostname: '127.0.0.1', port: 0,
    });
    listener.start();
    try {
      const pending = fetch(`http://127.0.0.1:${listener.port}/health`);
      await requestStarted;
      const prepared = registry.prepare(secondWithPort, 5);
      expect(prepared.admission_sequence).toBe(2);
      registry.commit(secondWithPort);
      expect(registry.status().handoff).toMatchObject({
        retired_id: admissionSetRetiredId(firstWithPort), pending: 1, complete: false, remaining_ms: 5,
      });
      monotonicNow = 4.5;
      expect(registry.status().handoff).toMatchObject({ pending: 1, complete: false, remaining_ms: 1 });
      registry.commit(secondWithPort);
      expect(registry.status().handoff).toMatchObject({ pending: 1, complete: false, remaining_ms: 1 });
      expect(await (await fetch(`http://127.0.0.1:${listener.port}/health`)).text()).toBe('new');
      expect(newRequests).toBe(1);
      releasePending();
      expect(await (await pending).text()).toBe('old');
      monotonicNow = 5;
      expect(registry.status().handoff).toMatchObject({ pending: 0, complete: true, remaining_ms: 0 });
    } finally {
      releasePending();
      await listener.stop();
      await worker.stop(true);
      await newWorker.stop(true);
    }
  });
});

test('each retired batch ends only its own WebSockets, including handshakes to a shared worker', async () => {
  const { default: WebSocket } = await import('@bungee/ws-client');
  const handshakeStarted = Promise.withResolvers<void>();
  const handshakeAborted = Promise.withResolvers<void>();
  const releaseHandshake = Promise.withResolvers<void>();
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0,
    async fetch(request, server) {
      if (new URL(request.url).pathname === '/pending') {
        request.signal.addEventListener('abort', () => {
          handshakeAborted.resolve();
          releaseHandshake.resolve();
        }, { once: true });
        handshakeStarted.resolve();
        await releaseHandshake.promise;
        return new Response('late');
      }
      if (server.upgrade(request)) return;
      return new Response('upgrade required', { status: 426 });
    }, websocket: { message(socket, message) { socket.send(message); } },
  });
  let monotonicNow = 0;
  const registry = new IngressAdmissionRegistry(() => monotonicNow);
  const first = { ...admission(1), workers: [{ ...admission(1).workers[0]!, private_port: worker.port! }] };
  const second = { ...first, admission_sequence: 2 };
  const third = { ...first, admission_sequence: 3 };
  registry.prepare(first); registry.commit(first);
  const listener = createIngressPublicListener({ hostname: '127.0.0.1', port: 0,
    transportSecret: generateWorkerTransportSecret(), admission: registry });
  listener.start();
  const clients: InstanceType<typeof WebSocket>[] = [];
  const client = (path: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${listener.port}${path}`);
    clients.push(socket);
    socket.on('error', () => {});
    return socket;
  };
  const connect = (path: string) => new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
    const socket = client(path);
    socket.once('open', () => resolve(socket)).once('error', reject);
  });
  const closed = (socket: InstanceType<typeof WebSocket>) => new Promise<number>(resolve => socket.once('close', resolve));
  const echo = (socket: InstanceType<typeof WebSocket>) => new Promise<string>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('session already closed')); return; }
    socket.once('message', data => resolve(data.toString()));
    socket.send('echo');
  });
  try {
    const oldest = await connect('/echo');
    const oldestClosed = closed(oldest);
    const rejected = new Promise<number>((resolve, reject) => {
      const socket = client('/pending');
      socket.once('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode!);
        socket.terminate();
      }).once('open', () => reject(new Error('retired handshake unexpectedly upgraded')));
    });
    await handshakeStarted.promise;
    registry.prepare(second, 25); registry.commit(second);
    const middle = await connect('/echo');
    const middleClosed = closed(middle);
    const middleLease = registry.acquire();
    middleLease.release();
    registry.prepare(third, 100); registry.commit(third);
    const active = await connect('/echo');
    registry.releaseRetired(first);
    expect(await echo(oldest)).toBe('echo');
    monotonicNow = 25;
    expect(await rejected).toBe(503);
    expect(await oldestClosed).toBe(1006);
    await handshakeAborted.promise;
    expect(await echo(middle)).toBe('echo');
    expect(await echo(active)).toBe('echo');
    monotonicNow = 100;
    expect(registry.status().handoff).toMatchObject({ retired_id: admissionSetRetiredId(second), remaining_ms: 0 });
    expect(middleLease.retirementSignal?.aborted).toBe(false);
    expect(await middleClosed).toBe(1006);
    expect(await echo(active)).toBe('echo');
  } finally {
    releaseHandshake.resolve();
    for (const socket of clients) socket.terminate();
    await listener.stop(); await worker.stop(true);
  }
});

test('public WS admission defaults to 512 and applies committed count changes without evicting sockets', async () => {
  const { default: WebSocket } = await import('@bungee/ws-client');
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(request, server) { if (server.upgrade(request)) return; return new Response('upgrade required', { status: 426 }); },
    websocket: { message(socket, message) { socket.send(message); } },
  });
  const registry = new IngressAdmissionRegistry();
  expect(registry.websocketMaxConnections).toBe(512);
  const first = { ...admission(1), websocket_max_connections: 2,
    workers: [{ ...admission(1).workers[0]!, private_port: worker.port! }] };
  registry.prepare(first); registry.commit(first);
  const listener = createIngressPublicListener({ hostname: '127.0.0.1', port: 0,
    transportSecret: generateWorkerTransportSecret(), admission: registry });
  const clients: InstanceType<typeof WebSocket>[] = [];
  listener.start();
  const connect = () => new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${listener.port}/echo`);
    clients.push(socket); socket.on('error', () => {});
    socket.once('open', () => resolve(socket)); socket.once('error', reject);
  });
  const refused = () => new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${listener.port}/echo`);
    clients.push(socket); socket.on('error', () => {});
    socket.once('unexpected-response', (_, response) => { response.resume(); resolve(response.statusCode!); socket.terminate(); });
    socket.once('open', () => reject(new Error('capacity unexpectedly admitted')));
  });
  const echo = (socket: InstanceType<typeof WebSocket>) => new Promise<void>((resolve, reject) => {
    socket.once('message', data => { try { expect(data.toString()).toBe('still-open'); resolve(); } catch (error) { reject(error); } });
    socket.send('still-open');
  });
  try {
    const open = await Promise.all([connect(), connect()]);
    expect(await refused()).toBe(503);
    const lower = { ...first, admission_sequence: 2, revision: 2, websocket_max_connections: 1 };
    registry.prepare(lower);
    expect(registry.websocketMaxConnections).toBe(2);
    registry.commit(lower);
    expect(registry.websocketMaxConnections).toBe(1);
    await echo(open[0]!);
    expect(await refused()).toBe(503);
    const unlimited = { ...lower, admission_sequence: 3, revision: 3, websocket_max_connections: null };
    registry.prepare(unlimited); registry.commit(unlimited);
    await echo(await connect());
    // After native close callbacks, the same listener reuses its released capacity.
    await Promise.all(clients.map(socket => new Promise<void>(resolve => {
      if (socket.readyState === WebSocket.CLOSED) return resolve();
      socket.once('close', resolve); socket.close();
    })));
    registry.releaseRetired(first);
    const one = { ...lower, admission_sequence: 4, revision: 4 };
    registry.prepare(one); registry.commit(one);
    // A client close callback can precede ingress's corresponding native close callback.
    const deadline = Date.now() + 3000;
    let reopened: InstanceType<typeof WebSocket> | undefined;
    while (!reopened) {
      try { reopened = await connect(); } catch (error) {
        if (Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    await echo(reopened);
    expect(await refused()).toBe(503);
  } finally {
    for (const socket of clients) socket.terminate();
    await listener.stop(); await worker.stop(true);
  }
});

test('published message limits reach the native listener and retain each live connection policy', async () => {
  const { default: WebSocket } = await import('@bungee/ws-client');
  const MiB = 1024 * 1024;
  let release!: () => void, started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0,
    async fetch(request, server) {
      if (new URL(request.url).pathname === '/pending') { started(); await gate; }
      if (server.upgrade(request)) return;
      return new Response('upgrade required', { status: 426 });
    }, websocket: { maxPayloadLength: 40 * MiB, backpressureLimit: 80 * MiB,
      message(socket, message) { socket.send(message); } },
  });
  const registry = new IngressAdmissionRegistry();
  const first = { ...admission(1), websocket_max_message_bytes: MiB,
    workers: [{ ...admission(1).workers[0]!, private_port: worker.port! }] };
  registry.prepare(first); registry.commit(first);
  const listener = createIngressPublicListener({ hostname: '127.0.0.1', port: 0,
    transportSecret: generateWorkerTransportSecret(), admission: registry });
  const clients: InstanceType<typeof WebSocket>[] = [];
  listener.start();
  const connect = (path = '/echo') => new Promise<InstanceType<typeof WebSocket>>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${listener.port}${path}`, { maxPayload: 40 * MiB });
    clients.push(socket); socket.on('error', () => {});
    socket.once('open', () => resolve(socket)); socket.once('error', reject);
  });
  const echo = (socket: InstanceType<typeof WebSocket>, payload: string) => new Promise<void>((resolve, reject) => {
    socket.once('close', code => reject(new Error(`closed before echo: ${code}`)));
    socket.once('message', data => { try { expect(data.toString()).toBe(payload); resolve(); } catch (error) { reject(error); } });
    socket.send(payload);
  });
  const rejectLarge = (socket: InstanceType<typeof WebSocket>) => new Promise<number>(resolve => {
    socket.once('close', resolve); socket.send('x'.repeat(2 * MiB));
  });
  try {
    const old = await connect();
    const connecting = connect('/pending'); await pending;
    const larger = { ...first, admission_sequence: 2, revision: 2, websocket_max_message_bytes: 40 * MiB };
    registry.prepare(larger); registry.commit(larger);
    // Start a new handshake before resolving the old handshake.
    const fresh = await connect(); release(); const delayed = await connecting;
    expect([1006, 1009]).toContain(await rejectLarge(old));
    expect([1006, 1009]).toContain(await rejectLarge(delayed));
    const largerThanNativeDefault = 'x'.repeat(17 * MiB);
    await echo(fresh, largerThanNativeDefault);
    const lower = { ...first, admission_sequence: 3, revision: 3 };
    registry.prepare(lower); registry.commit(lower);
    const small = await connect();
    expect(await rejectLarge(small)).toBe(1009);
    await echo(fresh, largerThanNativeDefault);
    await echo(fresh, 'continued');
  } finally {
    release(); for (const socket of clients) socket.terminate();
    await listener.stop(); await worker.stop(true);
  }
});


test('native policy failure keeps the prepared admission retryable without publishing or enlarging budgets', async () => {
  const registry = new IngressAdmissionRegistry();
  let nativeLimit = 16 * 1024 * 1024, calls = 0, fail = false;
  const bridge = createWebSocketBridge({ messageLimit: () => registry.websocketMaxMessageBytes,
    onNativeLimitsChanged() {
      calls++;
      if (fail) { fail = false; throw new Error('native reload failed'); }
      nativeLimit = bridge.websocket.maxPayloadLength!;
    },
  });
  const unsubscribe = registry.subscribeWebSocketMessagePolicy(limit => bridge.refreshMessagePolicy(limit));
  try {
    const first = { ...admission(1), websocket_max_message_bytes: 1024 * 1024 };
    registry.prepare(first); registry.commit(first);
    const beforeCalls = calls, beforeBudget = bridge.processBufferLimit;
    const larger = { ...admission(2), websocket_max_message_bytes: 128 * 1024 * 1024 };
    registry.prepare(larger); fail = true;
    expect(() => registry.commit(larger)).toThrow('native reload failed');
    expect(registry.status().active).toEqual(first);
    expect(registry.status().prepared).toEqual(larger);
    expect(nativeLimit).toBe(1024 * 1024);
    expect(bridge.websocket.maxPayloadLength).toBe(nativeLimit);
    expect(bridge.processBufferLimit).toBe(beforeBudget);
    registry.commit(larger);
    expect(calls).toBe(beforeCalls + 2);
    expect(registry.status().active).toEqual(larger);
    expect(registry.status().prepared).toBeNull();
    expect(nativeLimit).toBe(128 * 1024 * 1024);
    expect(bridge.processBufferLimit).toBeGreaterThan(beforeBudget);
  } finally { unsubscribe(); await bridge.stop(); }
});

test('signs the admitted version end to end so HTTP and WebSocket reach exactly that target', async () => {
  const { default: WebSocket } = await import('@bungee/ws-client');
  const secret = generateWorkerTransportSecret();
  const ingressBootNonce = '93000000-0000-4000-8000-000000000001';
  const observed: Array<{ readonly target: TrustedServingTarget | null;
    readonly hasTargetHeader: boolean; readonly hasMacHeader: boolean }> = [];
  const worker = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      const restored = restoreWorkerTransportRequest(request, secret);
      if (!restored.ok) return new Response(null, { status: restored.status });
      const target = getTrustedServingTarget(restored.request);
      const observation = { target,
        hasTargetHeader: restored.request.headers.has(INTERNAL_SERVING_TARGET_HEADER),
        hasMacHeader: restored.request.headers.has(INTERNAL_SERVING_TARGET_MAC_HEADER) };
      observed.push(observation);
      if (request.headers.get('upgrade')?.trim().toLowerCase() === 'websocket') {
        // The native request owns the handshake; the restored one only carries the trusted facts.
        if (server.upgrade(request)) return;
        return new Response('upgrade required', { status: 426 });
      }
      return Response.json(observation);
    },
    websocket: { message(socket, message) { socket.send(message); } },
  });
  const registry = new IngressAdmissionRegistry(undefined, ingressBootNonce);
  const set: AdmissionSet = { ...admission(1), workers: [{ ...admission(1).workers[0]!, private_port: worker.port! }] };
  registry.prepare(set);
  registry.commit(set);
  const listener = createIngressPublicListener({ hostname: '127.0.0.1', port: 0,
    transportSecret: secret, admission: registry });
  const clients: Array<InstanceType<typeof WebSocket>> = [];
  listener.start();
  const expected = Object.freeze({
    master_generation: set.master_generation,
    worker_instance_id: set.workers[0]!.worker_instance_id,
    boot_nonce: set.workers[0]!.boot_nonce,
    worker_slot: set.workers[0]!.worker_slot,
    revision: set.revision,
    content_hash: set.content_hash,
    plugin_catalog_hash: set.plugin_catalog_hash,
    admission_sequence: set.admission_sequence,
    ingress_boot_nonce: ingressBootNonce,
  });
  // A client cannot smuggle a target: only ingress may mint one.
  const forged = { [INTERNAL_SERVING_TARGET_HEADER]: JSON.stringify({ ...expected, revision: 99 }),
    [INTERNAL_SERVING_TARGET_MAC_HEADER]: 'f'.repeat(64) };
  try {
    const http = await fetch(`http://127.0.0.1:${listener.port}/health`, { headers: forged });
    expect(http.status).toBe(200);
    expect(await http.json()).toEqual({ target: expected, hasTargetHeader: false, hasMacHeader: false });

    const socket = new WebSocket(`ws://127.0.0.1:${listener.port}/echo`, { headers: forged });
    clients.push(socket);
    socket.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve()).once('error', reject);
    });
    const echoed = await new Promise<string>((resolve, reject) => {
      socket.once('message', data => resolve(data.toString()));
      socket.send('signed-target');
    });
    expect(echoed).toBe('signed-target');
    expect(observed).toHaveLength(2);
    for (const observation of observed) {
      expect(observation).toEqual({ target: expected, hasTargetHeader: false, hasMacHeader: false });
    }
  } finally {
    for (const socket of clients) socket.terminate();
    await listener.stop();
    await worker.stop(true);
  }
});

describe('in-place admission cutover', () => {
  const collector = new URL('../../../../plugins/request-logs/ingress/index.ts', import.meta.url).pathname;
  const otherCatalog = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
  const rejectedCode = (operation: () => unknown): string => {
    try { operation(); } catch (error) { return (error as { code?: string }).code ?? String(error); }
    throw new Error('expected the registry to reject the operation');
  };

  test('rejects any change to the physical batch or its limits and keeps mode, retirement and release strict', () => {
    const registry = new IngressAdmissionRegistry(() => 1_000);
    const first = admission(1);
    registry.prepare(first);
    registry.commit(first);
    const firstLease = registry.acquire();

    const variants: readonly [string, AdmissionSet][] = [
      ['boot_nonce', { ...admission(2, 2), workers: [{ ...first.workers[0]!, boot_nonce: '92000000-0000-4000-8000-000000000009' }, first.workers[1]!] }],
      ['private_port', { ...admission(2, 2), workers: [{ ...first.workers[0]!, private_port: 40_009 }, first.workers[1]!] }],
      ['plugin_catalog_hash', { ...admission(2, 2), plugin_catalog_hash: otherCatalog }],
      ['websocket_max_connections', { ...admission(2, 2), websocket_max_connections: 256 }],
      ['websocket_max_message_bytes', { ...admission(2, 2), websocket_max_message_bytes: 8 * 1024 * 1024 }],
      ['request_log_collector_entry', { ...admission(2, 2), request_log_collector_entry: collector }],
    ];
    for (const [label, candidate] of variants) {
      expect(rejectedCode(() => registry.prepare(candidate, 1000, false, 'in_place')), label).toBe('conflict');
      expect(registry.status().prepared, label).toBeNull();
    }
    expect(rejectedCode(() => registry.prepare(admission(2, 2), 1000, true, 'in_place'))).toBe('conflict');
    expect(rejectedCode(() => registry.prepare(admission(2, 2), 1000, false, 'sideways' as never))).toBe('conflict');
    expect(registry.status().prepared).toBeNull();

    // A set prepared in one mode can only be committed in that same mode.
    const second = admission(2, 2);
    registry.prepare(second, 1000, false, 'in_place');
    expect(rejectedCode(() => registry.commit(second))).toBe('conflict');
    expect(registry.status().prepared).toEqual(second);
    registry.commit(second, undefined, 'in_place');
    expect(registry.status()).toMatchObject({ active: second, prepared: null, retired: [] });
    expect(registry.status().logical_retired?.map((entry) => entry.admission.admission_sequence)).toEqual([1]);

    // The in-flight lease keeps the shared transport even after the handoff deadline.
    expect(registry.status().handoff).toMatchObject({ retired_id: admissionSetRetiredId(first), pending: 1, complete: false });
    expect(firstLease.retirementSignal?.aborted).toBeFalse();
    expect(rejectedCode(() => registry.releaseRetired(first))).toBe('conflict');
    expect(rejectedCode(() => registry.releaseLogicalRetired(first))).toBe('busy');
    firstLease.release();
    expect(registry.status().handoff).toMatchObject({ pending: 0, complete: true });
    expect(firstLease.retirementSignal?.aborted).toBeFalse();
    registry.releaseLogicalRetired(first);
    expect(registry.status().logical_retired).toEqual([]);
    expect(() => registry.releaseLogicalRetired(first)).not.toThrow();
    expect(() => registry.commit(first, undefined, 'in_place')).not.toThrow();
    expect(registry.status().active).toEqual(second);

    // Only a replacement rotates the transport; in-place cutovers never did.
    const replacement = { ...admission(3, 3), workers: admission(3, 3).workers.map((candidate) => ({
      ...candidate,
      worker_instance_id: `91000000-0000-4000-8000-${String(candidate.worker_slot + 11).padStart(12, '0')}`,
      boot_nonce: `92000000-0000-4000-8000-${String(candidate.worker_slot + 11).padStart(12, '0')}`,
    })) };
    expect(rejectedCode(() => registry.prepare(replacement, 1000, false, 'in_place'))).toBe('conflict');
    registry.prepare(replacement, 1000);
    registry.commit(replacement, undefined, 'replacement');
    const replacementLease = registry.acquire();
    expect(replacementLease.retirementSignal).not.toBe(firstLease.retirementSignal);
    expect(firstLease.retirementSignal?.aborted).toBeFalse();
  });

  test('routes new requests to the new version while an old streaming response finishes untouched', async () => {
    const secret = generateWorkerTransportSecret();
    let releaseTail!: () => void, started!: () => void;
    const streamStarted = new Promise<void>((resolve) => { started = resolve; });
    const tail = new Promise<void>((resolve) => { releaseTail = resolve; });
    const worker = Bun.serve({ hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const restored = restoreWorkerTransportRequest(request, secret);
        if (!restored.ok) return new Response(null, { status: restored.status });
        const target = getTrustedServingTarget(restored.request);
        if (new URL(request.url).pathname === '/stream') {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(`first:${target!.revision};`));
              started();
              await tail;
              controller.enqueue(new TextEncoder().encode(`last:${target!.revision}`));
              controller.close();
            },
          });
          return new Response(stream);
        }
        return Response.json(target);
      },
    });
    const registry = new IngressAdmissionRegistry();
    const physical = admission(1).workers[0]!;
    const first: AdmissionSet = { ...admission(1, 1), workers: [{ ...physical, private_port: worker.port! }] };
    const second: AdmissionSet = { ...first, admission_sequence: 2, revision: 2 };
    registry.prepare(first);
    registry.commit(first);
    const listener = createIngressPublicListener({ hostname: '127.0.0.1', port: 0,
      transportSecret: secret, admission: registry });
    listener.start();
    try {
      const oldStream = await fetch(`http://127.0.0.1:${listener.port}/stream`);
      expect(oldStream.status).toBe(200);
      const reader = oldStream.body!.getReader();
      const head = await reader.read();
      expect(new TextDecoder().decode(head.value)).toBe('first:1;');
      expect(registry.status().logical_retired).toEqual([]);
      registry.prepare(second, 60_000, false, 'in_place');
      registry.commit(second, undefined, 'in_place');
      const fresh = await (await fetch(`http://127.0.0.1:${listener.port}/health`)).json() as { revision: number; admission_sequence: number };
      expect(fresh).toMatchObject({ revision: 2, admission_sequence: 2 });
      // Handoff counts acceptance up to the response headers; the body belongs to the signal.
      expect(registry.status().handoff).toMatchObject({ retired_id: admissionSetRetiredId(first), pending: 0, complete: true });
      expect(rejectedCode(() => registry.releaseRetired(first))).toBe('conflict');
      registry.releaseLogicalRetired(first);
      expect(registry.status().logical_retired).toEqual([]);
      // The already accepted stream still finishes on the old version after its logical release.
      releaseTail();
      const rest = await reader.read();
      expect(rest.done).toBeFalse();
      expect(new TextDecoder().decode(rest.value)).toBe('last:1');
      expect((await reader.read()).done).toBeTrue();
      expect(registry.status().active).toEqual(second);
    } finally {
      releaseTail();
      await listener.stop();
      await worker.stop(true);
    }
  });
});
