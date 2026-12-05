import { afterAll as afterDataPlaneTests } from 'bun:test';
import { requestLogWriter } from '../helpers/request-log';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import {afterEach,expect,test} from 'bun:test';
const { ScopedPluginRegistry, setScopedPluginRegistry, getScopedPluginRegistry } = await import('../../src/scoped-plugin-registry');
const { handleRequest } = await import('../../src/worker/request/handler');
const { emptyCatalogServiceHost } = await import('../helpers/empty-catalog-service-host');
import capturedBase from '../../../../tests/fixtures/codex-requests/captured-app-base.json';
import capturedPreferences from '../../../../tests/fixtures/codex-requests/captured-app-preferences.json';
const originalFetch=globalThis.fetch,previous=getScopedPluginRegistry();afterEach(()=>{globalThis.fetch=originalFetch;setScopedPluginRegistry(previous);});
const logging={accessLogWriter:requestLogWriter,fileLogWriter:{async write(){}}};
const path=new URL('../fixtures/codex-dispatch-plugin.ts',import.meta.url).pathname;
for(const unavailable of ['missing','context','text'])test(`explicit source with ${unavailable} capability data refuses upstream dispatch`,async()=>{
  const config:any={routes:[{id:'e',path:'/codex',plugins:[{name:'codex-router',path,options:{unavailable,models:[{source:'original',provider:'p',model:'destination',target:{type:'route',id:'t',protocol:'responses'}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'t',path:'/target',endpoints:[{target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  let calls=0;globalThis.fetch=Object.assign(async()=>{calls++;return Response.json({});},{preconnect(){}}) as any;
  try{
    const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'original',input:'hello'})}),config,{logging});
    expect(response.status).toBe(503);expect((await response.json() as any).error).toBe('codex_router_model_unavailable');expect(calls).toBe(0);
  }finally{await registry.destroy();}
});
for(const type of ['route','service'] as const)test(`explicit source forwards the destination model through a native Responses ${type}`,async()=>{
  const config:any={routes:[{id:'entry',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'original',sourceProtocol:'responses',provider:'p',model:'destination',target:{type,id:'target',protocol:'responses'}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'target',path:'/target',endpoints:[{target:'http://route.test'}]}],
    services:[{id:'target',name:'target',endpoints:[{target:'http://service.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  const calls:any[]=[];globalThis.fetch=Object.assign(async(url:any,init:any)=>{calls.push({url:String(url),body:JSON.parse(await new Response(init.body).text())});return Response.json({id:'r',object:'response',status:'completed',model:'destination',output:[]});},{preconnect(){}}) as any;
  try{
    const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'original',input:'hello'})}),config,{logging});
    expect(response.status).toBe(200);expect((await response.json() as any).model).toBe('original');expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(type==='route'?'route.test':'service.test');expect(calls[0].body.model).toBe('destination');
  }finally{await registry.destroy();}
});
test('empty Codex bindings retain a formal dispatch lease and preserve native catalog and generation',async()=>{
  const config:any={routes:[{id:'entry',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[]}}],endpoints:[{id:'native',target:'http://native.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir,emptyCatalogServiceHost());
  expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  const calls:string[]=[];
  globalThis.fetch=Object.assign(async(url:any)=>{calls.push(String(url));return Response.json(String(url).endsWith('/models')?{models:[{slug:'native-only',extra:'kept'}]}:{id:'native-response',object:'response',status:'completed',output:[]});},{preconnect(){}}) as any;
  try{
    expect(registry.getDeclaredDispatchTargets('/codex')).toEqual([]);
    expect(registry.getRoutePluginOwners('/codex',true)).toHaveLength(1);
    const catalog=await handleRequest(new Request('http://local/codex/models'),config,{logging});
    expect(catalog.status).toBe(200);expect(await catalog.json()).toEqual({models:[{slug:'native-only',extra:'kept'}]});
    const generation=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'native-only',input:'hello'})}),config,{logging});
    expect(generation.status).toBe(200);expect(await generation.json()).toMatchObject({id:'native-response',status:'completed'});
    expect(calls).toHaveLength(2);
  }finally{await registry.destroy();}
});
for(const protocol of ['chat_completions','anthropic_messages','gemini_generate_content'] as const)for(const streaming of [false,true])test(`actual pipeline binding ${protocol} ${streaming?'SSE':'JSON'}`,async()=>{
  const config:any={routes:[{id:'e',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'client-model',provider:'p',model:'m',target:{type:'route',id:'t',protocol}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'t',path:'/target',path_rewrite:{'^/target':''},endpoints:[{id:'u',target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);const calls:any[]=[];
  globalThis.fetch=Object.assign(async(url:any,init:any)=>{
    calls.push({url:String(url),body:JSON.parse(await new Response(init.body).text())});
    if(protocol==='gemini_generate_content'){
      const result={candidates:[{index:0,content:{role:'model',parts:[{text:'answer'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:2,candidatesTokenCount:1,totalTokenCount:3}};
      return streaming?new Response(`data: ${JSON.stringify(result)}\n\n`,{headers:{'content-type':'text/event-stream'}}):Response.json(result);
    }
    if(!streaming)return Response.json(protocol==='chat_completions'?{choices:[{message:{role:'assistant',content:'answer'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1}}:{content:[{type:'text',text:'answer'}],stop_reason:'end_turn',usage:{input_tokens:2,output_tokens:1}});
    const events=protocol==='chat_completions'?[{choices:[{index:0,delta:{content:'answer'},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:2,completion_tokens:1}}]:[{type:'message_start',message:{usage:{input_tokens:2,output_tokens:0}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'answer'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:1}},{type:'message_stop'}];
    return new Response(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join('')+(protocol==='chat_completions'?'data: [DONE]\n\n':''),{headers:{'content-type':'text/event-stream'}});
  },{preconnect(){}}) as any;
  try{const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'client-model',input:'hello',stream:streaming})}),config,{logging});expect(response.status).toBe(200);const text=await response.text();expect(text).toContain(streaming?'response.completed':'"object":"response"');expect(text).toContain('answer');expect(calls).toHaveLength(1);if(protocol==='gemini_generate_content'){
      const url=new URL(calls[0].url);expect(url.pathname).toBe(`/v1beta/models/m:${streaming?'streamGenerateContent':'generateContent'}`);expect(url.searchParams.get('alt')).toBe(streaming?'sse':null);
      expect(calls[0].body.contents[0]).toEqual({role:'user',parts:[{text:'hello'}]});expect(calls[0].body).not.toHaveProperty('model');
    }else{expect(calls[0].url).toEndWith(protocol==='chat_completions'?'/chat/completions':'/messages');expect(calls[0].body.messages[0].role).toBe('user');expect(calls[0].body.model).toBe('m');}expect(text).toContain('client-model');const rejected=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'client-model',previous_response_id:'missing',input:'next'})}),config,{logging});expect(rejected.status).toBe(422);expect((await rejected.json() as any).error).toBe('codex_router_history_identity_required');expect(calls).toHaveLength(1);}finally{await registry.destroy();}
});

test('registry refuses a Codex binding without target protocol',async()=>{
  const registry=new ScopedPluginRegistry(import.meta.dir);
  registry.setRetryOptions({ retryDelayMs: 0 });
  try {
    const result=await registry.initializeFromConfig({routes:[{id:'entry',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{provider:'p',model:'m',target:{type:'route',id:'target'}}]}}],endpoints:[{target:'http://unused'}]}]});
    expect(result.failed).toBe(1);expect(registry.getRoutePluginOwners('/codex',true)).toHaveLength(0);
  } finally {await registry.destroy();}
});

