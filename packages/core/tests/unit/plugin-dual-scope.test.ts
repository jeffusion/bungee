import { afterEach, describe, expect, test } from 'bun:test';
import type { AppConfig, PluginConfig, RedactionHit } from '@jeffusion/bungee-types';
import { PluginDependencyGraph } from '../../src/plugin-dependencies';
import { createRuntimeEligibleConfig } from '../../src/plugin-runtime-config';
import type { PluginRegistry } from '../../src/plugin-registry';
import { ScopedPluginRegistry, type PluginClass } from '../../src/scoped-plugin-registry';
import { outboundRedactionEvidence, withRedactionScope } from '../../src/worker/request/context';

const records = [
  {name: 'adapter', version: '1.0.0', runtimeScope: 'global-and-scoped' as const, mainPath: '/adapter.ts', services: {provides: [{id:'convert',version:1,process:'worker' as const}]}},
  {name: 'consumer', version: '1.0.0', dependencies: {adapter: '^1.0.0'}, services: {consumes: [{plugin:'adapter',id:'convert',version:1,process:'worker' as const}]}},
];
const metadata = {getAllPluginManifests: () => new Map(records.map(value=>[value.name,value])), getPluginStateSnapshot:()=>({validation:'validated'})} as unknown as PluginRegistry;
const registries: ScopedPluginRegistry[] = [];
afterEach(async()=>{for(const registry of registries.splice(0)) await registry.destroy(10);});
function setup(failProvider = false) {
  const registry = new ScopedPluginRegistry(); registries.push(registry); registry.setRetryOptions({retryCount:0});
  const events: string[] = [];
  let handle: {read():number} | undefined;
  registry.ensurePluginClassLoaded = async (config: PluginConfig | string) => {
    const name = typeof config === 'string' ? config : config.name;
    return {name, version:'1.0.0', configSchema: name === 'adapter' ? [{name:'source',type:'string',label:'Source',required:true}] : [],
      async createHandler(config, context) {
        events.push(`${name}:${context.scope!.type}:${context.initializationKind}`);
        if(name==='adapter' && context.scope!.type==='global') {
          context.services!.publish('convert',1,{read:()=>42});
          if(failProvider) throw new Error('provider failed after publication');
        }
        if(name==='consumer') handle=context.services!.consume('adapter','convert',1);
        return {pluginName:name,config,bodyRequirements(){return {request:'none'};},register(){}};
      },
    } satisfies PluginClass;
  };
  return {registry,events,handle:()=>handle};
}
function runtime(input: AppConfig): AppConfig {return createRuntimeEligibleConfig(input,metadata,new Set(['adapter','consumer']));}

