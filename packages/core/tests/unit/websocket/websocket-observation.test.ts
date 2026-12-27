import { expect, spyOn, test } from 'bun:test';
import { createPluginHooks } from '../../../src/hooks';
import { WebSocketObservers, type WebSocketObservationFailureDetail } from '../../../src/websocket/observation';
import { createWebSocketMessageView } from '../../../src/websocket';
import type { WebSocketObservationEvent } from '../../../src/gateway/websocket-contracts';
const context={connectionId:'conn',routeId:'/v1/responses',routeUid:'route-uuid',upstreamId:'up',upstreamUrl:'ws://localhost/v1/responses'};
const close={phase:'close' as const,code:1000,reason:'',metrics:{durationMs:1,clientMessages:1,upstreamMessages:0,clientBytes:2,upstreamBytes:0}};
test('metering submission is scoped to the selected owner and its delivery lease', async () => {
  const provider = createPluginHooks();
  const other = createPluginHooks();
  const result = { requestId: 'request', attemptId: 'attempt', routeId: context.routeId, upstreamId: context.upstreamId,
    provider: 'openai', inputSource: 'official', outputSource: 'official', inputAuthority: 'official', outputAuthority: 'official',
    complete: true, observationIncomplete: false, outcome: 'completed', finishedAtMs: 1, settlementVersion: 1 } as const;
  const submissions: string[] = [];
  let retained: WebSocketObservationEvent['onMeteringResult'];
  provider.onWebSocketObservation.tap('provider', event => {
    retained = event.onMeteringResult;
    retained?.(result);
  });
  other.onWebSocketObservation.tap('other', event => { expect(event.onMeteringResult).toBeUndefined(); expect(event).toMatchObject({ routeId: context.routeId, routeUid: context.routeUid }); });
  const observers = new WebSocketObservers(context, [
    { pluginName: 'provider', hooks: provider.onWebSocketObservation, onMeteringResult: value => { submissions.push(value.requestId); } },
    { pluginName: 'other', hooks: other.onWebSocketObservation },
  ]);
  await observers.close(close);
  expect(retained).toBeDefined();
  retained?.(result);
  expect(submissions).toEqual(['request']);
});

test('slow observer expires independently and close survives timeout with queued terminal',async()=>{
  const slow=createPluginHooks(),fast=createPluginHooks();
  const slowEvents:WebSocketObservationEvent[]=[];const fastEvents:WebSocketObservationEvent[]=[];
  const failures: Array<{ reason: string; detail?: WebSocketObservationFailureDetail }> = [];
  slow.onWebSocketObservation.tapPromise('slow',async event=>{slowEvents.push(event);if(event.phase==='message')await new Promise(()=>{});});
  fast.onWebSocketObservation.tap('fast',event=>{fastEvents.push(event);});
  const observers=new WebSocketObservers(context,[{pluginName:'slow',hooks:slow.onWebSocketObservation,
    onIncomplete:(reason,detail)=>{failures.push({reason,detail});}},{pluginName:'fast',hooks:fast.onWebSocketObservation}]);
  observers.emit({phase:'open'});observers.emit({phase:'message',direction:'client',message:createWebSocketMessageView('{}')});
  await observers.close(close);
  expect(fastEvents.map(e=>e.phase)).toEqual(['open','message','close']);
  expect(slowEvents.map(e=>e.phase)).toEqual(['open','message','incomplete','close']);
  expect(slowEvents[1]!.isActive()).toBe(false);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ reason: 'observer-timeout', detail: { source: 'hook', phase: 'message', direction: 'client', queueDepth: 1 } });
  expect(failures[0]!.detail!.elapsedMs).toBeGreaterThanOrEqual(0);
});
test('close drain identifies its own deadline without waiting for a hook deadline', async () => {
  const hooks = createPluginHooks();
  const phases: string[] = [];
  const failures: Array<{ reason: string; detail?: WebSocketObservationFailureDetail }> = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  hooks.onWebSocketObservation.tapPromise('observe', async event => {
    phases.push(event.phase);
    if (event.phase === 'message') { entered(); await gate; }
  });
  const observers = new WebSocketObservers(context, [{ pluginName: 'observe', hooks: hooks.onWebSocketObservation,
    onIncomplete: (reason, detail) => { failures.push({ reason, detail }); } }]);
  const originalTimer = globalThis.setTimeout;
  let fireDrain!: () => void;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
    if (delay === 500) fireDrain = () => handler(...args);
    return originalTimer(() => {}, 0);
  });
  const clock = spyOn(performance, 'now').mockReturnValue(0);
  let closing: Promise<void> | undefined;
  try {
    observers.emit({ phase: 'message', direction: 'upstream', message: createWebSocketMessageView('{}') });
    await started;
    closing = observers.close(close);
    clock.mockReturnValue(500);
    fireDrain();
    release();
    await closing;
    expect(phases).toEqual(['message', 'incomplete', 'close']);
    expect(failures).toEqual([{ reason: 'observer-timeout', detail: {
      source: 'close-drain', phase: 'message', direction: 'upstream', queueDepth: 1, elapsedMs: 500,
    } }]);
  } finally {
    release();
    await closing;
    timer.mockRestore();
    clock.mockRestore();
  }
});

