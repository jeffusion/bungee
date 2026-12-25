import {afterAll,beforeAll,expect,test,spyOn} from 'bun:test';
import {mkdtemp,rm,writeFile,readdir,readFile,mkdir,copyFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Database} from 'bun:sqlite';
import {createAsyncAccessLog,createAsyncMasterStats,migrateAccessDatabaseAsync,resolveObservabilityWorkerUrl} from '../../src/master-runtime/observability-client';
import type {ContentView,RequestLogFactWriter} from '../../src/gateway/request-log-contracts';
import {handleManagementRequest} from '../../src/management-listener';
import {finalizePluginManifestRecord,loadPluginManifestRecord} from '../../src/plugin-manifest-catalog/manifest-filesystem';
import {fileURLToPath} from 'node:url';
import {logger} from '../../src/logger';

let templateRoot:string|undefined;
let templateDb:string;
beforeAll(async()=>{
  templateRoot=await mkdtemp(join(tmpdir(),'bungee-observe-template-'));
  templateDb=join(templateRoot,'access.db');
  await migrateAccessDatabaseAsync(templateDb);
  expect(['-journal','-wal','-shm'].every(suffix=>!existsSync(templateDb+suffix))).toBeTrue();
});
afterAll(async()=>{if(templateRoot!==undefined)await rm(templateRoot,{recursive:true,force:true});});

const emptyContent:ContentView={capture:{state:'empty'},projection:'complete',contentRef:{state:'empty'},nativeRef:{state:'empty'}};
function beginHttp(writer:RequestLogFactWriter,requestId:string,ownerId:string,observationOwnerId:string):void {
  writer.beginRequest({scope:'request',requestId,accessId:requestId,ownerId,transportType:'http',startedAt:Date.now(),
    method:'GET',path:'/positive',input:emptyContent,output:emptyContent});
  writer.bindObservation({requestId,ownerId,observationOwnerId});
}

test.each(['endRequestLogOwner', 'close'] as const)('master stats waits for cleanup exit before %s', async operation => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-observe-close-order-'));
  const script = join(root, 'gated-close-worker.ts');
  const events: string[] = [];
  const workers: Worker[] = [];
  let resolveCleanupClose!: () => void;
  const cleanupCloseGate = new Promise<void>(resolve => { resolveCleanupClose = resolve; });
  let resolveCleanupClosePosted!: () => void;
  const cleanupClosePosted = new Promise<void>(resolve => { resolveCleanupClosePosted = resolve; });
  const NativeWorker = globalThis.Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(...args: ConstructorParameters<typeof NativeWorker>) {
      super(...args);
      if (workers.push(this) === 2) this.addEventListener('close', () => events.push('cleanup:exit'));
    }
  };
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  let gate: ReturnType<typeof Bun.serve> | undefined;
  try {
    gate = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/cleanup-close-wait') {
        resolveCleanupClosePosted();
        await cleanupCloseGate;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/event') events.push(url.searchParams.get('name')!);
      return new Response(null, { status: 204 });
    } });
    const eventUrl = new URL('/event?name=', gate.url).href;
    await writeFile(script, `
      let cleanup = false;
      onmessage = async ({ data: { id, method } }) => {
        if (method === 'openCleanup') cleanup = true;
        if (cleanup && method === 'close') {
          await fetch(${JSON.stringify(new URL('/cleanup-close-wait', gate.url).href)});
          await fetch(${JSON.stringify(eventUrl)} + 'cleanup:close-ack');
          postMessage({ id, value: null });
          return;
        }
        if (method === 'close' || method === 'endRequestLogOwner') {
          await fetch(${JSON.stringify(eventUrl)} + method);
          postMessage({ id, value: null });
        } else if (method === 'open' || method === 'openCleanup' || method === 'startCleanup') postMessage({ id, value: null });
        else throw new Error('unexpected request: ' + method);
      };
      postMessage({ type: 'ready' });
    `);
    stats = await createAsyncMasterStats('/unused', { workerUrl: new URL(`file://${script}`) });
    await stats.startCleanup!();
    if (operation === 'endRequestLogOwner') stats.stopCleanup!();
    const completion = operation === 'close'
      ? stats.close()
      : stats.endRequestLogOwner!({ ownerId: 'worker:boot', endedAt: Date.now(), reason: 'process_exit' });
    await cleanupClosePosted;
    expect(events).toEqual([]);
    resolveCleanupClose();
    await completion;
    expect(events).toEqual(['cleanup:close-ack', 'cleanup:exit', operation]);
    if (operation === 'endRequestLogOwner') await stats.close();
  } finally {
    resolveCleanupClose();
    await gate?.stop(true);
    globalThis.Worker = NativeWorker;
    for (const worker of workers) NativeWorker.prototype.terminate.call(worker);
    await stats?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('migration resolves or rejects only after its Worker exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-migration-exit-'));
  const workers: Worker[] = [];
  const exited: boolean[] = [];
  const NativeWorker = globalThis.Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(...args: ConstructorParameters<typeof NativeWorker>) {
      super(...args);
      const index = workers.push(this) - 1;
      exited[index] = false;
      this.addEventListener('close', () => { exited[index] = true; });
    }
  };
  try {
    const successful = join(root, 'migration-success.ts');
    await writeFile(successful, `onmessage=({data:{id,method}})=>{if(method!=='migrate')throw Error('unexpected');postMessage({id,value:null});};postMessage({type:'ready'});`);
    await migrateAccessDatabaseAsync(join(root, 'unused.db'), new URL(`file://${successful}`));
    expect(exited[0]).toBe(true);

    const failed = join(root, 'migration-failure.ts');
    await writeFile(failed, `onmessage=({data:{id,method}})=>{if(method!=='migrate')throw Error('unexpected');postMessage({id,error:{message:'migration failed'}});};postMessage({type:'ready'});`);
    await expect(migrateAccessDatabaseAsync(join(root, 'unused.db'), new URL(`file://${failed}`))).rejects.toThrow('migration failed');
    expect(exited[1]).toBe(true);
  } finally {
    globalThis.Worker = NativeWorker;
    for (const worker of workers) NativeWorker.prototype.terminate.call(worker);
    await rm(root, { recursive: true, force: true });
  }
});

