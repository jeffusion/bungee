import {afterEach,beforeEach,describe,expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConfigRepository,parseNormalizeCompileAggregate} from '../../src/config-storage';
import {BUILTINS} from '../helpers/plugin-manifest-catalog';
import {acquireMasterInstanceLock} from '../../src/master-runtime/instance-lock';
import {initializeConfigurationDatabase} from '../../src/master-runtime/initialize-configuration';
import {prepareRuntimeUpgrade} from '../../src/master-runtime/runtime-upgrade';
import {Database} from 'bun:sqlite';
import {PluginCommunicationStore} from '../../src/plugin-services/persistence';

describe('offline runtime upgrade preparation',()=>{
  let dir:string,path:string,pluginPath:string;
  let locks:Record<'configuration'|'access'|'plugin-state'|'ingress',string>;
  let previousEnv:Record<string,string|undefined>;
  const envNames=['BUNGEE_ACCESS_DB_PATH','BUNGEE_INGRESS_INSTANCE_LOCK_PATH','BUNGEE_PLUGIN_SECRETS_KEY',
    'PLUGINS_DIR','BUNGEE_INCLUDE_SYSTEM_PLUGINS'];
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),'bungee-runtime-upgrade-'));path=join(dir,'config.db');pluginPath=join(dir,'plugin-state.db');
    locks={configuration:path+'.lock',access:join(dir,'access.db.lock'),'plugin-state':pluginPath+'.lock',ingress:join(dir,'ingress.lock')};
    previousEnv=Object.fromEntries(envNames.map(name=>[name,process.env[name]]));
    process.env.BUNGEE_ACCESS_DB_PATH=join(dir,'access.db');
    process.env.BUNGEE_INGRESS_INSTANCE_LOCK_PATH=locks.ingress;
    delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.PLUGINS_DIR=BUILTINS;
    process.env.BUNGEE_INCLUDE_SYSTEM_PLUGINS='false';
  });
  afterEach(()=>{
    for(const name of envNames) {
      if(previousEnv[name]===undefined)delete process.env[name];else process.env[name]=previousEnv[name];
    }
    rmSync(dir,{recursive:true,force:true});
  });
  test.each(['configuration','access','plugin-state','ingress'] as const)(
    'a held %s lock refuses preparation before either database is opened',async(kind)=>{
      const held=await acquireMasterInstanceLock(locks[kind]);
      try {
        await expect(prepareRuntimeUpgrade(path)).rejects.toMatchObject({code:'held',path:locks[kind]});
        expect(await Bun.file(path).exists()).toBe(false);
        expect(await Bun.file(pluginPath).exists()).toBe(false);
        // Acquisition failure must also release any preceding instance locks.
        for(const [name,lockPath] of Object.entries(locks)) {
          if(name===kind)continue;
          const available=await acquireMasterInstanceLock(lockPath);await available.release();
        }
      }finally{await held.release();}
    },
  );
  test('scope incompatibility stops preparation before converting plugin state',async()=>{
    await initializeConfigurationDatabase({configDbPath:path});
    const binding={id:'40000000-0000-4000-8000-000000000001',position:0,name:'request-body-redaction',enabled:false};
    const compiled=parseNormalizeCompileAggregate({logical_configuration:{services:[{
      id:'10000000-0000-4000-8000-000000000001',name:'billing',plugins:[binding],
      endpoints:[{id:'30000000-0000-4000-8000-000000000001',target:'https://example.test'}],
    }]},plugin_activations:[]});
    if(!compiled.ok)throw new Error(JSON.stringify(compiled.errors));
    const repository=ConfigRepository.open(path);
    const snapshot=(()=>{
      try {
        const result=repository.commit({mutation_id:'scoped-binding-fixture',expected_revision:repository.getSnapshot().revision,
          aggregate:compiled.value,kind:'config',created_at:Date.now(),target_worker_slots:[0]});
        expect(result.kind).toBe('committed');
        return repository.getSnapshot();
      }finally{repository.close();}
    })();
    const source={process:'control',instance:'fixture-owner',catalog:'catalog',generation:1};
    const physical={pid:123,startToken:'fixture-start',executable:'/fixture/control',processInstanceId:'00000000-0000-4000-8000-000000000001'};
    const key=createHash('sha256').update(JSON.stringify([source.process,source.instance,source.catalog,source.generation])).digest('hex');
    const payload=new TextEncoder().encode(JSON.stringify({source,physical,boot:'linux:00000000-0000-4000-8000-000000000002'}));
    const seed=new Database(pluginPath,{readwrite:true});
    try {
      seed.run('INSERT INTO plugin_durable_records (namespace, key, version, value_json) VALUES (?, ?, ?, ?)',
        ['owner','business',1,'{"balance":19}']);
      new PluginCommunicationStore(seed,undefined,{setup:false}).forNamespace('host:rpc:executors').put(key,payload,{required:true});
    }finally{seed.close();}

    await expect(prepareRuntimeUpgrade(path)).rejects.toMatchObject({code:'invalid_configuration',message:expect.stringContaining(
      'service "billing" at services[0].plugins[0]: plugin "request-body-redaction" (disabled) cannot be bound to service scope (allowed: route)',
    )});
    const checked=ConfigRepository.open(path);
    try{expect(checked.getSnapshot()).toEqual(snapshot);}finally{checked.close();}
    const reopened=new Database(pluginPath,{readonly:true});
    try {
      expect(reopened.query('SELECT version, value_json FROM plugin_durable_records WHERE namespace = ? AND key = ?')
        .get('owner','business')).toEqual({version:1,value_json:'{"balance":19}'});
      const proof=reopened.query<{payload:Uint8Array;required:number},[string,string]>(
        'SELECT payload, required FROM plugin_communication_records WHERE namespace = ? AND key = ?').get('host:rpc:executors',key);
      expect(proof?.required).toBe(1);
      expect(new TextDecoder().decode(proof?.payload)).toBe(new TextDecoder().decode(payload));
    }finally{reopened.close();}
    for(const lockPath of Object.values(locks)) {
      const available=await acquireMasterInstanceLock(lockPath);await available.release();
    }
  });
  test('all proof pages are prepared once while configuration and business state survive',async()=>{
    await initializeConfigurationDatabase({configDbPath:path});
    const repository=ConfigRepository.open(path);
    const snapshot=repository.getSnapshot();repository.close();
    const saved=[];
    for(let n=0;n<129;n++) {
      const source={process:'control' as const,instance:`owner-${n}`,catalog:'catalog',generation:1};
      const key=createHash('sha256').update(JSON.stringify(['control',source.instance,'catalog',1])).digest('hex');
      const physical={pid:123,startToken:'fixture-start',executable:'/fixture/control',processInstanceId:'00000000-0000-4000-8000-000000000001'};
      const boot='linux:00000000-0000-4000-8000-000000000002';
      saved.push({key,source,physical,boot});
    }
    const seed=new Database(pluginPath,{readwrite:true});
    try {
      const store=new PluginCommunicationStore(seed,undefined,{setup:false}).forNamespace('host:rpc:executors');
      seed.transaction(()=>{
        seed.run('INSERT INTO plugin_durable_records (namespace, key, version, value_json) VALUES (?, ?, ?, ?)',
          ['owner','business',1,'{"balance":19}']);
        for(const {key,...proof} of saved) {
          store.put(key,new TextEncoder().encode(JSON.stringify(proof)),{required:true});
        }
      }).immediate();
    }finally{seed.close();}
    expect(await prepareRuntimeUpgrade(path)).toEqual({converted_executor_proofs:129});
    expect(await prepareRuntimeUpgrade(path)).toEqual({converted_executor_proofs:0});
    const checked=ConfigRepository.open(path);
    try{expect(checked.getSnapshot()).toEqual(snapshot);}finally{checked.close();}
    const reopened=new Database(pluginPath,{readonly:true});
    try {
      const business=reopened.query<{key:string;version:number;value_json:string},[string,string]>(
        'SELECT key, version, value_json FROM plugin_durable_records WHERE namespace = ? AND key = ?',
      ).get('owner','business');
      expect(business).not.toBeNull();
      expect({key:business!.key,version:business!.version,value:JSON.parse(business!.value_json)})
        .toEqual({key:'business',version:1,value:{balance:19}});
      const rows=reopened.query<{key:string;payload:Uint8Array;required:number},[string]>(
        'SELECT key, payload, required FROM plugin_communication_records WHERE namespace = ?',
      ).all('host:rpc:executors');
      expect(rows).toHaveLength(saved.length);
      const prepared=new Map(rows.map(row=>[row.key,row]));
      for(const {key,source,physical,boot} of saved) {
        const record=prepared.get(key);
        expect(record?.required).toBe(1);
        expect(JSON.parse(new TextDecoder().decode(record!.payload))).toEqual({source,physical,boot,guard:null,retired:false});
      }
    }finally{reopened.close();}
    for(const lockPath of Object.values(locks)) {
      const available=await acquireMasterInstanceLock(lockPath);await available.release();
    }
  });
});
