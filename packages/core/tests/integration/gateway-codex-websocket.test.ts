import { createHash } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { registerRequestLogs, requestLogWriter } from '../helpers/request-log';
import {afterEach,expect,spyOn,test} from 'bun:test';
import {ScopedPluginRegistry,setScopedPluginRegistry,getScopedPluginRegistry} from '../../src/scoped-plugin-registry';
import {runGatewayRequest,runGatewayWebSocket} from '../../src/gateway/runtime';
import type {AccessLogEntry} from '../../src/logger/access-log-writer';
import type {FileLogEntry} from '../../src/logger/file-log-writer';
import type {RequestLoggerDependencies} from '../../src/logger/request-logger';
import {logger} from '../../src/logger';
import type {LogRequestInit, LogSemanticFact, LogContentPatch, LogTransportPatch} from '../../src/gateway/request-log-contracts';
import {createWebSocketBridge,isWebSocketUpgradeRequest} from '../../src/websocket';
import {setWorkerAdmissionSession} from '../../src/data-admission/worker';
import {ResponsesWebSocketSession} from '../../src/gateway/responses-websocket-session';
import {RequestLogSession} from '../../src/gateway/request-log';
import {REQUEST_LOG_WS_OBSERVER_DEADLINE_MS} from '../../src/gateway/websocket-plugin';
import {ANONYMOUS_PRINCIPAL} from '../../src/plugin-extensions';
import {
  generateWorkerTransportSecret, INTERNAL_DATA_IDENTITY_HEADER, INTERNAL_DATA_IDENTITY_MAC_HEADER,
  INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER, INTERNAL_TRANSPORT_TOKEN_HEADER, restoreWorkerTransportRequest, signDataIdentity,
} from '../../src/config-worker/private-transport';
import capturedBase from '../../../../tests/fixtures/codex-requests/captured-app-base.json';
import capturedPreferences from '../../../../tests/fixtures/codex-requests/captured-app-preferences.json';
const path=new URL('../fixtures/codex-dispatch-plugin.ts',import.meta.url).pathname;
const previous=getScopedPluginRegistry();afterEach(()=>{setScopedPluginRegistry(previous);setWorkerAdmissionSession(null);});
async function waitUntil(predicate:()=>boolean){for(let i=0;i<200;i++){if(predicate())return;await Bun.sleep(10);}throw new Error('Timeout');}
async function setup(endpoints:any[], bindModels=true, logging?:RequestLoggerDependencies, authenticated=false, bridgeOptions?: {closeTimeoutMs?: number}){
  const config:any={logging:{body:{enabled:!!logging?.bodyStorage}},routes:[{id:'e',path:'/codex',websocket:{enabled:true},path_rewrite:{'^/codex':''},plugins:[{name:'codex-router',path,options:{models:!bindModels?[]:endpoints.map((endpoint,index)=>({source:`m${index}`,provider:endpoint.provider??'p',model:endpoint.model ?? `m${index}`,capabilityOverrides:endpoint.capabilityOverrides,allowLossyContinuation:endpoint.allowLossyContinuation,target:{type:'route',id:`t${index}`,protocol:endpoint.protocol}}))}}],endpoints:[{target:endpoints[0].target}]},...endpoints.map((endpoint,index)=>({id:`t${index}`,path:`/target${index}`,plugins:endpoint.plugins??[],path_rewrite:{[`^/target${index}`]:''},websocket:{enabled:endpoint.ws===true},endpoints:[{id:`u${index}`,target:endpoint.target}]}))]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);if(logging)registerRequestLogs(registry.getGatewayHooks());setScopedPluginRegistry(registry);
  const bridge=createWebSocketBridge({closeTimeoutMs:200,...bridgeOptions});const completions=new Set<Promise<void>>();
  let serverMessages = 0;
  const websocket: typeof bridge.websocket = {...bridge.websocket, message(socket, data) {
    serverMessages++;
    return bridge.websocket.message!(socket, data);
  }};
  const transportSecret=authenticated || logging ? generateWorkerTransportSecret() : undefined;
  if(logging && !authenticated)setWorkerAdmissionSession({async admission(operation){
    if(operation==='inspect')return {policyVersion:1,principal:ANONYMOUS_PRINCIPAL,stripCarriers:[],requirements:{}};
    if(operation==='authorize')return {policyVersion:1};
    if(operation==='preview' || operation==='admit')return {version:1,principal:ANONYMOUS_PRINCIPAL,snapshots:{}};
    if(operation==='release')return null;
    throw new Error(`Unexpected fixture admission operation: ${operation}`);
  }});
  const server=Bun.serve({hostname:'127.0.0.1',port:0,websocket,async fetch(nativeRequest,server){
    const websocket=isWebSocketUpgradeRequest(nativeRequest);
    let request=nativeRequest;
    if(transportSecret){
      const wire=JSON.stringify({requestId:crypto.randomUUID(),
        principal:authenticated ? {domain:'data',keyId:'fixture',credentialVersion:1} : ANONYMOUS_PRINCIPAL,
        ...(websocket && logging?.ownerId ? { requestLog: { ownerId: '93000000-0000-4000-8000-000000000001:94000000-0000-4000-8000-000000000001',
          observationOwnerId: logging.ownerId } } : {})});
      const headers=new Headers(nativeRequest.headers);
      headers.set(INTERNAL_TRANSPORT_TOKEN_HEADER,transportSecret);
      headers.set(INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER,nativeRequest.url);
      headers.set(INTERNAL_DATA_IDENTITY_HEADER,wire);
      headers.set(INTERNAL_DATA_IDENTITY_MAC_HEADER,signDataIdentity(wire,nativeRequest.method,nativeRequest.url,transportSecret));
      const restored=restoreWorkerTransportRequest(new Request(nativeRequest.url,{method:nativeRequest.method,headers,
        body:nativeRequest.body,signal:nativeRequest.signal}),transportSecret);
      if(!restored.ok)throw new Error('Could not restore fixture principal');
      request=restored.request;
    }
    if(!websocket)return runGatewayRequest(request,config,{logging});
    const result=await runGatewayWebSocket({request,nativeRequest,server,config,bridge,servingRevision:1,logging,retain(promise){completions.add(promise);void promise.finally(()=>completions.delete(promise));}});
    return result.response;
  }});
  const client=new WebSocket(`ws://127.0.0.1:${server.port}/codex/responses`);const events:any[]=[];
  client.onmessage=event=>events.push(JSON.parse(String(event.data)));
  await new Promise<void>((resolve,reject)=>{client.onopen=()=>resolve();client.onerror=()=>reject(new Error('client connect'));});
  return {url:`http://127.0.0.1:${server.port}/codex/responses`,client,events,bridge,get serverMessages(){return serverMessages;},
    async terminal(start=0){await waitUntil(()=>events.slice(start).some(e=>['response.completed','response.failed','response.incomplete','error'].includes(e.type)));return events.slice(start);},async close(){client.close();await waitUntil(()=>bridge.stats.connections===0 && completions.size===0);await bridge.stop();server.stop(true);await registry.destroy();}};
}
const chat=(text:string)=>[{choices:[{index:0,delta:{content:text},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:2,completion_tokens:1}}];
const anthropic=(text:string)=>[{type:'message_start',message:{usage:{input_tokens:2,output_tokens:0}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:1}},{type:'message_stop'}];
function sse(events:any[]){return new Response(events.map(e=>`data: ${JSON.stringify(e)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});}
test('hosted WS log observation deadline loses only its generation while the next streaming generation settles',async()=>{
  const operations=new Map<string,LogRequestInit>(),semantic:LogSemanticFact[]=[];
  const calls:unknown[]=[];
  let entered!:()=>void,release!:()=>void,lost!:()=>void;
  let secondId:string|undefined,secondSettled!:()=>void;
  let admissionReleased=false,admissionReturned=false;
  const admissionEntered=new Promise<void>(resolve=>{entered=resolve;});
  const admissionGate=new Promise<void>(resolve=>{release=resolve;});
  const observationLost=new Promise<void>(resolve=>{lost=resolve;});
  const secondSettlement=new Promise<void>(resolve=>{secondSettled=resolve;});
  const fragments=Array.from({length:80},(_,index)=>`${index} `);
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    expect(new URL(request.url).pathname).toBe('/v1/chat/completions');
    expect(request.method).toBe('POST');
    calls.push(await request.json());
    return sse(calls.length===1 ? chat('first') : [
      ...fragments.map(fragment=>chat(fragment)[0]), ...chat('').slice(1),
    ]);
  }});
  const env=await setup([{protocol:'chat_completions',target:`http://127.0.0.1:${upstream.port}`}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,
      beginRequest(entry){operations.set(entry.requestId,structuredClone(entry));},
      writeSemantic(fact){
        semantic.push(structuredClone(fact));
        if(fact.kind==='closed' && fact.requestId===secondId)secondSettled();
      }},
    fileLogWriter:{write(){}},
  });
  let checks=0;
  setWorkerAdmissionSession({
    async admission(operation){
      if(operation==='inspect')return {policyVersion:1,principal:ANONYMOUS_PRINCIPAL,stripCarriers:[],requirements:{}};
      if(operation==='authorize')return {policyVersion:1};
      if(operation==='preview' || operation==='admit')return {version:1,principal:ANONYMOUS_PRINCIPAL,snapshots:{}};
      if(operation==='release')return null;
      throw new Error(`Unexpected fixture admission operation: ${operation}`);
    },
    async requestLogActive(trace){
      if(++checks===1){
        trace?.('rpc-fetch-begin');
        entered();await admissionGate;admissionReturned=true;
      }
      return true;
    },
  });
  const handling=spyOn(ResponsesWebSocketSession.prototype,'onMessage');
  const observing=spyOn(RequestLogSession.prototype,'observeWebSocket');
  const preparing=spyOn(RequestLogSession.prototype,'prepareWebSocket');
  const diagnostics=spyOn(console,'error').mockImplementation((...args)=>{
    if(typeof args[0]==='string' && args[0].startsWith('{"event":"request_log_websocket_observation_lost"'))lost();
  });
  const originalTimer=globalThis.setTimeout;
  let closed=false;
  let deadline:(()=>void)|undefined;
  let heldTimer:ReturnType<typeof setTimeout>|undefined;
  let guardTimer:ReturnType<typeof setTimeout>|undefined;
  const timer=spyOn(globalThis,'setTimeout').mockImplementation(((callback:()=>void,delay?:number,...args:unknown[])=>{
    // Only the first request-log branch timer is held; forwarding and other owners keep their real timers.
    const stack=new Error().stack ?? '';
    if(!deadline && delay===REQUEST_LOG_WS_OBSERVER_DEADLINE_MS && stack.includes('observeProtocolMessage') && stack.includes('/websocket/observation.ts')){
      deadline=callback;
      heldTimer=originalTimer(()=>{},2_147_483_647);
      return heldTimer;
    }
    return originalTimer(callback,delay,...args);
  }) as typeof setTimeout);
  const send=(input:string)=>{
    const terminal=new Promise<any>(resolve=>{
      const receive=(event:MessageEvent)=>{
        const frame=JSON.parse(String(event.data));
        if(['response.completed','response.failed','response.incomplete','error'].includes(frame.type)){
          env.client.removeEventListener('message',receive);
          resolve(frame);
        }
      };
      env.client.addEventListener('message',receive);
    });
    env.client.send(JSON.stringify({type:'response.create',model:'m0',input}));
    return terminal;
  };
  try{
    const guard=new Promise<never>((_resolve,reject)=>{
      guardTimer=originalTimer(()=>reject(new Error('hosted generation or log settlement did not complete while the first log RPC remained pending')),2000);
    });
    const firstTerminal=send('first');
    await Promise.race([admissionEntered,guard]);
    timer.mockRestore();
    expect(deadline).toBeDefined();
    expect(await Promise.race([firstTerminal,guard])).toMatchObject({type:'response.completed'});
    expect(handling.mock.calls).toHaveLength(1);
    await Promise.race([handling.mock.results[0]!.value,guard]);
    const firstId=handling.mock.calls[0]![2];
    // The gateway's finally handler prepares settlement before the next generation is sent.
    await Promise.resolve();
    expect(preparing.mock.calls.some(([event])=>event.relatedOperationId===firstId && event.settled===true)).toBe(true);
    expect(preparing.mock.calls.some(([event])=>event.relatedOperationId===firstId && event.direction==='upstream'
      && (event.message.json() as {type?:string}|undefined)?.type==='response.completed')).toBe(true);
    expect(admissionReturned).toBe(false);
    const secondTerminal=send('second');
    expect(await Promise.race([secondTerminal,guard])).toMatchObject({type:'response.completed',response:{output:[
      expect.objectContaining({content:[expect.objectContaining({type:'output_text',text:fragments.join('')})]}),
    ]}});
    expect(env.events.filter(event=>event.type==='response.output_text.delta').slice(-fragments.length).map(event=>event.delta)).toEqual(fragments);
    expect(handling.mock.calls).toHaveLength(2);
    await Promise.race([handling.mock.results[1]!.value,guard]);
    secondId=handling.mock.calls[1]![2];
    expect(secondId).not.toBe(firstId);
    expect(calls).toHaveLength(2);
    await Promise.resolve();
    const secondCreate=preparing.mock.calls.findIndex(([event])=>event.relatedOperationId===secondId && event.direction==='client');
    expect(secondCreate).toBeGreaterThanOrEqual(0);
    expect(preparing.mock.results[secondCreate]!.value).toBeDefined();
    expect(preparing.mock.calls.some(([event])=>event.relatedOperationId===secondId && event.settled===true)).toBe(true);
    expect(checks).toBe(1);
    expect(semantic.filter(fact=>fact.kind==='claim' && fact.requestId===secondId)).toEqual([]);
    expect(admissionReturned).toBe(false);
    deadline!();
    await Promise.race([observationLost,guard]);
    const firstClosed=semantic.filter(fact=>fact.kind==='closed' && fact.requestId===firstId);
    expect(firstClosed.length).toBeGreaterThan(0);
    expect(firstClosed.every(fact=>fact.kind==='closed' && fact.observation==='lost' && !fact.candidate)).toBe(true);
    const firstSnapshot=structuredClone(firstClosed);
    if(semantic.some(fact=>fact.kind==='closed' && fact.requestId===secondId))secondSettled();
    await Promise.race([secondSettlement,guard]);
    expect(checks).toBe(2);
    expect(operations.get(secondId)).toMatchObject({requestId:secondId,transportType:'websocket'});
    expect(semantic.filter(fact=>fact.kind==='claim' && fact.requestId===secondId)).toHaveLength(1);
    const secondClosed=semantic.filter(fact=>fact.kind==='closed' && fact.requestId===secondId);
    expect(secondClosed.at(-1)).toMatchObject({kind:'closed',requestId:secondId,observation:'complete',
      claim:{protocol:'responses',operation:'response.create',requireTerminal:true},
      candidate:{state:'succeeded',basis:'protocol'}});
    const settled=secondClosed.at(-1);
    if(settled?.kind!=='closed')throw new Error('expected second generation settlement');
    expect(settled.requiredOutputSequence).toBe(env.events.length);
    expect(admissionReleased).toBe(false);
    expect(admissionReturned).toBe(false);
    expect(semantic.filter(fact=>fact.kind==='closed' && fact.requestId===firstId)).toEqual(firstSnapshot);
    const secondSnapshot=structuredClone(secondClosed);
    admissionReleased=true;
    release();
    await Promise.race([observing.mock.results[0]!.value,guard]);
    expect(admissionReturned).toBe(true);
    expect(semantic.filter(fact=>fact.kind==='closed' && fact.requestId===firstId)).toEqual(firstSnapshot);
    expect(semantic.filter(fact=>fact.kind==='closed' && fact.requestId===secondId)).toEqual(secondSnapshot);
    await env.close();
    closed=true;
    expect(semantic.filter(fact=>fact.kind==='closed' && fact.requestId===firstId)).toEqual(firstSnapshot);
    expect(semantic.filter(fact=>fact.kind==='closed' && fact.requestId===secondId)).toEqual(secondSnapshot);
    expect(diagnostics.mock.calls.some(([line])=>typeof line==='string'
      && line.includes('"event":"request_log_websocket_observation_lost"')
      && line.includes('"reason":"observer-timeout"')
      && line.includes('"stage":"rpc-fetch-begin"'))).toBe(true);
  }finally{
    release();
    timer.mockRestore();
    if(heldTimer)clearTimeout(heldTimer);
    if(guardTimer)clearTimeout(guardTimer);
    try{await observing.mock.results[0]?.value;if(!closed)await env.close();}
    finally{handling.mockRestore();observing.mockRestore();preparing.mockRestore();diagnostics.mockRestore();setWorkerAdmissionSession(null);upstream.stop(true);}
  }
});
test('provider extensions survive HTTP JSON and WS SSE while invalid upstream output returns structured 502',async()=>{
 let calls=0;
 const operations = new Map<string, LogRequestInit>();
 const semantic: LogSemanticFact[] = [];
 const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  calls++;const body=await request.json();
  const invalid=body.messages.some((message:any)=>JSON.stringify(message.content).includes('invalid-output'));
  const invalidStream=body.messages.some((message:any)=>JSON.stringify(message.content).includes('invalid-stream'));
  const message={role:'assistant',content:'GLM_OK',reasoning_content:'checked',provider_specific_fields:{refusal:null},...(invalid?{audio:{id:'unsupported'}}:{})};
  if(!body.stream||invalid)return Response.json({id:'provider-id',request_id:'trace',choices:[{index:0,message,finish_reason:'stop',provider_specific_fields:{region:'test'}}]});
  return sse([{request_id:'trace',choices:[{index:0,delta:message,finish_reason:null,provider_specific_fields:{region:'test'}}]},
   {request_id:'trace',choices:[{delta:invalidStream?{audio:{id:'unsupported'}}:{provider_specific_fields:{refusal:null}},finish_reason:'stop'}]},
   {request_id:'trace',choices:[],usage:{prompt_tokens:2,completion_tokens:1}}]);
 }});
 const env=await setup([{protocol:'chat_completions',provider:'zai',model:'glm-5.3-flash',target:`http://127.0.0.1:${upstream.port}`}],true,{
  ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
  accessLogWriter:{...requestLogWriter,
   beginRequest(entry){operations.set(entry.requestId,structuredClone(entry));},
   writeSemantic(fact){semantic.push(structuredClone(fact));}},fileLogWriter:{write(){}},
 });
 const diagnostics = spyOn(console, 'error').mockImplementation(() => {});
 try{
  for(const invalid of [false,true]) {
   const input=invalid?'invalid-output':'hello';
   const response=await fetch(env.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'m0',input})});
   expect(response.status).toBe(invalid?502:200);expect(response.headers.get('content-type')).toContain('application/json');
   const json=await response.json() as any;
   if(invalid)expect(json).toMatchObject({error:'llm_adapter_unsupported_content',param:'audio'});
   else {expect(json.status).toBe('completed');expect(JSON.stringify(json.output)).toContain('GLM_OK');expect(JSON.stringify(json)).not.toContain('provider_specific_fields');}
   const start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',input}));
   const terminal=(await env.terminal(start)).at(-1);
   if(invalid)expect(terminal).toMatchObject({type:'error',status:502,error:{code:'llm_adapter_unsupported_content',param:'audio'}});
   else {expect(terminal.type).toBe('response.completed');expect(JSON.stringify(terminal.response.output)).toContain('GLM_OK');expect(terminal.response.usage.total_tokens).toBe(3);}
  }
  let start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'invalid-stream'}));
  const failed=await env.terminal(start);
  expect(failed.at(-1)).toMatchObject({type:'error',status:502,error:{code:'codex_router_generation_failed'}});
  expect(failed.some(event=>event.type==='response.completed')).toBe(false);
  const failedOperations = () => semantic.filter(fact=>fact.kind==='closed'
   && fact.executionCause && operations.get(fact.requestId)?.transportType==='websocket');
  await waitUntil(()=>failedOperations().length===2);
  const failures = diagnostics.mock.calls.flatMap(([line]) =>
    typeof line === 'string' && line.startsWith('{"event":"codex_router_generation_failed"') ? [JSON.parse(line)] : []);
  expect(failures).toEqual([{
    event:'codex_router_generation_failed',requestId:failedOperations().at(-1)!.requestId,stage:'response_sse',
    exceptions:[
      {name:'BodyProcessingError',code:'invalid_response_body',message:'invalid_response_body'},
      {name:'DataAdmissionError',code:'llm_adapter_unsupported_content',message:'llm_adapter_unsupported_content'},
    ],
  }]);
  start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'recover'}));
  expect((await env.terminal(start)).at(-1).type).toBe('response.completed');
  expect(calls).toBe(6);
 }finally{diagnostics.mockRestore();await env.close();upstream.stop(true);}
});
test('unexpected upstream stream errors keep safe codes without logging opaque exception text',async()=>{
  const originalFetch = globalThis.fetch;
  const diagnostics = spyOn(console, 'error').mockImplementation(() => {});
  const warnings = spyOn(logger, 'warn');
  const secret = 'synthetic raw tool output and credential qjvh2PLqQ9iRQx';
  let failStream!: (reason: Error) => void;
  globalThis.fetch = Object.assign(() => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      failStream = reason => controller.error(reason);
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"id":"resp_fixture","object":"response","status":"in_progress","output":[]}}\n\n'));
    },
  }), {headers:{'content-type':'text/event-stream'}})), {preconnect(){}}) as typeof fetch;
  const env = await setup([{protocol:'responses',target:'http://unused.test'}]);
  try {
    env.client.send(JSON.stringify({type:'response.create',model:'m0',input:secret}));
    await waitUntil(()=>env.events.some(event=>event.type==='response.created'));
    failStream(Object.assign(new TypeError(secret, {cause:new Error(secret)}), {code:'ECONNRESET'}));
    const failed = (await env.terminal()).at(-1);
    expect(failed).toMatchObject({type:'error',status:502,error:{code:'codex_router_generation_failed'}});
    const line = diagnostics.mock.calls.find(([value]) =>
      typeof value === 'string' && value.startsWith('{"event":"codex_router_generation_failed"'))?.[0] as string;
    expect(line).toBeDefined();
    expect(JSON.parse(line)).toMatchObject({
      stage:'response_sse',
      exceptions:expect.arrayContaining([
        {name:'TypeError',code:'ECONNRESET',message:'[REDACTED]'},
        {name:'Error',message:'[REDACTED]'},
      ]),
    });
    expect(line).not.toContain(secret);
    expect(JSON.stringify(failed)).not.toContain(secret);
  } finally {
    try {
      await env.close();
      expect(JSON.stringify(warnings.mock.calls)).not.toContain(secret);
    } finally {
      warnings.mockRestore();
      diagnostics.mockRestore();
      globalThis.fetch = originalFetch;
    }
  }
});