test('DELETE journal observation closes its cleanup and shared writer connections in order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-observe-delete-'));
  const path = join(root, 'access.db');
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  try {
    await copyFile(templateDb, path);
    const database = new Database(path);
    try { database.run('PRAGMA journal_mode = DELETE'); } finally { database.close(); }
    const writer = await createAsyncAccessLog(path, root, { fileStorage: false });
    beginHttp(writer, 'delete-close-request', 'ingress:boot', 'worker:boot');
    await writer.close();
    stats = await createAsyncMasterStats(path);
    await stats.startCleanup!();
    expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(200);
    stats.stopCleanup!();
    await stats.endRequestLogOwner!({ ownerId: 'worker:boot', endedAt: Date.now(), reason: 'process_exit' });
    await stats.close();
    stats = undefined;
    const verify = new Database(path, { readonly: true });
    try {
      expect(verify.query('SELECT owner_id FROM request_log_owner_ends WHERE owner_id=?').get('worker:boot')).toEqual({ owner_id: 'worker:boot' });
    } finally { verify.close(); }
    expect(['-journal', '-wal', '-shm'].some(suffix => existsSync(path + suffix))).toBe(false);
  } finally {
    await stats?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('the token-stats adapter prices attempts through the real observation Worker without writing back',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-token-'));const path=join(root,'access.db');
  let stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined;
  try {
    const plugins=fileURLToPath(new URL('../../../../plugins',import.meta.url));
    const record=await finalizePluginManifestRecord(await loadPluginManifestRecord(join(plugins,'token-stats'),plugins));
    await copyFile(templateDb,path);stats=await createAsyncMasterStats(path);
    await stats.registerObservationAdapter!('token-stats',record.controlPath!);
    const adapter=stats.observationAdapter!('token-stats')!;
    const now=Date.now();
    await adapter.recordAttempt({attempt_id:'observer-real-attempt',request_id:'observer-real-request',finished_at_ms:now,
      route_id:'route',upstream_id:'upstream',provider:'openai',outcome:'completed',model:'ObserverModel',
      input_tokens:12,output_tokens:3,input_source:'usage',output_source:'usage',cache_read_tokens:null,cache_write_tokens:null,
      cost_usd:null,observation_incomplete:false});
    const window={asOfMs:now+1,range:'1h',groupBy:'model'};
    const {models,throughRow}=await adapter.queryPricingModels(window);
    expect(models).toEqual(['ObserverModel']);
    const priced=await adapter.queryWindowSnapshot({...window,pricing:{throughRow,prices:[['ObserverModel',null,{
      provider:'openai',model:'ObserverModel',input:1,output:2,cacheRead:null,cacheWrite:null,tiered:false,
    }]]}});
    expect(priced.all).toMatchObject({upstreamAttempts:1,estimatedCostUsd:0.000018});
    expect((await adapter.listClientModels({})).models).toEqual(['ObserverModel']);
    expect(stats.observationStorage).toBeUndefined();
    await stats.close();stats=undefined;
    const database=new Database(path);try {expect(database.query('SELECT input_tokens,cost_usd FROM token_stats_attempts WHERE attempt_id=?').get('observer-real-attempt')).toEqual({input_tokens:12,cost_usd:null});}finally{database.close();}
  } finally {await stats?.close().catch(()=>undefined);await rm(root,{recursive:true,force:true});}
},20_000);

test('access Worker serves persisted stats and arbitrary catalog adapters without exposing a connection', async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-worker-'));const path=join(root,'access.db');
  let stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined;
  try {
     await copyFile(templateDb,path);
    const writer=await createAsyncAccessLog(path,root);
    try {
      beginHttp(writer,'control','ingress:boot','worker:boot');
      writer.writeSemantic({revision:1,requestId:'control',ownerId:'ingress:boot',observationOwnerId:'worker:boot',
        kind:'closed',observation:'complete',observationEndedAt:Date.now()});
      writer.patchTransport({revision:1,requestId:'control',ownerId:'ingress:boot',transport:{transportType:'http',
        httpStatus:200,outcome:'completed',observedAt:Date.now()}});
    } finally {await writer.close();}
    stats=await createAsyncMasterStats(path);
    const response=await stats.handle(new Request('http://localhost/api/stats'));
    expect(response.status).toBe(200);expect((await response.json()).totalRequests).toBe(1);
    expect('getDatabase' in stats).toBe(false);expect(stats.observationStorage).toBeUndefined();
    const adapter=join(root,'arbitrary.ts');
    await writeFile(adapter,'export function createObservationAdapter(observation){return { count: async()=>observation.withDatabase(db=>db.query("SELECT COUNT(*) AS count FROM access_logs").get().count) };}');
    await stats.registerObservationAdapter!('arbitrary-name',adapter);
    expect(await stats.observationAdapter!('arbitrary-name')!.count()).toBe(1);
    expect(stats.observationAdapter!('undeclared')).toBeUndefined();
    const denied = await stats.observe!('undeclared','count',[]).catch(error=>error);expect(String(denied)).toContain('observation_capability_unavailable');
    for (const method of ['recordSample','toString','__proto__']) {
      const denied = await stats.observe!('arbitrary-name',method,[]).catch(error=>error);
      expect(String(denied)).toContain('observation_capability_unavailable');
    }
    await stats.close();
    const closed = await stats.observe!('arbitrary-name','count',[]).catch(error=>error);expect(closed).toBeInstanceOf(Error);
  } finally {await stats?.close().catch(()=>undefined);await rm(root,{recursive:true,force:true});}
},20_000);