for(const [name,captured,count] of [['base',capturedBase,11],['preferences',capturedPreferences,13]] as const)test(`captured ${name} public HTTP pipeline preserves every tool and model routing`,async()=>{
  const config:any={routes:[{id:'e',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'captured-model',provider:'zai',model:'glm-5.3-flash',target:{type:'route',id:'t',protocol:'chat_completions'}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'t',path:'/target',path_rewrite:{'^/target':''},endpoints:[{target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  const calls:any[]=[];globalThis.fetch=Object.assign(async(url:any,init:any)=>{calls.push({url:String(url),body:JSON.parse(await new Response(init.body).text())});return Response.json({choices:[{message:{role:'assistant',content:'{"title":"fixture","description":"fixture"}'},finish_reason:'stop'}]});},{preconnect(){}}) as any;
  try{
    const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(captured)}),config,{logging});
    expect(response.status).toBe(200);expect((await response.json() as any).model).toBe('captured-model');
    expect(calls).toHaveLength(1);expect(calls[0].body.tools).toHaveLength(count);expect(calls[0].body.model).toBe('glm-5.3-flash');
    expect(calls[0].url).toEndWith('/chat/completions');
    expect(calls[0].body.messages.map((m:any)=>m.role)).toEqual(captured.input.filter(i=>i.type!=='additional_tools').map(i=>i.role));
    expect(calls[0].body).not.toHaveProperty('access_programs');
  }finally{await registry.destroy();}
});

test('codec rejection details survive a separately bundled plugin and reach HTTP without upstream calls',async()=>{
  const config:any={routes:[{id:'e',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'m',provider:'p',model:'destination',target:{type:'route',id:'t',protocol:'chat_completions'}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'t',path:'/target',endpoints:[{target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  let calls=0;globalThis.fetch=Object.assign(async()=>{calls++;return Response.json({});},{preconnect(){}}) as any;
  try{
    const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'m',input:'x',access_programs:{cyber:'daybreak_blue'}})}),config,{logging});
    expect(response.status).toBe(422);expect(await response.json()).toEqual({error:'llm_adapter_unsupported_access_program',message:'Protocol payload cannot be represented faithfully',param:'access_programs.cyber'});expect(calls).toBe(0);
  }finally{await registry.destroy();}
});

test('an unsupported client reasoning effort is rejected before dispatch',async()=>{
  const config:any={routes:[{id:'e',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'client',provider:'zai',model:'glm-5.3-flash',target:{type:'route',id:'t',protocol:'chat_completions'}}]}}],endpoints:[{target:'http://unused'}]},
    {id:'t',path:'/target',endpoints:[{id:'actual',target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir);expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);let calls=0;globalThis.fetch=Object.assign(async()=>{calls++;return Response.json({});},{preconnect(){}}) as any;
  try{const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'client',input:'PRIVATE_BODY_TEXT',reasoning:{effort:'medium'},metadata:{secret:'PRIVATE_SECRET'}})}),config,{logging});expect(response.status).toBe(422);const error:any=await response.json();expect(error.error).toBe('llm_adapter_unsupported_reasoning');expect(JSON.stringify(error)).not.toContain('PRIVATE_BODY_TEXT');expect(JSON.stringify(error)).not.toContain('PRIVATE_SECRET');expect(calls).toBe(0);}finally{await registry.destroy();}
});