test('native Responses diagnostics distinguish a truncated stream from an invalid frame',async()=>{
  let failUpstream: ((invalid: boolean) => void) | undefined;
  const upstream = Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){
    if (server.upgrade(request)) return;
    return new Response('WS required',{status:400});
  },websocket:{message(socket){
    failUpstream = invalid => { if (invalid) socket.send('invalid-json'); else socket.close(1000); };
    socket.send(JSON.stringify({type:'response.created',response:{id:'resp_fixture',object:'response',status:'in_progress',output:[]}}));
  }}});
  const env = await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true}]);
  const diagnostics = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const invalid of [false, true]) {
      const start = env.events.length;
      env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello'}));
      await waitUntil(()=>env.events.slice(start).some(event=>event.type==='response.created'));
      failUpstream!(invalid);
      expect((await env.terminal(start)).at(-1)).toMatchObject({type:'error',status:502,error:{code:'codex_router_generation_failed'}});
    }
    const failures = diagnostics.mock.calls.flatMap(([line]) =>
      typeof line === 'string' && line.startsWith('{"event":"codex_router_generation_failed"') ? [JSON.parse(line)] : []);
    expect(failures.map(failure=>failure.stage)).toEqual(['response_sse','response_sse']);
    expect(failures[0].exceptions).toContainEqual({name:'Error',message:'WebSocket Responses stream truncated before terminal event'});
    expect(failures[1].exceptions).toContainEqual({name:'Error',message:'Invalid JSON WebSocket Responses event'});
  } finally {
    diagnostics.mockRestore();
    await env.close();
    upstream.stop(true);
  }
});
test('Responses logs distinguish client HTTP POST from a WebSocket operation on the same path',async()=>{
  const access=new Map<string,AccessLogEntry>(),files:FileLogEntry[]=[],calls:any[]=[];
  const operations=new Map<string,LogRequestInit>(),semantic:LogSemanticFact[]=[],content=new Map<string,LogContentPatch>(),transports:LogTransportPatch[]=[];
  const bodies=new Map<string,unknown>();
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){calls.push({method:request.method,upgrade:request.headers.get('upgrade')});return sse(chat('answer'));}});
  const env=await setup([{protocol:'chat_completions',target:`http://127.0.0.1:${upstream.port}`,ws:true}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeAttempt(entry){access.set(entry.requestId,structuredClone(entry));},
      beginRequest(entry){operations.set(entry.requestId,entry);},writeSemantic(fact){semantic.push(fact);},
      patchContent(patch){content.set(`${patch.requestId}:${patch.direction}`,patch);},patchTransport(patch){transports.push(patch);}},
    fileLogWriter:{write(entry){files.push(structuredClone(entry));}},
    bodyStorage:{async save(){return null;},async saveStream(id,chunks,type){
      let text='';for await(const chunk of chunks)text+=chunk;
      const key=`${type}-${id}`;bodies.set(key,JSON.parse(text));return key;
    }},
  });
  try {
    const body={model:'m0',input:'hello',stream:true};
    const response=await fetch(env.url,{method:'POST',headers:{'content-type':'application/json','x-transport-type':'websocket'},body:JSON.stringify(body)});
    expect(response.status).toBe(200);expect(await response.text()).toContain('response.completed');
    const create={...body,type:'response.create',client_metadata:{trace:'fixture'}};
    env.client.send(JSON.stringify(create));
    const frames=await env.terminal();expect(frames.at(-1).type).toBe('response.completed');
    const attempts=()=>files.filter(entry=>entry.recordKind!=='operation');
    await waitUntil(()=>attempts().length===2 && operations.size===1 && content.size===2
      && semantic.some(fact=>fact.kind==='closed'));
    const path='/codex/responses';
    const operation={method:'GET',path,transportType:'websocket'};
    expect(attempts()).toEqual([
      expect.objectContaining({method:'POST',path,status:200,transportType:'http'}),
      expect.objectContaining({method:'POST',path,status:200,transportType:'http'}),
    ]);
    expect([...operations.values()]).toEqual([expect.objectContaining(operation)]);
    const [main]=operations.values();
    expect(attempts().filter(entry=>entry.operationId===main!.requestId)).toHaveLength(1);
    expect(access.get(attempts().find(entry=>entry.operationId===main!.requestId)!.requestId)).toMatchObject({
      operationId:main!.requestId,accessId:main!.connectionId,attemptNumber:1,transportType:'http'});
    expect(semantic.at(-1)).toMatchObject({kind:'closed',requestId:main!.requestId,observation:'complete',
      claim:{protocol:'responses',operation:'response.create',requireTerminal:true},candidate:{state:'succeeded',basis:'protocol'}});
    expect(transports).toEqual([]);
    expect(main).toMatchObject({ scope: 'request', ownerId: '93000000-0000-4000-8000-000000000001:94000000-0000-4000-8000-000000000001' });
    expect(semantic.at(-1)).toMatchObject({ requiredOutputSequence: frames.length, revision: expect.any(Number) });
    expect(files.filter(entry=>entry.transportType==='websocket')).toEqual([]);
    expect([...access.values()].filter(entry=>entry.transportType==='websocket')).toEqual([]);
    expect(access.get(attempts()[0]!.requestId)).toMatchObject({method:'POST',path,transportType:'http'});
    const input=content.get(`${main!.requestId}:input`)!.content.nativeRef;
    const output=content.get(`${main!.requestId}:output`)!.content;
    expect(input?.state).toBe('available');
    if(input?.state!=='available'||output.contentRef?.state!=='available')throw new Error('missing captured evidence');
    expect(bodies.get(input.ref)).toEqual([create]);
    expect(frames.filter(frame=>frame.type==='response.output_text.delta').map(frame=>frame.delta)).toEqual(['answer']);
    expect(frames.at(-1)).toMatchObject({type:'response.completed',response:{output:[
      expect.objectContaining({content:[expect.objectContaining({type:'output_text',text:'answer'})]}),
    ]}});
    expect(output).toMatchObject({capture:{state:'available'},projection:'complete',nativeRef:{state:'unavailable',reason:'capture_failed'}});
    expect(bodies.get(output.contentRef.ref)).toContainEqual({mode:'replace',part:{type:'text',group:'output/0/part/0',text:'answer'}});
    expect(bodies.has(`response-${main!.requestId}`)).toBe(false);
    expect(calls).toEqual([{method:'POST',upgrade:null},{method:'POST',upgrade:null}]);
    const start=env.events.length;
    const diagnostic=spyOn(console,'error').mockImplementation(()=>{});
    env.client.send(JSON.stringify({type:'unknown'}));
    expect((await env.terminal(start)).at(-1)).toMatchObject({type:'error',status:422,error:{code:'codex_router_unsupported_websocket_event'}});
    await waitUntil(()=>content.size===4 && semantic.some(fact=>fact.kind==='closed' && fact.executionCause?.kind==='rejected'));
    const rejected=semantic.find(fact=>fact.kind==='closed' && fact.executionCause?.kind==='rejected')!;
    expect(rejected).toMatchObject({observation:'complete',requiredOutputSequence:start+1});
    for(const direction of ['input','output']) {
      expect(content.get(`${rejected.requestId}:${direction}`)?.content).toEqual({
        capture:{state:'unavailable',reason:'not_captured'},projection:'partial',
        contentRef:{state:'unavailable',reason:'not_captured'},nativeRef:{state:'unavailable',reason:'not_captured'},
      });
    }
    const unsupported=diagnostic.mock.calls.map(([line])=>String(line)).filter(line=>line.startsWith('{"event":"codex_router_unsupported_websocket_event"'))
      .map(line=>JSON.parse(line));
    expect(unsupported).toEqual([expect.objectContaining({event:'codex_router_unsupported_websocket_event',requestId:rejected.requestId,
      connectionId:main!.connectionId,eventType:'unknown',hasActiveTurn:false})]);
    diagnostic.mockClear();
    env.client.send(JSON.stringify({type:'secret payload'}));
    expect((await env.terminal(env.events.length)).at(-1)).toMatchObject({type:'error',status:422});
    const redacted=diagnostic.mock.calls.map(([line])=>String(line)).join('\n');
    expect(redacted).toContain('"eventType":"[INVALID:string]"');
    expect(redacted).not.toContain('secret payload');
    diagnostic.mockRestore();
  }finally{await env.close();upstream.stop(true);}
});
test('captured full WS requests preserve tools, canonical continuation and actionable errors',async()=>{
  const calls:any[]=[];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){calls.push(await request.json());return sse(chat('{"title":"fixture","description":"fixture"}'));}});
  const env=await setup([{protocol:'chat_completions',provider:'zai',model:'glm-5.3-flash',target:`http://127.0.0.1:${upstream.port}`}]);
  try{
    for(const [captured,count] of [[capturedBase,11],[capturedPreferences,13]] as const){
      const start=env.events.length;env.client.send(JSON.stringify({...captured,type:'response.create',model:'m0'}));
      const first=(await env.terminal(start)).at(-1);expect(first.type).toBe('response.completed');expect(calls.at(-1).tools).toHaveLength(count);
    }
    await Bun.sleep(20);
    let start=env.events.length;const id=env.events.at(-1).response.id;
    env.client.send(JSON.stringify({type:'response.create',model:'m0',previous_response_id:id,input:[{type:'additional_tools',role:'developer',tools:[{type:'function',name:'current_only',parameters:{type:'object'}}]},{role:'user',content:'continue'}]}));
    expect((await env.terminal(start)).at(-1).type).toBe('response.completed');expect(calls.at(-1).tools).toHaveLength(1);
    await Bun.sleep(20);start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'x',access_programs:{cyber:'daybreak_red'}}));
    const error=(await env.terminal(start)).at(-1);expect(error.error).toMatchObject({code:'llm_adapter_unsupported_access_program',param:'access_programs.cyber',message:'Protocol payload cannot be represented faithfully'});expect(calls).toHaveLength(3);
  }finally{await env.close();upstream.stop(true);}
});
test('real WS binding protocol selects HTTP conversion on WS-enabled targets; prewarm and history switch',async()=>{
  const calls:any[]=[]; let upgradeAttempts = 0;
  const attempts = new Map<string, AccessLogEntry>();
  const semantic: LogSemanticFact[] = [];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){if (request.headers.get('upgrade') === 'websocket') upgradeAttempts++; const body=await request.json();calls.push({url:request.url,body});return sse(request.url.endsWith('/messages')?anthropic('second'):chat('first'));}});
  const base=`http://127.0.0.1:${upstream.port}`;const env=await setup([{protocol:'chat_completions',target:base,ws:true},{protocol:'anthropic_messages',target:base,ws:true}], true, {
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{ ...requestLogWriter, writeAttempt(entry) { attempts.set(entry.requestId, structuredClone(entry)); },
      writeSemantic(fact) { semantic.push(structuredClone(fact)); } },
  });
  try{
    env.client.send(JSON.stringify({type:'response.create',generate:false,model:'m0',input:[{role:'developer',content:'rules'}]}));const warm=await env.terminal();expect(calls).toHaveLength(0);const warmId=warm.at(-1).response.id;
    await waitUntil(() => semantic.some(fact => fact.kind === 'closed' && fact.candidate?.basis === 'gateway' && fact.candidate.state === 'succeeded'));
    const prewarm = semantic.find(fact => fact.kind === 'closed' && fact.candidate?.basis === 'gateway')!;
    expect([...attempts.values()].filter(attempt => attempt.operationId === prewarm.requestId)).toEqual([]);
    let start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',previous_response_id:warmId,input:'hello'}));const first=await env.terminal(start);expect(first.at(-1).type).toBe('response.completed');expect(calls).toHaveLength(1);expect(calls[0].body.messages).toHaveLength(2);
    start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m1',previous_response_id:first.at(-1).response.id,input:'next'}));const second=await env.terminal(start);expect(second.at(-1).type).toBe('response.completed');expect(calls).toHaveLength(2);expect(calls[1].url).toEndWith('/messages');expect(calls[1].body.messages.map((m:any)=>m.role)).toEqual(['user','assistant','user']);expect(calls[1].body.system).toContain('rules'); expect(upgradeAttempts).toBe(0);
    start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',previous_response_id:'missing',input:'next'}));expect((await env.terminal(start)).at(-1).error.code).toContain('history_missing');expect(calls).toHaveLength(2);
    await waitUntil(() => semantic.some(fact => fact.kind === 'closed' && fact.executionCause?.kind === 'rejected'));
    const rejected = semantic.find(fact => fact.kind === 'closed' && fact.executionCause?.kind === 'rejected')!;
    expect([...attempts.values()].filter(attempt => attempt.operationId === rejected.requestId)).toEqual([]);
    expect([...attempts.values()].filter(attempt => attempt.operationId)).toEqual([
      expect.objectContaining({ attemptNumber: 1 }), expect.objectContaining({ attemptNumber: 1 }),
    ]);
  }finally{await env.close();upstream.stop(true);}
});
test('a prewarmed response ID stays usable however long the client connection idles',async()=>{
  const calls:any[]=[];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){calls.push(await request.json());return sse(chat('first'));}});
  const env=await setup([{protocol:'chat_completions',target:`http://127.0.0.1:${upstream.port}`,ws:true}]);
  // The clock keeps running, shifted once: the first message arrives fifty minutes after the prewarm.
  const realNow=Date.now.bind(Date);
  let clockOffset=0;
  const clock=spyOn(Date,'now').mockImplementation(()=>realNow()+clockOffset);
  try{
    env.client.send(JSON.stringify({type:'response.create',generate:false,model:'m0',input:[{role:'developer',content:'rules'}]}));
    const warmId=(await env.terminal()).at(-1).response.id;expect(calls).toHaveLength(0);
    clockOffset=50*60_000;
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'m0',previous_response_id:warmId,input:'hello'}));
    const first=await env.terminal(start);
    expect(first.at(-1).type).toBe('response.completed');
    expect(first.some(event=>event.type==='error')).toBe(false);
    expect(calls).toHaveLength(1);expect(calls[0].messages).toHaveLength(2);
  }finally{clock.mockRestore();await env.close();upstream.stop(true);}
});
test('authenticated WS resolves opaque cross-model history only through an opted-in Chat binding',async()=>{
  const calls:any[]=[];
  const semantic: LogSemanticFact[] = [];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    calls.push({path:new URL(request.url).pathname,body:await request.json()});
    return sse(chat('continued'));
  }});
  const target=`http://127.0.0.1:${upstream.port}`;
  const env=await setup([
    {protocol:'responses',target},
    {protocol:'chat_completions',target,provider:'zai',model:'glm-5.3',allowLossyContinuation:true},
    {protocol:'chat_completions',target},
    {protocol:'responses',target},
  ],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeSemantic(fact){semantic.push(structuredClone(fact));}},
  },true);
  const diagnostics=spyOn(console,'error').mockImplementation(()=>{});
  const principal={domain:'data',keyId:'fixture',credentialVersion:1};
  setWorkerAdmissionSession({async admission(operation,payload){
    if(operation==='inspect')return {policyVersion:1,principal,stripCarriers:[],requirements:{}};
    if(operation==='authorize')return {policyVersion:1};
    if(operation==='preview' || operation==='admit')return {version:1,principal,snapshots:{}};
    if(operation==='release')return null;
    throw new Error(`Unexpected fixture admission operation: ${operation}`);
  }});
  const send=async (body:Record<string,unknown>)=>{
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',...body}));
    return (await env.terminal(start)).at(-1);
  };
  try{
    const input=[
      {role:'user',content:'start'},
      {type:'reasoning',summary:[{type:'summary_text',text:'Readable summary'}],encrypted_content:'fixture-cipher'},
      {role:'assistant',content:'previous answer'},
      {type:'configuration_update',reasoning:{effort:'max'}},
    ];
    const first=await send({generate:false,model:'m0',input});
    const previous_response_id=first.response.id;
    for(const [model,branch,reason] of [
      ['m2','target_history_protocol','opaque_history_unsupported'],
      ['m3','cross_model_dispatch','dispatch_protocol_mismatch'],
      ['unbound','cross_model_dispatch','dispatch_target_missing'],
    ]) {
      diagnostics.mockClear();
      const closedBefore=semantic.filter(fact=>fact.kind==='closed' && fact.executionCause?.kind==='rejected').length;
      expect(await send({model,previous_response_id,input:'continue'})).toMatchObject({
        type:'error',status:422,error:{code:'codex_router_unrestorable_history_start_new_conversation'},
      });
      await waitUntil(()=>semantic.filter(fact=>fact.kind==='closed' && fact.executionCause?.kind==='rejected').length>closedBefore);
      const rejected=semantic.filter(fact=>fact.kind==='closed' && fact.executionCause?.kind==='rejected').at(-1)!;
      expect(diagnostics.mock.calls).toEqual([[JSON.stringify({
        event:'codex_router_history_rejected',code:'codex_router_unrestorable_history_start_new_conversation',
        requestId:rejected.requestId,branch,reason,
      })]]);
    }
    diagnostics.mockClear();
    expect(calls).toHaveLength(0);
    expect(await send({model:'m1',previous_response_id,input:'continue',reasoning:{effort:'medium'}})).toMatchObject({type:'response.completed'});
    expect(calls).toEqual([{path:'/v1/chat/completions',body:expect.objectContaining({
      reasoning_effort:'max',
      messages:[{role:'user',content:'start'},{role:'assistant',content:'previous answer',reasoning_content:'Readable summary'},{role:'user',content:'continue'}],
    })}]);
    const compacted=await send({generate:false,model:'m0',input:[{type:'compaction',encrypted_content:'fixture-compaction'}]});
    expect(await send({model:'m1',previous_response_id:compacted.response.id,input:'continue'})).toMatchObject({type:'response.completed'});
    expect(calls[1]).toMatchObject({path:'/v1/chat/completions',body:{messages:[
      {role:'user',content:expect.stringContaining('compacted and is unavailable')},
      {role:'user',content:'continue'},
    ]}});
    expect(diagnostics.mock.calls).toEqual([]);
  }finally{diagnostics.mockRestore();try {await env.close();} finally {setWorkerAdmissionSession(null);upstream.stop(true);}}
});