test('a locked access database leaves heartbeat and management health responsive',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-lock-'));const path=join(root,'access.db');
  let stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined, lock:Database|undefined;
  try {
    await copyFile(templateDb,path);stats=await createAsyncMasterStats(path);
    const adapter=join(root,'locked-write.ts');
    await writeFile(adapter,'export function createObservationAdapter(observation){return { write:()=>observation.withDatabase(db=>db.query("INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,record_kind,main_request) VALUES (\'lock-control\',1000,\'GET\',\'/locked\',200,1,1,\'attempt\',0)").run().changes) };}');
    await stats.registerObservationAdapter!('fixture-lock',adapter);
    lock=new Database(path);lock.run('PRAGMA busy_timeout = 5000');lock.run('BEGIN IMMEDIATE');
    let beats=0;const timer=setInterval(()=>beats++,10);
    const started=performance.now();const query=stats.observationAdapter!('fixture-lock')!.write();
    let settled=false;void query.finally(()=>{settled=true;});
    await new Promise(resolve=>setTimeout(resolve,120));
    const health=await handleManagementRequest(new Request('http://localhost/health/management'),{profile:'management',controlApi:{handle:async()=>null},health:()=>({live:true,management:true,data:false,degraded:true})});
    expect(health.status).toBe(200);expect(await health.json()).toMatchObject({data:false,degraded:true});
    expect(beats).toBeGreaterThanOrEqual(5);expect(performance.now()-started).toBeLessThan(1000);
    expect(settled).toBe(false);
    lock.run('ROLLBACK');lock.close();lock=undefined;
    expect(await query).toBe(1);clearInterval(timer);
    expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(200);
  } finally {lock?.close();await stats?.close().catch(()=>undefined);await rm(root,{recursive:true,force:true});}
},20_000);

test('cleanup waits on its own SQLite connection while observation registration and queries succeed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-cleanup-worker-'));
  const path = join(root, 'access.db');
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  let database: Database | undefined;
  let cleanupLeaf: Worker | undefined;
  let observationLeaf: Worker | undefined;
  let resolveCleanupPosted!: () => void;
  const cleanupPosted = new Promise<void>(resolve => { resolveCleanupPosted = resolve; });
  const originalPost = Worker.prototype.postMessage;
  const post = spyOn(Worker.prototype, 'postMessage').mockImplementation(new Proxy(originalPost, {
    apply(target, leaf: Worker, args) {
      const result = Reflect.apply(target, leaf, args);
      if (args[0]?.method === 'runCleanup') {
        cleanupLeaf = leaf;
        resolveCleanupPosted();
      }
      if (args[0]?.method === 'register') observationLeaf = leaf;
      return result;
    },
  }));
  try {
    await copyFile(templateDb,path);
    // The observation leaf flushes on its own schedule; raw helper connections wait for its lock like production code.
    database = new Database(path);
    database.run('PRAGMA busy_timeout = 5000');
    const insert = database.query("INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at) VALUES(? ,? ,'GET','/cleanup',200,1,1)");
    insert.run('expired', 1);
    insert.run('retained', Date.now());
    for (const directory of ['bodies', 'headers']) {
      await mkdir(join(root, directory, '2000-01-01'), { recursive: true });
      await writeFile(join(root, directory, '2000-01-01', 'expired.json'), '{}');
    }
    const adapter = join(root, 'read-count.ts');
    await writeFile(adapter, 'export function createObservationAdapter(observation){return {count:()=>observation.withDatabase(db=>db.query("SELECT COUNT(*) AS count FROM access_logs").get().count)};}');

    stats = await createAsyncMasterStats(path);
    const cleanupRequest = (method = 'POST') => new Request('http://localhost/api/logs/cleanup', { method });
    const statusRequest = () => new Request('http://localhost/api/logs/cleanup/config');
    stats.configureLogging!({ body: { retention_days: 7 } });
    expect(await (await stats.handle(statusRequest())).json()).toMatchObject({ retentionDays: 7, isActive: false });
    expect((await stats.handle(cleanupRequest('GET'))).status).toBe(405);
    expect((await stats.handle(new Request(statusRequest(), { method: 'POST' }))).status).toBe(405);

    database.run('BEGIN IMMEDIATE');
    let settled = false;
    const cleanup = stats.handle(cleanupRequest()).finally(() => { settled = true; });
    const repeated = stats.handle(cleanupRequest());
    await cleanupPosted;
    await stats.registerObservationAdapter!('cleanup-observer', adapter);
    expect(await stats.observationAdapter!('cleanup-observer')!.count()).toBe(2);
    expect(observationLeaf).toBeDefined();
    expect(cleanupLeaf).not.toBe(observationLeaf);
    expect(settled).toBe(false);
    expect(stats.healthy!()).toBe(true);
    database.run('ROLLBACK');

    for (const response of await Promise.all([cleanup, repeated])) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        deletedSqliteRecords: 1, deletedFileLogFiles: 0, deletedBodyDirs: 1, deletedBodyFiles: 1,
      });
    }
    expect(database.query('SELECT request_id FROM access_logs').all()).toEqual([{ request_id: 'retained' }]);
    for (const directory of ['bodies', 'headers']) expect(await readdir(join(root, directory))).toEqual([]);

    insert.run('expired-after-update', Date.now() - 86_400_000);
    stats.configureLogging!({ body: { retention_days: 0.5 } });
    expect(await (await stats.handle(statusRequest())).json()).toMatchObject({ retentionDays: 0.5 });
    expect(await (await stats.handle(cleanupRequest())).json()).toMatchObject({ deletedSqliteRecords: 1 });

    database.run('BEGIN IMMEDIATE');
    const diagnostic = spyOn(console, 'error');
    try {
      const interrupted = stats.handle(cleanupRequest());
      await stats.handle(statusRequest());
      stats.stopCleanup!();
      for (const response of await Promise.all([interrupted, stats.handle(cleanupRequest()), stats.handle(statusRequest())])) {
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'observability_unavailable' });
      }
      expect(diagnostic).not.toHaveBeenCalledWith('Failed to trigger cleanup:', expect.anything());
    } finally { diagnostic.mockRestore(); }
    expect(stats.healthy!()).toBe(true);
    expect(await stats.observationAdapter!('cleanup-observer')!.count()).toBe(1);
    database.run('ROLLBACK');
    await stats.close();
  } finally {
    post.mockRestore();
    database?.close();
    await stats?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test('SQL maintenance scans in an arbitrary observation adapter do not block supervision timers',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-scan-'));const path=join(root,'access.db');
  let stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined;
  try {
    await copyFile(templateDb,path);stats=await createAsyncMasterStats(path);
    const adapter=join(root,'maintenance.ts');
    await writeFile(adapter,'export function createObservationAdapter(observation){return { scan:()=>observation.withDatabase(db=>db.query("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<2000000) SELECT SUM(x) AS total FROM n").get().total) };}');
    await stats.registerObservationAdapter!('fixture-maintenance',adapter);
    let beats=0;const timer=setInterval(()=>beats++,10);
    try {expect(await stats.observationAdapter!('fixture-maintenance')!.scan()).toBe(2_000_001_000_000);expect(beats).toBeGreaterThanOrEqual(5);}
    finally {clearInterval(timer);}
  } finally {await stats?.close();await rm(root,{recursive:true,force:true});}
},20_000);