test('hook timeout captures timer firing before continuation and the exact client projection', async () => {
  const hooks = createPluginHooks();
  hooks.onWebSocketObservation.tapPromise('observe', async event => { if (event.phase === 'message') await new Promise(() => {}); });
  const message = createWebSocketMessageView('{}');
  let failure: { detail?: WebSocketObservationFailureDetail; message?: unknown };
  const observers = new WebSocketObservers(context, [{ pluginName: 'observe', hooks: hooks.onWebSocketObservation,
    onIncomplete: (_reason, detail, current) => { failure = { detail, message: current }; } }]);
  let fire!: () => void;
  const originalTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
    if (delay === 250) fire = () => handler(...args);
    return originalTimer(() => {}, 0);
  });
  const clock = spyOn(performance, 'now').mockReturnValue(0);
  try {
    observers.emit({ phase: 'message', direction: 'client', message });
    clock.mockReturnValue(4);
    await Promise.resolve();
    clock.mockReturnValue(314);
    fire();
    clock.mockReturnValue(320);
    await observers.close(close);
    expect(failure!.message).toBe(message);
    expect(failure!.detail).toMatchObject({ hookEnterMs: 4, timerFiredMs: 314, timerDelayMs: 64, elapsedMs: 320 });
  } finally { timer.mockRestore(); clock.mockRestore(); }
});

test('an owner deadline replaces the default budget for both scheduling and the delay it reports', async () => {
  const hooks = createPluginHooks();
  hooks.onWebSocketObservation.tapPromise('observe', async event => { if (event.phase === 'message') await new Promise(() => {}); });
  const delays: number[] = [];
  let failure: WebSocketObservationFailureDetail | undefined;
  const observers = new WebSocketObservers(context, [{ pluginName: 'observe', hooks: hooks.onWebSocketObservation, deadlineMs: 2_500,
    onIncomplete: (_reason, detail) => { failure = detail; } }]);
  let fire!: () => void;
  const originalTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
    delays.push(delay);
    if (delay === 2_500) fire = () => handler(...args);
    return originalTimer(() => {}, 0);
  });
  const clock = spyOn(performance, 'now').mockReturnValue(0);
  try {
    observers.emit({ phase: 'message', direction: 'client', message: createWebSocketMessageView('{}') });
    expect(delays).toEqual([2_500]);
    clock.mockReturnValue(3_000);
    fire();
    clock.mockReturnValue(3_010);
    await observers.close(close);
    expect(failure).toMatchObject({ timerFiredMs: 3_000, timerDelayMs: 500 });
  } finally { timer.mockRestore(); clock.mockRestore(); }
});