test('Chat accepts compaction and phased assistant history from an unbound native model over HTTP and WS',async()=>{
  const calls: {path:string;body:any}[]=[];
  const compacted={type:'compaction',id:'cmp_fixture',encrypted_content:'fixture-opaque-compaction',internal_chat_message_metadata_passthrough:{turn_id:'fixture'}};
  const retained=Array.from({length:968},(_,index)=>({role:index%2?'user':'assistant',content:`retained message ${index}`}));
  const input=[
    ...Array.from({length:28},(_,index)=>({role:index%2?'assistant':'user',content:`visible message ${index}`})),
    compacted,
    {type:'function_call',call_id:'lookup-call',name:'lookup',arguments:'{}'},
    {type:'function_call_output',call_id:'lookup-call',output:'complete fixture result'},
    ...retained.map((message,index)=>index===54 ? {...message,type:'message',id:'msg_fixture',status:'completed',phase:'commentary',
      content:[{type:'output_text',text:message.content,annotations:[],logprobs:[]}]} : message),
    {role:'user',content:'continue'},
  ];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    const path=new URL(request.url).pathname;
    const body=await request.json();
    calls.push({path,body});
    if(path==='/responses')return sse([{type:'response.completed',response:{
      id:'resp_native',object:'response',status:'completed',model:'gpt-fixture',output:[],
    }}]);
    if(path==='/v1/chat/completions')return sse(chat('continued'));
    return new Response(null,{status:404});
  }});
  const target=`http://127.0.0.1:${upstream.port}`;
  const env=await setup([{protocol:'responses',target},{protocol:'chat_completions',target,allowLossyContinuation:true},{protocol:'chat_completions',target}]);
  const send=async(model:string)=>{
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model,input}));
    return (await env.terminal(start)).at(-1);
  };
  try {
    expect(await send('m2')).toMatchObject({
      type:'error',status:422,error:{code:'codex_router_compaction_unrestorable',param:'input[28]'},
    });
    expect(calls).toHaveLength(0);
    expect(await send('m1')).toMatchObject({type:'response.completed'});
    const response=await fetch(env.url,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({model:'m1',input,stream:true})});
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('response.completed');
    expect(calls.map(call=>call.path)).toEqual(['/v1/chat/completions','/v1/chat/completions']);
    for(const {body} of calls) {
      expect(body.messages).toEqual([
        ...input.slice(0,28),
        {role:'user',content:expect.stringContaining('compacted and is unavailable')},
        expect.objectContaining({role:'assistant',tool_calls:[expect.objectContaining({id:'lookup-call'})]}),
        {role:'tool',tool_call_id:'lookup-call',content:'complete fixture result'},
        ...retained.map((message,index)=>index===54 ? {...message,content:[{type:'text',text:message.content}]} : message),
        {role:'user',content:'continue'},
      ]);
      expect(JSON.stringify(body)).not.toContain(compacted.encrypted_content);
      expect(JSON.stringify(body)).not.toMatch(/logprobs|turn_id/);
    }
    const native=await fetch(env.url,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({model:'gpt-fixture',input,stream:true})});
    expect(native.status).toBe(200);
    expect(await native.text()).toContain('resp_native');
    expect(calls[2]).toMatchObject({path:'/responses',body:{model:'gpt-fixture',input}});
  }finally{await env.close();upstream.stop(true);}
});

