import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import { afterEach, describe, expect, test } from 'bun:test';
import { registerRequestLogs, requestLogWriter } from '../helpers/request-log';
import type { AppConfig } from '@jeffusion/bungee-types';
import type { AttemptObservationEvent } from '../../src/hooks';
const { createPluginHooks, SyncBailHook } = await import('../../src/hooks');
const { createGatewayHooks, gatewayBuiltins } = await import('../../src/gateway/runtime');
const { getScopedPluginRegistry, setScopedPluginRegistry, ScopedPluginRegistry } = await import('../../src/scoped-plugin-registry');
const { handleRequest } = await import('../../src/worker/request/handler');
const { bodyMetrics } = await import('../../src/gateway/body-resources');
const { BodyServicePlugin } = await import('../../src/gateway/body-plugin');
import { gzipSync } from 'node:zlib';
import {generateWorkerTransportSecret, restoreWorkerTransportRequest} from '../../src/config-worker/private-transport';
import {privateRequestHeaders} from '../../src/public-listener/headers';
const { DataAdmissionError } = await import('../../src/data-admission/errors');
const { setWorkerAdmissionSession } = await import('../../src/data-admission/worker');
const { createRuntimeStateStore } = await import('../../src/worker/state/runtime-state');
const runtimeState = createRuntimeStateStore();
import type { RuntimeUpstream } from '../../src/worker/types';

