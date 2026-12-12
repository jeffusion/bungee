import { afterAll, afterEach, beforeAll, expect, test, spyOn } from 'bun:test';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync,mkdirSync, promises as files, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { MigrationManager, migrations } from '../../../src/migrations';
import { migrateAccessDatabase } from '../../../src/migrations/migration-manager';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { initializeAccessDatabaseForMaster } from '../../../src/access-database';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import { FileLogWriter, isReleasedFileLogDataLoss } from '../../../src/logger/file-log-writer';
import { HeaderStorageManager } from '../../../src/logger/header-storage';
import { LogQueryService, RESULT_STATES } from '../../../src/api/logs';
import { LogsHandler } from '../../../src/api/handlers/logs';
import { StatsHandler } from '../../../src/api/handlers/stats';
import { LogCleanupService } from '../../../src/logger/log-cleanup';
import { logInit, logBinding, httpTransport, closedObservation,logOwner } from '../../helpers/request-log-facts';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import type { LogSemanticClosed } from '../../../src/gateway/request-log-contracts';

let templateRoot: string | undefined;
let templateDb: string;
let deleteTemplateDb: string;
beforeAll(async () => {
  templateRoot = makeCanonicalTempDir('bungee-transport-template');
  templateDb = join(templateRoot, 'access.db');
  expect((await new MigrationManager(templateDb).migrate()).success).toBeTrue();
  deleteTemplateDb = join(templateRoot, 'access-delete.db');
  expect(['-journal', '-wal', '-shm'].every(suffix => !existsSync(templateDb + suffix))).toBeTrue();
  copyFileSync(templateDb, deleteTemplateDb);
  initializeAccessDatabaseForMaster(templateDb);
  expect(['-journal', '-wal', '-shm'].every(suffix => !existsSync(templateDb + suffix))).toBeTrue();
});
afterAll(() => { if (templateRoot !== undefined) rmSync(templateRoot, { recursive: true, force: true }); });