test('WS generation errors retain bounded redacted upstream diagnostics and recover on the same connection',async()=>{
 const longMessage='Tool results must follow tool_calls.\nBearer private-bearer sk-private-key api_key=private-key access_token=private-access\n'+ 'x'.repeat(700);
 const cases=[
  {status:400,body:{error:{code:'400',type:'invalid_request_error',message:longMessage,param:'messages[13].role'}},code:'400',type:'invalid_request_error',param:'messages[13].role'},
  {status:429,body:{error:{code:'rate_limit',type:'rate_limit_error',message:'retry later'}},code:'rate_limit',type:'rate_limit_error'},
  {status:422,body:{error:'local_denied',message:'local error',param:'input[0]'},code:'local_denied',type:'invalid_request_error',param:'input[0]'},
  {status:400,body:{error:{code:42,type:'invalid type',message:'safe message',param:'bad param'}},code:'codex_router_generation_rejected',type:'invalid_request_error'},
  {status:400,body:{error:{code:'x'.repeat(129),type:'x'.repeat(129),message:{nested:'private'}}},code:'codex_router_generation_rejected',type:'invalid_request_error'},
  {status:502,body:{error:[],message:'unrecognized private text'},code:'codex_router_generation_rejected',type:'invalid_request_error'},
  {status:502,body:'<html>private upstream failure</html>',code:'codex_router_generation_rejected',type:'invalid_request_error'},
  {status:502,body:'',code:'codex_router_generation_rejected',type:'invalid_request_error'},
  {status:400,body:{error:{code:'bad_request',message:'Authentication failed: {"authorization":"Basic dXNlcjpzZWNyZXQ=","cookie":"theme=dark; session=private-cookie"}\nAuthorization: Basic dXNlcjpzZWNyZXQ=\nCookie: theme=dark; session=private-cookie'}},code:'bad_request',type:'invalid_request_error'},
 ];
 let calls=0;
 const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
  const item=cases[calls++];
  return item ? typeof item.body==='string'?new Response(item.body,{status:item.status}):Response.json(item.body,{status:item.status}) : sse(chat('recovered'));
 }});
 const env=await setup([{protocol:'chat_completions',target:`http://127.0.0.1:${upstream.port}`}]);
 try{
  for(const [index,item] of cases.entries()){
   const start=env.events.length;
   env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello'}));
   const terminal=(await env.terminal(start)).at(-1);
   expect(terminal).toMatchObject({type:'error',status:item.status,error:{code:item.code,type:item.type}});
   expect(terminal.error.param).toBe('param' in item?item.param:undefined);
   expect(terminal.error.message.length).toBeLessThanOrEqual(512);
   expect(terminal.error.message).not.toMatch(/[\x00-\x1f\x7f]/);
   expect(JSON.stringify(terminal)).not.toMatch(/private-|private upstream|unrecognized private/);
   expect(terminal.error.message).not.toContain('dXNlcjpzZWNyZXQ=');expect(terminal.error.message).not.toContain('theme=dark');
   if(index===0){expect(terminal.error.message).toStartWith('Tool results must follow tool_calls.');expect(terminal.error.message).toContain('[REDACTED]');expect(terminal.error.message.length).toBe(512);}
   if(index===1)expect(terminal.error.message).toBe('retry later');
   if(index===2)expect(terminal.error.message).toBe('local error');
   if(index===3)expect(terminal.error.message).toBe('safe message');
   if(index>=4 && index<=7)expect(terminal.error.message).toBe(item.code);
   if(index===8){expect(terminal.error.message).toStartWith('Authentication failed:');expect(terminal.error.message).toContain('[REDACTED]');}
  }
  const start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'continue'}));
  expect((await env.terminal(start)).at(-1).type).toBe('response.completed');expect(calls).toBe(cases.length+1);
 }finally{await env.close();upstream.stop(true);}
});

test('real WS native Responses target uses WS transport once per generation',async()=>{
  const calls:any[]=[];const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){if(server.upgrade(request))return;return new Response('HTTP not supported',{status:400});},websocket:{message(socket,message){const body=JSON.parse(String(message));calls.push(body);const response={id:`resp_${calls.length}`,object:'response',status:'completed',model:body.model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'native'}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};socket.send(JSON.stringify({type:'response.created',response:{...response,status:'in_progress',output:[]}}));socket.send(JSON.stringify({type:'response.completed',response}));}}});
  const env=await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true,model:'destination'}]);
  try{for(let i=0;i<2;i++){const start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello'}));const terminal=(await env.terminal(start)).at(-1);expect(terminal.type).toBe('response.completed');expect(terminal.response.model).toBe('m0');}expect(calls).toHaveLength(2);expect(calls.every(call=>call.type==='response.create' && call.model==='destination')).toBe(true);}finally{await env.close();upstream.stop(true);}
});
test('busy generation refuses overlap and cancel aborts actual pipeline',async()=>{
  const original=globalThis.fetch;let calls=0,aborted=0;
  globalThis.fetch=Object.assign((_url:any,options:any)=>{calls++;return new Promise<Response>((_resolve,reject)=>options.signal.addEventListener('abort',()=>{aborted++;reject(new Error('cancelled'));},{once:true}));},{preconnect(){}}) as any;
  const env=await setup([{protocol:'chat_completions',target:'http://unused.test'}]);
  try{env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello'}));await waitUntil(()=>calls===1);env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'overlap'}));await waitUntil(()=>env.events.some(e=>e.error?.code==='codex_router_response_busy'));expect(calls).toBe(1);env.client.send(JSON.stringify({type:'response.cancel'}));await waitUntil(()=>aborted===1 && env.events.some(e=>e.error?.code==='codex_router_generation_cancelled'));expect(env.events.some(e=>e.type==='response.completed')).toBe(false);}finally{await env.close();globalThis.fetch=original;}
});
test('disconnect aborts active generation and drains retained connection resources',async()=>{
  const original=globalThis.fetch;let calls=0,aborted=0;
  const semantic:LogSemanticFact[]=[];
  globalThis.fetch=Object.assign((_url:any,options:any)=>{calls++;return new Promise<Response>((_resolve,reject)=>options.signal.addEventListener('abort',()=>{aborted++;reject(new Error('cancelled'));},{once:true}));},{preconnect(){}}) as any;
  const env=await setup([{protocol:'chat_completions',target:'http://unused.test'}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeSemantic(fact){semantic.push(structuredClone(fact));}},
  });
  try {
    env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello'}));
    await waitUntil(()=>calls===1 && semantic.some(fact=>fact.kind==='claim'));
    const id=semantic.find(fact=>fact.kind==='claim')!.requestId;
    env.client.close(1011);
    await waitUntil(()=>aborted===1 && semantic.some(fact=>fact.requestId===id && fact.kind==='closed'));
    expect(env.events.some(e=>e.type==='response.completed')).toBe(false);
    expect(semantic.find(fact=>fact.requestId===id && fact.kind==='closed')).toMatchObject({
      observation:'complete',executionCause:{kind:'interrupted',code:'websocket_peer_closed'},
    });
  }finally{await env.close();globalThis.fetch=original;}
});

for (const bindModels of [false, true]) test(`unbound native model retains WS transport with ${bindModels ? 'other bindings' : 'empty bindings'}`, async () => {
  const calls:any[]=[];
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){if(server.upgrade(request))return;return new Response('WS required',{status:400});},websocket:{message(socket,message){const body=JSON.parse(String(message));calls.push(body);socket.send(JSON.stringify({type:'response.completed',response:{id:'native-unbound',object:'response',status:'completed',model:body.model,output:[]}}));}}});
  const env=await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true}],bindModels);
  try {
    env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:'hello'}));
    const terminal=(await env.terminal()).at(-1);
    expect(terminal.type).toBe('response.completed');expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({type:'response.create',model:'unbound-model'});
  } finally {await env.close();upstream.stop(true);}
});