test('a Gemini endpoint can map the model and remove converted reasoning settings', async () => {
  const model = 'glm-5.3-flash';
  const wireModel = 'gemini-high';
  const mappingPath = new URL('../../../../plugins/model-mapping/server/index.ts', import.meta.url).pathname;
  const config = {
    routes: [{id: 'entry', path: '/codex', plugins: [{name: 'codex-router', path, options: {models: [
      {source: 'client', provider: 'zai', model, target: {type: 'service' as const, id: 'service', protocol: 'gemini_generate_content'}},
    ]}}], endpoints: [{target: 'http://unused'}]}],
    services: [{id: 'service', name: 'service', endpoints: [{
      id: 'gemini-endpoint',
      target: 'http://upstream.test',
      plugins: [{name: 'model-mapping', path: mappingPath, options: {modelMappings: [{source: model, target: wireModel}]}}],
      request: {body: {remove: ['generationConfig.thinkingConfig']}},
    }]}],
  };
  const registry = new ScopedPluginRegistry(import.meta.dir, emptyCatalogServiceHost());
  expect((await registry.initializeFromConfig(config)).failed).toBe(0);
  setScopedPluginRegistry(registry);
  const calls: Array<{url: string; body: unknown}> = [];
  globalThis.fetch = Object.assign(async (url: string, init: RequestInit) => {
    calls.push({url: String(url), body: await new Response(init.body).json()});
    return Response.json({candidates: [{content: {role: 'model', parts: [{text: 'answer'}]}, finishReason: 'STOP'}]});
  }, {preconnect() {}}) as typeof fetch;
  try {
    const response = await handleRequest(new Request('http://local/codex/responses', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({model: 'client', input: 'hello', reasoning: {effort: 'high'}}),
    }), config, {logging});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({model: 'client', status: 'completed'});
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://upstream.test/v1beta/models/gemini-high:generateContent');
    expect(calls[0].body).toMatchObject({contents: [{role: 'user', parts: [{text: 'hello'}]}]});
    expect(calls[0].body).not.toHaveProperty('generationConfig.thinkingConfig');
  } finally {
    await registry.destroy();
  }
});