const previousRegistry = getScopedPluginRegistry();
const originalFetch = globalThis.fetch;
afterEach(() => { runtimeState.cleanup();globalThis.fetch=originalFetch;setScopedPluginRegistry(previousRegistry);setWorkerAdmissionSession(null);});
const logging = {accessLogWriter:requestLogWriter,fileLogWriter:{async write(){}}};
function fixtures(responseJson = false, observers: Array<{name:string;scope?:string;callback:(event:AttemptObservationEvent)=>Promise<void>}> = []) {
  const hooks=createPluginHooks();
  const handler={pluginName:'test',config:{},bodyRequirements(){return {request:responseJson ? 'none' as const:'json-read' as const,response:responseJson ? ['json' as const]:[]};},register(){}};
  const phase={handlers:[handler],hooks,hasStreamCallbacks:false,hasRawResponseCallbacks:false,hasResponseCallbacks:responseJson,hasInterceptCallbacks:false,
    metadata:{createdAt:0,pluginCount:1,pluginNames:['test'],scope:'route'}};
  const providers=createGatewayHooks();
  registerRequestLogs(providers);
  const owners=observers.map(({name,scope,callback})=>{const isolated=createPluginHooks();isolated.onAttemptObservation.tapPromise(name,callback);
    return {pluginName:name,scopeKey:scope??'route:/gateway-test',hooks:isolated.onAttemptObservation,observe:{request:true,response:true,sse:true}};});
  const inbound={async onResponse(res:Response,ctx:any){return hooks.onResponse.promise(res,ctx);},async onRawResponse(result:any,ctx:any){return hooks.onRawResponse.promise(result,ctx);},async onError(){},async onStreamChunk(chunk:unknown){return [chunk];},async onFlushStream(chunks:unknown[]){return chunks;}};
  setScopedPluginRegistry({
    collectRoutingConditionBodyDemand: () => 'none',
    evaluateRouteConditions: () => ({ allowed: true }),
    evaluateRoutingCondition: () => false,
    shouldIncludeRoutingCandidate: () => true,
    getGatewayHooks(){return providers;},getPrecompiledHooks(){return {routePhase:phase,upstreamPhase:{...phase,handlers:[]},servicePhase:null,globalPrecompiled:null,routePrecompiled:phase,inbound};},
    runWithRequestLeases(_leases:unknown,run:()=>unknown){return run();},
    async dispatchRequest(){return undefined;},
    getGlobalAdmissionHandlers(){return [];},getAttemptObservationOwners(){return owners;}} as any);
  const config={routes:[{path:'/gateway-test',endpoints:[{target:'http://pipeline.test'}]}]} as AppConfig;
  globalThis.fetch=Object.assign(async (_input:any,init?:RequestInit)=>{if(init?.body)await new Response(init.body).arrayBuffer();return Response.json({usage:{output_tokens:7},value:1});},{preconnect(){}}) as typeof fetch;
  return {providers,hooks,config,phase};
}
async function settled(events:AttemptObservationEvent[]) {
  const until=Date.now()+1000;
  while(!events.some(event=>event.phase==='request-end')&&Date.now()<until)await Bun.sleep(1);
  expect(events.some(event=>event.phase==='request-end')).toBe(true);
}
describe('registered gateway pipeline',()=>{
  test('HTTP observation receives a later execution cause after its semantic terminal', async () => {
    const {config,hooks,phase,providers}=fixtures(true);
    phase.hasRawResponseCallbacks=true;
    let fetchCalls=0,rawCalls=0;
    let finish!: (outcome:import('../../src/plugin-control/contracts').RawResponseCompletion)=>void;
    const completion=new Promise<import('../../src/plugin-control/contracts').RawResponseCompletion>(resolve=>{finish=resolve;});
    hooks.onRawResponse.tapPromise('controlled-completion',async result=>{rawCalls++;return {...result,completion};});
    providers.onRequestLogApplication.tap({name:'controlled-observer',stage:-100},()=>({
      async observe(event,records){
        if(event.kind!=='http')return;
        const id=await records.start({protocol:'fixture',operation:'response',requireTerminal:true});
        if(typeof event.body!=='object' || event.body===null || !('events' in event.body))throw new Error('expected SSE body');
        for await(const _frame of event.body.events({id:'terminal-observer'})){}
        records.finish(id!,{state:'succeeded'});
      },
    }));
    globalThis.fetch=Object.assign(async()=>{fetchCalls++;return new Response('data: terminal\n\n',{headers:{'content-type':'text/event-stream'}});},{preconnect(){}}) as typeof fetch;
    const closed: Extract<import('../../src/gateway/request-log-contracts').LogSemanticFact,{kind:'closed'}>[]=[];
    let firstClosed!:()=>void, finalClosed!:()=>void;
    const observed=new Promise<void>(resolve=>{firstClosed=resolve;});
    const finalized=new Promise<void>(resolve=>{finalClosed=resolve;});
    const ownerId=`${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const observationOwnerId=`${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const requestId=crypto.randomUUID(), secret=generateWorkerTransportSecret();
    const source=new Request('http://local/gateway-test',{method:'POST',body:'{}'});
    const restored=restoreWorkerTransportRequest(new Request(source.url,{method:'POST',body:'{}',
      headers:privateRequestHeaders(source,secret,undefined,{requestId,principal:{domain:'anonymous',keyId:'',credentialVersion:0},
        requestLog:{ownerId,observationOwnerId}})}),secret);
    if(!restored.ok)throw new Error('trusted HTTP fixture rejected');
    const grant={version:1,principal:{domain:'anonymous',keyId:'',credentialVersion:0},snapshots:{}};
    setWorkerAdmissionSession({async admission(operation){
      switch(operation){
        case 'inspect': return {policyVersion:1,principal:grant.principal,stripCarriers:[],requirements:{}};
        case 'authorize': return {policyVersion:1};
        case 'preview': case 'admit': return grant;
        case 'release': return;
        default: throw new Error(`unexpected fixture admission operation: ${operation}`);
      }
    }});
    const response=await handleRequest(restored.request,config,{runtimeState,accessId:requestId,logging:{...logging,ownerId:observationOwnerId,
      accessLogWriter:{...requestLogWriter,writeSemantic(fact){
        if(fact.kind!=='closed')return;
        closed.push(structuredClone(fact));firstClosed();
        if(fact.executionCause)finalClosed();
      }}}});
    const reading=response.text().then(()=>undefined,error=>error);
    try {
      await observed;
      expect(closed[0]?.candidate?.state).toBe('succeeded');
      expect(fetchCalls).toBe(1);expect(rawCalls).toBe(1);
      expect(closed[0]?.executionCause).toBeUndefined();
      finish({status:'failed',code:'stream_failed',error:{source:'transport',code:'wire_reset',message:'wire reset'}});
      await finalized;
      expect(closed.at(-1)?.revision).toBeGreaterThan(closed[0]!.revision);
      expect(closed.at(-1)?.executionCause).toEqual({kind:'transport_error',code:'wire_reset'});
      expect(await reading).toBeUndefined();
    } finally {
      finish({status:'failed',code:'fixture_disposed'});
      await reading;
      setWorkerAdmissionSession(null);
    }
  });
  test('explicit gateway replacements retain physical status and only their selected failure cause', async () => {
    const {config,hooks,phase}=fixtures(true);
    phase.hasRawResponseCallbacks=true;
    let failed=false;
    const attempts: import('../../src/logger/access-log-writer').AccessLogEntry[]=[];
    const metadata: Parameters<NonNullable<import('../../src/gateway/request-plugin').HandleRequestRuntimeContext['operationLog']>['onExecutionMetadata']>[0][]=[];
    const dependencies={...logging,accessLogWriter:{...requestLogWriter,writeAttempt(entry:typeof attempts[number]){attempts.push(structuredClone(entry));}}};
    globalThis.fetch=Object.assign(async()=>Response.json({upstream:true},{status:503}),{preconnect(){}}) as typeof fetch;
    hooks.onRawResponse.tapPromise('independent-local-response',async(result,context)=>{
      expect(context.responseOrigin).toBe('upstream');
      await context.bodyHandle!.json();
      context.responseOrigin='gateway';
      return {response:Response.json({local:true}),completion:Promise.resolve(failed
        ? {status:'failed' as const,code:'body_view_missing'} : {status:'completed' as const})};
    });
    hooks.onResponse.tapPromise('ordinary-conversion',async(_response,context)=>{
      expect(context.responseOrigin).toBe('gateway');
      return Response.json(await context.bodyHandle!.json());
    });
    const run=()=>handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,operationLog:{
      operationId:crypto.randomUUID(),connectionId:crypto.randomUUID(),logging:dependencies,
      onExecutionMetadata(value){metadata.push(value);},
    }});
    const replacement=await run();
    expect(replacement.status).toBe(200);
    expect(await replacement.json()).toEqual({local:true});
    expect(metadata.at(-1)).toMatchObject({settled:true,responseOrigin:'gateway'});
    expect(metadata.at(-1)?.finalUpstreamResponse).toBeUndefined();
    expect(metadata.at(-1)?.executionCause).toBeUndefined();
    expect(attempts.at(-1)?.status).toBe(503);
    failed=true;
    const rejection=await run();
    expect(rejection.status).toBe(503);
    expect(await rejection.json()).toEqual({error:'Service Unavailable'});
    expect(metadata.at(-1)?.executionCause).toEqual({kind:'rejected',code:'body_view_missing'});
    expect(metadata.at(-1)?.finalUpstreamResponse).toBeUndefined();
    expect(attempts.at(-1)?.status).toBe(503);
    expect(attempts.at(-1)?.protocolOutcome).toBeUndefined();
  });
  test('raw replacement settles logging and cancels a partially read open SSE source without token observers', async () => {
    const {config,hooks,phase,providers}=fixtures(false);
    phase.hasRawResponseCallbacks=true;
    let matched=0,observed=0,cancelled=false;
    const cancellation=Promise.withResolvers<void>();
    const attempt=Promise.withResolvers<import('../../src/logger/access-log-writer').AccessLogEntry>();
    const metadata=Promise.withResolvers<Parameters<NonNullable<import('../../src/gateway/request-plugin').HandleRequestRuntimeContext['operationLog']>['onExecutionMetadata']>[0]>();
    providers.onRequestLogApplication.tap({name:'replacement-observer',stage:-100},()=>{
      matched++;
      return {async observe(event){
        if(event.kind!=='http')return;
        observed++;
        if(typeof event.body!=='object'||event.body===null||!('events' in event.body))throw new Error('expected SSE body');
        for await(const _frame of event.body.events({id:'replacement-observer'})){}
      }};
    });
    const firstChunk=new TextEncoder().encode('data: {"upstream":true}\n\n');
    let source!:ReadableStreamDefaultController<Uint8Array>;
    globalThis.fetch=Object.assign(async()=>new Response(new ReadableStream<Uint8Array>({
      start(controller){source=controller;controller.enqueue(firstChunk);},
      cancel(){cancelled=true;cancellation.resolve();},
    }),{status:503,headers:{'content-type':'text/event-stream'}}),{preconnect(){}}) as typeof fetch;
    hooks.onRawResponse.tapPromise('partial-raw-replacement',async(result,context)=>{
      const reader=result.response.body!.getReader();
      try{
        const first=await reader.read();
        expect(first.done).toBe(false);expect(first.value).toEqual(firstChunk);
        expect(result.response.bodyUsed).toBe(true);expect(cancelled).toBe(false);
      }finally{reader.releaseLock();}
      context.responseOrigin='gateway';
      return {response:Response.json({local:true}),completion:Promise.resolve({status:'completed' as const})};
    });
    const abort=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([
        (async()=>{
          const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',body:'{}',headers:{'content-type':'application/json'},signal:abort.signal}),config,{runtimeState,operationLog:{
            operationId:crypto.randomUUID(),connectionId:crypto.randomUUID(),
            logging:{...logging,accessLogWriter:{...requestLogWriter,writeAttempt(entry){attempt.resolve(structuredClone(entry));}}},
            onExecutionMetadata(value){if(value.settled)metadata.resolve(value);},
          }});
          expect(response.status).toBe(200);expect(await response.json()).toEqual({local:true});
          const [entry,execution]=await Promise.all([attempt.promise,metadata.promise,cancellation.promise]);
          expect(entry.status).toBe(503);
          expect(execution).toMatchObject({settled:true,responseOrigin:'gateway'});
          expect(execution.executionCause).toBeUndefined();expect(execution.finalUpstreamResponse).toBeUndefined();
          expect(matched).toBeGreaterThan(0);expect(observed).toBe(1);expect(cancelled).toBe(true);
        })(),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('raw replacement did not settle and cancel its source')),1500);}),
      ]);
    }finally{
      if(timer)clearTimeout(timer);
      abort.abort();
      if(source&&!cancelled)source.error(new Error('fixture disposed'));
    }
  });
  test('an empty configuration still assembles required providers and serves the no-route response',async()=>{
    const registry=new ScopedPluginRegistry(import.meta.dir);
    await registry.initializeFromConfig({routes:[]});setScopedPluginRegistry(registry);
    try{
      expect(registry.getGatewayHooks().onGatewayBody.getStats().tapCount).toBe(1);
      expect((await handleRequest(new Request('http://local/health'),{routes:[]} as AppConfig,{runtimeState,logging})).status).toBe(404);
    }finally{await registry.destroy();}
  });
  test('a required SSE converter can suppress an early frame without stalling the client reader',async()=>{
    const path=new URL('../fixtures/response-view-plugin.ts',import.meta.url).pathname;
    const config={routes:[{path:'/filtered',plugins:[{name:'response-view-fixture',path,options:{key:'',mode:'filter'}}],endpoints:[{target:'http://views.test'}]}]} as AppConfig;
    const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
    globalThis.fetch=Object.assign(async()=>new Response('data: {"value":1}\n\ndata: {"value":2}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}),{preconnect(){}}) as typeof fetch;
    try{
      const response=await handleRequest(new Request('http://local/filtered'),config,{runtimeState,logging});
      const wire=await response.text();expect(wire).not.toContain('"value":1');expect(wire).toContain('"value":2');expect(wire).toContain('[DONE]');
    }finally{await registry.destroy();}
  });
  test.each([{raw:false,same:true},{raw:false,same:false},{raw:true,same:true},{raw:true,same:false}])('every response tap refreshes the representation: $raw raw, $same same scope',async({raw,same})=>{
    const key=`response-views-${crypto.randomUUID()}`;(globalThis as any)[key]=[];
    const path=new URL('../fixtures/response-view-plugin.ts',import.meta.url).pathname;
    const plugin=(mode:string)=>({name:'response-view-fixture',path,options:{key,mode,raw}});
    const config={plugins:same?[]:[plugin('read')],routes:[{path:'/views',plugins:same?[plugin('all')]:[plugin('second')],
      endpoints:[{id:'primary',target:'http://views.test',plugins:same?[]:[plugin('first')]}]}]} as AppConfig;
    const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
    globalThis.fetch=Object.assign(async()=>new Response(Uint8Array.from(gzipSync('{"value":1}')),{headers:{'content-type':'application/json','content-encoding':'gzip'}}),{preconnect(){}}) as typeof fetch;
    try{
      const response=await handleRequest(new Request('http://local/views'),config,{runtimeState,logging});expect(await response.json()).toEqual({value:3});
      expect(response.headers.get('content-encoding')).toBeNull();
      expect((globalThis as any)[key]).toEqual([
        {value:1,version:0,type:'application/json',coding:'gzip',metadata:true},
        {value:2,version:1,type:'application/vendor+json',coding:'',metadata:true},
        {value:3,version:2,type:'application/json',coding:'',metadata:true},
      ]);
    }finally{await registry.destroy();delete (globalThis as any)[key];}
  });
  test('fails startup when a mandatory provider is absent or duplicated',()=>{
    expect(()=>createGatewayHooks(gatewayBuiltins().filter(plugin=>!(plugin instanceof BodyServicePlugin)))).toThrow('onGatewayBody');
    expect(()=>createGatewayHooks([...gatewayBuiltins(),new BodyServicePlugin()])).toThrow('onGatewayBody');
    expect(()=>createGatewayHooks([])).toThrow('requires exactly one provider');
    expect(()=>createGatewayHooks([...gatewayBuiltins(),...gatewayBuiltins()])).toThrow('received 2');
  });
  test('synchronous service providers share Hook ordering and statistics and reject async providers',()=>{
    const hook=new SyncBailHook<[number],number>('test-provider');
    hook.tap({name:'late',stage:2},()=>99);
    hook.tap({name:'provider',stage:1},value=>value+1);
    expect(hook.call(4)).toBe(5);expect(hook.getStats()).toMatchObject({tapCount:2,callCount:1});
    expect(()=>hook.tapPromise()).toThrow('synchronous provider requires tap');
    expect(()=>hook.tapAsync()).toThrow('synchronous provider requires tap');
    const invalid=new SyncBailHook('invalid');invalid.tap('async',async()=>1);
    expect(()=>invalid.call()).toThrow('synchronous provider returned a Promise');
  });
  test('HTTP decisions, forwarding, response rules and final logging execute registered providers',async()=>{
    const {providers,config}=fixtures();
    const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',body:'{"value":1}',headers:{'content-type':'application/json'}}),config,{runtimeState,logging});
    expect((await response.json() as any).value).toBe(1);
    for(const name of ['onGatewayBody','onGatewayRequest','onGatewayRoute','onGatewayAdmission','onGatewaySelect','onGatewayRetry','onGatewayForward','onGatewayResponseRules','onRequestLog'] as const)
      expect(providers[name].getStats().callCount).toBeGreaterThan(0);
  });
  test('successful local responses require current authorization without opening an upstream or reserving a budget', async () => {
    const {config, hooks, phase} = fixtures(true);
    phase.hasInterceptCallbacks = true;
    hooks.onInterceptRequest.tap('cached-response', () => ({action: 'respond', response: Response.json({cached: true})}));
    let denied = false, inspections = 0, fetches = 0;
    const principal = {domain: 'data', keyId: 'key', credentialVersion: 1};
    setWorkerAdmissionSession({async admission(operation) {
      if (operation === 'inspect') return {policyVersion:1, principal, stripCarriers:[], requirements:{}};
      if (operation === 'authorize') {
        inspections++;
        if (denied) throw new DataAdmissionError(403, 'cache_access_denied');
        return {policyVersion:1};
      }
      if (operation === 'release') return null;
      throw new Error('cached responses must not reserve upstream budgets');
    }});
    globalThis.fetch = Object.assign(async () => { fetches++; throw new Error('cache must not connect upstream'); }, {preconnect() {}}) as typeof fetch;
    const secret = generateWorkerTransportSecret();
    const request = () => {
      const source = new Request('http://local/gateway-test');
      const transport = new Request(source.url, {headers: privateRequestHeaders(source, secret, '127.0.0.1', {
        requestId: crypto.randomUUID(), principal,
      })});
      const restored = restoreWorkerTransportRequest(transport, secret);
      if (!restored.ok) throw new Error('trusted cache fixture rejected');
      return restored.request;
    };
    const allowed = await handleRequest(request(), config, {runtimeState,logging});
    expect(allowed.status).toBe(200); expect(await allowed.json()).toEqual({cached: true});
    denied = true;
    const rejected = await handleRequest(request(), config, {runtimeState,logging});
    expect(rejected.status).toBe(403); expect(await rejected.json()).toEqual({error: 'cache_access_denied'});
    expect(inspections).toBe(2); expect(fetches).toBe(0);
  });
  test.each([false,true])('bundled local rejection retains details and never trips upstream health (runtime tracking: %s)',async(tracked)=>{
    const {config,hooks}=fixtures();
    const stateKey=config.routes[0]!.path;
    const saved=runtimeState.get(stateKey);
    const upstream:RuntimeUpstream={target:'http://pipeline.test',upstream_id:'primary',status:'HEALTHY',consecutive_failures:0,consecutive_successes:0,recovery_attempt_count:0};
    config.routes[0]!.endpoints![0]!.id='primary';
    if(tracked)runtimeState.set(stateKey,{upstreams:[upstream]});else runtimeState.delete(stateKey);
    // Separate bundles have separate class identities, but share this public error contract.
    class BundledAdmissionError extends Error {
      readonly name='DataAdmissionError';readonly status=422;readonly code='llm_adapter_unsupported_reasoning';
      readonly details={message:'Selected reasoning effort cannot be honored by the actual target',param:'reasoning.effort'};
    }
    expect(new BundledAdmissionError()).not.toBeInstanceOf(DataAdmissionError);
    let reject=true,fetches=0;
    hooks.onValidateOutbound.tapPromise('bundled-rejection',async()=>{if(reject)throw new BundledAdmissionError();});
    globalThis.fetch=Object.assign(async()=>{fetches++;return Response.json({value:1});},{preconnect(){}}) as typeof fetch;
    try{
      for(let i=0;i<5;i++){
        const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),config,{runtimeState,logging});
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({error:'llm_adapter_unsupported_reasoning',...new BundledAdmissionError().details});
        expect(fetches).toBe(0);
        expect(upstream).toMatchObject({status:'HEALTHY',consecutive_failures:0,recovery_attempt_count:0});
        expect(upstream.last_failure_time).toBeUndefined();
        expect(runtimeState.getActiveRequestCount(stateKey,'primary')).toBe(0);
      }
      reject=false;
      const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),config,{runtimeState,logging});
      expect(response.status).toBe(200);expect(await response.json()).toEqual({value:1});expect(fetches).toBe(1);
      expect(upstream).toMatchObject({status:'HEALTHY',consecutive_failures:0});
    }finally{if(saved)runtimeState.set(stateKey,saved);else runtimeState.delete(stateKey);}
  });
  test('a request retains its provider assembly when the serving registry changes during fetch',async()=>{
    const {providers,config,hooks}=fixtures(true);
    const replacement=createGatewayHooks();
    hooks.onResponse.tapPromise('read',async(response,context)=>{expect(await context.bodyHandle!.json()).toEqual({value:1});return response;});
    globalThis.fetch=Object.assign(async()=>{
      setScopedPluginRegistry({getGatewayHooks(){return replacement;}} as any);
      return Response.json({value:1});
    },{preconnect(){}}) as typeof fetch;
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    expect(await response.json()).toEqual({value:1});
    expect(providers.onGatewayBody.getStats().callCount).toBeGreaterThan(1);
    expect(replacement.onGatewayBody.getStats().callCount).toBe(0);
    expect(replacement.onGatewayResponseRules.getStats().callCount).toBe(0);
  });
  test('request observer failure is local to its consumer and direction, retaining official response usage',async()=>{
    const healthy:AttemptObservationEvent[]=[];const broken:AttemptObservationEvent[]=[];
    const {config}=fixtures(false,[{name:'broken',async callback(event){broken.push(event);if(event.phase==='request')throw new Error('broken request observer');}},
      {name:'healthy',async callback(event){healthy.push(event);}}]);
    const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',body:'{"value":1}',headers:{'content-type':'application/json'}}),config,{runtimeState,logging});
    expect((await response.json() as any).usage.output_tokens).toBe(7);
    await settled(healthy);
    expect(healthy.filter(event=>event.phase==='incomplete')).toHaveLength(0);
    expect(broken.find(event=>event.phase==='incomplete')).toMatchObject({direction:'request',reason:'observer-error',consumerId:'broken\0route:/gateway-test'});
    expect(healthy.find(event=>event.phase==='response')).toMatchObject({body:{usage:{output_tokens:7}},direction:'response'});
    expect(broken.find(event=>event.phase==='response')).toMatchObject({body:{usage:{output_tokens:7}},direction:'response'});
  });
  test('JSON SDK response uses a single controlled immutable cache and preserves wire on read-only hooks',async()=>{
    const {config,hooks}=fixtures(true);
    let reads=0;
    hooks.onResponse.tapPromise('reader',async (response,context)=>{
      expect(response.body).toBeNull();expect(context.bodyHandle).toBeDefined();
      const first=await context.bodyHandle!.json({id:'first'});
      const second=await context.bodyHandle!.json({id:'second'});
      expect(first).toBe(second);expect(Object.isFrozen(first)).toBe(true);reads++;
      response.headers.set('x-reader','yes');return response;
    });
    const before=bodyMetrics.jsonParses;
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    expect((await response.json() as any).value).toBe(1);expect(response.headers.get('x-reader')).toBe('yes');expect(reads).toBe(1);
    // One request empty-body canonical parse and one response parse; repeated SDK reads add none.
    expect(bodyMetrics.jsonParses-before).toBeLessThanOrEqual(2);
  });
  test('a read-only SDK callback retains compressed wire entity headers',async()=>{
    const {config,hooks}=fixtures(true);
    const bytes=Uint8Array.from(gzipSync('{"value":1}'));
    globalThis.fetch=Object.assign(async()=>new Response(bytes,{headers:{'content-type':'application/json','content-encoding':'gzip','content-length':String(bytes.byteLength)}}),{preconnect(){}}) as typeof fetch;
    hooks.onResponse.tapPromise('reader',async(response,context)=>{
      expect(await context.bodyHandle!.json()).toEqual({value:1});
      response.headers.delete('content-encoding');response.headers.set('content-length','1');return response;
    });
    hooks.onResponse.tapPromise('next-reader',async(response,context)=>{
      expect(context.bodyHandle!.identity.contentEncoding).toBe('gzip');
      expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));return response;
    });
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    expect(response.headers.get('content-encoding')).toBe('gzip');expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
  });
  test('same plugin name in independent consumer scopes isolates response failures',async()=>{
    const healthy:AttemptObservationEvent[]=[];const broken:AttemptObservationEvent[]=[];
    const {config}=fixtures(false,[{name:'usage',scope:'route:/broken',async callback(event){broken.push(event);if(event.phase==='response')throw new Error('broken response observer');}},
      {name:'usage',scope:'global',async callback(event){healthy.push(event);}}]);
    const response=await handleRequest(new Request('http://local/gateway-test',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),config,{runtimeState,logging});
    expect((await response.json() as any).usage.output_tokens).toBe(7);await settled(healthy);
    expect(healthy.filter(event=>event.phase==='incomplete')).toHaveLength(0);
    expect(healthy.find(event=>event.phase==='response')).toMatchObject({consumerId:'usage\0global',body:{usage:{output_tokens:7}}});
    expect(broken.find(event=>event.phase==='incomplete')).toMatchObject({consumerId:'usage\0route:/broken',direction:'response'});
    expect(broken.some(event=>event.phase==='request-end')).toBe(true);
  });
  test('raw JSON SDK reads share observation cache and can return the unchanged wire',async()=>{
    const observations:AttemptObservationEvent[]=[];
    const {config,hooks,phase}=fixtures(true,[{name:'usage',async callback(event){observations.push(event);}}]);
    phase.hasRawResponseCallbacks=true;
    hooks.onRawResponse.tapPromise('raw-reader',async(result,context)=>{
      expect((await context.bodyHandle!.json({id:'raw-reader'})) as any).toMatchObject({value:1});return result;
    });
    const before=bodyMetrics.jsonParses;
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    expect((await response.json() as any).value).toBe(1);await settled(observations);
    expect(bodyMetrics.jsonParses-before).toBe(1);
    expect(observations.some(event=>event.phase==='response')).toBe(true);
  });
  test('raw SSE SDK event consumer drives the shared owner without native response reads',async()=>{
    const observations:AttemptObservationEvent[]=[];
    const {config,hooks,phase}=fixtures(true,[{name:'usage',async callback(event){observations.push(event);}}]);
    phase.hasRawResponseCallbacks=true;
    const wire='data: {"value":1,"usage":{"output_tokens":7}}\n\ndata: [DONE]\n\n';
    globalThis.fetch=Object.assign(async()=>new Response(Uint8Array.from(gzipSync(wire)),{headers:{'content-type':'text/event-stream','content-encoding':'gzip'}}),{preconnect(){}}) as typeof fetch;
    hooks.onRawResponse.tapPromise('raw-events',async(result,context)=>{
      const frames:string[]=[];for await(const event of context.bodyHandle!.events({id:'raw-events'}))frames.push(event.raw!);
      const headers=new Headers(result.response.headers);headers.delete('content-encoding');
      return {...result,response:new Response(frames.join(''),{status:result.response.status,headers})};
    });
    const before={...bodyMetrics};
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    expect(await response.text()).toBe(wire);await settled(observations);
    expect(bodyMetrics.decompressions-before.decompressions).toBe(1);
    expect(bodyMetrics.sseParses-before.sseParses).toBe(1);
  });
  test('required SSE rules share one decoder and framer with raw usage observation',async()=>{
    const observations:AttemptObservationEvent[]=[];
    const {config}=fixtures(true,[{name:'usage',async callback(event){observations.push(event);}}]);
    config.routes[0]!.response={body:{add:{value:2}},body_formats:['sse-json']};
    const control=': heartbeat\r\n\r\n';
    const wire=control+'id: abc\r\nretry: 007\r\ndata: {"value":1,"usage":{"output_tokens":7}}\r\n\r\ndata: [DONE]\r\n\r\n';
    globalThis.fetch=Object.assign(async ()=>new Response(Uint8Array.from(gzipSync(wire)),{headers:{'content-type':'text/event-stream','content-encoding':'gzip'}}),{preconnect(){}}) as typeof fetch;
    const before={...bodyMetrics};
    const response=await handleRequest(new Request('http://local/gateway-test'),config,{runtimeState,logging});
    const result=await response.text();
    expect({status:response.status,body:result.startsWith(control)?control:result}).toEqual({status:200,body:control});
    expect(result).toContain('"value":2');expect(result).toContain('retry: 007');
    expect(result.endsWith('data: [DONE]\r\n\r\n')).toBe(true);
    expect(response.headers.get('content-encoding')).toBeNull();
    await settled(observations);
    expect(observations.find(event=>event.phase==='response')).toMatchObject({body:{value:1,usage:{output_tokens:7}},direction:'response',representation:'sse'});
    expect(bodyMetrics.decompressions-before.decompressions).toBe(1);
    expect(bodyMetrics.sseParses-before.sseParses).toBe(1);
  });
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