test('persistent unbound native WS plaintext history continues through a bound Chat model',async()=>{
  const nativeCalls:any[]=[],chatCalls:any[]=[];
  let nativeConnections=0;
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request,server){
    if(request.headers.get('upgrade')==='websocket'){
      if(server.upgrade(request))return;
      return new Response('WS upgrade failed',{status:400});
    }
    if(new URL(request.url).pathname!=='/v1/chat/completions')return new Response('Not found',{status:404});
    chatCalls.push(await request.json());
    return sse(chat('continued'));
  },websocket:{
    open(){nativeConnections++;},
    message(socket,message){
      const body=JSON.parse(String(message));nativeCalls.push(body);
      const response={id:'native-plaintext',object:'response',status:'completed',model:body.model,
        output:[{type:'message',id:'native-message',status:'completed',role:'assistant',
          content:[{type:'output_text',text:'native answer',annotations:[]}]}]};
      socket.send(JSON.stringify({type:'response.created',response:{...response,status:'in_progress',output:[]}}));
      socket.send(JSON.stringify({type:'response.completed',response}));
    },
  }});
  const target=`http://127.0.0.1:${upstream.port}`;
  const env=await setup([{protocol:'responses',target,ws:true},{protocol:'chat_completions',target}],true,{});
  try{
    env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:[{role:'user',content:'first'}]}));
    const frames=await env.terminal();
    const first=frames.at(-1);
    expect(first).toMatchObject({type:'response.completed',response:{id:'native-plaintext',output:[
      expect.objectContaining({role:'assistant',content:[expect.objectContaining({type:'output_text',text:'native answer'})]}),
    ]}});
    expect(frames.find(event=>event.type==='response.created')).toMatchObject({response:{id:first.response.id}});
    expect(nativeConnections).toBe(1);
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'m1',previous_response_id:first.response.id,input:[{role:'user',content:'next'}]}));
    expect((await env.terminal(start)).at(-1)).toMatchObject({type:'response.completed'});
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0].messages).toEqual([
      {role:'user',content:'first'},
      {role:'assistant',content:[{type:'text',text:'native answer'}]},
      {role:'user',content:'next'},
    ]);
    expect(nativeCalls).toHaveLength(1);
    expect(nativeCalls[0]).toMatchObject({type:'response.create',model:'unbound-model'});
    expect(nativeConnections).toBe(1);
    for(const body of [...nativeCalls,...chatCalls]){
      expect(body).not.toHaveProperty('previous_response_id');
      expect(JSON.stringify(body)).not.toContain(first.response.id);
    }
  }finally{await env.close();upstream.stop(true);}
});

for (const bound of [false,true]) test(`native WS reference continuation retains declaration carriers (${bound ? 'bound' : 'unbound'})`,async()=>{
  const calls:any[]=[];
  const carrier={type:'additional_tools',role:'developer',tools:[{type:'function',name:'native_tool',parameters:{type:'object'}}]};
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){if(server.upgrade(request))return;return new Response('WS required',{status:400});},websocket:{message(socket,message){const body=JSON.parse(String(message));calls.push(body);socket.send(JSON.stringify({type:'response.completed',response:{id:`native-${calls.length}`,object:'response',status:'completed',model:body.model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'native'}]}]}}));}}});
  const env=await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true}],bound);
  const model=bound?'m0':'unbound-model';
  try{
    env.client.send(JSON.stringify({type:'response.create',model,input:[carrier,{role:'user',content:'first'}]}));
    const first=(await env.terminal()).at(-1);expect(first.type).toBe('response.completed');
    await Bun.sleep(20);const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model,previous_response_id:first.response.id,input:[{role:'user',content:'next'}]}));
    expect((await env.terminal(start)).at(-1).type).toBe('response.completed');expect(calls).toHaveLength(2);
    expect(calls[0].input[0]).toEqual(carrier);expect(calls[1].input[0]).toEqual(carrier);
    expect(calls[1].input.map((item:any)=>item.type??item.role)).toEqual(['additional_tools','user','message','user']);
  }finally{await env.close();upstream.stop(true);}
});

test('native Responses WS continuation caches filtered declarations and rejects excluded hosted history', async () => {
 const calls: any[] = [];
 const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request, server) {
   if (server.upgrade(request)) return;
   return new Response('WS required', {status: 400});
 }, websocket: {message(socket, message) {
   const body = JSON.parse(String(message)); calls.push(body);
   socket.send(JSON.stringify({type: 'response.completed', response: {id: `native-${calls.length}`, object: 'response', status: 'completed', model: body.model, output: []}}));
 }}});
 const target = `http://127.0.0.1:${upstream.port}`;
 const env = await setup([
   {protocol: 'responses', target, ws: true, capabilityOverrides: {allowedTools: 'kept'}},
   {protocol: 'responses', target, ws: true},
 ]);
 const kept = {type: 'function', name: 'kept', parameters: {type: 'object'}};
 try {
   env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: [
     {type: 'additional_tools', tools: [kept, {...kept, name: 'excluded'}]}, {role: 'user', content: 'hello'},
   ]}));
   const first = (await env.terminal()).at(-1);
   expect(first.type).toBe('response.completed');
   const next = env.events.length;
   env.client.send(JSON.stringify({type: 'response.create', model: 'm1', previous_response_id: first.response.id, input: 'next'}));
   expect((await env.terminal(next)).at(-1).type).toBe('response.completed');
   expect(calls.map(body => body.input[0].tools)).toEqual([[kept], [kept]]);
   const blocked = env.events.length;
   env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: [
     {type: 'web_search_call', id: 'search_1', status: 'completed'}, {role: 'user', content: 'next'},
   ]}));
   expect((await env.terminal(blocked)).at(-1)).toMatchObject({type: 'error', status: 422, error: {code: 'codex_router_tool_history_excluded'}});
   expect(calls).toHaveLength(2);
 } finally { await env.close(); upstream.stop(true); }
});

test('each WS generation starts with an independent model identity declaration',async()=>{
 const bodies:any[]=[];const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){bodies.push(await request.json());return sse(chat('answer'));}});
 const target=`http://127.0.0.1:${upstream.port}`;
 const identity={wireModel:'GLM-5.3',catalogModel:{provider:'zai',model:'glm-5.3'}};
 const env=await setup([{protocol:'chat_completions',provider:'zai',model:'glm-5.3',target,plugins:[{name:'codex-router',path,options:{models:[],outboundMutation:{model:'GLM-5.3',identity}}}]},
   {protocol:'chat_completions',provider:'zai',model:'glm-5.3',target}]);
 try{
   for(const model of ['m0','m1']){const start=env.events.length;env.client.send(JSON.stringify({type:'response.create',model,input:'hello',reasoning:{effort:'high'}}));expect((await env.terminal(start)).at(-1).type).toBe('response.completed');}
   expect(bodies.map(body=>body.model)).toEqual(['GLM-5.3','glm-5.3']);expect(bodies.every(body=>!('annotations' in body))).toBe(true);
 }finally{await env.close();upstream.stop(true);}
});

test('Gemini WS bridges signed tools and previous_response_id over HTTP SSE',async()=>{
 const calls:any[]=[];let upgrades=0;
 const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  if(request.headers.get('upgrade')==='websocket')upgrades++;
  const url=new URL(request.url),body=await request.json();calls.push({url,body});
  const parts=calls.length===1?[{functionCall:{id:'wire-call',name:'bungee_tool_0',args:{q:'first'}},thoughtSignature:'b3BhcXVlLXNpZ25hdHVyZQ=='}]:[{text:'Gemini continuation'}];
  return sse([{candidates:[{index:0,content:{role:'model',parts},finishReason:'STOP'}]}]);
 }});
 const env=await setup([{protocol:'gemini_generate_content',target:'http://127.0.0.1:'+upstream.port,ws:true}]);
 const tools=[{type:'function',name:'lookup',parameters:{type:'object',properties:{q:{type:'string'}}}}];
 try{
  env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'hello',tools,parallel_tool_calls:true}));
  const first=(await env.terminal()).at(-1);expect(first.type).toBe('response.completed');
  const call=first.response.output.find((item:any)=>item.type==='function_call');
  expect(call).toMatchObject({name:'lookup',call_id:'wire-call__thought__b3BhcXVlLXNpZ25hdHVyZQ==',arguments:'{"q":"first"}'});
  await Bun.sleep(20);const start=env.events.length;
  env.client.send(JSON.stringify({type:'response.create',model:'m0',previous_response_id:first.response.id,input:[{type:'function_call_output',call_id:call.call_id,output:'found'}],tools}));
  expect((await env.terminal(start)).at(-1).type).toBe('response.completed');
  expect(calls).toHaveLength(2);expect(upgrades).toBe(0);
  for(const call of calls){expect(call.url.pathname).toBe('/v1beta/models/m0:streamGenerateContent');expect(call.url.searchParams.get('alt')).toBe('sse');}
  const parts=calls[1].body.contents.flatMap((item:any)=>item.parts);
  expect(parts).toContainEqual({functionCall:{id:'wire-call',name:'bungee_tool_0',args:{q:'first'}},thoughtSignature:'b3BhcXVlLXNpZ25hdHVyZQ=='});
  expect(parts).toContainEqual({functionResponse:{id:'wire-call',name:'bungee_tool_0',response:{output:'found'}}});
 }finally{await env.close();upstream.stop(true);}
});


test('a native WebSocket terminal allows immediate continuation with completed history', async () => {
  const calls: unknown[] = [];
  const output = {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'fixture answer'}]};
  const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request, server) {
    if (new URL(request.url).pathname === '/responses' && server.upgrade(request)) return;
    return new Response('Expected /responses WebSocket', {status: 400});
  }, websocket: {message(socket, raw) {
    const request = JSON.parse(String(raw));
    expect(request).toMatchObject({type: 'response.create', model: 'm0'});
    calls.push(request.input);
    const response = {id: `turn-${calls.length}`, object: 'response', status: 'completed', model: 'm0', output: [output]};
    socket.send(JSON.stringify({type: 'response.created', response: {...response, status: 'in_progress', output: []}}));
    socket.send(JSON.stringify({type: 'response.completed', response}));
  }}});
  try {
    const env = await setup([{protocol: 'responses', target: `http://127.0.0.1:${upstream.port}`, ws: true}]);
    const receive = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.type === 'response.completed' && frame.response.id === 'turn-1') {
        env.client.send(JSON.stringify({type: 'response.create', model: 'm0', previous_response_id: frame.response.id, input: 'next'}));
      }
    };
    try {
      env.client.addEventListener('message', receive);
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'first'}));
      await waitUntil(() => env.events.some(event => event.type === 'error' || event.response?.id === 'turn-2' && event.type === 'response.completed'));
      expect(env.events.filter(event => event.type === 'error')).toEqual([]);
      expect(env.events.filter(event => event.type === 'response.completed').map(event => event.response.id)).toEqual(['turn-1', 'turn-2']);
      expect(calls).toEqual(['first', [{role: 'user', content: 'first'}, output, {role: 'user', content: 'next'}]]);
    } finally {
      env.client.removeEventListener('message', receive);
      await env.close();
    }
  } finally { upstream.stop(true); }
});

for (const closeAfterTerminal of [false, true]) test(`native upstream close reaches the hosted client ${closeAfterTerminal ? 'after an idle turn' : 'right after the terminal frame'}`, async () => {
  let peer: Bun.ServerWebSocket<unknown> | undefined;
  const calls: unknown[] = [];
  const response = {id: 'resp_closing', object: 'response', status: 'completed', model: 'm0', output: []};
  const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request, server) {
    if (new URL(request.url).pathname === '/responses' && server.upgrade(request)) return;
    return new Response('Expected /responses WebSocket', {status: 400});
  }, websocket: {message(socket, raw) {
    peer = socket;
    calls.push(JSON.parse(String(raw)));
    socket.send(JSON.stringify({type: 'response.created', response: {...response, status: 'in_progress'}}));
    socket.send(JSON.stringify({type: 'response.completed', response}));
    if (!closeAfterTerminal) socket.close(1012, 'fixture private reason');
  }}});
  try {
    const env = await setup([{protocol: 'responses', target: `http://127.0.0.1:${upstream.port}`, ws: true}], false, {});
    try {
      let closed: {code: number; reason: string; eventTypes: string[]} | undefined;
      env.client.addEventListener('close', event => {
        closed = {code: event.code, reason: event.reason, eventTypes: env.events.map(frame => frame.type)};
      }, {once: true});
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'first'}));
      expect((await env.terminal()).at(-1)).toMatchObject({type: 'response.completed', response});
      if (closeAfterTerminal) {
        expect(env.client.readyState).toBe(WebSocket.OPEN);
        expect(env.bridge.stats.connections).toBe(2);
        expect(peer).toBeDefined();
        peer!.close(1012, 'fixture private reason');
      }
      await waitUntil(() => closed !== undefined);
      expect(closed).toEqual({code: 1012, reason: 'Upstream Responses connection closed', eventTypes: ['response.created', 'response.completed']});
      expect(env.events.at(-1)).toMatchObject({type: 'response.completed', response});
      expect(calls).toEqual([expect.objectContaining({type: 'response.create', model: 'm0'})]);
    } finally { await env.close(); }
  } finally { upstream.stop(true); }
});