describe('global-and-scoped runtime placement',()=>{
  test('automatic provider precedes consumers and each route/service/upstream application while remaining unique',async()=>{
    const {registry,events,handle}=setup();
    const config=runtime({plugins:[{name:'consumer'}],services:[{id:'service', name:'service',plugins:[{name:'adapter',options:{source:'s'}}],endpoints:[{target:'http://test',plugins:[{name:'adapter',options:{source:'u'}}]}]}],routes:[{path:'/bound',service_references:[{id:'ref-'+('service'),service_id:'service',position:0,weight:100,priority:1,is_disabled:false}],plugins:[{name:'adapter',options:{source:'r'}}]},{path:'/unbound',endpoints:[{target:'http://test'}]}]});
    expect(await registry.initializeFromConfig(config,new PluginDependencyGraph(records))).toEqual({success:5,failed:0});
    expect(events).toEqual(['adapter:global:automatic-provider','consumer:global:configured','adapter:route:configured','adapter:service:configured','adapter:upstream:configured']);
    expect(registry.getGlobalInstances().filter(value=>value.handler.pluginName==='adapter')).toHaveLength(1);
    expect(handle()!.read()).toBe(42);
    await registry.destroy(10);
    expect(()=>handle()!.read()).toThrow('revoked');
  });
  test('an explicit global configuration reuses the provider instance and validates application fields',async()=>{
    const {registry,events}=setup();
    expect(await registry.initializeFromConfig(runtime({plugins:[{name:'adapter',options:{source:'g'}},{name:'consumer'},{name:'adapter',options:{source:'duplicate'}}],routes:[]}),new PluginDependencyGraph(records))).toEqual({success:2,failed:0});
    expect(events).toEqual(['adapter:global:configured','consumer:global:configured']);
  });
  test('a disabled explicit global binding leaves only the automatic provider enabled',async()=>{
    const {registry,events,handle}=setup();
    const config=runtime({plugins:[{name:'adapter',enabled:false,options:{source:'disabled'}},{name:'consumer'}],routes:[]});
    expect(config.plugins?.find(binding=>typeof binding==='object'&&binding.name==='adapter')).toMatchObject({enabled:true});
    expect(await registry.initializeFromConfig(config,new PluginDependencyGraph(records))).toEqual({success:2,failed:0});
    expect(events).toEqual(['adapter:global:automatic-provider','consumer:global:configured']);
    expect(registry.getGlobalInstances().find(value=>value.handler.pluginName==='adapter')?.handler.config).toEqual({});
    expect(handle()!.read()).toBe(42);
  });
  test.each(['global','route','service','upstream'] as const)('missing explicit %s application configuration is rejected',async scope=>{
    const {registry}=setup();
    await expect(registry.createInstance(scope==='global'?{type:scope}:scope==='route'?{type:scope,routeId:'/r'}:scope==='service'?{type:scope,routeId:'/r',serviceName:'s'}:{type:scope,routeId:'/r',upstreamId:'u'},{name:'adapter'})).rejects.toThrow('Required field');
  });
  test('failed publication is revoked and the dependent consumer never starts',async()=>{
    const {registry,events}=setup(true);
    expect(await registry.initializeFromConfig(runtime({plugins:[{name:'consumer'}],routes:[]}),new PluginDependencyGraph(records))).toEqual({success:0,failed:2});
    expect(events).toEqual(['adapter:global:automatic-provider']);
    expect(registry.serviceHost.isReady('adapter','global')).toBe(false);
  });
  test('new runtime generation does not share provider handles with the destroyed old generation',async()=>{
    const old=setup(),next=setup();const config=runtime({plugins:[{name:'consumer'}],routes:[]});const graph=new PluginDependencyGraph(records);
    await old.registry.initializeFromConfig(config,graph);await next.registry.initializeFromConfig(config,graph);
    await old.registry.destroy(10);
    expect(()=>old.handle()!.read()).toThrow('revoked');expect(next.handle()!.read()).toBe(42);
  });
});

test('a bodyRedaction binding sees and records only the catalog rules its actions reference',async()=>{
  const registry = new ScopedPluginRegistry(); registries.push(registry); registry.setRetryOptions({retryCount:0});
  const contexts: Array<{ redactionCatalog?: unknown; recordRedaction?: (hit?: RedactionHit)=>void }> = [];
  registry.ensurePluginClassLoaded = async (config: PluginConfig | string) => {
    const name = typeof config === 'string' ? config : config.name;
    return {name, version:'1.0.0', configSchema:[],
      async createHandler(config, context) {
        contexts.push({redactionCatalog: context.redactionCatalog, recordRedaction: context.recordRedaction});
        return {pluginName:name,config,bodyRequirements(){return {request:'none'};},register(){}};
      },
    } satisfies PluginClass;
  };
  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  const logId = '33333333-3333-4333-8333-333333333333';
  const rules = [
    {id:firstId, name:'First', type:'literal' as const, pattern:'first'},
    {id:secondId, name:'Second', type:'literal' as const, pattern:'second'},
    {id:logId, name:'Log only', type:'literal' as const, pattern:'log'},
  ];
  const config = {
    logging: {redaction: {rules, logRuleIds:[logId]}},
    routes: [
      {path:'/first', plugins:[{name:'redactor', options:{actions:[{ruleId:firstId, replacement:'one'}]}}], endpoints:[{target:'http://first'}]},
      {path:'/second', plugins:[{name:'redactor', options:{actions:[{ruleId:secondId}]}}], endpoints:[{target:'http://second'}]},
    ],
  };
  const graph = new PluginDependencyGraph([{name:'redactor', version:'1.0.0', capabilities:['bodyRedaction']}]);
  expect(await registry.initializeFromConfig(config, graph)).toEqual({success:2, failed:0});
  expect(contexts.map(context => context.redactionCatalog)).toEqual([
    {rules:[rules[0]], logRuleIds:[]},
    {rules:[rules[1]], logRuleIds:[]},
  ]);
  const request = {url:new URL('http://local/'), method:'POST', headers:{}};
  await withRedactionScope(request, async () => {
    contexts[0]!.recordRedaction?.({ruleId:secondId, path:'$.text', matches:1, replacements:1});
    contexts[0]!.recordRedaction?.({ruleId:firstId, path:'$.text', matches:1, replacements:1});
  });
  expect(outboundRedactionEvidence(request)?.hits).toEqual([
    {ruleId:firstId, ruleName:'First', path:'$.text', matches:1, replacements:1},
  ]);
});