test('health data endpoint rejects empty admission while management remains ready',async()=>{
  const options={profile:'management' as const,controlApi:{handle:async()=>null},health:()=>({live:true,management:true,data:false,degraded:true})};
  expect((await handleManagementRequest(new Request('http://localhost/health'),options)).status).toBe(200);
  expect((await handleManagementRequest(new Request('http://localhost/health/live'),options)).status).toBe(200);
  expect((await handleManagementRequest(new Request('http://localhost/health/data'),options)).status).toBe(503);
});
test('observability source and distributable URLs are explicit',()=>{
  expect(resolveObservabilityWorkerUrl('file:///repo/src/master.ts').pathname).toBe('/repo/src/master-runtime/observability-worker.ts');
  expect(resolveObservabilityWorkerUrl('file:///repo/dist/main.js').pathname).toBe('/repo/dist/observability-worker.js');
  expect(resolveObservabilityWorkerUrl('file:///$bunfs/root/main.js').pathname).toBe('/$bunfs/root/observability-worker.js');
});

test('an observation Worker without a close acknowledgement stays unhealthy and close keeps rejecting',async()=>{
  const stats=await createAsyncMasterStats('/unused',{
    workerUrl:new URL('../fixtures/observability-silent-close-worker.ts',import.meta.url),requestTimeoutMs:150,
  });
  expect(stats.healthy!()).toBe(true);
  const failure=await stats.close().catch(error=>error);
  expect(failure.resourceUnreleased).toBe(true);expect(stats.healthy!()).toBe(false);
  expect(await stats.close().catch(error=>error)).toBe(failure);
},5000);

test('the first timeout records only bounded safe call metadata and reuses one failure',async()=>{
  const stats=await createAsyncMasterStats('/unused',{
    workerUrl:new URL('../fixtures/observability-silent-close-worker.ts',import.meta.url),
  });
  const deadlines:Array<()=>void>=[];
  let resolvePosted!:()=>void;
  const posted=new Promise<void>(resolve=>{resolvePosted=resolve;});
  let postedCalls=0;
  const originalPost=Worker.prototype.postMessage;
  const post=spyOn(Worker.prototype,'postMessage').mockImplementation(new Proxy(originalPost,{
    apply(target,thisArg,args){
      const result=Reflect.apply(target,thisArg,args);
      if(['request','observe'].includes(args[0]?.method) && ++postedCalls===2)resolvePosted();
      return result;
    },
  }));
  const originalTimer=globalThis.setTimeout;
  const timer=spyOn(globalThis,'setTimeout').mockImplementation(new Proxy(originalTimer,{
    apply(target,thisArg,args){
      if(args[1]===30_000){deadlines.push(args[0]);return Reflect.apply(target,thisArg,[()=>{},300_000]);}
      return Reflect.apply(target,thisArg,args);
    },
  }));
  const diagnostic=spyOn(logger,'error').mockImplementation(()=>{});
  try {
    const started=Date.now();
    const query=stats.handle(new Request('http://localhost/api/logs/private-id?secret=query',{
      headers:{authorization:'Bearer private-token'},
    })).catch(error=>error);
    const observe=stats.observe!('private-namespace','private-operation',['private-body']).catch(error=>error);
    await posted;
    deadlines[0]!();
    const failure=await query;
    expect(await observe).toBe(failure);
    expect(await stats.observe!('other','other',[]).catch(error=>error)).toBe(failure);
    expect(stats.healthy!()).toBe(false);
    expect(diagnostic).toHaveBeenCalledTimes(1);
    const evidence=diagnostic.mock.calls[0]![0] as Record<string,any>;
    expect(evidence).toMatchObject({code:'observability_timeout',role:'master-stats',callId:2,method:'request',posted:true});
    expect(evidence.startedAt).toBeGreaterThanOrEqual(started);
    expect(evidence.pending).toEqual([
      {callId:2,method:'request',startedAt:expect.any(Number),ageMs:expect.any(Number),posted:true,endpoint:'logs'},
      {callId:3,method:'observe',startedAt:expect.any(Number),ageMs:expect.any(Number),posted:true},
    ]);
    expect(JSON.stringify(evidence)).not.toMatch(/private|secret|Bearer|query/);
    deadlines[1]!();
    expect(diagnostic).toHaveBeenCalledTimes(1);
  } finally {
    post.mockRestore();timer.mockRestore();diagnostic.mockRestore();
    await stats.close().catch(()=>undefined);
  }
});