for (const mode of ['native-reference', 'full-input'] as const) test(`upstream loss during second-turn admission stops ${mode} dispatch`, async () => {
  let peer: Bun.ServerWebSocket<unknown> | undefined;
  let upstreamConnections = 0;
  let creates = 0;
  let entered = false;
  const gate = Promise.withResolvers<void>();
  const response = {id: 'resp_admission_race', object: 'response', status: 'completed', model: 'm0',
    output: [{type: 'reasoning', summary: [], encrypted_content: 'fixture-cipher'}]};
  const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request, server) {
    if (new URL(request.url).pathname === '/responses' && server.upgrade(request)) return;
    return new Response('Expected /responses WebSocket', {status: 400});
  }, websocket: {
    open() { upstreamConnections++; },
    message(socket, raw) {
      peer = socket;
      expect(JSON.parse(String(raw))).toMatchObject({type: 'response.create', model: 'm0'});
      creates++;
      socket.send(JSON.stringify({type: 'response.created', response: {...response, status: 'in_progress', output: []}}));
      socket.send(JSON.stringify({type: 'response.completed', response}));
    },
  }});
  try {
    const env = await setup([{protocol: 'responses', target: `http://127.0.0.1:${upstream.port}`, ws: true}], false, {});
    try {
      let closed: CloseEvent | undefined;
      env.client.addEventListener('close', event => { closed = event; }, {once: true});
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'first'}));
      expect((await env.terminal()).at(-1)).toMatchObject({type: 'response.completed', response});
      expect(env.bridge.stats.connections).toBe(2);
      setWorkerAdmissionSession({async admission(operation) {
        if (operation === 'inspect') return {policyVersion: 1, principal: ANONYMOUS_PRINCIPAL, stripCarriers: [], requirements: {}};
        if (operation === 'authorize') return {policyVersion: 1};
        if (operation === 'release') return null;
        if (operation === 'admit') { entered = true; await gate.promise; }
        if (operation === 'preview' || operation === 'admit') return {version: 1, principal: ANONYMOUS_PRINCIPAL, snapshots: {}};
        throw new Error(`Unexpected fixture admission operation: ${operation}`);
      }});
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'next',
        ...(mode === 'native-reference' ? {previous_response_id: response.id} : {})}));
      await waitUntil(() => entered || env.events.length > 2);
      expect(entered).toBe(true);
      peer!.close(1012, 'fixture private reason');
      await waitUntil(() => env.bridge.stats.connections <= 1);
      gate.resolve();
      await waitUntil(() => closed !== undefined);
      expect(closed).toMatchObject({code: 1012, reason: 'Upstream Responses connection closed'});
      expect(env.events.map(frame => frame.type)).toEqual(['response.created', 'response.completed']);
      expect(upstreamConnections).toBe(1);
      expect(creates).toBe(1);
    } finally { gate.resolve(); await env.close(); }
  } finally { upstream.stop(true); }
});

test('a non-reusable native terminal closes only the upstream connection', async () => {
  const response = {id: 'resp_failed', object: 'response', status: 'failed', model: 'm0', output: []};
  const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, fetch(request, server) {
    if (new URL(request.url).pathname === '/responses' && server.upgrade(request)) return;
    return new Response('Expected /responses WebSocket', {status: 400});
  }, websocket: {message(socket, raw) {
    expect(JSON.parse(String(raw))).toMatchObject({type: 'response.create', model: 'm0'});
    socket.send(JSON.stringify({type: 'response.created', response: {...response, status: 'in_progress'}}));
    socket.send(JSON.stringify({type: 'response.failed', response}));
  }}});
  try {
    const env = await setup([{protocol: 'responses', target: `http://127.0.0.1:${upstream.port}`, ws: true}], false, {});
    try {
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'first'}));
      expect((await env.terminal()).at(-1)).toMatchObject({type: 'response.failed', response});
      await waitUntil(() => env.bridge.stats.connections <= 1);
      expect(env.bridge.stats.connections).toBe(1);
      expect(env.client.readyState).toBe(WebSocket.OPEN);
    } finally { await env.close(); }
  } finally { upstream.stop(true); }
});

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

test('a continuation arriving before upstream TCP FIN is not dispatched or rejected as missing history', async () => {
  const response = {id: 'resp_race', object: 'response', status: 'completed', model: 'm0', output: []};
  const text = (value: unknown) => serverFrame(1, Buffer.from(JSON.stringify(value)));
  const detail = Buffer.from('fixture private reason');
  const close = serverFrame(8, Buffer.concat([Buffer.from([0x03, 0xf4]), detail]));
  const creates: unknown[] = [];
  let acknowledged = false;
  let peer: Socket | undefined;
  const peers = new Set<Socket>();
  const upstream = createServer({allowHalfOpen: true}, socket => {
    peer = socket;
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    let upgraded = false;
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      if (!upgraded) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return;
        const request = pending.subarray(0, end).toString();
        expect(request.startsWith('GET /responses HTTP/1.1\r\n')).toBe(true);
        const key = /sec-websocket-key:\s*([^\r\n]+)/i.exec(request)?.[1];
        expect(key).toBeDefined();
        const accept = createHash('sha1').update(key! + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        pending = pending.subarray(end + 4);
        upgraded = true;
      }
      while (pending.length >= 2) {
        const opcode = pending[0]! & 0x0f;
        const marker = pending[1]! & 0x7f;
        expect(marker).not.toBe(127);
        expect(pending[1]! & 0x80).toBe(0x80);
        const offset = marker === 126 ? 4 : 2;
        if (pending.length < offset + 4) return;
        const length = marker === 126 ? pending.readUInt16BE(2) : marker;
        if (pending.length < offset + 4 + length) return;
        const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < length; index++) payload[index] = payload[index]! ^ pending[offset + index % 4]!;
        pending = pending.subarray(offset + 4 + length);
        if (opcode === 8) { acknowledged = payload.readUInt16BE(0) === 1012; continue; }
        expect(opcode).toBe(1);
        creates.push(JSON.parse(payload.toString()));
        socket.write(Buffer.concat([
          text({type: 'response.created', response: {...response, status: 'in_progress'}}),
          text({type: 'response.completed', response}), close,
        ]));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Expected local test listener');
    const env = await setup([{protocol: 'responses', target: `http://127.0.0.1:${address.port}`, ws: true}], false, {}, false, {closeTimeoutMs: 1500});
    try {
      let closed: CloseEvent | undefined;
      env.client.addEventListener('close', event => { closed = event; }, {once: true});
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', input: 'first'}));
      expect((await env.terminal()).at(-1)).toMatchObject({type: 'response.completed', response});
      await waitUntil(() => acknowledged);
      expect(env.client.readyState).toBe(WebSocket.OPEN);
      env.client.send(JSON.stringify({type: 'response.create', model: 'm0', previous_response_id: response.id, input: 'next'}));
      await waitUntil(() => env.serverMessages === 2);
      expect(env.events.map(frame => frame.type)).toEqual(['response.created', 'response.completed']);
      peer!.end();
      await waitUntil(() => closed !== undefined);
      expect(closed).toMatchObject({code: 1012, reason: 'Upstream Responses connection closed'});
      expect(env.events.map(frame => frame.type)).toEqual(['response.created', 'response.completed']);
      expect(creates).toEqual([expect.objectContaining({type: 'response.create', model: 'm0'})]);
    } finally { await env.close(); }
  } finally {
    for (const socket of peers) socket.destroy();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  }
});

test('response.interrupt reaches a native upstream and only cancels a non-native generation',async()=>{
  const opening=(id:string)=>({type:'response.created',response:{object:'response',id,status:'in_progress',output:[]}});
  const completed=(id:string,output:unknown[])=>({type:'response.completed',response:{id,object:'response',status:'completed',model:'unbound-model',output,
    usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});
  // Encrypted reasoning keeps the next turn on the provider's own reference instead of inline plaintext history.
  const interrupted=(id:string)=>({type:'response.incomplete',response:{id,object:'response',status:'incomplete',
    incomplete_details:{reason:'interrupted'},output:[{type:'reasoning',summary:[],encrypted_content:'fixture-cipher'}]}});
  const nativeCalls:any[]=[];let nativeConnections=0;let peer:Bun.ServerWebSocket<unknown>|undefined;
  // The provider only finishes a generation when the test asks it to, so an interrupt always lands mid-turn.
  let finish:(id:string,output?:unknown[])=>void=()=>{throw new Error('no generation is running');};
  const accept=(socket:Bun.ServerWebSocket<unknown>,responseId:string)=>{
    socket.send(JSON.stringify({type:'response.interrupt.accepted',response_id:responseId}));
    socket.send(JSON.stringify(interrupted(responseId)));
  };
  let onInterrupt:(socket:Bun.ServerWebSocket<unknown>,responseId:string)=>void=accept;
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){if(server.upgrade(request))return;return new Response('WS required',{status:400});},
    websocket:{
      open(){nativeConnections++;},
      message(socket,message){
        peer=socket;const body=JSON.parse(String(message));nativeCalls.push(body);
        if(body.type==='response.create'){
          const id=`resp_${nativeCalls.filter(call=>call.type==='response.create').length}`;
          finish=(responseId,output=[])=>socket.send(JSON.stringify(completed(responseId,output)));
          socket.send(JSON.stringify(opening(id)));return;
        }
        onInterrupt(socket,body.response_id);
      },
    }});
  const semantic:LogSemanticFact[]=[];
  const target=`http://127.0.0.1:${upstream.port}`;
  const attempts:AccessLogEntry[]=[];
  // Unbound models keep one persistent socket; a bound Responses model opens one socket per generation.
  const env=await setup([{protocol:'responses',target,ws:true},{protocol:'responses',target,ws:true}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeAttempt(entry){attempts.push(structuredClone(entry));},writeSemantic(fact){semantic.push(structuredClone(fact));}},
  });
  const running=async(body:Record<string,unknown>)=>{
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',...body}));
    await waitUntil(()=>env.events.slice(start).some(event=>event.type==='response.created'));
    return {start,id:env.events.slice(start).find(event=>event.type==='response.created')!.response.id};
  };
  const completedTurn=async(body:Record<string,unknown>)=>{
    const current=await running(body);
    finish(current.id,[{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}]);
    const frames=await env.terminal(current.start);
    expect(frames.at(-1).type).toBe('response.completed');
    return {...current,frames};
  };
  const interrupt=(responseId:string)=>env.client.send(JSON.stringify({type:'response.interrupt',response_id:responseId,mode:'discard_partial_items'}));
  try{
    // An interrupted response is a committed continuation point, and its connection stays open.
    await completedTurn({model:'unbound-model',input:'first'});
    const second=await running({model:'unbound-model',input:'long answer'});
    interrupt(second.id);
    const secondFrames=await env.terminal(second.start);
    expect(secondFrames.map(event=>event.type)).toEqual(['response.created','response.interrupt.accepted','response.incomplete']);
    expect(secondFrames[1]).toEqual({type:'response.interrupt.accepted',response_id:second.id});
    expect(secondFrames[2].response.incomplete_details).toEqual({reason:'interrupted'});
    expect(nativeCalls.filter(call=>call.type==='response.interrupt')).toEqual([{type:'response.interrupt',response_id:second.id,mode:'discard_partial_items'}]);
    await waitUntil(()=>semantic.some(fact=>fact.kind==='closed'&&fact.candidate?.state==='cancelled'
      &&fact.candidate.basis==='protocol'&&fact.candidate.code==='interrupted'));
    await waitUntil(()=>attempts.some(attempt=>attempt.protocolOutcome==='cancelled'&&attempt.protocolCode==='interrupted'));
    expect(nativeConnections).toBe(1);
    await Bun.sleep(20);
    await completedTurn({model:'unbound-model',previous_response_id:second.id,input:'next'});
    expect(nativeConnections).toBe(1);
    // An interrupted response is a committed continuation point: the next turn cites its reference upstream.
    expect(nativeCalls.filter(call=>call.type==='response.create').at(-1).previous_response_id).toBe(second.id);

    // A terminal event that outruns its acknowledgement is followed by it without disturbing the socket.
    const fourth=await running({model:'unbound-model',input:'race'});
    onInterrupt=()=>{};
    interrupt(fourth.id);
    await waitUntil(()=>nativeCalls.some(call=>call.type==='response.interrupt'&&call.response_id===fourth.id));
    finish(fourth.id);
    await waitUntil(()=>env.events.slice(fourth.start).some(event=>event.type==='response.completed'));
    const late={type:'response.interrupt.accepted',response_id:fourth.id};
    peer!.send(JSON.stringify(late));
    await waitUntil(()=>env.events.slice(fourth.start).some(event=>event.type==='response.interrupt.accepted'));
    expect(env.events.slice(fourth.start).map(event=>event.type)).toEqual(['response.created','response.completed','response.interrupt.accepted']);
    await Bun.sleep(20);
    await completedTurn({model:'unbound-model',previous_response_id:fourth.id,input:'after race'});
    expect(nativeConnections).toBe(1);
    onInterrupt=accept;

    // A bound Responses model uses one socket per generation; that socket carries the control frame too.
    await completedTurn({model:'m0',input:'bound'});
    expect(nativeConnections).toBe(2);
    const seventh=await running({model:'m0',input:'bound interrupt'});
    interrupt(seventh.id);
    const seventhFrames=await env.terminal(seventh.start);
    expect(seventhFrames.map(event=>event.type)).toEqual(['response.created','response.interrupt.accepted','response.incomplete']);
    expect(nativeCalls.at(-1)).toEqual({type:'response.interrupt',response_id:seventh.id,mode:'discard_partial_items'});
    expect(nativeConnections).toBe(3);

    // With nothing running there is nothing to stop; a malformed control frame is still refused.
    const idle=env.events.length;
    interrupt('resp_1');
    await Bun.sleep(20);
    expect(env.events.slice(idle)).toEqual([]);
    env.client.send(JSON.stringify({type:'response.interrupt',response_id:123}));
    expect((await env.terminal(idle)).at(-1)).toMatchObject({type:'error',status:422,error:{code:'codex_router_invalid_websocket_event'}});
    await completedTurn({model:'unbound-model',input:'still alive'});
  }finally{await env.close();upstream.stop(true);}
});