test('a Gemini binding filters both tool sources and refuses excluded tool dependencies', async () => {
  const config = {
    routes: [{id: 'entry', path: '/codex', plugins: [{name: 'codex-router', path, options: {models: [{
      source: 'client', provider: 'zai', model: 'glm-5.3-flash',
      target: {type: 'service', id: 'service', protocol: 'gemini_generate_content'},
      capabilityOverrides: {allowedTools: ' exec_command, mcp__notes.read*item '},
    }]}}], endpoints: [{target: 'http://unused'}]}],
    services: [{id: 'service', name: 'service', endpoints: [{target: 'http://upstream.test'}]}],
  };
  const registry = new ScopedPluginRegistry(import.meta.dir);
  expect((await registry.initializeFromConfig(config)).failed).toBe(0);
  setScopedPluginRegistry(registry);
  const calls: any[] = [];
  globalThis.fetch = Object.assign(async (_url: string, init: RequestInit) => {
    calls.push(await new Response(init.body).json());
    return Response.json({candidates: [{content: {role: 'model', parts: [{text: 'answer'}]}, finishReason: 'STOP'}]});
  }, {preconnect() {}}) as typeof fetch;
  const tool = (name: string) => ({type: 'function', name, description: name, parameters: {type: 'object', properties: {}}});
  const tools = [tool('exec_command'), ...Array.from({length: 254}, (_, i) => tool(`excluded_${i}`))];
  const request = (body: Record<string, unknown>) => handleRequest(new Request('http://local/codex/responses', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({model: 'client', tools, input: 'hello', ...body}),
  }), config, {logging});
  try {
    const response = await request({input: [
      {type: 'additional_tools', tools: [{type: 'namespace', name: 'mcp__notes', tools: [tool('read_item'), tool('read_item_metadata')]}]},
      {role: 'user', content: 'hello'},
    ]});
    expect(response.status).toBe(200);
    await response.text();
    expect(calls).toHaveLength(1);
    const declarations = calls[0].tools[0].functionDeclarations;
    expect(declarations).toHaveLength(2);
    expect(declarations[0].description).toContain('exec_command');
    expect(declarations[1].description).toContain('read_item');
    expect(declarations[1].description).not.toContain('metadata');

    const forced = await request({tool_choice: {type: 'function', name: 'excluded_0'}});
    expect(forced.status).toBe(422);
    expect(await forced.json()).toMatchObject({error: 'codex_router_tool_choice_excluded', param: 'tool_choice'});
    const history = await request({input: [
      {type: 'function_call', name: 'excluded_0', call_id: 'c', arguments: '{}'},
      {type: 'function_call_output', call_id: 'c', output: 'result'},
    ]});
    expect(history.status).toBe(422);
    expect(await history.json()).toMatchObject({error: 'codex_router_tool_history_excluded', param: 'input[0]'});
    expect(calls).toHaveLength(1);
  } finally {
    await registry.destroy();
  }
});

for(const [model,wire] of [['glm-5.3','GLM-5.3'],['glm-5.3-flash','GLM-5.3-Flash']])for(const effort of ['low','high','max'])test(`service mapping declares ${model} for ${effort} without leaking annotations`,async()=>{
  const mappingPath=new URL('../../../../plugins/model-mapping/server/index.ts',import.meta.url).pathname;
  const config:any={routes:[{id:'entry',path:'/codex',plugins:[{name:'codex-router',path,options:{models:[{source:'client',provider:'zai',model,target:{type:'service',id:'service',protocol:'chat_completions'}}]}}],endpoints:[{target:'http://unused'}]}],
    services:[{id:'service',name:'service',plugins:[{name:'model-mapping',path:mappingPath,options:{modelMappings:[{source:model,target:wire,catalogModel:{provider:'zai',model}}]}}],endpoints:[{target:'http://upstream.test'}]}]};
  const registry=new ScopedPluginRegistry(import.meta.dir,emptyCatalogServiceHost());expect((await registry.initializeFromConfig(config)).failed).toBe(0);setScopedPluginRegistry(registry);
  const calls:any[]=[];globalThis.fetch=Object.assign(async(url:any,init:any)=>{calls.push({url:String(url),body:JSON.parse(await new Response(init.body).text())});return Response.json({choices:[{message:{role:'assistant',content:'answer'},finish_reason:'stop'}]});},{preconnect(){}}) as any;
  try {
    const response=await handleRequest(new Request('http://local/codex/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'client',input:'hello',reasoning:{effort}})}),config,{logging});
    expect(response.status).toBe(200);await response.text();expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({model:wire,reasoning_effort:effort});expect(calls[0].body).not.toHaveProperty('thinking');
    expect(calls[0].body).not.toHaveProperty('annotations');expect(JSON.stringify(calls[0].body)).not.toContain('catalogModel');
  } finally {await registry.destroy();}
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