test('a diagnostic logger failure cannot prevent timeout settlement',async()=>{
  const stats=await createAsyncMasterStats('/unused',{
    workerUrl:new URL('../fixtures/observability-silent-close-worker.ts',import.meta.url),
  });
  let expire!:()=>void;
  let resolveTimerCreated!:()=>void;
  const timerCreated=new Promise<void>(resolve=>{resolveTimerCreated=resolve;});
  const originalTimer=globalThis.setTimeout;
  const timer=spyOn(globalThis,'setTimeout').mockImplementation(new Proxy(originalTimer,{
    apply(target,thisArg,args){
      if(args[1]===30_000){expire=args[0];resolveTimerCreated();return Reflect.apply(target,thisArg,[()=>{},300_000]);}
      return Reflect.apply(target,thisArg,args);
    },
  }));
  const diagnostic=spyOn(logger,'error').mockImplementation(()=>{throw new Error('logger failed');});
  try {
    const closing=stats.close().catch(error=>error);
    await timerCreated;
    expire();
    expect(await closing).toMatchObject({code:'observability_unavailable',resourceUnreleased:true});
    expect(stats.healthy!()).toBe(false);
  } finally {timer.mockRestore();diagnostic.mockRestore();await stats.close().catch(()=>undefined);}
});

test('cancelled cleanup waiters release shared capacity while a late ACK still owns the cleanup RPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-cleanup-timeout-'));
  const path = join(root, 'access.db');
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  let expire!: () => void;
  let resolvePosted!: () => void;
  const posted = new Promise<void>(resolve => { resolvePosted = resolve; });
  let resolveAcknowledged!: () => void;
  const acknowledged = new Promise<void>(resolve => { resolveAcknowledged = resolve; });
  let sendCleanup!: () => void;
  let cleanupCalls = 0;
  const originalPost = Worker.prototype.postMessage;
  const post = spyOn(Worker.prototype, 'postMessage').mockImplementation(new Proxy(originalPost, {
    apply(target, leaf, args) {
      if (args[0]?.method !== 'runCleanup' || ++cleanupCalls !== 1) return Reflect.apply(target, leaf, args);
      const id = args[0].id;
      leaf.addEventListener('message', (event: MessageEvent) => {
        if (event.data.id === id) resolveAcknowledged();
      });
      sendCleanup = () => { Reflect.apply(target, leaf, args); };
      resolvePosted();
    },
  }));
  const originalTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalTimer, {
    apply(target, thisArg, args) {
      if (args[1] !== 120_000) return Reflect.apply(target, thisArg, args);
      expire = args[0];
      return Reflect.apply(target, thisArg, [() => {}, 300_000]);
    },
  }));
  try {
    await copyFile(templateDb,path);
    stats = await createAsyncMasterStats(path);
    const status = () => new Request('http://localhost/api/logs/cleanup/config');
    const cleanup = () => new Request('http://localhost/api/logs/cleanup', { method: 'POST' });
    await stats.startCleanup!();
    expect(await (await stats.handle(status())).json()).toMatchObject({ isActive: true });
    const clients = Array.from({ length: 128 }, () => new AbortController());
    const waiters = clients.map(client => stats!.handle(new Request(cleanup(), { signal: client.signal })));
    await posted;
    const expireCleanup = expire;
    const overloaded = await stats.handle(cleanup());
    expect(overloaded.status).toBe(503);
    expect(await overloaded.json()).toEqual({ error: 'observability_unavailable' });
    const configuration = await stats.handle(status());
    expect(configuration.status).toBe(200);
    expect(await configuration.json()).toMatchObject({ isActive: true });
    for (const client of clients) client.abort();
    expect((await Promise.all(waiters)).map(response => response.status)).toEqual(Array(128).fill(499));
    expect(await (await stats.handle(status())).json()).toMatchObject({ isActive: true });
    const rejoined = stats.handle(cleanup());
    expect(cleanupCalls).toBe(1);
    expireCleanup();
    const response = await rejoined;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'log_cleanup_result_unknown' });
    expect(await (await stats.handle(status())).json()).toMatchObject({ isActive: true });
    expect(await (await stats.handle(cleanup())).json()).toEqual({ error: 'log_cleanup_result_unknown' });
    expect(cleanupCalls).toBe(1);
    expect(stats.healthy!()).toBe(true);
    expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(200);
    sendCleanup();
    await acknowledged;
    timer.mockRestore();
    expect((await stats.handle(status())).status).toBe(200);
    expect((await stats.handle(cleanup())).status).toBe(200);
    expect(cleanupCalls).toBe(2);
    await stats.close();
  } finally {
    post.mockRestore();
    timer.mockRestore();
    await stats?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed cleanup open can retry after the original Worker acknowledges close and exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-cleanup-open-'));
  const path = join(root, 'access.db');
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  let opens = 0;
  const events: string[] = [];
  let failedLeaf: Worker | undefined;
  const originalPost = Worker.prototype.postMessage;
  const post = spyOn(Worker.prototype, 'postMessage').mockImplementation(new Proxy(originalPost, {
    apply(target, leaf, args) {
      const call = args[0];
      if (call?.method === 'close' && leaf === failedLeaf) {
        leaf.addEventListener('message', (event: MessageEvent) => {
          if (event.data.id === call.id && !event.data.error) events.push('close ACK');
        });
      }
      if (call?.method !== 'openCleanup') return Reflect.apply(target, leaf, args);
      opens++;
      events.push('open');
      if (opens !== 1) return Reflect.apply(target, leaf, args);
      failedLeaf = leaf;
      leaf.addEventListener('close', () => events.push('exit'));
      return Reflect.apply(target, leaf, [{ ...call, args: [join(root, 'missing.db'), call.args[1]] }]);
    },
  }));
  const diagnostics = spyOn(logger, 'error').mockImplementation(() => {});
  try {
    await copyFile(templateDb,path);
    stats = await createAsyncMasterStats(path);
    const firstStart = Promise.resolve(stats.startCleanup!()).catch(error => error);
    const response = await stats.handle(new Request('http://localhost/api/logs/cleanup', { method: 'POST' }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'observability_unavailable' });
    expect(await firstStart).toMatchObject({ message: 'log_cleanup_unavailable' });
    expect(events).toEqual(['open', 'close ACK', 'exit']);
    await stats.startCleanup!();
    expect(events).toEqual(['open', 'close ACK', 'exit', 'open']);
    expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }), 'Log cleanup connection unavailable');
    expect(stats.healthy!()).toBe(true);
    expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(200);
    await stats.close();
  } finally {
    post.mockRestore();
    diagnostics.mockRestore();
    await stats?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an explicit close rejection terminates the local Worker without becoming a resource acknowledgement',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-reject-'));
  const NativeWorker=globalThis.Worker;
  let ownedWorker:Worker|undefined;
  globalThis.Worker=class extends NativeWorker {
    constructor(...args:ConstructorParameters<typeof NativeWorker>){super(...args);ownedWorker=this;}
  };
  const terminate=spyOn(NativeWorker.prototype,'terminate');
  let stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined;
  try {
    const worker=join(root,'reject-close.ts');
    await writeFile(worker,`setInterval(()=>{},1000);postMessage({type:'ready'});onmessage=({data:{id,method}})=>postMessage(method==='close'?{id,error:{code:'close_failed',message:'close rejected',resourceUnreleased:true}}:{id,value:null});`);
    stats=await createAsyncMasterStats('/unused',{workerUrl:new URL('file://'+worker),requestTimeoutMs:1000});
    const failure=await stats.close().catch(error=>error);
    expect(failure).toMatchObject({message:'close rejected',code:'close_failed',resourceUnreleased:true});
    expect(terminate).toHaveBeenCalled();
    expect(stats.healthy!()).toBe(false);
    expect(await stats.close().catch(error=>error)).toBe(failure);
  } finally {
    globalThis.Worker=NativeWorker;terminate.mockRestore();
    if(ownedWorker)NativeWorker.prototype.terminate.call(ownedWorker);
    await rm(root,{recursive:true,force:true});
  }
},5000);