test.each([401,502])('preserves native handshake rejection %i when the client disconnects',async status=>{
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
    return Response.json({error:{type:'fixture_error',code:'fixture_handshake_rejected',message:'Handshake rejected'}},{status});
  }});
  const attempts:AccessLogEntry[]=[];
  const semantic:LogSemanticFact[]=[];
  try {
    const env=await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true}],true,{
      ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
      accessLogWriter:{...requestLogWriter,writeAttempt(entry){attempts.push(structuredClone(entry));},writeSemantic(fact){semantic.push(structuredClone(fact));}},
    });
    try {
      env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:'reject'}));
      expect((await env.terminal()).at(-1)).toMatchObject({type:'error',status,error:{code:'fixture_handshake_rejected'}});
    } finally { await env.close(); }
    const attempt=attempts.filter(entry=>entry.transportType==='websocket'&&entry.status===status).at(-1);
    expect(attempt).toMatchObject({status,protocolOutcome:'failed',protocolCode:String(status)});
    expect(semantic.find(fact=>fact.kind==='closed'&&fact.finalUpstreamResponse?.attemptId===attempt?.requestId))
      .toMatchObject({kind:'closed',finalUpstreamResponse:{attemptId:attempt?.requestId,httpStatus:status}});
  } finally { upstream.stop(true); }
});

const UPSTREAM_CONNECTION_LIMIT = {type:'error',status:400,error:{type:'invalid_request_error',code:'websocket_connection_limit_reached',
  message:'Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.'}};

test('a wrapped upstream error before response.created reaches the client unchanged and settles as a protocol failure',async()=>{
  const creates:any[]=[];let nativeConnections=0;
  // Only the second create is rejected, so the rejection alone must end that turn.
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request,server){if(server.upgrade(request))return;return new Response('WS required',{status:400});},
    websocket:{
      open(){nativeConnections++;},
      message(socket,message){
        const body=JSON.parse(String(message));
        if(body.type!=='response.create')return;
        creates.push(body);
        if(creates.length!==2){
          const response={id:`resp_${creates.length}`,object:'response',status:'completed',model:body.model,
            output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}]};
          socket.send(JSON.stringify({type:'response.created',response:{...response,status:'in_progress',output:[]}}));
          socket.send(JSON.stringify({type:'response.completed',response}));return;
        }
        socket.send(JSON.stringify({type:'codex.rate_limits',rate_limits:{primary:{used_percent:3}}}));
        socket.send(JSON.stringify(UPSTREAM_CONNECTION_LIMIT));
      },
    }});
  const semantic:LogSemanticFact[]=[];
  const env=await setup([{protocol:'responses',target:`http://127.0.0.1:${upstream.port}`,ws:true}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeSemantic(fact){semantic.push(structuredClone(fact));}},
  });
  const diagnostics=spyOn(console,'error').mockImplementation(()=>{});
  try{
    let start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:'first'}));
    expect((await env.terminal(start)).at(-1).type).toBe('response.completed');
    expect(nativeConnections).toBe(1);
    // The provider rejects the next create before any response.created: its frame is the turn's outcome.
    await Bun.sleep(20);start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:'second'}));
    const rejected=await env.terminal(start);
    expect(rejected.filter(event=>event.type==='error')).toEqual([UPSTREAM_CONNECTION_LIMIT]);
    expect(rejected.some(event=>typeof event.type==='string'&&event.type.startsWith('response.'))).toBe(false);
    expect(creates.map(call=>call.input)).toEqual(['first','second']);
    await waitUntil(()=>semantic.some(fact=>fact.kind==='closed'&&fact.candidate?.state==='failed'
      &&fact.candidate.basis==='protocol'&&fact.candidate.code==='upstream_protocol_error'));
    expect(diagnostics.mock.calls.filter(args=>typeof args[0]==='string'
      &&args[0].startsWith('{"event":"codex_router_generation_failed"'))).toEqual([]);
    // The rejected turn is over, but the client connection is not: a fresh create completes on a new upstream socket.
    await Bun.sleep(20);start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'unbound-model',input:'third'}));
    expect((await env.terminal(start)).at(-1)).toMatchObject({type:'response.completed',response:{id:'resp_3'}});
    expect(nativeConnections).toBe(2);
  }finally{diagnostics.mockRestore();await env.close();upstream.stop(true);}
});

test('response.interrupt cancels a hosted HTTP generation as the caller stopping the response',async()=>{
  const semantic:LogSemanticFact[]=[];
  let aborted=0;
  // The provider streams until the test ends the turn, so the interrupt always lands mid-generation.
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    const text=new TextEncoder().encode(`data: ${JSON.stringify(chat('partial answer')[0])}\n\n`);
    const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(text);request.signal.addEventListener('abort',()=>{aborted++;controller.error(new Error('aborted'));},{once:true});}});
    return new Response(body,{headers:{'content-type':'text/event-stream'}});
  }});
  const env=await setup([{protocol:'chat_completions',target:`http://127.0.0.1:${upstream.port}`}],true,{
    ownerId:'91000000-0000-4000-8000-000000000001:92000000-0000-4000-8000-000000000001',
    accessLogWriter:{...requestLogWriter,writeSemantic(fact){semantic.push(structuredClone(fact));}},
  });
  try{
    const start=env.events.length;
    env.client.send(JSON.stringify({type:'response.create',model:'m0',input:'long answer'}));
    await waitUntil(()=>env.events.slice(start).some(event=>event.type==='response.output_text.delta'));
    env.client.send(JSON.stringify({type:'response.interrupt',response_id:'resp_unknown',mode:'discard_partial_items'}));
    expect((await env.terminal(start)).at(-1)).toMatchObject({type:'error',status:499,error:{code:'codex_router_generation_cancelled'}});
    expect(env.events.slice(start).some(event=>event.type==='response.completed'||event.type==='response.incomplete')).toBe(false);
    await waitUntil(()=>aborted===1&&semantic.some(fact=>fact.kind==='closed'&&fact.executionCause?.code==='response_interrupted'));
    expect(semantic.find(fact=>fact.kind==='closed'&&fact.executionCause?.code==='response_interrupted')).toMatchObject({
      executionCause:{kind:'cancelled',source:'caller',code:'response_interrupted'},
    });  }finally{await env.close();upstream.stop(true);}
});