const roots:string[]=[],writers:AccessLogWriter[]=[];
afterEach(async()=>{for(const writer of writers.splice(0))await writer.close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
async function fixture(journal: 'production' | 'delete' = 'production'){const root=makeCanonicalTempDir('bungee-transport');roots.push(root);const dbPath=join(root,'access.db');
  copyFileSync(journal === 'production' ? templateDb : deleteTemplateDb, dbPath);
  const writer=new AccessLogWriter(dbPath);writers.push(writer);
  const db=writer.getDatabase();return{root,dbPath,writer,db,query:new LogQueryService(db)};}
const handler=(query:LogQueryService)=>new LogsHandler({logQueryService:query,bodyStorage:{} as any,headerStorage:{} as any});
function finish(writer:AccessLogWriter,id:string,state:'succeeded'|'failed'|'cancelled'|'incomplete'='succeeded',type:'http'|'websocket'='http'){
  writer.beginRequest(logInit(id,type==='websocket'?{transportType:type,ownerId:logOwner(2),accessId:`${id}-connection`,connectionId:`${id}-connection`}:{}));
  if(type==='http')writer.patchTransport(httpTransport(id));
  else {
    writer.beginRequest(logInit(`${id}-connection`,{scope:'connection',transportType:type,ownerId:logOwner(2),connectionId:`${id}-connection`}));
    writer.patchTransport({requestId:`${id}-connection`,ownerId:logOwner(2),revision:2,transport:{transportType:'websocket',httpStatus:null,delivery:'accepted',deliveredThrough:1,observedAt:60020}});
  }
  writer.writeSemantic({...closedObservation(id,{state,basis:'protocol',observedAt:60010}),...logBinding(id,type==='websocket'?logOwner(2):logOwner(1)),...(type==='websocket'?{requiredOutputSequence:1}:{})});
}

test('HTTP and WS native facts survive pending, settlement, JSONL, details and exports without invented 101',async()=>{
  const {root,writer,query}=await fixture();const files=new FileLogWriter(join(root,'files'));writer.setProjectionSink(entry=>{void files.write(entry);});
  try{
    for(const type of ['http','websocket'] as const)for(const state of ['succeeded','failed','cancelled'] as const){
      const id=`${type}-${state}`;writer.beginRequest(logInit(id,type==='websocket'?{transportType:type,ownerId:logOwner(2),accessId:`${id}-connection`,connectionId:`${id}-connection`}:{}));await writer.flush();
      expect(await query.getById(id)).toMatchObject({result:{state:'running'},status:null});finish(writer,id,state,type);
      for(const direction of ['input','output'] as const)writer.patchContent({requestId:id,direction,
        content:{capture:{state:'empty'},contentRef:{state:'empty'},nativeRef:{state:'empty'},projection:'complete'}});
      await writer.flush();
      expect(await query.getById(id)).toMatchObject({transportType:type,status:type==='http'?200:null,result:{state}});
    }
    await Promise.resolve();await files.flush();const jsonl=readdirSync(join(root,'files')).flatMap(name=>readFileSync(join(root,'files',name),'utf8').trim().split('\n').map(line=>JSON.parse(line)));
    expect(jsonl).toHaveLength(6);const entries=JSON.parse(await query.exportLogs());expect(entries).toHaveLength(9);
    for(const entry of jsonl)expect(entries.find((value:any)=>value.requestId===entry.requestId)).toMatchObject({transportType:entry.transportType,result:entry.result,transport:entry.transport});
    expect((await query.exportLogs({},'csv')).split('\n')).toHaveLength(10);
  }finally{await files.close();}
});
test('file write failure rejects in-flight flush and every close while releasing stream and timer resources',async()=>{
  const root=makeCanonicalTempDir('bungee-file-failure');roots.push(root);const directory=join(root,'files');
  const logFile=join(directory,`access-${new Date().toISOString().split('T')[0]}.log`);mkdirSync(logFile,{recursive:true});
  const files=new FileLogWriter(directory,2);const stream=(files as any).currentStream;
  for(let index=0;index<3;index++)await files.write({scope:'request',revision:1,requestId:`attempt-${index}`,recordKind:'attempt',timestamp:60000,method:'GET',path:'/test',status:503,duration:1});
  const flushing=files.flush(),closing=files.close();
  expect(isReleasedFileLogDataLoss(new Error('EISDIR'))).toBe(false);
  const failures=await Promise.allSettled([flushing,closing]);
  expect(failures).toEqual([expect.objectContaining({status:'rejected',reason:expect.objectContaining({code:'EISDIR',syscall:'open',path:logFile})}),expect.objectContaining({status:'rejected',reason:expect.objectContaining({code:'EISDIR',syscall:'open',path:logFile})})]);
  expect(files.close()).toBe(closing);
  expect(failures[1].status==='rejected' && isReleasedFileLogDataLoss(failures[1].reason)).toBe(true);
  const repeated=await Promise.allSettled([files.close(),files.flush()]);
  expect(repeated).toEqual([expect.objectContaining({status:'rejected',reason:expect.objectContaining({code:'EISDIR'})}),expect.objectContaining({status:'rejected',reason:expect.objectContaining({code:'EISDIR'})})]);
  expect(stream.closed).toBeTrue();expect(stream.destroyed).toBeTrue();expect((files as any).currentStream).toBeNull();expect((files as any).flushInterval).toBeNull();
  expect((files as any).writeQueue).toHaveLength(2);
  await expect(files.write({scope:'request',revision:1,requestId:'after-close',recordKind:'attempt',timestamp:60000,method:'GET',path:'/test',status:200,duration:1})).rejects.toThrow('request_log_file_closed');
});
test('a stream end failure is not classified as released optional file data loss',async()=>{
  const root=makeCanonicalTempDir('bungee-file-close-failure');roots.push(root);
  const files=new FileLogWriter(root),stream=(files as any).currentStream;
  const failure=new Error('stream end failed');
  stream.end=()=>{throw failure;};
  const closing=files.close();
  expect(await closing.catch(error=>error)).toBe(failure);
  expect(isReleasedFileLogDataLoss(failure)).toBe(false);
  expect(stream.closed).toBe(true);
  expect(files.close()).toBe(closing);
});
test('a prior stream close error survives a later successful flush',async()=>{
  const root=makeCanonicalTempDir('bungee-file-prior-close-failure');roots.push(root);
  const files=new FileLogWriter(root),stream=(files as any).currentStream;
  try{
    await new Promise<void>(resolve=>stream.once('open',()=>resolve()));
    const errored=new Promise<Error>(resolve=>stream.once('error',resolve));
    const closed=new Promise<void>(resolve=>stream.once('close',resolve));
    const closeFailure=Object.assign(new Error('injected stream close failure'),{code:'EIO',syscall:'close'});
    const destroy=stream._destroy;
    stream._destroy=(error:Error|null,callback:(error?:Error|null)=>void)=>{
      destroy.call(stream,error,(cause?:Error|null)=>callback(cause??closeFailure));
    };
    stream.destroy();
    const failure=await errored;
    await closed;
    expect(failure).toBe(closeFailure);
    expect(stream.closed).toBe(true);
    expect((files as any).currentStream).toBeNull();
    await files.write({scope:'request',revision:1,requestId:'after-close-failure',recordKind:'attempt',timestamp:60000,method:'GET',path:'/test',status:200,duration:1});
    await files.flush();
    const closing=files.close();
    expect(await closing.catch(error=>error)).toBe(failure);
    expect(isReleasedFileLogDataLoss(failure)).toBe(false);
    expect(files.close()).toBe(closing);
  }finally{await files.close().catch(()=>undefined);}
});
for(const afterOpenError of [false,true])test(`EISDIR close ${afterOpenError?'after':'before'} the open error retains data loss and proves actual release`,async()=>{
  const root=makeCanonicalTempDir('bungee-file-open-failure');roots.push(root);
  mkdirSync(join(root,`access-${new Date().toISOString().split('T')[0]}.log`));
  const files=new FileLogWriter(root),stream=(files as any).currentStream;
  const openError=new Promise<Error>(resolve=>stream.once('error',resolve));
  try{
    if(afterOpenError)await openError;
    const closing=files.close(),result=closing.catch(error=>error);
    const error=await openError;
    expect(error).toMatchObject({code:'EISDIR',syscall:'open'});
    expect(await result).toBe(error);
    expect(stream.closed).toBe(true);
    expect((files as any).flushInterval).toBeNull();
    expect(isReleasedFileLogDataLoss(error)).toBe(true);
    expect(files.close()).toBe(closing);
  }finally{await files.close().catch(()=>undefined);}
});
test('an upstream protocol completion cannot turn cancelled public delivery into success',async()=>{
  const {writer,query}=await fixture();
  for(const [id,observedAt] of [['accepted',60010],['too-late',60021],['not-accepted',60010]] as const){
    writer.patchTransport(httpTransport(id,'cancelled',200,60020));await writer.flush();
    writer.beginRequest(logInit(id));writer.writeSemantic(closedObservation(id,{state:'succeeded',basis:'protocol',observedAt}));
  }await writer.flush();
  for(const id of ['accepted','too-late','not-accepted'])expect(await query.getById(id)).toMatchObject({result:{state:'cancelled'},transport:{outcome:'cancelled'}});
  expect((await query.query({resultState:'succeeded',transportOutcome:'cancelled'})).total).toBe(0);
  expect(JSON.parse(await query.exportLogs({resultState:'succeeded'}))).toHaveLength(0);
  expect(await query.getStats()).toMatchObject({totalRequests:3,successRequests:0,failedRequests:0,requestCounts:{cancelled:3}});
  for(const id of ['missing-terminal','protocol-cancel','plain-cancel','protocol-failure']){
    writer.beginRequest(logInit(id));writer.patchTransport(httpTransport(id,'cancelled'));
    writer.writeSemantic(id==='missing-terminal'?{...closedObservation(id),claim:{protocol:'responses',operation:'response.create',requireTerminal:true}}
      :closedObservation(id,id==='protocol-cancel'?{state:'cancelled',basis:'protocol',observedAt:60010}:id==='protocol-failure'?{state:'failed',basis:'protocol',observedAt:60010}:undefined));
  }await writer.flush();
  expect(await query.getById('missing-terminal')).toMatchObject({result:{state:'cancelled',basis:'transport'}});
  expect(await query.getById('protocol-cancel')).toMatchObject({result:{state:'cancelled',basis:'transport'}});
  expect(await query.getById('plain-cancel')).toMatchObject({result:{state:'cancelled',basis:'transport'}});
  expect(await query.getById('protocol-failure')).toMatchObject({result:{state:'failed',basis:'protocol'}});
});
test('a fully committed HTTP terminal survives cancellation in either fact order without overriding failure',async()=>{
  const {writer,query,db}=await fixture();
  for(const [id,committed,status] of [['short',99,200],['equal',100,200],['reverse',100,200],['late-cancel',100,200],['protocol-failed',100,200],['gateway-failed',100,200],['http-failed',100,500]] as const){
    writer.beginRequest(logInit(id));
    const semantic:LogSemanticClosed={...logBinding(id),revision:2,kind:'closed',observation:'complete',observationEndedAt:60015,
      claim:{protocol:'responses',operation:'response.create',requireTerminal:true},
      candidate:{state:'succeeded',basis:'protocol',observedAt:60010},requiredHttpBodyBytes:100};
    if(id==='gateway-failed')Object.assign(semantic,{executionCause:{kind:'timeout',code:'deadline'}});
    const transport={...httpTransport(id,id==='late-cancel'?'completed':'cancelled',status),committedBodyBytes:committed};
    if(id==='reverse'){writer.writeSemantic(semantic);await writer.flush();writer.patchTransport(transport);}
    else{writer.patchTransport(transport);await writer.flush();writer.writeSemantic(semantic);}
    await writer.flush();
    if(id==='protocol-failed'){
      writer.writeSemantic({...semantic,revision:3,candidate:{state:'failed',basis:'protocol',code:'protocol_error',observedAt:60010},requiredHttpBodyBytes:undefined});
      await writer.flush();
    }
    if(id==='late-cancel'){
      writer.writeSemantic({...semantic,revision:3,executionCause:{kind:'cancelled',source:'unknown',code:'request_aborted'}});
      await writer.flush();
    }
  }
  expect(await query.getById('late-cancel')).toMatchObject({result:{state:'succeeded',basis:'protocol'},transport:{outcome:'completed'}});
  expect(await query.getById('short')).toMatchObject({result:{state:'cancelled',basis:'transport'}});
  for(const id of ['equal','reverse']){
    const entry=await query.getById(id);
    expect(entry).toMatchObject({result:{state:'succeeded',basis:'protocol'},transport:{outcome:'cancelled'}});
    expect(JSON.stringify(entry)).not.toContain('committedBodyBytes');expect(JSON.stringify(entry)).not.toContain('requiredHttpBodyBytes');
    const row=db.query<{facts:string},[string]>('SELECT facts FROM request_log_facts WHERE request_id=?').get(id)!;
    expect(JSON.parse(row.facts)).toMatchObject({transport:{committedBodyBytes:100},semantic:{requiredHttpBodyBytes:100}});
  }
  expect(await query.getById('protocol-failed')).toMatchObject({result:{state:'failed',basis:'protocol',code:'protocol_error'}});
  expect(await query.getById('gateway-failed')).toMatchObject({result:{state:'failed',basis:'gateway',code:'deadline'}});
  expect(await query.getById('http-failed')).toMatchObject({result:{state:'cancelled',basis:'transport'}});
});
test('historical conversion preserves IDs/references and separates connection scope without inventing success',async()=>{
  const root=makeCanonicalTempDir('bungee-history');roots.push(root);const dbPath=join(root,'access.db');const db=new Database(dbPath);
  try{
    migrateAccessDatabase(db,migrations.filter(migration=>migration.version<'007'));
    const insert=db.query(`INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,transport_type,record_kind,access_id,operation_id,req_body_id,protocol_outcome,observation_outcome,transport_outcome)
      VALUES(?,60000,'POST','/test',?,10,60,?,?,?,?,?,'completed','complete','completed')`);
    insert.run('http',200,'http','access','http',null,null);insert.run('http-op',200,'http','operation','http','http-op','request-body');
    insert.run('connection',101,'websocket','access','connection',null,null);insert.run('ws',0,'websocket','operation','connection','ws','ws-body');
    insert.run('internal',200,'http','attempt','connection','ws',null);
    insert.run('connection-attempt',101,'websocket','attempt','connection',null,null);
    insert.run('operation-attempt',101,'websocket','attempt','connection','ws',null);
    db.run("UPDATE access_logs SET protocol='responses',operation='response.create',success=1,original_req_body_id='client-body' WHERE request_id='http-op'");
    db.run("UPDATE access_logs SET close_code=1000 WHERE request_id='connection'");
    db.run("UPDATE access_logs SET query='?key=history_sentinel',upstream='https://example.test/base?token=history_sentinel',error_message='retry /v1?customer=history_sentinel' WHERE request_id='http'");
    const ids=db.query('SELECT id,request_id FROM access_logs ORDER BY id').all();migrateAccessDatabase(db);const query=new LogQueryService(db);
    expect(db.query('SELECT id,request_id FROM access_logs ORDER BY id').all()).toEqual(ids);
    for (const groupBy of [undefined, 'chain'] as const) {
      const csv = await query.exportLogs({groupBy},'csv');
      expect(csv).not.toContain('history_sentinel');
      expect(csv).toContain('https://example.test/base');
      expect(csv).toContain('retry /v1');
    }
    expect((await query.query()).data.map(row=>row.requestId).sort()).toEqual(['connection','http','ws']);
    expect(await query.getById('http')).toMatchObject({status:200,transport:{outcome:'completed'},result:{state:'unconfirmed'},input:{nativeRef:{ref:'client-body'},contentRef:{state:'unavailable'}}});
    expect(await query.getById('http-op')).toMatchObject({diagnostic:true,status:200,reqBodyId:'request-body',originalReqBodyId:'client-body'});
    expect(await query.getById('http')).not.toHaveProperty('ownerId');expect(await query.getById('ws')).not.toHaveProperty('ownerId');
    expect(await query.getById('ws')).toMatchObject({status:null,result:{state:'unconfirmed'}});
    expect(await query.getById('connection')).toMatchObject({scope:'connection',requestId:'connection',status:null,result:{state:'unconfirmed'},transport:{closeCode:1000}});
    expect(await query.getById('internal')).toMatchObject({diagnostic:true,operationId:'ws'});
    expect((await query.getChainDetail('connection'))?.attempts.map(row=>[row.requestId,row.status])).toEqual([['connection-attempt',101]]);
    expect((await query.getChainDetail('ws'))?.attempts.map(row=>[row.requestId,row.status])).toEqual([['internal',200],['operation-attempt',null]]);
    expect((await query.getStats()).totalRequests).toBe(2);migrateAccessDatabase(db);expect((await query.getStats()).totalRequests).toBe(2);
    const late=new AccessLogWriter(dbPath);writers.push(late);late.beginRequest(logInit('http'));
    late.patchContent({requestId:'http',direction:'input',content:{nativeRef:{state:'available',ref:'wrong'}}});
    late.patchMetadata({...logBinding('http'),metadata:{errorMessage:'wrong'}});await late.flush();
    expect(await query.getById('http')).toMatchObject({result:{state:'unconfirmed'},input:{nativeRef:{ref:'client-body'}}});expect(await query.getById('http')).not.toHaveProperty('ownerId');
  }finally{db.close();}
});
test('historical input never substitutes outbound HTTP bodies and WS input follows the recorded client-message column',async()=>{
  const db=new Database(':memory:');
  try{
    migrateAccessDatabase(db,migrations.filter(migration=>migration.version<'007'));
    const insert=db.query(`INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,transport_type,record_kind,original_req_body_id,req_body_id,resp_body_id)
      VALUES(?,60000,'POST','/test',200,10,60,?,?,?,?,?)`);
    db.transaction(()=>{
      insert.run('http-no-original','http','access',null,'outbound-http','response-http');
      insert.run('ws-client','websocket','operation','client-message-array','not-client-messages','server-message-array');
      db.run("UPDATE access_logs SET id=-1 WHERE request_id='http-no-original'");
      for(let index=0;index<260;index++)insert.run(`diagnostic-${index}`,'http','attempt',null,null,null);
      for(const [id,accessId,outcome,code,timestamp] of [
        ['first-tie','http-no-original','failed','first',60000],
        ['last-tie','http-no-original','cancelled','last',60000],
        ['older-time','http-no-original','failed','older',59999],
        ['early-operation','late-http','failed','early',60000],
      ] as const){
        insert.run(id,'http','operation',null,null,null);
        db.query('UPDATE access_logs SET access_id=?,protocol_outcome=?,protocol_code=?,timestamp=? WHERE request_id=?').run(accessId,outcome,code,timestamp,id);
      }
      insert.run('late-http','http','access',null,null,null);
      for(const [id,kind,status,outcome,code] of [
        ['public-http','access',503,'completed',null],
        ['public-transport','access',200,'failed','stream_reset'],
        ['unknown-source',null,502,'completed',null],
        ['known-attempt','attempt',504,'completed',null],
        ['unknown-attempt','attempt',500,'unknown',null],
      ] as const){
        insert.run(id,'http',kind,null,null,null);
        db.query('UPDATE access_logs SET status=?,transport_outcome=?,transport_code=? WHERE request_id=?').run(status,outcome,code,id);
      }
      db.run("UPDATE access_logs SET protocol_outcome='failed',protocol_code='gateway_generated' WHERE request_id='unknown-source'");
    })();
    migrateAccessDatabase(db,migrations.filter(migration=>migration.version<'008'));
    for(const [id,state,code] of [['http-no-original','cancelled','last'],['late-http','failed','early']] as const){
      const row=db.query<{record_json:string},[string]>('SELECT record_json FROM access_logs WHERE request_id=?').get(id)!;
      expect(JSON.parse(row.record_json)).toMatchObject({result:{state,basis:'protocol',code}});
    }
    migrateAccessDatabase(db);const query=new LogQueryService(db);
    expect(await query.getById('http-no-original')).toMatchObject({result:{state:'cancelled',basis:'protocol',code:'last'},input:{capture:{state:'unavailable',reason:'not_captured'},nativeRef:{state:'unavailable',reason:'not_captured'}},output:{nativeRef:{ref:'response-http'}}});
    expect(db.query('SELECT req_body_id FROM access_logs WHERE request_id=?').get('http-no-original')).toEqual({req_body_id:'outbound-http'});
    expect(await query.getById('ws-client')).toMatchObject({input:{nativeRef:{ref:'client-message-array'}},output:{nativeRef:{ref:'server-message-array'}}});
    expect(await query.getById('late-http')).toMatchObject({result:{state:'failed',basis:'protocol',code:'early'}});
    expect(await query.getById('public-http')).toMatchObject({status:503,result:{state:'failed',basis:'http',code:'503'}});
    expect(await query.getById('public-transport')).toMatchObject({status:200,result:{state:'failed',basis:'transport',code:'stream_reset'},transport:{outcome:'failed',code:'stream_reset'}});
    expect(await query.getById('unknown-source')).toMatchObject({status:null,result:{state:'unconfirmed'},transport:{outcome:'unknown'}});
    expect(await query.getById('known-attempt')).toMatchObject({diagnostic:true,status:504,transportOutcome:'completed'});
    expect(await query.getById('unknown-attempt')).toMatchObject({diagnostic:true,status:null,transportOutcome:'unknown'});
    expect((await query.query({status:[502,503],resultState:'failed'})).data.map(row=>row.requestId)).toEqual(['public-http']);
    expect(await query.getStats()).toMatchObject({failedRequests:3,httpStatusCounts:{status5xx:1}});
  }finally{db.close();}
});
test('008 preserves proven HTTP runtime facts, live admission and raw evidence without promoting accepted WS or unknown attempt statuses',async()=>{
  const root=makeCanonicalTempDir('bungee-fact-upgrade');roots.push(root);const db=new Database(join(root,'access.db'));
  try{
    migrateAccessDatabase(db,migrations.filter(migration=>migration.version<'008'));
    const paged=Array.from({length:260},(_,index)=>`proved-page-${index}`);
    const orphanFacts=JSON.stringify({semantic:{revision:7,candidate:{state:'succeeded',acceptClientDisconnect:true}},result:{state:'succeeded'}});
    db.transaction(()=>{
      for(const id of ['proved','live','live-protocol','operation',...paged]){
        const {scope,...init}=logInit(id,id==='operation'?{transportType:'websocket',accessId:'connection',connectionId:'connection'}:{});
        const pending=id.startsWith('live');
        const {revision:transportRevision,...transport}=httpTransport(id,pending?'pending':'completed',pending?null:200);
        const {revision:semanticRevision,...semantic}=closedObservation(id,id==='live-protocol'?{state:'failed',basis:'protocol',observedAt:60010}:id==='operation'?{state:'succeeded',basis:'protocol',observedAt:60010}:undefined);
        const result={state:pending?'running':'succeeded',...(pending?{}:{basis:'http',code:'200'})};
        const nativeTransport=id==='operation'?{...transport,transport:{transportType:'websocket',httpStatus:null,delivery:'accepted',observedAt:60020}}:transport;
        const facts={init,binding:logBinding(id),transport:nativeTransport,...(id==='live'?{}:{semantic}),result};
        const record={...init,observationOwnerId:logOwner(2),observation:id==='live'?'active':'complete',requireTerminal:id==='operation',result,transport:nativeTransport.transport};
        db.query(`INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,transport_type,record_kind,access_id,record_json,result_state,main_request)
          VALUES(?,60000,'POST','/test',200,20,60,?,?,?,?,?,1)`).run(id,init.transportType,id==='operation'?'operation':'access',init.accessId,JSON.stringify(record),result.state);
        db.query('INSERT INTO request_log_facts(request_id,facts,settled,received_at,jsonl_claimed) VALUES(?,?,?,60000,?)').run(id,JSON.stringify(facts),Number(!pending),Number(id==='operation'));
      }
      for(let index=0;index<258;index++)db.query('INSERT INTO request_log_facts(request_id,facts,settled,received_at) VALUES(?,?,1,60000)').run(`orphan-${index}`,orphanFacts);
      db.run("UPDATE request_log_facts SET rowid=-1 WHERE request_id='orphan-0'");
      db.run(`INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,transport_type,record_kind,access_id,parent_request_id)
        VALUES('connection',60000,'WS','/test',101,20,60,'websocket','access','connection',NULL),
        ('attempt',60000,'POST','/test',503,20,60,'http','attempt','connection','operation')`);
      db.run(`UPDATE access_logs SET record_json=json_set((SELECT record_json FROM access_logs WHERE request_id='operation'),
        '$.requestId','connection','$.accessId','connection') WHERE request_id='connection'`);
    })();
    const evidence=db.query('SELECT facts FROM request_log_facts WHERE request_id=?').get('proved');
    migrateAccessDatabase(db);const query=new LogQueryService(db);
    expect(await query.getById('proved')).toMatchObject({scope:'request',status:200,result:{state:'succeeded'}});
    for(const id of ['live','live-protocol'])expect(await query.getById(id)).toMatchObject({result:{state:'running'},transport:{outcome:'pending',httpStatus:null}});
    expect(await query.getById('operation')).toMatchObject({status:null,result:{state:'unconfirmed'}});
    expect(await query.getById('attempt')).toMatchObject({scope:'request',status:null});
    expect(db.query('SELECT evidence FROM request_log_facts WHERE request_id=?').get('proved')).toEqual({evidence:(evidence as any).facts});
    for(const id of [paged[0]!,paged.at(-1)!]){
      expect(await query.getById(id)).toMatchObject({status:200,result:{state:'succeeded'}});
      const source=db.query<{facts:string,evidence:string},[string]>('SELECT facts,evidence FROM request_log_facts WHERE request_id=?').get(id)!;
      expect(JSON.parse(source.evidence).transport).not.toHaveProperty('revision');
      expect(JSON.parse(source.facts).transport.revision).toBe(1);
    }
    for(const id of ['orphan-0','orphan-257']){
      const source=db.query<{facts:string,evidence:string,settled:number},[string]>('SELECT facts,evidence,settled FROM request_log_facts WHERE request_id=?').get(id)!;
      expect(source.evidence).toBe(orphanFacts);expect(source.settled).toBe(0);
      expect(JSON.parse(source.facts)).toEqual({semantic:{revision:1,candidate:{state:'succeeded'}}});
    }
    expect(JSON.parse((db.query('SELECT evidence_json FROM access_logs WHERE request_id=?').get('attempt') as any).evidence_json)).toMatchObject({httpStatus:503});
    migrateAccessDatabase(db);expect(await query.getById('proved')).toMatchObject({status:200,result:{state:'succeeded'}});
    const recovered:any[]=[];const recovery=new AccessLogWriter(join(root,'access.db'));writers.push(recovery);
    recovery.setProjectionSink(entry=>{recovered.push(entry);});await recovery.flush();await Promise.resolve();
    expect(recovered).toHaveLength(1);expect(recovered[0]).toMatchObject({requestId:'operation',result:{state:'unconfirmed'}});
    expect(recovered[0].changeId).toBeGreaterThan(0);
    await recovery.flush();await Promise.resolve();expect(recovered).toHaveLength(1);
  }finally{db.close();}
});
for(const version of ['007','008'])test(`${version} conversion failure on a later page rolls back data, schema and migration records and rejects current writers/queries`,async()=>{
  const root=makeCanonicalTempDir('bungee-history-rollback');roots.push(root);const dbPath=join(root,'access.db');const db=new Database(dbPath);
  try{
    const preceding=migrations.filter(migration=>migration.version<version);
    migrateAccessDatabase(db,preceding);
    db.transaction(()=>{
      for(let index=0;index<260;index++)db.query("INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at) VALUES(?,1,'GET','/',200,1,1)").run(index===259?'retained':`retained-${index}`);
    })();
    const schema=db.query("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();const records=db.query('SELECT * FROM schema_migrations ORDER BY version').all();const rows=db.prepare('SELECT * FROM access_logs').all();
    const sequence=db.query('SELECT * FROM sqlite_sequence ORDER BY name').all();
    const migration=migrations.find(migration=>migration.version===version)!;
    const fault={...migration,up:(connection:Database)=>{
      connection.run(`CREATE TRIGGER fail_conversion BEFORE UPDATE OF record_json,status ON access_logs
        WHEN NEW.request_id='retained' BEGIN SELECT RAISE(ABORT,'conversion fault'); END`);
      migration.up(connection);
    }};
    expect(()=>migrateAccessDatabase(db,[...preceding,fault])).toThrow('conversion fault');
    expect(db.query("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()).toEqual(schema);
    expect(db.query('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(records);expect(db.prepare('SELECT * FROM access_logs').all()).toEqual(rows);
    expect(db.query('SELECT * FROM sqlite_sequence ORDER BY name').all()).toEqual(sequence);
    expect(()=>new LogQueryService(db)).toThrow('access_schema_unavailable');expect(()=>new AccessLogWriter(dbPath)).toThrow();
    migrateAccessDatabase(db);expect(await new LogQueryService(db).getById('retained')).toMatchObject({diagnostic:true,requestId:'retained'});
    const reopened=new Database(dbPath);
    try{migrateAccessDatabase(reopened);expect(await new LogQueryService(reopened).getById('retained')).toMatchObject({diagnostic:true,requestId:'retained'});}
    finally{reopened.close();}
  }finally{db.close();}
});
test('SSE skips existing rows and emits late observations plus updates using the monotonic change cursor',async()=>{
  const {writer,query}=await fixture();writer.beginRequest(logInit('existing'));await writer.flush();
  const response=await handler(query).stream(new Request('http://localhost/api/logs/stream?interval=100',{signal:AbortSignal.timeout(3000)}));const reader=response.body!.getReader();
  try{writer.beginRequest(logInit('late',{startedAt:58000}));await writer.flush();let event=JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));expect(event.requestId).toBe('late');const cursor=event.changeId;
    writer.patchTransport(httpTransport('late'));writer.writeSemantic(closedObservation('late'));await writer.flush();event=JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    expect(event).toMatchObject({requestId:'late',result:{state:'succeeded'}});expect(event.changeId).toBeGreaterThan(cursor);
  }finally{await reader.cancel();}
});
test('transport facts before init, queued and persisted are immutable against later pending snapshots',async()=>{
  const {writer,query}=await fixture();for(const phase of ['before','queued','persisted']){
    if(phase==='before'){writer.patchTransport(httpTransport(phase,'failed'));await writer.flush();}
    writer.beginRequest(logInit(phase));if(phase==='persisted')await writer.flush();if(phase!=='before')writer.patchTransport(httpTransport(phase,'failed'));
    writer.patchTransport(httpTransport(phase,'pending'));writer.beginRequest(logInit(phase));await writer.flush();expect(await query.getById(phase)).toMatchObject({status:200,transport:{outcome:'failed'},result:{state:'failed',basis:'transport'}});
  }
});
test('chain detail, filtering, exports and stats share native HTTP facts and the reducer result',async()=>{
  const {writer,query}=await fixture();writer.beginRequest(logInit('chain',{path:'/test,"chain"',routePath:'=formula',query:'?key=write_sentinel'}));writer.writeAttempt({scope:'request',revision:1,requestId:'retry',timestamp:60000,method:'POST',path:'/test',status:503,duration:5,accessId:'chain',parentRequestId:'chain',attemptNumber:1,recordKind:'attempt'});
  writer.writeAttempt({scope:'request',revision:1,requestId:'final-attempt',timestamp:60001,method:'POST',path:'/test',status:200,duration:5,accessId:'chain',parentRequestId:'chain',attemptNumber:2,recordKind:'attempt'});
  writer.patchTransport(httpTransport('chain'));writer.writeSemantic(closedObservation('chain'));
  for(const [id,status,candidate] of [['http500',500,undefined],['business',200,{state:'failed',basis:'protocol',observedAt:60010}]] as const){writer.beginRequest(logInit(id));writer.patchTransport(httpTransport(id,'completed',status));writer.writeSemantic(closedObservation(id,candidate));}
  await writer.flush();const detail=await query.getChainDetail('chain');expect(detail?.chain).toMatchObject({chainAttempts:2,hasRetry:true,result:{state:'succeeded'},status:200});expect(detail?.attempts.map(row=>row.status)).toEqual([503,200]);
  expect((await query.queryChains()).total).toBe(3);expect((await query.queryChains({resultState:'failed'})).total).toBe(2);
  expect(JSON.parse(await query.exportLogs({resultState:'failed'}))).toHaveLength(2);expect((await query.exportLogs({resultState:'failed'},'csv')).split('\n')).toHaveLength(3);
  const [header,csvRow]=(await query.exportLogs({groupBy:'chain',hasRetry:true},'csv')).split('\n');
  expect(header).toContain('resultState,resultBasis,resultCode,resultReason,transportOutcome,transportCode');
  expect(header).toContain('chainId,chainAttempts,chainStatus,chainDurationMs,hasRetry');
  expect(JSON.stringify(detail)).not.toContain('write_sentinel');
  expect(csvRow).toContain(`"1970-01-01T00:01:00.000Z","http","POST","/test,""chain""","200","20","'=formula"`);
  expect(csvRow).toContain('"succeeded","http","200","","completed"');
  expect(csvRow).toMatch(/"chain","2","200","20","true"$/);
  expect(await query.getStats()).toMatchObject({totalRequests:3,successRequests:1,failedRequests:2,httpStatusCounts:{status2xx:2,status5xx:1}});
  expect(await query.getById('http500')).toMatchObject({transport:{outcome:'completed'},result:{state:'failed',basis:'http'}});
  expect(await query.getById('business')).toMatchObject({status:200,result:{state:'failed',basis:'protocol'}});
});
test('late control facts retry after a transient SQLite failure without a primary snapshot',async()=>{
  const {writer,db,query}=await fixture();writer.beginRequest(logInit('late'));await writer.flush();const run=db.run.bind(db);let fail=true;
  db.run=((sql:string,...args:any[])=>{if(sql==='BEGIN IMMEDIATE'&&fail){fail=false;throw new Error('database is locked');}return run(sql,...args);}) as typeof db.run;
  writer.patchTransport(httpTransport('late','failed'));await expect(writer.flush()).rejects.toThrow('database is locked');await writer.flush();expect(await query.getById('late')).toMatchObject({result:{state:'failed',basis:'transport'}});
});
test('HTTP multi-status, transport and six-state validation agree for query and export',async()=>{
  const {writer,query}=await fixture();finish(writer,'ok');finish(writer,'cancel','cancelled');await writer.flush();const logs=handler(query);
  expect(await query.getById('cancel')).toMatchObject({result:{state:'cancelled'}});
  for(const method of [logs.query.bind(logs),logs.export.bind(logs)]){
    for(const invalid of ['scope=','scope=attempt','scope=request&scope=connection'])expect((await method(new Request(`http://localhost/api/logs?${invalid}`))).status).toBe(400);
    for(const invalid of ['transportOutcome=','transportOutcome=failed&transportOutcome=completed','transportOutcome=business_error','status=200junk','status=999','transportType=','transportType=WS','transportType=unknown','transportType=http&transportType=websocket','transportType=http&transportType=http','resultState=','resultState=success','resultState=failed&resultState=running','success=true'])expect((await method(new Request(`http://localhost/api/logs?${invalid}`))).status).toBe(400);
    for(const invalid of ['startTime=60000junk','endTime=','startTime=1&startTime=2','startTime=2&endTime=1',
      'page=0','page=1&page=2','limit=1.5','page=9007199254740991&limit=2','chainStatusMin=99','chainStatusMin=400&chainStatusMax=200',
      'minChainDurationMs=-1','minChainDurationMs=2&maxChainDurationMs=1','hasRetry=1','hasRetry=true&hasRetry=false',
      'requestType=unknown','groupBy=request','sortBy=path','sortOrder=DESC','path=/test&path=/other']){
      expect((await method(new Request(`http://localhost/api/logs?${invalid}`))).status).toBe(400);
    }
    const data=await(await method(new Request('http://localhost/api/logs?status=200&status=500&resultState=cancelled&startTime=60000&endTime=60001&chainStatusMin=200&maxChainDurationMs=20&hasRetry=false'))).json();expect((Array.isArray(data)?data:data.data).map((row:any)=>row.requestId)).toEqual(['cancel']);
  }
  for(const invalid of ['format=','format=xml','format=json&format=csv']){
    expect((await logs.export(new Request(`http://localhost/api/logs/export?${invalid}`))).status).toBe(400);
  }
});
test('unknown transport and lost semantic observation do not become HTTP success or explicit incomplete',async()=>{
  const {writer,query}=await fixture();writer.beginRequest(logInit('unknown'));writer.patchTransport(httpTransport('unknown','unknown'));writer.writeSemantic(closedObservation('unknown',undefined,'lost'));
  writer.beginRequest(logInit('lost'));writer.patchTransport(httpTransport('lost'));writer.writeSemantic(closedObservation('lost',undefined,'lost'));await writer.flush();
  expect(await query.getById('unknown')).toMatchObject({transport:{outcome:'unknown'},result:{state:'unconfirmed',reason:'observation_lost'}});expect(await query.getById('lost')).toMatchObject({result:{state:'unconfirmed',reason:'observation_lost'}});
});
test('WS accepted send is not settlement or client read and a bounded delivery failure is not overwritten by pending',async()=>{
  const {writer,query}=await fixture();writer.beginRequest(logInit('ws-connection',{scope:'connection',transportType:'websocket',ownerId:logOwner(2)}));
  writer.beginRequest(logInit('ws-delivery',{transportType:'websocket',ownerId:logOwner(2),accessId:'ws-connection',connectionId:'ws-connection'}));
  writer.patchTransport({revision:2,requestId:'ws-connection',ownerId:logOwner(2),transport:{transportType:'websocket',httpStatus:null,delivery:'accepted',observedAt:60001}});await writer.flush();
  expect(await query.getById('ws-connection')).toMatchObject({transport:{delivery:'accepted'}});
  expect(await query.getById('ws-delivery')).toMatchObject({status:null,result:{state:'running'},transport:{delivery:'pending'}});
  writer.patchTransport({revision:3,requestId:'ws-connection',ownerId:logOwner(2),transport:{transportType:'websocket',httpStatus:null,delivery:'failed',observedAt:60002,code:'send_failed'}});
  writer.patchTransport({revision:1,requestId:'ws-connection',ownerId:logOwner(2),transport:{transportType:'websocket',httpStatus:null,delivery:'pending',observedAt:60000}});
  writer.writeSemantic({...closedObservation('ws-delivery',{state:'succeeded',basis:'protocol',observedAt:60001}),ownerId:logOwner(2)});await writer.flush();
  expect(await query.getById('ws-delivery')).toMatchObject({status:null,result:{state:'failed',basis:'transport',code:'send_failed'},transport:{delivery:'failed'}});
});
test('six-state counts never fold cancellation, partial, unconfirmed or running into failed and all stats DTOs agree',async()=>{
  const {writer,query}=await fixture();for(const state of ['succeeded','failed','cancelled','incomplete'] as const)finish(writer,state,state);
  writer.beginRequest(logInit('running'));writer.beginRequest(logInit('unconfirmed'));writer.patchTransport(httpTransport('unconfirmed'));writer.writeSemantic(closedObservation('unconfirmed',undefined,'lost'));await writer.flush();
  const expected=Object.fromEntries(RESULT_STATES.map(state=>[state,1]));const stats=await query.getStats();expect(stats).toMatchObject({totalRequests:6,successRequests:1,failedRequests:1,requestCounts:expected});
  expect((await query.getDashboardStats(60000,120000,'minute')).requestCounts).toEqual(expected);
  const clock=spyOn(Date,'now').mockReturnValue(120000);try{const statsHandler=new StatsHandler(query);
    const snapshot=await(await statsHandler.getSnapshot()).json();expect(snapshot.requestCounts).toEqual(expected);
    const history=await(await statsHandler.getHistoryV2(new Request('http://localhost/api/stats/history/v2?range=1h'))).json();for(const state of RESULT_STATES)expect(history.requestCounts[state].reduce((n:number,value:number)=>n+value,0)).toBe(1);
    const dashboard=await(await statsHandler.getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'))).json();expect(dashboard.requestCounts).toEqual(expected);
  }finally{clock.mockRestore();}
});
test('type filters keep one HTTP request despite retry diagnostics and do not filter WS through invented status/method',async()=>{
  const {writer,query}=await fixture();finish(writer,'http');finish(writer,'ws','succeeded','websocket');writer.writeAttempt({scope:'request',revision:1,requestId:'retry',timestamp:60000,method:'POST',path:'/test',status:503,duration:5,accessId:'http',attemptNumber:2,recordKind:'attempt'});await writer.flush();
  for(const groupBy of [undefined,'chain'] as const){const data=groupBy?await query.queryChains({transportType:'http'}):await query.query({transportType:'http'});expect(data.total).toBe(1);expect(JSON.parse(await query.exportLogs({groupBy,transportType:'http'}))).toHaveLength(1);}
  expect(await query.getById('ws')).toMatchObject({method:'POST',status:null,transport:{httpStatus:null}});expect((await query.query({status:101})).total).toBe(0);expect((await query.queryChains({hasRetry:true})).total).toBe(1);
});
test('request type filters select main records by same-scope attempts consistently for lists, chains and exports',async()=>{
  const {writer,query,db}=await fixture();
  const mainIds=['plain','access','operation','parent','cross-request','cross-connection'];
  for(const id of mainIds)writer.beginRequest(logInit(id,id==='cross-connection'?{scope:'connection',transportType:'websocket'}:{}));
  for(const requestType of ['retry','recovery'] as const){
    for(const [id,relation] of [['access',{accessId:'access'}],['operation',{operationId:'operation'}],['parent',{accessId:'unrelated',parentRequestId:'parent'}]] as const){
      for(let index=0;index<2;index++)writer.writeAttempt({scope:'request',revision:1,requestId:`${id}-${requestType}-${index}`,
        timestamp:60000,method:'POST',path:'/test',status:503,duration:5,recordKind:'attempt',requestType,attemptNumber:index+1,upstream:'target',...relation});
    }
    for(const [id,scope] of [['cross-request','connection'],['cross-connection','request']] as const)
      writer.writeAttempt({scope,revision:1,requestId:`${id}-${requestType}`,timestamp:60000,method:'POST',path:'/test',
        status:503,duration:5,recordKind:'attempt',requestType,attemptNumber:2,accessId:id,operationId:id,parentRequestId:id});
  }
  writer.writeAttempt({scope:'request',revision:1,requestId:'plain-final',timestamp:60000,method:'POST',path:'/test',
    status:200,duration:5,recordKind:'attempt',requestType:'final',accessId:'plain'});
  await writer.flush();
  db.run("UPDATE access_logs SET access_id='access',operation_id='access',parent_request_id='access' WHERE request_id='access-retry-0'");
  db.run("INSERT INTO access_logs(request_id,timestamp,method,path,duration,created_at,record_kind,access_id,attempt_number,request_type) VALUES('diagnostic',60000,'POST','/test',5,60,'operation','plain',2,'retry')");
  for(const id of ['access','operation','parent']){
    expect(await query.getChainDetail(id)).toMatchObject({chain:{chainAttempts:4,hasRetry:true},attempts:expect.arrayContaining([expect.objectContaining({recordKind:'attempt'})])});
    expect((await query.getChainDetail(id))?.attempts).toHaveLength(4);
    expect(await query.getChainUpstreams(id)).toEqual([{target:'target',firstAttempt:1,firstTs:60000,count:4}]);
  }
  expect((await query.getChainDetail('plain'))?.attempts.map(row=>row.requestId)).toEqual(['plain-final']);
  for(const hasRetry of [true,false]){
    const expected=hasRetry?['access','operation','parent']:['cross-connection','cross-request','plain'];
    const params={groupBy:'chain' as const,hasRetry};
    expect((await query.query(params)).data.map(row=>row.requestId).sort()).toEqual(expected);
    expect((await query.queryChains(params)).data.map(row=>row.requestId).sort()).toEqual(expected);
    expect(JSON.parse(await query.exportLogs(params)).map((row:any)=>row.requestId).sort()).toEqual(expected);
  }
  for(const requestType of [undefined,'final','retry','recovery'] as const){
    const expected=requestType===undefined||requestType==='final'?[...mainIds].sort():['access','operation','parent'];
    for(const groupBy of [undefined,'chain'] as const){
      const params={requestType,groupBy};
      const result=groupBy?await query.queryChains(params):await query.query(params);
      expect(result.total).toBe(expected.length);
      expect(result.data.map(row=>row.requestId).sort()).toEqual(expected);
      expect(JSON.parse(await query.exportLogs(params)).map((row:any)=>row.requestId).sort()).toEqual(expected);
      expect((await query.exportLogs(params,'csv')).split('\n')).toHaveLength(expected.length+1);
      for(const scope of ['request','connection'] as const){
        const scopedExpected=expected.filter(id=>(id==='cross-connection'?'connection':'request')===scope);
        const scoped=groupBy?await query.queryChains({...params,scope}):await query.query({...params,scope});
        expect(scoped.total).toBe(scopedExpected.length);
        expect(scoped.data.map(row=>row.requestId).sort()).toEqual(scopedExpected);
        expect(JSON.parse(await query.exportLogs({...params,scope})).map((row:any)=>row.requestId).sort()).toEqual(scopedExpected);
      }
    }
  }
});
test('retention physically removes facts behind a monotonic watermark, preserves old live requests and never rewinds the cursor',async()=>{
  const {writer,db,query,dbPath}=await fixture();const now=3*86400000,cutoff=now-86400000;const clock=spyOn(Date,'now').mockReturnValue(now);
  try{
    for(const [id,start] of [['expired',cutoff-1],['boundary',cutoff]] as const){writer.beginRequest(logInit(id,{startedAt:start}));writer.patchTransport(httpTransport(id,'completed',200,start+1));writer.writeSemantic(closedObservation(id));}
    writer.beginRequest(logInit('live'));writer.patchContent({requestId:'orphan',direction:'output',content:{nativeRef:{state:'available',ref:'secret'}}});
    writer.endOwner({ownerId:logOwner(4),endedAt:now,reason:'process_exit'});await writer.flush();const cursor=query.getLatestLogId();
    db.run("UPDATE request_log_facts SET received_at=? WHERE request_id='orphan'",[cutoff-1]);
    const cleanup=new LogCleanupService({database:db,bodyStorage:{cleanup:async()=>({deletedDirs:0,deletedFiles:0})},headerStorage:{cleanup:async()=>({deletedDirs:0,deletedFiles:0})},config:{retentionDays:1}});
    await cleanup.runCleanup();expect(await query.getById('expired')).toBeNull();expect(await query.getById('boundary')).not.toBeNull();expect(await query.getById('live')).toMatchObject({result:{state:'running'}});expect(query.getLatestLogId()).toBe(cursor);
    expect(db.query("SELECT request_id FROM request_log_facts WHERE request_id IN ('expired','orphan')").all()).toEqual([]);
    const second=new AccessLogWriter(dbPath);writers.push(second);second.beginRequest(logInit('expired',{startedAt:cutoff-1}));second.beginRequest(logInit('orphan'));second.patchContent({requestId:'live',direction:'output',content:{nativeRef:{state:'available',ref:'still-live'}}});
    second.writeAttempt({scope:'request',revision:1,requestId:'old-attempt',timestamp:cutoff-1,method:'GET',path:'/test',status:200,duration:1,recordKind:'attempt'});await second.flush();
    expect(await query.getById('expired')).toBeNull();expect(await query.getById('orphan')).toBeNull();expect(await query.getById('old-attempt')).toBeNull();expect(await query.getById('live')).toMatchObject({result:{state:'running'},output:{nativeRef:{ref:'still-live'}}});
    await second.close();writers.splice(writers.indexOf(second),1);const reopened=new AccessLogWriter(dbPath);writers.push(reopened);reopened.beginRequest(logInit('next',{startedAt:now}));await reopened.flush();expect(query.getLatestLogId()).toBeGreaterThan(cursor);
    cleanup.configure({retentionDays:10});await cleanup.runCleanup();expect(db.query('SELECT cutoff FROM request_log_retention').get()).toEqual({cutoff});expect(db.query('SELECT COUNT(*) AS count FROM request_log_owner_ends').get()).toEqual({count:1});
  }finally{clock.mockRestore();}
});
test('retention yields its write lock and resumes after a committed batch is interrupted', async () => {
  const { db, dbPath, writer } = await fixture();
  const now = 3 * 86400000 + 500;
  const cutoff = now - 86400000;
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  const cleanupDb = new Database(dbPath);
  const peer = new Database(dbPath);
  cleanupDb.run('PRAGMA busy_timeout=5000');
  const fileCutoffs: number[] = [];
  const cleanupFiles = async (cutoffTime: number) => {
    fileCutoffs.push(cutoffTime);
    return { deletedDirs: 0, deletedFiles: 0 };
  };
  const options = { database: cleanupDb, bodyStorage: { cleanup: cleanupFiles }, headerStorage: { cleanup: cleanupFiles } };
  const cleanup = new LogCleanupService(options);
  const logCount = () => db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM access_logs').get()!.count;
  const factCount = () => db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM request_log_facts WHERE request_id LIKE 'expired-%'").get()!.count;
  try {
    const edge = { fromId:'route:a', toId:'service:b', edgeKind:'route_service', outcome:'activity', durationMs:0 } as const;
    const expired = { ...edge, timestamp:cutoff-1, fromId:'route:expired' };
    writer.recordTopologyEdges([expired, { ...edge, timestamp:cutoff }]);
    await writer.flush();
    db.run(`WITH RECURSIVE requests(id) AS (VALUES (1) UNION ALL SELECT id+1 FROM requests WHERE id<300)
      INSERT INTO access_logs(request_id,timestamp,method,path,duration,created_at)
      SELECT 'expired-'||id,?,'GET','/test',1,0 FROM requests`, [cutoff - 1]);
    db.run(`INSERT INTO request_log_facts(request_id,facts,received_at)
      SELECT request_id,'{"init":{}}',? FROM access_logs`, [cutoff - 1]);
    db.run(`INSERT INTO request_log_facts(rowid,request_id,facts,received_at)
      VALUES (-9223372036854775808,'first-orphan','{}',?)`, [cutoff - 1]);
    db.run(`WITH RECURSIVE orphans(id) AS (VALUES (0) UNION ALL SELECT id+1 FROM orphans WHERE id<130)
      INSERT INTO request_log_facts(rowid,request_id,facts,received_at)
      SELECT 9007199254740993+id,'large-orphan-'||id,'{}',? FROM orphans`, [cutoff - 1]);

    peer.run('BEGIN IMMEDIATE');
    const interrupted = cleanup.runCleanup().catch(error => error);
    const joinedInterrupted = cleanup.runCleanup().catch(error => error);
    expect(db.query('SELECT cutoff FROM request_log_retention').get()).toEqual({ cutoff: 0 });
    expect(cleanupDb.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    peer.run('COMMIT');

    const deadline = performance.now() + 2000;
    while (logCount() === 300 && performance.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const remaining = logCount();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(300);
    expect(factCount()).toBe(remaining);
    expect(db.query('SELECT cutoff FROM request_log_retention').get()).toEqual({ cutoff });
    peer.run('BEGIN IMMEDIATE');
    peer.run('COMMIT');
    const stopping = cleanup.stop();
    await expect(cleanup.runCleanup()).rejects.toThrow('log_cleanup_stopped');
    await stopping;
    const interruption = await interrupted;
    expect(interruption).toMatchObject({ code: 'log_cleanup_stopped' });
    expect(await joinedInterrupted).toBe(interruption);
    expect(logCount()).toBe(remaining);
    expect(fileCutoffs).toEqual([]);

    const deleted = Array.from({ length: 300 }, (_, index) => `expired-${index + 1}`).find(id =>
      db.query('SELECT 1 FROM access_logs WHERE request_id=?').get(id) === null)!;
    writer.beginRequest(logInit(deleted, { startedAt: cutoff - 1 }));
    await writer.flush();
    expect(logCount()).toBe(remaining);
    expect(factCount()).toBe(remaining);

    let retentionDays = 1;
    const restarted = new LogCleanupService({ ...options, retentionDays: 10, readRetentionDays: () => retentionDays });
    expect(restarted.getConfig().retentionDays).toBe(1);
    const resumed = restarted.runCleanup();
    retentionDays = 10;
    expect(restarted.getConfig().retentionDays).toBe(10);
    const joinedResumed = restarted.runCleanup();
    const result = await resumed;
    expect(result.deletedSqliteRecords).toBe(remaining);
    expect(await joinedResumed).toBe(result);
    writer.recordTopologyEdges([expired]);
    await writer.flush();
    expect(db.query('SELECT from_id FROM topology_edge_stats').all()).toEqual([{from_id:'route:a'}]);
    expect(logCount()).toBe(0);
    expect(db.query('SELECT COUNT(*) AS count FROM request_log_facts').get()).toEqual({ count: 0 });
    expect(fileCutoffs).toEqual([cutoff, cutoff]);

    db.run(`WITH RECURSIVE requests(id) AS (VALUES (1) UNION ALL SELECT id+1 FROM requests WHERE id<130)
      INSERT INTO access_logs(request_id,timestamp,method,path,duration,created_at)
      SELECT 'retained-'||id,?,'GET','/test',1,0 FROM requests`, [now]);
    db.run(`INSERT INTO request_log_facts(request_id,facts,received_at)
      SELECT request_id,'{}',? FROM access_logs`, [now]);
    const statements = spyOn(cleanupDb, 'run');
    try {
      expect(await restarted.runCleanup()).toMatchObject({ deletedSqliteRecords: 0 });
      expect(statements.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE')).toHaveLength(1);
    } finally { statements.mockRestore(); }
    expect(logCount()).toBe(130);
    expect(db.query('SELECT COUNT(*) AS count FROM request_log_facts').get()).toEqual({ count: 130 });
  } finally {
    if (peer.inTransaction) peer.run('ROLLBACK');
    await cleanup.stop();
    cleanupDb.close(true);
    peer.close(true);
    clock.mockRestore();
  }
});

test('retention retries a reader-blocked DELETE-journal COMMIT up to the connection budget and stops during backoff', async () => {
  const { db, dbPath } = await fixture('delete');
  expect(db.query('PRAGMA journal_mode=DELETE').get()).toEqual({ journal_mode: 'delete' });
  const cleanupDb = new Database(dbPath);
  const peer = new Database(dbPath);
  cleanupDb.run('PRAGMA busy_timeout=305');
  let monotonic = 0;
  const wall = spyOn(Date, 'now').mockReturnValue(2 * 86400000);
  const clock = spyOn(performance, 'now').mockImplementation(() => monotonic);
  const retries: { delay: number; fire: () => void }[] = [];
  const setTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(setTimer, {
    apply(target, receiver, args) {
      const handle = Reflect.apply(target, receiver, args);
      const [callback, delay] = args;
      if (typeof delay === 'number' && delay > 0 && delay <= 20) {
        clearTimeout(handle);
        retries.push({ delay, fire: callback });
      }
      return handle;
    },
  }));
  async function fireRetry() {
    const next = retries.shift()!;
    expect(next).toBeDefined();
    monotonic += next.delay;
    next.fire();
    await Promise.resolve();
  }
  const cleanFiles = async () => ({ deletedDirs: 0, deletedFiles: 0 });
  const cleanup = new LogCleanupService({ database: cleanupDb, bodyStorage: { cleanup: cleanFiles }, headerStorage: { cleanup: cleanFiles } });
  const retention = () => db.query('SELECT cutoff FROM request_log_retention').get();
  const lockReader = () => {
    peer.run('BEGIN');
    peer.query('SELECT cutoff FROM request_log_retention').get();
  };
  try {
    lockReader();
    const run = cleanup.runCleanup().catch(error => error);
    expect(cleanupDb.inTransaction).toBe(false);
    expect(cleanupDb.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 305 });
    expect(retention()).toEqual({ cutoff: 0 });
    while (monotonic < 240) await fireRetry();
    peer.run('COMMIT');
    await fireRetry();
    expect(await run).toMatchObject({ deletedSqliteRecords: 0 });
    expect(retention()).toEqual({ cutoff: 86400000 });

    lockReader();
    const deadline = monotonic + 305;
    const expires = cleanup.runCleanup().catch(error => error);
    while (monotonic < deadline - 5) await fireRetry();
    await fireRetry();
    expect(await expires).toMatchObject({ code: 'SQLITE_BUSY' });
    expect(monotonic).toBe(deadline);
    expect(cleanupDb.inTransaction).toBe(false);
    expect(cleanupDb.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 305 });

    const stopped = cleanup.runCleanup().catch(error => error);
    expect(retries).toHaveLength(1);
    await cleanup.stop();
    expect(await stopped).toMatchObject({ code: 'log_cleanup_stopped' });
    expect(cleanupDb.inTransaction).toBe(false);
  } finally {
    if (peer.inTransaction) peer.run('ROLLBACK');
    await cleanup.stop();
    timer.mockRestore();
    clock.mockRestore();
    wall.mockRestore();
    cleanupDb.close(true);
    peer.close(true);
  }
});

test('fractional retention preserves body and header references at the cutoff across UTC midnight', async () => {
  const start = '2026-11-30T23:59:59Z';
  const later = '2026-12-01T00:00:01Z';
  const cutoffDate = '2026-11-29T11:59:59Z';
  const retentionDays = 1.5;
  const { root, db, writer, query } = await fixture();
  const bodyDir = join(root, 'bodies');
  const headerDir = join(root, 'headers');
  const bodyStorage = new BodyStorageManager({}, bodyDir);
  const headerStorage = new HeaderStorageManager({}, headerDir);
  const cutoff = Date.parse(cutoffDate);
  const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(start));
  const cleanup = new LogCleanupService({ database: db, bodyStorage, headerStorage, retentionDays });
  const body = { result: 'retained' };
  const headers = { 'x-test': 'retained' };
  try {
    const boundaryRef = `${cutoffDate.slice(0, 10)}/response-boundary`;
    const expiredRef = '2026-11-28/response-expired';
    for (const [id, timestamp, ref] of [['boundary', cutoff, boundaryRef], ['expired', Date.parse('2026-11-28'), expiredRef]] as const) {
      for (const [directory, value] of [[bodyDir, body], [headerDir, headers]] as const) {
        mkdirSync(join(directory, ref.slice(0, 10)), { recursive: true });
        writeFileSync(join(directory, `${ref}.json`), JSON.stringify(value));
      }
      writer.writeAttempt({ scope: 'request', revision: 1, requestId: id, timestamp, method: 'GET', path: '/test',
        status: 200, duration: 1, respBodyId: ref, respHeaderId: ref });
    }
    await writer.flush();
    const run = cleanup.runCleanup();
    clock.mockReturnValue(Date.parse(later));
    expect(await run).toMatchObject({ deletedSqliteRecords: 1, deletedBodyDirs: 1, deletedBodyFiles: 1 });
    expect(db.query('SELECT cutoff FROM request_log_retention').get()).toEqual({ cutoff });
    expect(await query.getById('expired')).toBeNull();
    const retained = await query.getById('boundary');
    expect(retained).toMatchObject({ respBodyId: boundaryRef, respHeaderId: boundaryRef });
    expect(await bodyStorage.load(retained!.respBodyId!)).toEqual({ found: true, value: body });
    expect(await headerStorage.load(retained!.respHeaderId!)).toEqual(headers);
    expect(await bodyStorage.load(expiredRef)).toEqual({ found: false });
    expect(await headerStorage.load(expiredRef)).toBeNull();
  } finally {
    await cleanup.stop();
    clock.mockRestore();
  }
});

test('stopping during body cleanup waits for the in-flight unlink and skips header cleanup', async () => {
  const { root, db } = await fixture();
  const bodyDir = join(root, 'bodies');
  const headerDir = join(root, 'headers');
  const date = '2000-01-01';
  const phaseDir = join(bodyDir, date);
  for (const directory of [bodyDir, headerDir]) {
    mkdirSync(join(directory, date), { recursive: true });
    for (const name of ['a', 'b']) writeFileSync(join(directory, date, name), name);
  }
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const deletions: string[] = [];
  const unlink = files.unlink;
  const rmdir = files.rmdir;
  const interception = spyOn(files, 'unlink').mockImplementation(async target => {
    deletions.push(String(target));
    if (String(target).startsWith(`${phaseDir}/`)) {
      entered.resolve(String(target));
      await release.promise;
    }
    await unlink(target);
  });
  const directories = spyOn(files, 'rmdir').mockImplementation((target, options) => {
    deletions.push(String(target));
    return rmdir(target, options);
  });
  const cleanup = new LogCleanupService({ database: db,
    bodyStorage: new BodyStorageManager({}, bodyDir), headerStorage: new HeaderStorageManager({}, headerDir) });
  let stopped = false;
  const run = cleanup.runCleanup().catch(error => error);
  try {
    const inFlight = await Promise.race([entered.promise, run.then(outcome => { throw outcome; })]);
    const performed = [...deletions];
    const stopping = cleanup.stop().then(() => { stopped = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stopped).toBe(false);
    expect(await Bun.file(inFlight).exists()).toBe(true);
    release.resolve();
    await stopping;
    expect(await run).toMatchObject({ code: 'log_cleanup_stopped' });
    expect(deletions).toEqual(performed);
    expect(await files.readdir(phaseDir)).toHaveLength(1);
    expect(await Bun.file(inFlight).exists()).toBe(false);
    expect(await files.readdir(join(headerDir, date))).toHaveLength(2);
  } finally {
    release.resolve();
    await cleanup.stop();
    directories.mockRestore();
    interception.mockRestore();
  }
});
test('content API preserves candidate/part identity, typed evidence, raw JSON arrays, independent expiry and opaque unavailability reasons',async()=>{
  const {writer,query}=await fixture();for(const id of ['canonical','raw','null','expired','unavailable'])writer.beginRequest(logInit(id));
  writer.patchContent({requestId:'canonical',direction:'output',content:{capture:{state:'available'},projection:'partial',contentRef:{state:'available',ref:'canonical-ref'},nativeRef:{state:'available',ref:'native-expired'}}});
  writer.patchContent({requestId:'raw',direction:'input',content:{capture:{state:'available'},contentRef:{state:'available',ref:'raw-ref'},nativeRef:{state:'available',ref:'raw-ref'}}});
  writer.patchContent({requestId:'null',direction:'input',content:{capture:{state:'available'},contentRef:{state:'available',ref:'null-ref'},nativeRef:{state:'available',ref:'null-ref'}}});
  writer.patchContent({requestId:'expired',direction:'input',content:{capture:{state:'available'},contentRef:{state:'available',ref:'expired-ref'},nativeRef:{state:'available',ref:'expired-ref'}}});
  writer.patchContent({requestId:'unavailable',direction:'input',content:{capture:{state:'unavailable',reason:'vendor_reason'},contentRef:{state:'unavailable',reason:'vendor_reason'},nativeRef:{state:'unavailable',reason:'vendor_reason'}}});await writer.flush();
  const canonical=[{mode:'append',part:{type:'text',group:'candidate-a/part-0',text:'delta'}},{mode:'append',part:{type:'text',group:'candidate-b/part-0',text:'other'}},
    {mode:'append',part:{type:'json',group:'candidate-a/part-0',value:{reasoning:true}}},{mode:'append',part:{type:'text',group:'candidate-a/part-0',text:' duplicate'}},
    {mode:'replace',part:{type:'text',group:'candidate-a/part-0',text:'final'}},{mode:'append',part:{type:'blob',group:'candidate-a/part-1',ref:'blob-ref',mediaType:'audio/pcm'}}];
  const raw=[{mode:'append',part:{type:'text',text:'this is native JSON, not a contribution'}}];
  const logs=new LogsHandler({logQueryService:query,bodyStorage:{load:async(ref:string)=>ref==='canonical-ref'?{found:true as const,value:canonical}:ref==='raw-ref'?{found:true as const,value:raw}:ref==='null-ref'?{found:true as const,value:null}:{found:false as const},cleanup:async()=>({deletedDirs:0,deletedFiles:0})},headerStorage:{} as any});
  const projected=await(await logs.getContent('canonical','output')).json();expect(projected.parts).toEqual([
    {type:'text',group:'candidate-a/part-0',text:'final'},{type:'text',group:'candidate-b/part-0',text:'other'},
    {type:'json',group:'candidate-a/part-0',value:{reasoning:true}},{type:'blob',group:'candidate-a/part-1',ref:'blob-ref',mediaType:'audio/pcm'}]);
  expect(projected.view).toMatchObject({projection:'partial',contentRef:{state:'available'},nativeRef:{state:'unavailable',reason:'expired'}});
  expect((await(await logs.getContent('raw','input')).json()).parts).toEqual([{type:'json',value:raw}]);
  expect(await(await logs.getContent('null','input')).json()).toMatchObject({parts:[{type:'json',value:null}],view:{capture:{state:'available'},contentRef:{state:'available'},nativeRef:{state:'available'}}});
  expect(await(await logs.getContent('expired','input')).json()).toMatchObject({parts:[],view:{capture:{state:'unavailable',reason:'expired'},contentRef:{state:'unavailable',reason:'expired'},nativeRef:{state:'unavailable',reason:'expired'}}});
  const unavailable=await logs.getContent('unavailable','input');expect(unavailable.status).toBe(200);
  expect(await unavailable.json()).toMatchObject({parts:[],view:{capture:{state:'unavailable',reason:'vendor_reason'},contentRef:{state:'unavailable',reason:'vendor_reason'},nativeRef:{state:'unavailable',reason:'vendor_reason'}}});
});