test.each(['rejected close', 'missing close ACK'] as const)(
  'stats close preserves the cleanup Worker failure after %s', async fault => {
    const root = await mkdtemp(join(tmpdir(), 'bungee-cleanup-close-'));
    const NativeWorker = globalThis.Worker;
    const workers: Worker[] = [];
    const requestTimeoutMs = 12_345;
    let cleanupExited = false;
    let expireClose: (() => void) | undefined;
    let restoreTimeout: (() => void) | undefined;
    let restoreDiagnostic: (() => void) | undefined;
    globalThis.Worker = class extends NativeWorker {
      constructor(...args: ConstructorParameters<typeof NativeWorker>) {
        super(...args);
        if (workers.push(this) === 2) {
          this.addEventListener('close', () => { cleanupExited = true; }, { once: true });
        }
      }
    };
    try {
      const worker = join(root, 'cleanup-close.ts');
      await writeFile(worker, `
        setInterval(() => {}, 1000);
        let cleanup = false;
        onmessage = ({ data: { id, method } }) => {
          if (method === 'openCleanup') cleanup = true;
          else if (cleanup && method === 'close') {
            ${fault === 'rejected close' ? `postMessage({ id, error: {
              code: 'observability_storage_failure', message: 'cleanup close rejected',
            } });` : ''}
            return;
          } else if (method !== (cleanup ? 'startCleanup' : 'open') && method !== 'close') {
            throw new Error('Unexpected observation request: ' + method);
          }
          postMessage({ id, value: null });
        };
        postMessage({ type: 'ready' });
      `);
      const stats = await createAsyncMasterStats('/unused', { workerUrl: new URL('file://' + worker), requestTimeoutMs });
      await stats.startCleanup!();
      if (fault === 'missing close ACK') {
        const diagnostic = spyOn(logger, 'error').mockImplementation(() => {});
        restoreDiagnostic = () => diagnostic.mockRestore();
        const nativeTimeout = globalThis.setTimeout;
        const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(nativeTimeout, {
          apply(target, thisArg, args) {
            if (args[1] === requestTimeoutMs) expireClose ??= args[0];
            return Reflect.apply(target, thisArg, args);
          },
        }));
        restoreTimeout = () => timeout.mockRestore();
        stats.stopCleanup!();
      }
      const closing = stats.close().catch(error => error);
      if (fault === 'missing close ACK') {
        await Promise.resolve();
        expect(cleanupExited).toBe(false);
        expect(expireClose).toBeDefined();
        expireClose!();
      }
      const failure = await closing;
      expect(failure).toMatchObject({
        message: fault === 'rejected close' ? 'cleanup close rejected' : 'observability_result_unknown',
        resourceUnreleased: true,
      });
      expect(cleanupExited).toBe(true);
      expect(await stats.close().catch(error => error)).toBe(failure);
    } finally {
      globalThis.Worker = NativeWorker;
      restoreTimeout?.();
      restoreDiagnostic?.();
      for (const worker of workers) NativeWorker.prototype.terminate.call(worker);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000,
);

for(const badFileSink of [false,true])test(`fact queues and cross-leaf owner fences persist before close with ${badFileSink?'unavailable':'writable'} JSONL`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'bungee-observe-facts-')),path=join(root,'access.db');
  let writer:RequestLogFactWriter|undefined,stats:Awaited<ReturnType<typeof createAsyncMasterStats>>|undefined;
  try {
    if(badFileSink)await mkdir(join(root,`access-${new Date().toISOString().split('T')[0]}.log`));
    await copyFile(templateDb,path);
    writer=await createAsyncAccessLog(path,root);
    beginHttp(writer,'orphan','ingress:boot','worker:boot');
    await writer.close();writer=undefined;
    stats=await createAsyncMasterStats(path);
    await stats.endRequestLogOwner!({ownerId:'worker:boot',endedAt:Date.now(),reason:'process_exit'});
    await stats.close();stats=undefined;

    writer=await createAsyncAccessLog(path,root);
    writer.patchContent({requestId:'orphan',direction:'output',content:{projection:'partial'}});
    writer.endOwner({ownerId:'worker:boot',endedAt:Date.now(),reason:'process_exit'});
    beginHttp(writer,'complete','ingress:boot','worker:other-boot');
    writer.patchMetadata({requestId:'complete',ownerId:'ingress:boot',observationOwnerId:'worker:other-boot',
      metadata:{upstream:'upstream',respHeaderId:'saved-header'}});
    writer.writeSemantic({revision:1,requestId:'complete',ownerId:'ingress:boot',observationOwnerId:'worker:other-boot',
      kind:'closed',observation:'complete',observationEndedAt:Date.now()});
    writer.patchTransport({revision:1,requestId:'complete',ownerId:'ingress:boot',transport:{transportType:'http',
      httpStatus:200,outcome:'completed',observedAt:Date.now()}});
    // No explicit flush: close must drain the IPC queue and committed sink notifications.
    await writer.close();writer=undefined;
    if(!badFileSink){
    const files=(await readdir(root)).filter(file=>/^access-.*\.log$/.test(file));
    const entries=(await Promise.all(files.map(file=>readFile(join(root,file),'utf8'))))
      .flatMap(text=>text.trim() ? text.trim().split('\n').map(line=>JSON.parse(line)) : []);
    expect(entries).toHaveLength(2);
    expect(entries.filter(entry=>entry.requestId==='orphan')).toEqual([
      expect.objectContaining({result:{state:'unconfirmed',reason:'owner_ended'}}),
    ]);
    expect(entries.find(entry=>entry.requestId==='complete')).toMatchObject({
      result:{state:'succeeded',basis:'http',code:'200'},upstream:'upstream',respHeaderId:'saved-header',
    });
    }
    const database=new Database(path);
    try {
      expect(database.query('SELECT owner_id FROM request_log_owner_ends').all()).toEqual([{owner_id:'worker:boot'}]);
      expect(database.query('SELECT COUNT(*) AS count FROM access_logs WHERE main_request=1').get()).toEqual({count:2});
    } finally {database.close();}
  } finally {
    const closed=await Promise.allSettled([writer?.close(),stats?.close()]);
    await rm(root,{recursive:true,force:true});
    for(const result of closed)if(result.status==='rejected')throw result.reason;
  }
},20_000);