test('WS dispatch authorizes the entry route and isolates authenticated reconnect history from public entries', async () => {
  const { randomUUID } = await import('node:crypto');
  const { DataAdmissionHost } = await import('../../src/data-admission/host');
  const { createDataAdmissionRpcServer, createSignedWorkerRpcClient, DATA_ADMISSION_RPC_PATH } = await import('../../src/data-admission/rpc');
  const { privateRequestHeaders } = await import('../../src/public-listener/headers');
  const { createIngress: accessIngress } = await import('../../../../plugins/key-access/server/policy');

  const validKey = `bng_data_${'R'.repeat(43)}`;
  const otherKey = `bng_data_${'S'.repeat(43)}`;
  const catalogHash = 'b'.repeat(64);
  const workerIdentity = {
    role: 'worker' as const,
    master_generation: randomUUID(),
    process_instance_id: randomUUID(),
    boot_nonce: randomUUID(),
    worker_slot: 0,
  };
  const ingressIdentity = { role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID() };
  const transportSecret = generateWorkerTransportSecret();

  const admissionHost = new DataAdmissionHost({
    authorizeWorker: () => 'active',
    catalogHash: () => catalogHash,
    loadPlugin: async () => ({ createIngress: accessIngress }),
  });
  await admissionHost.publish({
    version: 1,
    plugins: [{
      name: 'key-access',
      entry: 'access',
      catalogHash,
      policy: {
        protectedRouteIds: ['protected-entry', 'protected-target'],
        byKey: {
          allowed: { routes: ['protected-entry'], models: null },
          denied: { routes: ['other-route'], models: null },
        },
        credentials: [
          { id: 'allowed', domain: 'data', name: 'allowed', prefix: 'bng_data_R', digest: createHash('sha256').update(validKey).digest('hex'), createdAt: 1, expiresAt: null, revokedAt: null, credentialVersion: 1 },
          { id: 'denied', domain: 'data', name: 'denied', prefix: 'bng_data_S', digest: createHash('sha256').update(otherKey).digest('hex'), createdAt: 1, expiresAt: null, revokedAt: null, credentialVersion: 1 },
        ],
      } as any,
    }],
    routeRequirements: [{ plugin: 'key-access', routeIds: ['protected-entry', 'protected-target'] }],
  });

  const upstreamCalls: Array<{ path: string; auth: string | null; body: any }> = [];
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json();
      upstreamCalls.push({ path: new URL(request.url).pathname, auth: request.headers.get('authorization'), body });
      return sse(chat(upstreamCalls.length === 1 ? 'first-turn-reply' : 'reconnected-reply'));
    },
  });
  const rpcServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: createDataAdmissionRpcServer({
      host: admissionHost,
      transportSecret,
      identity: ingressIdentity,
      authorizeWorker: () => 'active',
    }),
  });

  const config: any = {
    routes: [
      ...[['entry', '/codex-public'], ['protected-entry', '/codex-protected']].map(([id, entryPath]) => ({
        id,
        path: entryPath,
        websocket: { enabled: true },
        path_rewrite: { [`^${entryPath}`]: '' },
        plugins: [{
          name: 'codex-router',
          path,
          options: {
            sharedHistory: true,
            models: [
              { source: 'm-protected', provider: 'p', model: 'm-protected', target: { type: 'route', id: 'protected-target', protocol: 'chat_completions' } },
              { source: 'm-public', provider: 'p', model: 'm-public', target: { type: 'route', id: 'public-target', protocol: 'chat_completions' } },
            ],
          },
        }],
        endpoints: [{ id: `${id}-ep`, target: `http://127.0.0.1:${upstream.port}` }],
      })),
      {
        id: 'protected-target',
        path: '/protected-target',
        path_rewrite: { '^/protected-target': '' },
        endpoints: [{ id: 'prot-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
      {
        id: 'public-target',
        path: '/public-target',
        path_rewrite: { '^/public-target': '' },
        endpoints: [{ id: 'pub-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
    ],
  };

  const registry = new ScopedPluginRegistry(import.meta.dir);
  expect((await registry.initializeFromConfig(config)).failed).toBe(0);
  setScopedPluginRegistry(registry);
  setWorkerAdmissionSession({
    admission: createSignedWorkerRpcClient({
      transportSecret,
      worker: workerIdentity,
      expectedServer: ingressIdentity,
      url: `http://127.0.0.1:${rpcServer.port}${DATA_ADMISSION_RPC_PATH}`,
    }),
  });

  const bridge = createWebSocketBridge({ closeTimeoutMs: 200 });
  const completions = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    websocket: bridge.websocket,
    async fetch(nativeRequest, srv) {
      const restored = restoreWorkerTransportRequest(nativeRequest, transportSecret);
      if (!restored.ok) return new Response(null, { status: restored.status });
      const result = await runGatewayWebSocket({
        request: restored.request,
        nativeRequest,
        server: srv,
        config,
        bridge,
        servingRevision: 1,
        retain(promise) { completions.add(promise); void promise.finally(() => completions.delete(promise)); },
      });
      return result.response;
    },
  });

  const transportHeaders = (requestPath: string, authorization?: string) => {
    const publicReq = new Request(`http://public${requestPath}`, {
      headers: authorization ? { authorization } : {},
    });
    const authResult = admissionHost.authenticate(publicReq);
    const wireHeaders = privateRequestHeaders(publicReq, transportSecret, '127.0.0.1', {
      requestId: randomUUID(),
      principal: authResult.principal,
      ...(authResult.authentication ? { authentication: authResult.authentication } : {}),
    });
    return Object.fromEntries(wireHeaders);
  };
  const probeHandshake = async (requestPath: string, authorization?: string) => {
    const { request } = await import('node:http');
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const client = request({
        host: '127.0.0.1', port: server.port, path: requestPath,
        headers: {
          ...transportHeaders(requestPath, authorization),
          connection: 'Upgrade', upgrade: 'websocket',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13',
        },
      }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          try { resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null }); }
          catch (error) { reject(error); }
        });
      });
      client.on('upgrade', (_response, socket) => { socket.destroy(); resolve({ status: 101, body: null }); });
      client.on('error', reject);
      client.end();
    });
  };
  const publicPath = '/codex-public/responses';
  const protectedPath = '/codex-protected/responses';
  const connect = async (requestPath: string, authorization?: string) => {
    const headers = transportHeaders(requestPath, authorization);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${requestPath}`, { headers } as any);
    const events: any[] = [];
    ws.onmessage = event => events.push(JSON.parse(String(event.data)));
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WS connect failed'));
    });
    return {
      ws,
      events,
      async send(payload: Record<string, unknown>) {
        const start = events.length;
        ws.send(JSON.stringify(payload));
        await waitUntil(() => events.slice(start).some(e => ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(e.type)));
        return events.slice(start).at(-1);
      },
      async close() {
        ws.close();
        await waitUntil(() => ws.readyState === WebSocket.CLOSED);
      },
    };
  };

  try {
    // A key scoped only to the protected entry can generate through the protected target.
    const firstConn = await connect(protectedPath, `Bearer ${validKey}`);
    const turn1 = await firstConn.send({ type: 'response.create', model: 'm-protected', input: 'remember secret-topic' });
    expect(turn1.type).toBe('response.completed');
    const previousResponseId = turn1.response.id as string;
    expect(previousResponseId).toBeTruthy();
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]!.auth).toBeNull();
    await firstConn.close();
    await waitUntil(() => bridge.stats.connections === 0 && completions.size === 0);

    // A new authenticated connection can restore the previous turn.
    const secondConn = await connect(protectedPath, `Bearer ${validKey}`);
    const turn2 = await secondConn.send({ type: 'response.create', model: 'm-protected', previous_response_id: previousResponseId, input: 'what did I say?' });
    expect(turn2.type).toBe('response.completed');
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls[1]!.auth).toBeNull();
    expect(upstreamCalls[1]!.body.messages).toEqual([
      { role: 'user', content: 'remember secret-topic' },
      { role: 'assistant', content: [{ type: 'text', text: 'first-turn-reply' }] },
      { role: 'user', content: 'what did I say?' },
    ]);
    await secondConn.close();

    for (const authHeader of [undefined, 'Bearer bng_data_' + 'X'.repeat(43)]) {
      expect(await probeHandshake(protectedPath, authHeader)).toEqual({ status: 401, body: { error: 'unauthorized' } });
    }
    expect(upstreamCalls).toHaveLength(2);

    expect(await probeHandshake(protectedPath, `Bearer ${otherKey}`)).toEqual({ status: 403, body: { error: 'key-access.scope_denied' } });
    expect(upstreamCalls).toHaveLength(2);

    const anonymousConn = await connect(publicPath);
    const anonymous = await anonymousConn.send({ type: 'response.create', model: 'm-protected', input: 'start anonymously' });
    expect(anonymous.type).toBe('response.completed');
    expect(upstreamCalls).toHaveLength(3);
    expect(upstreamCalls[2]!.auth).toBeNull();
    await anonymousConn.close();

    // A public entry stays anonymous, regardless of the target or supplied key.
    for (const authHeader of [undefined, `Bearer ${validKey}`]) {
      const pubConn = await connect(publicPath, authHeader);
      for (const model of ['m-protected', 'm-public']) {
        const rejected = await pubConn.send({ type: 'response.create', model, previous_response_id: previousResponseId, input: 'public-continue' });
        expect(rejected).toMatchObject({ type: 'error', status: 422, error: { code: 'codex_router_history_missing_start_new_conversation' } });
      }
      await pubConn.close();
    }
    expect(upstreamCalls).toHaveLength(3);
  } finally {
    await waitUntil(() => bridge.stats.connections === 0 && completions.size === 0).catch(() => undefined);
    await bridge.stop();
    server.stop(true);
    rpcServer.stop(true);
    upstream.stop(true);
    setWorkerAdmissionSession(null);
    await registry.destroy();
    admissionHost.dispose();
  }
});

test('protected hosted Responses WS entry dispatching to rate-limited target evaluates stripped credentials without leaking them upstream', async () => {
  const { randomUUID } = await import('node:crypto');
  const { DataAdmissionHost } = await import('../../src/data-admission/host');
  const { createDataAdmissionRpcServer, createSignedWorkerRpcClient, DATA_ADMISSION_RPC_PATH } = await import('../../src/data-admission/rpc');
  const { setWorkerRateLimitClient } = await import('../../src/config-worker/rate-limit-provider');
  const { privateRequestHeaders } = await import('../../src/public-listener/headers');
  const { createIngress: accessIngress } = await import('../../../../plugins/key-access/server/policy');

  const validKey = `bng_data_${'T'.repeat(43)}`;
  const googleHeader = 'x-goog-api-key';
  const catalogHash = 'c'.repeat(64);
  const workerIdentity = {
    role: 'worker' as const,
    master_generation: randomUUID(),
    process_instance_id: randomUUID(),
    boot_nonce: randomUUID(),
    worker_slot: 0,
  };
  const ingressIdentity = { role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID() };
  const transportSecret = generateWorkerTransportSecret();

  const admissionHost = new DataAdmissionHost({
    authorizeWorker: () => 'active',
    catalogHash: () => catalogHash,
    loadPlugin: async () => ({ createIngress: accessIngress }),
  });
  await admissionHost.publish({
    version: 1,
    plugins: [{
      name: 'key-access',
      entry: 'access',
      catalogHash,
      policy: {
        protectedRouteIds: ['entry-auth', 'entry-google', 'target-google'],
        byKey: {
          allowed: { routes: ['entry-auth', 'entry-google', 'target-google'], models: null },
        },
        routeAuth: {
          'entry-auth': { extractors: [{ kind: 'header', name: 'authorization', format: 'scheme', scheme: 'Bearer' }], stripMatched: true },
          'entry-google': { extractors: [{ kind: 'header', name: googleHeader, format: 'raw' }], stripMatched: true },
          'target-google': { extractors: [{ kind: 'header', name: googleHeader, format: 'raw' }], stripMatched: true },
        },
        credentials: [
          { id: 'allowed', domain: 'data', name: 'allowed', prefix: 'bng_data_T', digest: createHash('sha256').update(validKey).digest('hex'), createdAt: 1, expiresAt: null, revokedAt: null, credentialVersion: 1 },
        ],
      } as any,
    }],
    routeRequirements: [{ plugin: 'key-access', routeIds: ['entry-auth', 'entry-google', 'target-google'] }],
  });

  const debits: Array<{ routeId: string; key: string; keyExpression: string }> = [];
  const counts = new Map<string, number>();
  setWorkerRateLimitClient({
    async debit(input) {
      const keyValue = input.key.value;
      debits.push({ routeId: input.routeId, key: keyValue, keyExpression: input.keyExpression });
      const bucket = `${input.routeId}\0${keyValue}`;
      const next = (counts.get(bucket) ?? 0) + 1;
      counts.set(bucket, next);
      return next <= input.burst
        ? { allowed: true, reason: 'consumed', retry_after_ms: 0 }
        : { allowed: false, reason: 'rate_limited', retry_after_ms: 1_000 };
    },
  });

  const upstreamCalls: Array<{ path: string; auth: string | null; google: string | null }> = [];
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      await request.json();
      upstreamCalls.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get('authorization'),
        google: request.headers.get(googleHeader),
      });
      return sse(chat('rate-limited-ok'));
    },
  });
  const rpcServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: createDataAdmissionRpcServer({
      host: admissionHost,
      transportSecret,
      identity: ingressIdentity,
      authorizeWorker: () => 'active',
    }),
  });

  const config: any = {
    routes: [
      {
        id: 'entry-auth',
        path: '/codex-auth',
        websocket: { enabled: true },
        path_rewrite: { '^/codex-auth': '' },
        plugins: [{
          name: 'codex-router',
          path,
          options: {
            models: [
              { source: 'm-auth', provider: 'p', model: 'm-auth', target: { type: 'route', id: 'target-auth', protocol: 'chat_completions' } },
            ],
          },
        }],
        endpoints: [{ id: 'entry-auth-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
      {
        id: 'target-auth',
        path: '/target-auth',
        path_rewrite: { '^/target-auth': '' },
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: '{{ headers.authorization }}' },
        endpoints: [{ id: 'target-auth-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
      {
        id: 'entry-google',
        path: '/codex-google',
        websocket: { enabled: true },
        path_rewrite: { '^/codex-google': '' },
        plugins: [{
          name: 'codex-router',
          path,
          options: {
            models: [
              { source: 'm-google', provider: 'p', model: 'm-google', target: { type: 'route', id: 'target-google', protocol: 'chat_completions' } },
            ],
          },
        }],
        endpoints: [{ id: 'entry-google-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
      {
        id: 'target-google',
        path: '/target-google',
        path_rewrite: { '^/target-google': '' },
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: "{{ headers['x-goog-api-key'] }}" },
        endpoints: [{ id: 'target-google-ep', target: `http://127.0.0.1:${upstream.port}` }],
      },
    ],
  };

  const registry = new ScopedPluginRegistry(import.meta.dir);
  expect((await registry.initializeFromConfig(config)).failed).toBe(0);
  setScopedPluginRegistry(registry);
  setWorkerAdmissionSession({
    admission: createSignedWorkerRpcClient({
      transportSecret,
      worker: workerIdentity,
      expectedServer: ingressIdentity,
      url: `http://127.0.0.1:${rpcServer.port}${DATA_ADMISSION_RPC_PATH}`,
    }),
  });

  const bridge = createWebSocketBridge({ closeTimeoutMs: 200 });
  const completions = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    websocket: bridge.websocket,
    async fetch(nativeRequest, srv) {
      const restored = restoreWorkerTransportRequest(nativeRequest, transportSecret);
      if (!restored.ok) return new Response(null, { status: restored.status });
      const result = await runGatewayWebSocket({
        request: restored.request,
        nativeRequest,
        server: srv,
        config,
        bridge,
        servingRevision: 1,
        retain(promise) { completions.add(promise); void promise.finally(() => completions.delete(promise)); },
      });
      return result.response;
    },
  });

  const connect = async (routePath: string, headers: Record<string, string>) => {
    const publicReq = new Request(`http://public${routePath}/responses`, { headers });
    const authResult = admissionHost.authenticate(publicReq);
    const wireHeaders = privateRequestHeaders(publicReq, transportSecret, '127.0.0.1', {
      requestId: randomUUID(),
      principal: authResult.principal,
      ...(authResult.authentication ? { authentication: authResult.authentication } : {}),
    });
    const initHeaders: Record<string, string> = {};
    wireHeaders.forEach((value, key) => { initHeaders[key] = value; });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${routePath}/responses`, { headers: initHeaders } as any);
    const events: any[] = [];
    ws.onmessage = event => events.push(JSON.parse(String(event.data)));
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WS connect failed'));
    });
    return {
      async send(payload: Record<string, unknown>) {
        const start = events.length;
        ws.send(JSON.stringify(payload));
        await waitUntil(() => events.slice(start).some(e => ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(e.type)));
        return events.slice(start).at(-1);
      },
      async close() {
        ws.close();
        await waitUntil(() => ws.readyState === WebSocket.CLOSED);
      },
    };
  };

  try {
    // 1. Protected entry stripping Authorization -> target rate_limit evaluates {{ headers.authorization }}
    const authConn = await connect('/codex-auth', { authorization: `Bearer ${validKey}` });
    const authFirst = await authConn.send({ type: 'response.create', model: 'm-auth', input: 'first' });
    expect(authFirst.type).toBe('response.completed');
    const authSecond = await authConn.send({ type: 'response.create', model: 'm-auth', input: 'second' });
    expect(authSecond).toMatchObject({ type: 'error', status: 429 });
    await authConn.close();
    expect(upstreamCalls).toEqual([{ path: '/v1/chat/completions', auth: null, google: null }]);
    expect(debits.filter(entry => entry.routeId === 'target-auth')).toEqual([
      { routeId: 'target-auth', key: `Bearer ${validKey}`, keyExpression: '{{ headers.authorization }}' },
      { routeId: 'target-auth', key: `Bearer ${validKey}`, keyExpression: '{{ headers.authorization }}' },
    ]);

    // 2. Protected entry stripping custom header x-goog-api-key -> target rate_limit evaluates {{ headers['x-goog-api-key'] }}
    const googleConn = await connect('/codex-google', { [googleHeader]: validKey });
    const googleFirst = await googleConn.send({ type: 'response.create', model: 'm-google', input: 'first' });
    expect(googleFirst.type).toBe('response.completed');
    const googleSecond = await googleConn.send({ type: 'response.create', model: 'm-google', input: 'second' });
    expect(googleSecond).toMatchObject({ type: 'error', status: 429 });
    await googleConn.close();
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls[1]).toEqual({ path: '/v1/chat/completions', auth: null, google: null });
    expect(debits.filter(entry => entry.routeId === 'target-google')).toEqual([
      { routeId: 'target-google', key: validKey, keyExpression: "{{ headers['x-goog-api-key'] }}" },
      { routeId: 'target-google', key: validKey, keyExpression: "{{ headers['x-goog-api-key'] }}" },
    ]);
  } finally {
    setWorkerRateLimitClient(null);
    await waitUntil(() => bridge.stats.connections === 0 && completions.size === 0).catch(() => undefined);
    await bridge.stop();
    server.stop(true);
    rpcServer.stop(true);
    upstream.stop(true);
    setWorkerAdmissionSession(null);
    await registry.destroy();
    admissionHost.dispose();
  }
});