test.each(['route','upstream'] as const)('legacy %s hot reload validates explicit application fields before creating a replacement',async scope=>{
  const {registry,events}=setup();
  if(scope==='route') await registry.hotReloadRoutePlugins('/r',[{name:'adapter'}]);
  else await registry.hotReloadUpstreamPlugins('/r','u',[{name:'adapter'}]);
  expect(events).toEqual([]);
  expect(registry.getPluginRuntimeStateSnapshot('adapter').servingScopes).toEqual([]);
});

test('scoped conditions delegate to one provider and demand only their bound keys', async () => {
  const registry = new ScopedPluginRegistry(); registries.push(registry);
  const provider = { name: 'conditions', version: '1.0.0', runtimeScope: 'global-and-scoped' as const, capabilities: ['routingConditions', 'hooks'] };
  const graph = new PluginDependencyGraph([provider]);
  const calls: string[] = [];
  registry.ensurePluginClassLoaded = async () => ({
    name: provider.name, version: provider.version,
    async createHandler(config, ctx) {
      return {
        pluginName: provider.name, config, bodyRequirements: () => ({ request: 'none' }), register() {},
        getBoundConditionKeys: () => config.keys ?? [],
        ...(ctx.scope?.type === 'global' ? {
          evaluateConditionOutcome({ key }) {
            return key === 'global' ? { allowed: false, status: 503, error: 'state_unavailable' }
              : key === 'blocked' ? { allowed: false, status: 429, error: 'limit_reached' } : { allowed: true };
          },
          conditionBodyDemand({ boundKeys, conditions }) {
            calls.push(...boundKeys ?? [], ...conditions.filter((value): value is string => value !== undefined));
            return 'json-read';
          },
        } : {}),
      };
    },
  });
  const bind = (...keys: string[]) => ({ name: provider.name, options: { keys } });
  const base = { routeId: 'r', serviceIds: [], principal: { domain: 'anonymous', keyId: '', credentialVersion: 0 },
    headers: {}, body: undefined, url: { pathname: '/', search: '', host: 'example.test', protocol: 'https:' }, method: 'POST', now: 0 };
  const route = { ...base, candidateKind: 'route' as const, candidateId: 'r' };
  await registry.initializeFromConfig({ plugins: [bind('global')], routes: [{ path: '/r', plugins: [bind('blocked')],
    endpoints: [{ id: 'e', target: 'http://test', plugins: [bind('blocked', 'model')] }],
    service_references: [{ id: 'ref', service_id: 's', weight: 100, priority: 1, is_disabled: false, position: 0 }],
  }], services: [{ id: 's', name: 's', plugins: [bind('blocked', 'service-model')], endpoints: [{ target: 'http://test' }] }] }, graph);
  expect(registry.evaluateRouteConditions('/r', route)).toEqual({ allowed: false, status: 503, error: 'state_unavailable' });
  expect(registry.evaluateRouteConditions('/r', route, false)).toEqual({ allowed: false, status: 429, error: 'limit_reached' });
  expect(registry.evaluateRouteConditions('/other', route, false)).toEqual({ allowed: true });
  expect(registry.shouldIncludeRoutingCandidate('/r', { ...base, candidateKind: 'service', candidateId: 's' })).toBe(false);
  expect(registry.shouldIncludeRoutingCandidate('/r', { ...base, candidateKind: 'endpoint', candidateId: 'e' })).toBe(false);
  expect(registry.shouldIncludeRoutingCandidate('/r', { ...base, candidateKind: 'endpoint', candidateId: 'unbound' })).toBe(true);
  expect(registry.evaluateRoutingCondition(provider.name, { ...route, key: 'blocked' })).toBe(false);
  expect(registry.collectRoutingConditionBodyDemand('/r', { ...base, candidateServiceIds: ['s'], candidateEndpointIds: ['e'], conditions: ['expression'] })).toBe('json-read');
  expect(calls).toEqual(['global', 'blocked', 'service-model', 'model', 'expression']);
});