test('cancels an in-flight access log open and releases its worker before rejecting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-observe-access-abort-'));
  const script = join(root, 'pending-access-worker.ts');
  const controller = new AbortController();
  const abortReason = new Error('worker startup cancelled');
  const entered = Promise.withResolvers<void>();
  const notify = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/open-entered') {
      return new Response(null, { status: 404 });
    }
    entered.resolve();
    return new Response(null, { status: 204 });
  } });
  let opening: ReturnType<typeof createAsyncAccessLog> | undefined;
  try {
    await writeFile(script, `
      const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
      scope.onmessage = ({ data }) => {
        if (data?.method !== 'openAccessLog') throw new Error('unexpected worker request');
        void fetch(${JSON.stringify(new URL('/open-entered', notify.url).href)}, { method: 'POST' });
      };
      scope.postMessage({ type: 'ready' });
    `);
    opening = createAsyncAccessLog(join(root, 'access.db'), root, {
      role: 'worker', workerUrl: new URL(`file://${script}`), requestTimeoutMs: 30_000, signal: controller.signal,
    });
    await Promise.race([entered.promise, opening]);
    const cancelledAt = performance.now();
    controller.abort(abortReason);
    // This exact error is only returned after the production worker exit wait succeeds.
    await expect(opening).rejects.toBe(abortReason);
    expect(performance.now() - cancelledAt).toBeLessThan(5_000);
  } finally {
    controller.abort(abortReason);
    try {
      const writer = await opening?.catch(() => undefined);
      await writer?.close();
    } finally {
      await notify.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('createAsyncAccessLog recovers after a transport timeout once the old worker exits and persists later facts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bungee-observe-access-recover-'));
  const dbPath = join(root, 'access.db');
  const markerPath = join(root, 'first-timeout.marker');
  const realWorkerPath = fileURLToPath(new URL('../../src/master-runtime/observability-worker.ts', import.meta.url));
  const workerPath = join(root, 'recovering-access-worker.ts');
  await writeFile(workerPath, `
    import { existsSync, writeFileSync } from 'node:fs';
    import ${JSON.stringify(realWorkerPath)};
    const scope = globalThis as any;
    const originalOnMessage = scope.onmessage;
    scope.onmessage = (event: any) => {
      if (event.data?.method === 'writeAccessLogFacts' && !existsSync(${JSON.stringify(markerPath)})) {
        writeFileSync(${JSON.stringify(markerPath)}, 'timed-out');
        return;
      }
      return originalOnMessage?.(event);
    };
  `);
  const logErrorSpy = spyOn(logger, 'error').mockImplementation(() => {});
  const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});
  let writer: RequestLogFactWriter | undefined;
  try {
    await copyFile(templateDb, dbPath);
    const requestTimeoutMs = 12_345;
    writer = await createAsyncAccessLog(dbPath, root, {
      workerUrl: new URL(`file://${workerPath}`),
      requestTimeoutMs,
      reconnectDelayMs: 25,
    });
    let expireFirstWrite: (() => void) | undefined;
    const nativeTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(nativeTimeout, {
      apply(target, thisArg, args) {
        const handle = Reflect.apply(target, thisArg, args);
        const [callback, delay, ...callbackArgs] = args;
        if (delay === requestTimeoutMs && typeof callback === 'function' && !expireFirstWrite) {
          clearTimeout(handle);
          expireFirstWrite = () => callback(...callbackArgs);
        }
        return handle;
      },
    }));
    try {
      beginHttp(writer, 'timed-out-req', 'ingress:boot', 'worker:boot');
      const deliveryDeadline = Date.now() + 5_000;
      while ((!existsSync(markerPath) || !expireFirstWrite) && Date.now() < deliveryDeadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(existsSync(markerPath)).toBe(true);
      expect(expireFirstWrite).toBeDefined();
    } finally {
      timer.mockRestore();
      expireFirstWrite?.();
    }
    const deadline = Date.now() + 5_000;
    while (
      !consoleErrorSpy.mock.calls.some(call => call[0] === 'Ingress access log delivery failed:')
      && Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(logErrorSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    // Enqueue a complete request while recovery is in flight; once worker #2 opens, it drains to SQLite.
    beginHttp(writer, 'recovered-req', 'ingress:boot', 'worker:boot');
    writer.writeSemantic({
      revision: 1,
      requestId: 'recovered-req',
      ownerId: 'ingress:boot',
      observationOwnerId: 'worker:boot',
      kind: 'closed',
      observation: 'complete',
      observationEndedAt: Date.now(),
    });
    writer.patchTransport({
      revision: 1,
      requestId: 'recovered-req',
      ownerId: 'ingress:boot',
      transport: { transportType: 'http', httpStatus: 200, outcome: 'completed', observedAt: Date.now() },
    });

    // Historical delivery failure is still reported on flush/close, while the recovered worker persists new facts.
    const flushResult = await writer.flush().catch(error => error);
    expect(flushResult).toBeInstanceOf(Error);
    const closeResult = await writer.close().catch(error => error);
    writer = undefined;
    expect(closeResult).toBeInstanceOf(Error);

    const database = new Database(dbPath, { readonly: true });
    try {
      const row = database.query<{ request_id: string; status: number }, [string]>(
        'SELECT request_id, status FROM access_logs WHERE request_id = ? AND main_request = 1',
      ).get('recovered-req');
      expect(row).toEqual({ request_id: 'recovered-req', status: 200 });
    } finally {
      database.close();
    }
  } finally {
    logErrorSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    await writer?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('observation open uses its own bounded deadline independent of requestTimeoutMs', async () => {
  await expect(createAsyncMasterStats('/unused', { openTimeoutMs: 0 })).rejects.toThrow('invalid_observability_timeout');
  await expect(createAsyncAccessLog('/unused', tmpdir(), { openTimeoutMs: 0 })).rejects.toThrow('invalid_observability_timeout');

  const root = await mkdtemp(join(tmpdir(), 'bungee-observe-open-'));
  const diagnostic = spyOn(logger, 'error').mockImplementation(() => {});
  try {
    const script = join(root, 'silent-open-worker.ts');
    await writeFile(script, `
      onmessage = ({ data }) => {
        if (data?.method !== 'open' && data?.method !== 'openAccessLog') throw new Error('unexpected worker request');
      };
      postMessage({ type: 'ready' });
    `);
    const options = { workerUrl: new URL(`file://${script}`), openTimeoutMs: 4321, requestTimeoutMs: 25 };
    for (const open of [
      () => createAsyncAccessLog(join(root, 'access.db'), root, options),
      () => createAsyncMasterStats('/unused', options),
    ]) {
      const expirations = new Map<number, Array<() => void>>();
      const nativeTimeout = globalThis.setTimeout;
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(nativeTimeout, {
        apply(target, thisArg, args) {
          const handle = Reflect.apply(target, thisArg, args);
          const [callback, delay, ...callbackArgs] = args;
          if (typeof callback === 'function' && (delay === options.openTimeoutMs || delay === options.requestTimeoutMs)) {
            clearTimeout(handle);
            const callbacks = expirations.get(delay) ?? [];
            callbacks.push(() => callback(...callbackArgs));
            expirations.set(delay, callbacks);
          }
          return handle;
        },
      }));
      const result = open().catch(error => error);
      try {
        expect(expirations.get(options.openTimeoutMs)).toHaveLength(1);
        expect(expirations.has(options.requestTimeoutMs)).toBe(false);
      } finally {
        timer.mockRestore();
        for (const callbacks of expirations.values()) for (const expire of callbacks) expire();
      }
      expect(await result).toMatchObject({
        message: 'observability_result_unknown', code: 'observability_unavailable', resourceUnreleased: true,
      });
    }
  } finally {
    diagnostic.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