test('an owner without a deadline keeps the default 250 ms budget', async () => {
  const hooks = createPluginHooks();
  hooks.onWebSocketObservation.tap('observe', () => {});
  const delays: number[] = [];
  const observers = new WebSocketObservers(context, [{ pluginName: 'observe', hooks: hooks.onWebSocketObservation }]);
  const originalTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
    delays.push(delay);
    return originalTimer(() => {}, 0);
  });
  try {
    observers.emit({ phase: 'message', direction: 'upstream', message: createWebSocketMessageView('{}') });
    expect(delays).toEqual([250]);
    await observers.close(close);
  } finally { timer.mockRestore(); }
});

test('bounded observer overflow emits incomplete once and preserves cleanup',async()=>{
  const hooks=createPluginHooks();const phases:string[]=[];
  const reasons:string[]=[];
  hooks.onWebSocketObservation.tap('observe',event=>{phases.push(event.phase);});
  const observers=new WebSocketObservers(context,[{pluginName:'observe',hooks:hooks.onWebSocketObservation,onIncomplete:reason=>{reasons.push(reason);}}]);
  observers.emit({phase:'open'});
  const message=createWebSocketMessageView('x'.repeat(2*1024*1024));
  for(let i=0;i<10;i++)observers.emit({phase:'message',direction:'upstream',message});
  await observers.close(close);
  expect(phases).toEqual(['open','incomplete','close']);
  expect(reasons).toEqual(['buffer-limit']);
});

test('closed observers hold expired recovery capacity until their hooks actually settle', async () => {
  const releases: (() => void)[] = [];
  const originalTimer = globalThis.setTimeout;
  async function expire() {
    const hooks = createPluginHooks();
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { releases.push(resolve); });
    hooks.onWebSocketObservation.tapPromise('observe', async event => {
      if (event.phase === 'message') { started(); await gate; }
    });
    const recover = { calls: 0 };
    const failures: string[] = [];
    const observer = new WebSocketObservers(context, [{ pluginName: 'observe', hooks: hooks.onWebSocketObservation,
      recoverClientTimeout: () => { recover.calls++; return true; },
      onIncomplete: reason => { failures.push(reason); },
    }]);
    let fire!: () => void;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation((handler, delay, ...args) => {
      if (delay === 250) fire = () => handler(...args);
      return originalTimer(() => {}, 0);
    });
    try { observer.emit({ phase: 'message', direction: 'client', message: createWebSocketMessageView('') }); }
    finally { timer.mockRestore(); }
    await entered;
    fire();
    await observer.close(close);
    return { recover: recover.calls, failures };
  }

  try {
    for (let i = 0; i < 64; i++) expect(await expire()).toEqual({ recover: 1, failures: [] });
    expect(await expire()).toEqual({ recover: 0, failures: ['observer-timeout'] });
    releases[0]!();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await expire()).toEqual({ recover: 1, failures: [] });
  } finally {
    for (const release of releases) release();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

test('queued WS observations preserve producing time across independent branches',async()=>{
  const slow=createPluginHooks(),fast=createPluginHooks();
  const seen:WebSocketObservationEvent[][]=[[],[]];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
  slow.onWebSocketObservation.tapPromise('slow',async event=>{seen[0]!.push(event);if(event.phase==='open'){entered();await gate;}});
  fast.onWebSocketObservation.tap('fast',event=>{seen[1]!.push(event);});
  const observers=new WebSocketObservers(context,[{pluginName:'slow',hooks:slow.onWebSocketObservation},{pluginName:'fast',hooks:fast.onWebSocketObservation}]);
  observers.emit({phase:'open'});await started;
  observers.emit({phase:'message',direction:'upstream',message:createWebSocketMessageView('{}')});
  const enqueuedBy=performance.now();
  await new Promise(resolve=>setTimeout(resolve,30));release();await observers.close(close);
  expect(seen[0]![1]!.observedAtMonotonicMs).toBeLessThanOrEqual(enqueuedBy);
  expect(seen[0]![1]!.observedAtMonotonicMs).toBe(seen[1]![1]!.observedAtMonotonicMs);
});
