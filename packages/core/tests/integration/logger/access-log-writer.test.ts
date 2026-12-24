import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copyFile, readdir, stat } from 'node:fs/promises';
import { MigrationManager } from '../../../src/migrations';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { initializeAccessDatabaseForMaster } from '../../../src/access-database';
import { RequestLogger } from '../../../src/logger/request-logger';
import { LogCleanupService } from '../../../src/logger/log-cleanup';
import { acquireInstanceLock } from '../../../src/instance-lock';
import { createAsyncAccessLog } from '../../../src/master-runtime/observability-client';
import { deriveWorkerRequestIdentity, generateWorkerTransportSecret, getTrustedDataIdentity, restoreWorkerTransportRequest } from '../../../src/config-worker/private-transport';
import { privateRequestHeaders } from '../../../src/public-listener/headers';
import { LogQueryService } from '../../../src/api/logs';
import { readSqliteVersion, selectAccessJournalMode } from '../../../src/config-storage/sqlite-version';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { logInit, logBinding, httpTransport, closedObservation,logOwner } from '../../helpers/request-log-facts';

const roots: string[] = [], writers: AccessLogWriter[] = [];
let templateRoot: string | undefined;
let templatePath: string;
beforeAll(async () => {
  templateRoot = makeCanonicalTempDir('bungee-access-writer-template');
  templatePath = join(templateRoot, 'access.db');
  expect((await new MigrationManager(templatePath).migrate()).success).toBeTrue();
  expect(await readdir(templateRoot)).toEqual(['access.db']);
});
afterAll(() => { if (templateRoot) rmSync(templateRoot, { recursive: true, force: true }); });
afterEach(async () => { for (const writer of writers.splice(0)) await writer.close(); for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });
async function fixture(kernelBootId?: string, journal: 'production' | 'delete' = 'production') {
  const root=makeCanonicalTempDir('bungee-access-writer'); roots.push(root); const dbPath=join(root,'access.db');
  await copyFile(templatePath, dbPath);
  if (journal === 'production') initializeAccessDatabaseForMaster(dbPath);
  const writer=new AccessLogWriter(dbPath,4096,kernelBootId); writers.push(writer);
  return {writer,dbPath,db:writer.getDatabase(),query:new LogQueryService(writer.getDatabase())};
}
describe('AccessLogWriter persistent fact reducer', () => {
  test('closing a writer that borrows a database leaves the connection open', async () => {
    const root = makeCanonicalTempDir('bungee-access-writer-borrowed'); roots.push(root);
    const dbPath = join(root, 'access.db');
    await copyFile(templatePath, dbPath);
    const database = new Database(dbPath);
    try {
      const writer = new AccessLogWriter(database, 4096, undefined, false);
      await writer.close();
      expect(database.query('SELECT COUNT(*) AS count FROM access_logs').get()).toEqual({ count: 0 });
    } finally { database.close(); }
  });
  test('failed writer initialization does not close a borrowed database', async () => {
    const root = makeCanonicalTempDir('bungee-access-writer-borrowed-invalid'); roots.push(root);
    const database = new Database(join(root, 'invalid.db'));
    try {
      expect(() => new AccessLogWriter(database, 4096, undefined, false)).toThrow();
      database.run('CREATE TABLE external_connection_survived (id INTEGER)');
      expect(database.query("SELECT name FROM sqlite_master WHERE name='external_connection_survived'").get()).toEqual({ name: 'external_connection_survived' });
    } finally { database.close(); }
  });
  test.each([true, false])('hosted operation metadata preserves ingress ownership across init order (metadata first=%s)', async metadataFirst => {
    const {writer,db,query}=await fixture();
    const connectionId=crypto.randomUUID(), operationId=crypto.randomUUID();
    const ownerId=logOwner(1), observationOwnerId=logOwner(2);
    const secret=generateWorkerTransportSecret();
    const source=new Request('http://localhost/responses');
    const restored=restoreWorkerTransportRequest(new Request('http://127.0.0.1/private',{
      headers:privateRequestHeaders(source,secret,undefined,{requestId:connectionId,
        principal:{domain:'anonymous',keyId:'',credentialVersion:0},requestLog:{ownerId,observationOwnerId}}),
    }),secret);
    if(!restored.ok)throw new Error('signed fixture rejected');
    const request=new Request(source.url,{method:'POST'});
    deriveWorkerRequestIdentity(restored.request,request,operationId);
    expect(getTrustedDataIdentity(request)).toMatchObject({requestId:operationId,requestLog:{ownerId,observationOwnerId}});
    const initialize=()=>{
      writer.beginRequest(logInit(operationId,{accessId:connectionId,connectionId,transportType:'websocket'}));
      writer.bindObservation(logBinding(operationId));
    };
    const errors=spyOn(console,'error').mockImplementation(()=>{});
    try {
      if(!metadataFirst)initialize();
      const dependencies={ownerId:observationOwnerId,captureBody:false as const,accessLogWriter:writer};
      const options={accessId:connectionId,operationId,transportType:'websocket' as const};
      const root=new RequestLogger(request,options,dependencies);
      root.startRequestPreparation();
      root.addStep('route');
      await writer.flush();
      if(metadataFirst)initialize();
      const attemptIds:string[]=[];
      for(const attemptNumber of [1,2]){
        const attempt=new RequestLogger(request,{...options,attemptNumber,isFailoverAttempt:attemptNumber===2},dependencies);
        attemptIds.push(attempt.getRequestId());
        await attempt.complete(200);
      }
      await writer.flush();
      expect(await query.getById(operationId)).toMatchObject({ownerId,observationOwnerId,accessId:connectionId,
        processingSteps:[{step:'route'}]});
      for(const id of attemptIds){
        expect(await query.getById(id)).toMatchObject({accessId:connectionId,operationId,recordKind:'attempt'});
      }
      expect(db.query('SELECT request_id FROM access_logs WHERE main_request=1').all()).toEqual([{request_id:operationId}]);
      expect(errors).not.toHaveBeenCalled();
    }finally{errors.mockRestore();}
  });
  test('HTTP uses the final public response and an unclosed cancelled or unknown 499 is not an HTTP failure',async()=>{
    const {writer,query}=await fixture();let now=100000;const clock=spyOn(Date,'now').mockImplementation(()=>now);
    try{
      writer.beginRequest(logInit('gateway-response'));writer.patchTransport(httpTransport('gateway-response'));
      writer.writeSemantic({...closedObservation('gateway-response'),finalUpstreamResponse:{attemptId:'discarded-attempt',httpStatus:503}});
      for(const outcome of ['cancelled','unknown'] as const){
        writer.beginRequest(logInit(outcome));writer.patchTransport(httpTransport(outcome,outcome,499));
      }
      await writer.flush();
      expect(await query.getById('gateway-response')).toMatchObject({status:200,result:{state:'succeeded'}});
      for(const id of ['cancelled','unknown'])expect(await query.getById(id)).toMatchObject({result:{state:'running'}});
      now+=1000;await writer.flush();
      for(const id of ['cancelled','unknown'])expect(await query.getById(id)).toMatchObject({result:{state:'unconfirmed',reason:'settlement_deadline'}});
    }finally{clock.mockRestore();}
  });
  test('newer owner revisions reproject closed facts and stale attempt snapshots cannot undo diagnostics',async()=>{
    const {writer,dbPath,query}=await fixture();
    writer.beginRequest(logInit('revised'));
    writer.patchTransport(httpTransport('revised','failed',503));
    writer.writeSemantic(closedObservation('revised',{state:'succeeded',basis:'protocol',observedAt:60010}));
    const attempt={scope:'request' as const,revision:2,requestId:'attempt',timestamp:60000,method:'POST',path:'/test',status:200,duration:20,transportType:'http' as const,transportOutcome:'completed' as const};
    writer.writeAttempt(attempt);await writer.flush();
    const second=new AccessLogWriter(dbPath);writers.push(second);
    second.writeSemantic({...closedObservation('revised'),revision:3,executionCause:{kind:'cancelled',source:'caller',code:'caller_cancelled'}});
    second.writeAttempt({...attempt,revision:1,status:503,duration:1,transportOutcome:'pending'});
    second.writeSemantic(closedObservation('revised',{state:'succeeded',basis:'protocol',observedAt:60010}));
    await second.flush();
    expect(await query.getById('revised')).toMatchObject({result:{state:'cancelled',code:'caller_cancelled'},transport:{outcome:'failed'}});
    expect(await query.getById('attempt')).toMatchObject({revision:2,status:200,duration:20,transportOutcome:'completed'});
  });
  test('WS success requires public output sequence proof and connection detail excludes operation attempts',async()=>{
    const {writer,query}=await fixture();
    writer.beginRequest(logInit('connection',{scope:'connection',transportType:'websocket',connectionId:'connection'}));
    writer.beginRequest(logInit('operation',{accessId:'connection',transportType:'websocket',connectionId:'connection'}));
    writer.writeSemantic({...closedObservation('operation',{state:'succeeded',basis:'protocol',observedAt:60010}),requiredOutputSequence:7});
    const patch={requestId:'connection',ownerId:logOwner(1),revision:1,transport:{transportType:'websocket' as const,httpStatus:null,delivery:'accepted' as const,observedAt:60020}};
    writer.patchTransport(patch);
    for(const [id,scope,operationId] of [['connection-attempt','connection',undefined],['operation-attempt','request','operation']] as const)
      writer.writeAttempt({scope,revision:1,requestId:id,accessId:'connection',operationId,timestamp:60000,method:'WS',path:'/test',status:null,duration:1,recordKind:'attempt'});
    await writer.flush();
    expect(await query.getById('operation')).toMatchObject({result:{state:'unconfirmed'},observationOwnerId:logOwner(2),ownerId:logOwner(1)});
    writer.patchTransport({...patch,revision:2,transport:{...patch.transport,deliveredThrough:6}});await writer.flush();
    expect(await query.getById('operation')).toMatchObject({result:{state:'unconfirmed'}});
    writer.patchTransport({...patch,revision:3,transport:{...patch.transport,deliveredThrough:7}});await writer.flush();
    expect(await query.getById('operation')).toMatchObject({result:{state:'succeeded'}});
    const delivered=await query.getById('operation');
    writer.patchTransport({...patch,revision:4,transport:{...patch.transport,deliveredThrough:8}});await writer.flush();
    expect(await query.getById('operation')).toEqual(delivered);
    expect((await query.getChainDetail('connection'))?.attempts.map(entry=>entry.requestId)).toEqual(['connection-attempt']);
    expect((await query.query({scope:'request'})).total).toBe(1);
    expect((await query.query({scope:'connection'})).total).toBe(1);
    expect((await query.getStats()).totalRequests).toBe(1);
    writer.patchTransport({...patch,revision:5,transport:{...patch.transport,deliveredThrough:8,closeCode:1000}});await writer.flush();
    expect(await query.getById('connection')).toMatchObject({result:{state:'succeeded'},observation:'complete'});
    expect(await query.getById('operation')).toEqual(delivered);
    writer.writeSemantic({...closedObservation('operation',{state:'succeeded',basis:'protocol',observedAt:60010}),revision:3,requiredOutputSequence:9});
    await writer.flush();expect(await query.getById('operation')).toMatchObject({result:{state:'unconfirmed'}});
  });
  test('a client-initiated WS close cancels only undelivered operations while server closes stay unconfirmed',async()=>{
    const {writer,query}=await fixture();
    const connection=(id:string,closedBy:'client'|undefined,deliveredThrough?:number)=>({requestId:id,ownerId:logOwner(1),revision:2,
      transport:{transportType:'websocket' as const,httpStatus:null,delivery:'accepted' as const,closeCode:1000,observedAt:60020,
        ...(deliveredThrough?{deliveredThrough}:{}),...(closedBy?{closedBy}:{})}});
    const operation=(id:string,accessId:string,candidate?:{state:'succeeded';basis:'protocol';observedAt:number})=>{
      writer.beginRequest(logInit(id,{accessId,transportType:'websocket',connectionId:accessId}));
      writer.writeSemantic({...closedObservation(id,candidate),revision:2,
        claim:{protocol:'responses',operation:'response.create',requireTerminal:true},requiredOutputSequence:5,
        ...(candidate?{}:{executionCause:{kind:'interrupted' as const,source:'gateway' as const,code:'websocket_peer_closed'}})});
    };
    for(const [connectionId,closedBy,deliveredThrough,operationId,candidate] of [
      ['client-gap','client',undefined,'undelivered',undefined],
      ['client-delivered','client',5,'delivered',{state:'succeeded' as const,basis:'protocol' as const,observedAt:60010}],
      ['server-close',undefined,5,'server-closed',undefined],
    ] as const){
      writer.beginRequest(logInit(connectionId,{scope:'connection',transportType:'websocket',connectionId}));
      writer.patchTransport(connection(connectionId,closedBy,deliveredThrough));
      operation(operationId,connectionId,candidate);
    }
    await writer.flush();
    for(const connectionId of ['client-gap','client-delivered','server-close'])
      expect(await query.getById(connectionId)).toMatchObject({result:{state:'succeeded',basis:'transport'}});
    expect(await query.getById('undelivered')).toMatchObject({result:{state:'cancelled',basis:'transport',code:'websocket_client_closed'}});
    expect(await query.getById('delivered')).toMatchObject({result:{state:'succeeded',basis:'protocol'}});
    expect(await query.getById('server-closed')).toMatchObject({result:{state:'unconfirmed',reason:'terminal_missing'}});

    const errors=spyOn(console,'error').mockImplementation(()=>{});
    try{
      writer.patchTransport({...connection('server-close',undefined,5),revision:3,transport:{...connection('server-close',undefined,5).transport,closedBy:'upstream' as any}});
      await writer.flush();
      expect(errors).toHaveBeenCalledWith('Rejected request log fact:','request_log_transport_invalid');
      expect(await query.getById('server-closed')).toMatchObject({result:{state:'unconfirmed',reason:'terminal_missing'}});
    }finally{errors.mockRestore();}
  });
  test('an interrupted WS operation is cancelled by the client close even after its last frame reached the wire',async()=>{
    const {writer,query}=await fixture();
    // Mirrors production: a streamed generation has no terminal candidate, yet every frame it produced was delivered.
    const interrupted=(id:string,requiredOutputSequence:number,connectionId='stream')=>{
      writer.beginRequest(logInit(id,{accessId:connectionId,transportType:'websocket',connectionId}));
      writer.writeSemantic({...closedObservation(id),revision:2,
        claim:{protocol:'responses',operation:'response.create',requireTerminal:true},requiredOutputSequence,
        executionCause:{kind:'interrupted' as const,source:'gateway' as const,code:'websocket_peer_closed'}});
    };
    writer.beginRequest(logInit('stream',{scope:'connection',transportType:'websocket',connectionId:'stream'}));
    writer.patchTransport({requestId:'stream',ownerId:logOwner(1),revision:2,transport:{transportType:'websocket',httpStatus:null,
      delivery:'cancelled',deliveredThrough:6,observedAt:60020,code:'websocket_client_disconnected',closeCode:1006,closedBy:'client'}});
    interrupted('mid-stream-1006',5);
    await writer.flush();
    expect(await query.getById('mid-stream-1006')).toMatchObject({result:{state:'cancelled',basis:'transport',code:'websocket_client_disconnected'}});

    writer.beginRequest(logInit('clean',{scope:'connection',transportType:'websocket',connectionId:'clean'}));
    writer.patchTransport({requestId:'clean',ownerId:logOwner(1),revision:2,transport:{transportType:'websocket',httpStatus:null,
      delivery:'accepted',deliveredThrough:17,observedAt:60020,closeCode:1000,closedBy:'client'}});
    interrupted('mid-stream-1000',3,'clean');
    await writer.flush();
    expect(await query.getById('mid-stream-1000')).toMatchObject({result:{state:'cancelled',basis:'transport',code:'websocket_client_closed'}});

    // The operation closes first and waits; the connection close must still reproject it in a later flush.
    writer.beginRequest(logInit('late',{scope:'connection',transportType:'websocket',connectionId:'late'}));
    writer.patchTransport({requestId:'late',ownerId:logOwner(1),revision:2,transport:{transportType:'websocket',httpStatus:null,
      delivery:'accepted',deliveredThrough:5,observedAt:60020}});
    interrupted('late-operation',5,'late');
    await writer.flush();
    expect(await query.getById('late-operation')).toMatchObject({result:{state:'unconfirmed'}});
    writer.patchTransport({requestId:'late',ownerId:logOwner(1),revision:3,transport:{transportType:'websocket',httpStatus:null,
      delivery:'cancelled',deliveredThrough:6,observedAt:60030,code:'websocket_client_disconnected',closeCode:1006,closedBy:'client'}});
    await writer.flush();
    expect(await query.getById('late-operation')).toMatchObject({result:{state:'cancelled',basis:'transport',code:'websocket_client_disconnected'}});
  });
  test('a delivered candidate survives lost observation while a missing candidate stays unconfirmed',async()=>{
    const {writer,query}=await fixture();
    for(const [id,candidate] of [['delivered-lost',{state:'succeeded' as const,basis:'protocol' as const,observedAt:60010}],
      ['missing-lost',undefined]] as const){
      writer.beginRequest(logInit(id));writer.patchTransport(httpTransport(id));
      writer.writeSemantic(closedObservation(id,candidate,'lost'));
    }
    await writer.flush();
    expect(await query.getById('delivered-lost')).toMatchObject({result:{state:'succeeded',basis:'protocol'}});
    expect(await query.getById('missing-lost')).toMatchObject({result:{state:'unconfirmed',reason:'observation_lost'}});
  });
  test('attempt diagnostics survive insertion and same-ID updates without defaulting failover or retaining the initial classification',async()=>{
    const {writer,db,query}=await fixture();
    const entry={scope:'request' as const,revision:1,requestId:'diagnostic',timestamp:Date.now(),method:'POST',path:'/entry',status:503,duration:10,
      query:'page=1',routePath:'/route',transformedPath:'/upstream',isFailoverAttempt:true,requestType:'final' as const};
    const stored=()=>db.query(`SELECT main_request,record_kind,query,route_path,transformed_path,is_failover_attempt,request_type
      FROM access_logs WHERE request_id='diagnostic'`).all();
    writer.writeAttempt(entry);await writer.flush();
    expect(stored()).toEqual([{main_request:0,record_kind:'attempt',query:null,route_path:'/route',
      transformed_path:'/upstream',is_failover_attempt:1,request_type:'final'}]);
    expect(await query.getById('diagnostic')).toMatchObject({diagnostic:true,query:undefined,routePath:'/route',transformedPath:'/upstream'});
    writer.writeAttempt({...entry,revision:2,query:'page=2',routePath:'/updated-route',transformedPath:'/updated-upstream',
      isFailoverAttempt:false,requestType:'retry'});await writer.flush();
    expect(stored()).toEqual([{main_request:0,record_kind:'attempt',query:null,route_path:'/updated-route',
      transformed_path:'/updated-upstream',is_failover_attempt:0,request_type:'retry'}]);
    expect(await query.getById('diagnostic')).toMatchObject({diagnostic:true,query:undefined,routePath:'/updated-route',transformedPath:'/updated-upstream'});
  });
  test('metadata and content before init survive another connection and merge fields without changing identity',async()=>{
    const {writer,dbPath,query}=await fixture();
    writer.patchMetadata({...logBinding('ordered'),metadata:{errorMessage:'Specific upstream error',reqHeaderId:'header'}});
    writer.patchContent({requestId:'ordered',direction:'output',content:{nativeRef:{state:'available',ref:'body'}}});
    writer.writeSemantic(closedObservation('ordered',{state:'failed',basis:'protocol',observedAt:60010,code:'upstream_error'}));
    await writer.flush(); expect((await query.query()).total).toBe(0);
    const second=new AccessLogWriter(dbPath); writers.push(second);
    second.beginRequest(logInit('ordered')); second.patchTransport(httpTransport('ordered')); await second.flush();
    expect(await query.getById('ordered')).toMatchObject({requestId:'ordered',errorMessage:'Specific upstream error',reqHeaderId:'header',
      result:{state:'failed',basis:'protocol',code:'upstream_error'},output:{nativeRef:{state:'available',ref:'body'}}});
    second.patchMetadata({...logBinding('ordered'),metadata:{upstream:'http://upstream'}}); await second.flush();
    expect(await query.getById('ordered')).toMatchObject({errorMessage:'Specific upstream error',upstream:'http://upstream'});
  });
  test('duplicate init validates identity and never overwrites terminal facts or later body fields',async()=>{
    const {writer,query}=await fixture(); writer.beginRequest(logInit('duplicate'));
    writer.patchTransport(httpTransport('duplicate')); writer.writeSemantic(closedObservation('duplicate')); await writer.flush();
    writer.patchContent({requestId:'duplicate',direction:'output',content:{nativeRef:{state:'available',ref:'body'},projection:'partial'}});
    writer.beginRequest(logInit('duplicate')); writer.patchTransport(httpTransport('duplicate','pending'));
    writer.patchContent({requestId:'duplicate',direction:'output',content:{nativeRef:{state:'pending'},projection:'complete'}});
    writer.beginRequest(logInit('innocent')); await writer.flush();
    expect((await query.query()).total).toBe(2);
    expect(await query.getById('duplicate')).toMatchObject({result:{state:'succeeded'},transport:{outcome:'completed'},output:{projection:'partial',nativeRef:{ref:'body'}}});
    const errors=spyOn(console,'error').mockImplementation(()=>{});
    try { writer.beginRequest(logInit('duplicate',{path:'/conflict'})); await writer.flush(); }
    finally { errors.mockRestore(); }
    expect(await query.getById('duplicate')).toMatchObject({path:'/test',result:{state:'succeeded'}});
  });
  test('an active flush drains concurrently queued facts and close waits for it',async()=>{
    const {writer,dbPath,db}=await fixture(); const run=db.run.bind(db); let inserted=false; let closing: Promise<void> | undefined;
    db.run=((sql:string,...args:any[])=>{const value=run(sql,...args); if(sql==='COMMIT'&&!inserted){inserted=true;writer.beginRequest(logInit('second'));closing=writer.close();} return value;}) as typeof db.run;
    writer.beginRequest(logInit('first')); await writer.flush(); await closing; writers.splice(writers.indexOf(writer),1);
    const reader=new Database(dbPath,{readonly:true});
    try { expect(reader.query('SELECT request_id FROM access_logs ORDER BY request_id').all()).toEqual([{request_id:'first'},{request_id:'second'}]); }
    finally {reader.close();}
  });
  test('a transient BEGIN failure retains its bounded batch for explicit retry',async()=>{
    const {writer,db,query}=await fixture(); const run=db.run.bind(db); let failed=false;
    db.run=((sql:string,...args:any[])=>{if(sql==='BEGIN IMMEDIATE'&&!failed){failed=true;throw new Error('database is locked');} return run(sql,...args);}) as typeof db.run;
    writer.beginRequest(logInit('retry')); await expect(writer.flush()).rejects.toThrow('database is locked');
    expect(await query.getById('retry')).toBeNull(); await writer.flush(); expect(await query.getById('retry')).toMatchObject({requestId:'retry'});
  });
  test('failed final flush is reported and always releases the connection',async()=>{
    const {writer,db}=await fixture(); const run=db.run.bind(db);
    db.run=((sql:string,...args:any[])=>{if(sql==='BEGIN IMMEDIATE')throw new Error('database is locked');return run(sql,...args);}) as typeof db.run;
    writer.beginRequest(logInit('close'));await expect(writer.close()).rejects.toThrow('database is locked');writers.splice(writers.indexOf(writer),1);
    expect(()=>db.query('SELECT 1').get()).toThrow();
  });
  test('reopening restores pending deadlines and late semantic evidence reprojects an unconfirmed result',async()=>{
    const {writer,dbPath,db}=await fixture(); let now=100000; const clock=spyOn(Date,'now').mockImplementation(()=>now);
    try {
      writer.beginRequest(logInit('deadline'));writer.patchTransport(httpTransport('deadline')); await writer.flush();
      const pending=db.query<any,[]>('SELECT deadline FROM request_log_facts').get();expect(pending.deadline).toBe(101000);
      await writer.close();writers.splice(writers.indexOf(writer),1);
      const reopened=new AccessLogWriter(dbPath);writers.push(reopened);const query=new LogQueryService(reopened.getDatabase());
      now=100999;await reopened.flush();expect(await query.getById('deadline')).toMatchObject({result:{state:'running'}});
      now=101000;await reopened.flush();expect(await query.getById('deadline')).toMatchObject({result:{state:'unconfirmed',reason:'settlement_deadline'}});
      reopened.writeSemantic(closedObservation('deadline'));await reopened.flush();expect(await query.getById('deadline')).toMatchObject({result:{state:'succeeded'}});
    } finally {clock.mockRestore();}
  });
  test('owner end fences late init/binding and does not degrade already confirmed or unrelated requests',async()=>{
    const {writer,dbPath,query}=await fixture();writer.beginRequest(logInit('done'));writer.patchTransport(httpTransport('done'));writer.writeSemantic(closedObservation('done'));
    const empty={capture:{state:'empty'},projection:'complete',nativeRef:{state:'empty'},contentRef:{state:'empty'}} as const;
    for(const direction of ['input','output'] as const)writer.patchContent({requestId:'done',direction,content:empty});
    writer.beginRequest(logInit('unrelated',{ownerId:logOwner(3)}));writer.bindObservation(logBinding('late'));await writer.flush();
    const done=await query.getById('done'),unrelated=await query.getById('unrelated');
    writer.endOwner({ownerId:logOwner(2),endedAt:60030,reason:'process_exit'});await writer.flush();
    const second=new AccessLogWriter(dbPath);writers.push(second);second.beginRequest(logInit('late'));await second.flush();
    expect(await query.getById('late')).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'}});
    expect(await query.getById('done')).toMatchObject({result:{state:'succeeded'}});expect(await query.getById('unrelated')).toMatchObject({result:{state:'running'}});
    second.beginRequest(logInit('after'));second.bindObservation(logBinding('after'));await second.flush();expect(await query.getById('after')).toMatchObject({result:{state:'unconfirmed'}});
    expect(await query.getById('done')).toEqual(done);expect(await query.getById('unrelated')).toEqual(unrelated);
    for(const id of ['late','after'])expect(await query.getById(id)).toMatchObject({observation:'lost',observationEndedAt:60030,input:{capture:{state:'unavailable'},nativeRef:{state:'unavailable'},contentRef:{state:'unavailable'}},output:{capture:{state:'unavailable'},nativeRef:{state:'unavailable'},contentRef:{state:'unavailable'}}});
  });
  test('boot recovery preserves an old live request through a same-boot reopen and releases it for retention after a reboot', async () => {
    const bootId = 'linux:11111111-1111-4111-8111-111111111111';
    const nextBootId = 'linux:22222222-2222-4222-8222-222222222222';
    const {writer,dbPath,query} = await fixture(bootId);
    const unknownBoot = new AccessLogWriter(dbPath); writers.push(unknownBoot);
    unknownBoot.beginRequest(logInit('unknown-boot',{ownerId:logOwner(3)}));
    await unknownBoot.flush();
    const now = Date.now();
    writer.beginRequest(logInit('live'));
    writer.bindObservation(logBinding('live'));
    writer.beginRequest(logInit('complete',{startedAt:now-86400000+60000}));
    writer.writeSemantic(closedObservation('complete'));
    writer.patchTransport(httpTransport('complete'));
    writer.patchContent({requestId:'complete',direction:'output',content:{nativeRef:{state:'available',ref:'known'}}});
    await writer.flush();
    writer.recoverKernelBoot(bootId);
    expect(await query.getById('live')).toMatchObject({result:{state:'running'}, observation:'active'});

    const sameBoot = new AccessLogWriter(dbPath); writers.push(sameBoot);
    sameBoot.recoverKernelBoot(bootId);
    const createCleanup = (database: Database) => {
      const cleanup = async () => ({deletedDirs:0,deletedFiles:0});
      return new LogCleanupService({database,bodyStorage:{cleanup},headerStorage:{cleanup},retentionDays:1});
    };
    expect((await createCleanup(sameBoot.getDatabase()).runCleanup()).deletedSqliteRecords).toBe(0);
    expect(await query.getById('live')).toMatchObject({result:{state:'running'},output:{capture:{state:'pending'}}});
    expect(await query.getById('complete')).toMatchObject({result:{state:'succeeded'},output:{contentRef:{state:'pending'}}});

    await sameBoot.close(); writers.splice(writers.indexOf(sameBoot),1);
    await writer.close(); writers.splice(writers.indexOf(writer),1);
    const current = new AccessLogWriter(dbPath,4096,nextBootId); writers.push(current);
    current.beginRequest(logInit('current-boot',{startedAt:now,ownerId:logOwner(4)}));
    await current.flush();
    const reboot = new AccessLogWriter(dbPath); writers.push(reboot);
    const reopened = new LogQueryService(reboot.getDatabase());
    reboot.recoverKernelBoot(nextBootId);
    expect(await reopened.getById('live')).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'},observation:'lost',
      input:{capture:{state:'unavailable',reason:'owner_ended'}},output:{nativeRef:{state:'unavailable',reason:'owner_ended'}}});
    expect(await reopened.getById('complete')).toMatchObject({result:{state:'succeeded'},observation:'complete',
      output:{nativeRef:{state:'available',ref:'known'},contentRef:{state:'unavailable',reason:'owner_ended'}}});
    for (const id of ['unknown-boot','current-boot']) {
      expect(await reopened.getById(id)).toMatchObject({result:{state:'running'},observation:'active'});
    }
    const cursor = reopened.getLatestLogId();
    reboot.recoverKernelBoot(nextBootId);
    expect(reopened.getLatestLogId()).toBe(cursor);
    const clock = spyOn(Date,'now').mockReturnValue(now+120000);
    try { expect((await createCleanup(reboot.getDatabase()).runCleanup()).deletedSqliteRecords).toBe(2); }
    finally { clock.mockRestore(); }
    expect(await reopened.getById('live')).toBeNull();
    expect(reboot.getDatabase().query('SELECT request_id FROM request_log_facts ORDER BY request_id').all())
      .toEqual([{request_id:'current-boot'},{request_id:'unknown-boot'}]);
  });
  test('same-boot ingress replacement ends only the owner recorded for the recovered exclusive lock', async () => {
    const {writer,query,dbPath} = await fixture();
    const root = dirname(dbPath);
    const lockPath = join(root,'ingress.lock');
    const openIngress = async (ownerId: string) => {
      const lock = await acquireInstanceLock(lockPath);
      try {
        const statResult = await stat(lock.path, {bigint:true});
        const accessLog = await createAsyncAccessLog(dbPath,root,{ingressOwner:{lockId:`${statResult.dev}:${statResult.ino}`,ownerId}});
        return {accessLog, close: async () => { try { await accessLog.close(); } finally { await lock.release(); } }};
      } catch (error) { await lock.release(); throw error; }
    };
    const original = await openIngress(logOwner(1));
    try {
      original.accessLog.beginRequest(logInit('old-ingress'));
      original.accessLog.bindObservation(logBinding('old-ingress'));
      original.accessLog.beginRequest(logInit('old-ws',{scope:'connection',transportType:'websocket'}));
      original.accessLog.beginRequest(logInit('old-ws-operation',{transportType:'websocket',accessId:'old-ws',connectionId:'old-ws'}));
      original.accessLog.bindObservation(logBinding('old-ws-operation'));
      await original.accessLog.flush();
      writer.beginRequest(logInit('live-ingress',{ownerId:logOwner(3)}));
      await writer.flush();
      await expect(acquireInstanceLock(lockPath)).rejects.toMatchObject({code:'held'});
      expect(await query.getById('old-ingress')).toMatchObject({result:{state:'running'}});
    } finally { await original.close(); }

    const replacement = await openIngress(logOwner(4));
    try {
      for (const id of ['old-ingress','old-ws-operation']) {
        expect(await query.getById(id)).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'},observation:'active',
          output:{nativeRef:{state:'pending'}}});
      }
      expect(await query.getById('old-ws')).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'},observation:'lost'});
      expect(await query.getById('live-ingress')).toMatchObject({result:{state:'running'},observation:'active'});
    } finally { await replacement.close(); }
  });
  test('WS owner death derives ended observation and content without poisoning late complete content or reopening result',async()=>{
    const {writer,db,query}=await fixture();writer.beginRequest(logInit('ws-death',{ownerId:logOwner(2),transportType:'websocket'}));await writer.flush();
    const emptyCases=[['canonical-empty','empty','pending','unavailable'],['native-empty','pending','empty','unavailable'],['both-empty','empty','empty','empty']] as const;
    for(const [id,contentState,nativeState] of emptyCases){
      writer.beginRequest(logInit(id,{ownerId:logOwner(2),transportType:'websocket'}));
      writer.patchContent({requestId:id,direction:'input',content:{contentRef:{state:contentState},nativeRef:{state:nativeState}}});
    }
    writer.endOwner({ownerId:logOwner(2),endedAt:60030,reason:'process_exit'});await writer.flush();
    const ended=await query.getById('ws-death');expect(ended).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'},observation:'lost',observationEndedAt:60030,duration:30});
    if(!ended||'diagnostic' in ended)throw new Error('main WS record missing');
    for(const direction of ['input','output'] as const)expect(ended![direction]).toEqual({capture:{state:'unavailable',reason:'owner_ended'},projection:'complete',nativeRef:{state:'unavailable',reason:'owner_ended'},contentRef:{state:'unavailable',reason:'owner_ended'}});
    const stored=db.query<any,[string]>('SELECT facts,settled,owner_pending FROM request_log_facts WHERE request_id=?').get('ws-death');const facts=JSON.parse(stored.facts);
    expect(stored).toMatchObject({settled:1,owner_pending:0});expect(facts.semantic).toBeUndefined();expect(facts.input).toBeUndefined();expect(facts.output).toBeUndefined();expect(facts.init.input.capture.state).toBe('pending');expect(facts.init.output.contentRef.state).toBe('pending');
    for(const [id,,,capture] of emptyCases){
      const before=await query.getById(id);expect(before).toMatchObject({result:{state:'unconfirmed',reason:'owner_ended'},input:{capture:{state:capture},projection:'complete'}});
      if(!before||'diagnostic' in before)throw new Error('main empty-reference record missing');
      if(id==='both-empty')continue;
      writer.patchContent({requestId:id,direction:'input',content:id==='canonical-empty'
        ?{nativeRef:{state:'available',ref:'late-native'}}:{contentRef:{state:'available',ref:'late-canonical'}}});
      await writer.flush();expect(await query.getById(id)).toMatchObject({result:before.result,settledAt:before.settledAt,input:{capture:{state:'available'},projection:'complete'}});
    }
    for(const direction of ['input','output'] as const)writer.patchContent({requestId:'ws-death',direction,content:{capture:{state:'available'},projection:'complete',contentRef:{state:'available',ref:`${direction}-canonical`},nativeRef:{state:'available',ref:`${direction}-native`}}});
    await writer.flush();const restored=await query.getById('ws-death');expect(restored).toMatchObject({result:ended.result,settledAt:ended.settledAt,observation:'lost',observationEndedAt:60030,duration:30});
    if(!restored||'diagnostic' in restored)throw new Error('main WS record missing after content');
    for(const direction of ['input','output'] as const)expect(restored![direction]).toMatchObject({capture:{state:'available'},projection:'complete',contentRef:{state:'available'},nativeRef:{state:'available'}});
    writer.endOwner({ownerId:logOwner(2),endedAt:60040,reason:'process_exit'});await writer.flush();expect(await query.getById('ws-death')).toEqual(restored);
  });
  test('worker death closes pending storage after HTTP failure or normal semantic close but preserves known evidence and terminal times',async()=>{
    const {writer,db,query}=await fixture();
    for(const id of ['http-failure','closed-storage']){
      writer.beginRequest(logInit(id));writer.bindObservation(logBinding(id));writer.patchTransport(httpTransport(id,'completed',id==='http-failure'?500:200));
      writer.patchContent({requestId:id,direction:'input',content:{nativeRef:{state:'available',ref:'input-native'}}});
      writer.patchContent({requestId:id,direction:'output',content:{capture:{state:'available'},projection:'partial',contentRef:{state:'available',ref:'output-canonical'}}});
      if(id==='closed-storage')writer.writeSemantic(closedObservation(id));
    }await writer.flush();const failure=await query.getById('http-failure'),closed=await query.getById('closed-storage');
    writer.endOwner({ownerId:logOwner(2),endedAt:60030,reason:'process_exit'});await writer.flush();
    for(const [id,before] of [['http-failure',failure],['closed-storage',closed]] as const){
      if(!before||'diagnostic' in before)throw new Error('main HTTP record missing');
      expect(await query.getById(id)).toMatchObject({result:before!.result,settledAt:before!.settledAt,duration:20,
        observation:id==='http-failure'?'lost':'complete',observationEndedAt:id==='http-failure'?60030:60015,
        input:{capture:{state:'available'},nativeRef:{state:'available',ref:'input-native'},contentRef:{state:'unavailable',reason:'owner_ended'},projection:'complete'},
        output:{capture:{state:'available'},contentRef:{state:'available',ref:'output-canonical'},nativeRef:{state:'unavailable',reason:'owner_ended'},projection:'partial'}});
      const raw=JSON.parse(db.query<any,[string]>('SELECT facts FROM request_log_facts WHERE request_id=?').get(id).facts);expect(raw.output.projection).toBe('partial');expect(raw.init.output.nativeRef.state).toBe('pending');
    }
  });
  test('ingress death does not end a live bound observer or its storage and late binding rederives from untouched facts',async()=>{
    const {writer,query}=await fixture();writer.beginRequest(logInit('bound-worker'));writer.bindObservation(logBinding('bound-worker'));writer.patchTransport(httpTransport('bound-worker','completed',500));await writer.flush();
    const bound=await query.getById('bound-worker');writer.endOwner({ownerId:logOwner(1),endedAt:60030,reason:'process_exit'});await writer.flush();expect(await query.getById('bound-worker')).toEqual(bound);
    writer.beginRequest(logInit('late-bound'));await writer.flush();writer.bindObservation(logBinding('late-bound'));await writer.flush();
    expect(await query.getById('late-bound')).toMatchObject({result:{state:'unconfirmed'},observation:'active',input:{capture:{state:'pending'},nativeRef:{state:'pending'},contentRef:{state:'pending'}},output:{capture:{state:'pending'},nativeRef:{state:'pending'},contentRef:{state:'pending'}}});
  });
  test('JSONL result revisions are claimed once across writers while late content does not append a duplicate',async()=>{
    const {writer,dbPath}=await fixture();const second=new AccessLogWriter(dbPath);writers.push(second);const output:any[]=[];
    writer.setProjectionSink(entry=>{output.push(entry);});second.setProjectionSink(entry=>{output.push(entry);});
    const empty={capture:{state:'empty' as const},projection:'complete' as const,contentRef:{state:'empty' as const},nativeRef:{state:'empty' as const}};
    writer.beginRequest(logInit('once',{input:empty,output:empty}));await writer.flush();expect(output).toHaveLength(0);
    second.writeSemantic(closedObservation('once'));second.patchTransport(httpTransport('once'));await second.flush();await Promise.resolve();
    writer.patchContent({requestId:'once',direction:'output',content:{nativeRef:{state:'available',ref:'late'}}});await writer.flush();await Promise.resolve();
    expect(output).toHaveLength(1);expect(output[0].result.state).toBe('succeeded');
    const correction={...closedObservation('once',{state:'failed',basis:'protocol' as const,observedAt:60010}),revision:3} as const;
    writer.writeSemantic(correction);await writer.flush();await Promise.resolve();
    expect(output).toHaveLength(2);expect(output[1]).toMatchObject({requestId:'once',result:{state:'failed'}});
    expect(output[1].changeId).toBeGreaterThan(output[0].changeId);
    const reopened=new AccessLogWriter(dbPath);writers.push(reopened);reopened.setProjectionSink(entry=>{output.push(entry);});
    reopened.writeSemantic(correction);reopened.patchMetadata({...logBinding('once'),metadata:{errorMessage:'late metadata'}});
    await reopened.flush();await Promise.resolve();expect(output).toHaveLength(2);
  });
  test('ready HTTP failure publishes once while its bound observation remains active',async()=>{
    const {writer,db,query}=await fixture();const output:any[]=[];
    const empty={capture:{state:'empty' as const},projection:'complete' as const,contentRef:{state:'empty' as const},nativeRef:{state:'empty' as const}};
    writer.setProjectionSink(entry=>{output.push(entry);});
    writer.beginRequest(logInit('active-failure',{input:empty,output:empty}));
    writer.bindObservation(logBinding('active-failure'));
    writer.patchTransport(httpTransport('active-failure','failed',503));
    await writer.flush();await Promise.resolve();
    expect(db.query("SELECT owner_pending,deadline,json_extract(facts,'$.semantic.kind') AS semantic_kind FROM request_log_facts WHERE request_id=?").get('active-failure'))
      .toEqual({owner_pending:1,deadline:null,semantic_kind:null});
    expect(await query.getById('active-failure')).toMatchObject({observation:'active',result:{state:'failed',basis:'transport'}});
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({requestId:'active-failure',observation:'active',result:{state:'failed',basis:'transport'},
      input:empty,output:empty});
    await writer.flush();await Promise.resolve();expect(output).toHaveLength(1);
  });
  test('normal owner drain does not close the other live side of either HTTP settlement barrier',async()=>{
    const {writer,dbPath,query}=await fixture();const second=new AccessLogWriter(dbPath);writers.push(second);
    let now=100000;const clock=spyOn(Date,'now').mockImplementation(()=>now);
    try{
    writer.beginRequest(logInit('observer-drain'));writer.writeSemantic(closedObservation('observer-drain'));await writer.flush();
    expect(writer.getDatabase().query('SELECT deadline FROM request_log_facts WHERE request_id=?').get('observer-drain')).toEqual({deadline:null});
    now=110000;await writer.flush();expect(await query.getById('observer-drain')).toMatchObject({result:{state:'running'}});
    writer.endOwner({ownerId:logOwner(2),endedAt:60030,reason:'observation_ended'});await writer.flush();
    expect(await query.getById('observer-drain')).toMatchObject({result:{state:'running'}});
    second.patchTransport(httpTransport('observer-drain'));await second.flush();expect(await query.getById('observer-drain')).toMatchObject({result:{state:'succeeded'}});
    writer.beginRequest(logInit('ingress-drain'));writer.bindObservation(logBinding('ingress-drain',logOwner(1),logOwner(3)));
    writer.patchTransport(httpTransport('ingress-drain'));await writer.flush();
    writer.endOwner({ownerId:logOwner(1),endedAt:60030,reason:'process_exit'});await writer.flush();
    expect(await query.getById('ingress-drain')).toMatchObject({result:{state:'running'}});
    second.writeSemantic({...closedObservation('ingress-drain'),observationOwnerId:logOwner(3)});await second.flush();
    expect(await query.getById('ingress-drain')).toMatchObject({result:{state:'succeeded'}});
    }finally{clock.mockRestore();}
  });
  test('does not transition journal mode while a migrated database has an active reader',async()=>{
    const {dbPath}=await fixture(undefined, 'delete');const reader=new Database(dbPath,{readonly:true,strict:true});reader.run('BEGIN');reader.query('SELECT COUNT(*) FROM access_logs').get();
    const mode=reader.query<any,[]>('PRAGMA journal_mode').get().journal_mode;
    const writer=new AccessLogWriter(dbPath);writers.push(writer);
    try {expect(writer.getDatabase().query<any,[]>('PRAGMA journal_mode').get().journal_mode).toBe(mode);}
    finally {reader.run('ROLLBACK');reader.close();}
  });
  const probe=new Database(':memory:');const journal=selectAccessJournalMode(readSqliteVersion(probe));probe.close();
  test.skipIf(journal!=='wal')('preserves safe WAL and NORMAL synchronous',async()=>{
    const {dbPath,writer}=await fixture(undefined, 'delete');await writer.close();writers.splice(writers.indexOf(writer),1);
    const setup=new Database(dbPath);setup.run('PRAGMA journal_mode=WAL');setup.close();
    const reopened=new AccessLogWriter(dbPath);writers.push(reopened);
    expect(reopened.getDatabase().query<any,[]>('PRAGMA journal_mode').get().journal_mode).toBe('wal');
    expect(reopened.getDatabase().query<any,[]>('PRAGMA synchronous').get().synchronous).toBe(1);
  });
  test('topology activity refreshes last_seen_at without counting a request and client edges stay distinct',async()=>{
    const {writer,db,query}=await fixture();
    const edge={fromId:'route:entry',toId:'service:svc',edgeKind:'route_service' as const};
    writer.recordTopologyEdges([{...edge,timestamp:60000,outcome:'failed',durationMs:80}]);
    await writer.flush();
    writer.recordTopologyEdges([{...edge,timestamp:65000,outcome:'activity',durationMs:999}]);
    // The sink stores what it is given: the collector-enabled client ranking needs distinct addresses.
    writer.recordTopologyEdges([
      {timestamp:65001,fromId:'client:203.0.113.7',toId:'route:entry',edgeKind:'client_route',outcome:'succeeded',durationMs:5},
      {timestamp:65002,fromId:'client:198.51.100.4',toId:'route:entry',edgeKind:'client_route',outcome:'activity',durationMs:0},
    ]);
    await writer.flush();
    expect(db.query(`SELECT from_id,to_id,edge_kind,total_count,success_count,failed_count,cancelled_count,total_duration_ms,last_seen_at
      FROM topology_edge_stats ORDER BY from_id`).all()).toEqual([
      {from_id:'client:198.51.100.4',to_id:'route:entry',edge_kind:'client_route',total_count:0,success_count:0,failed_count:0,cancelled_count:0,total_duration_ms:0,last_seen_at:65002},
      {from_id:'client:203.0.113.7',to_id:'route:entry',edge_kind:'client_route',total_count:1,success_count:1,failed_count:0,cancelled_count:0,total_duration_ms:5,last_seen_at:65001},
      {from_id:'route:entry',to_id:'service:svc',edge_kind:'route_service',total_count:1,success_count:0,failed_count:1,cancelled_count:0,total_duration_ms:80,last_seen_at:65000},
    ]);
    // Activity and topology history never create a request record.
    expect((await query.query()).total).toBe(0);
  });
});
