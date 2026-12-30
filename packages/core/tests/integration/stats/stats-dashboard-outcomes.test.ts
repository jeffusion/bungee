import { afterAll,afterEach,beforeAll,describe,expect,spyOn,test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync,readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { LogQueryService } from '../../../src/api/logs';
import { StatsHandler } from '../../../src/api/handlers/stats';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { migrateAccessDatabase } from '../../../src/migrations/migration-manager';
import { logInit,logBinding,httpTransport,closedObservation } from '../../helpers/request-log-facts';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';

const writers:AccessLogWriter[]=[],roots:string[]=[];
const base=60000,target='https://chatgpt.com';
let templateRoot:string|undefined,templatePath:string;
beforeAll(()=>{
  templateRoot=makeCanonicalTempDir('bungee-dashboard-template');
  templatePath=join(templateRoot,'access.db');
  const db=new Database(templatePath);
  try{migrateAccessDatabase(db);}finally{db.close();}
  expect(readdirSync(templateRoot)).toEqual(['access.db']);
});
afterAll(async()=>{if(templateRoot)await rm(templateRoot,{recursive:true,force:true});});
afterEach(async()=>{for(const writer of writers.splice(0))await writer.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
function service(){
  const root=makeCanonicalTempDir('bungee-dashboard');roots.push(root);const path=join(root,'access.db');
  copyFileSync(templatePath,path);
  const db=new Database(path);const writer=new AccessLogWriter(db);writers.push(writer);
  return {db,path,writer,query:new LogQueryService(db)};
}
function attempt(writer:AccessLogWriter,id:string,requestId:string,status:number,transport:'completed'|'failed'|'cancelled'='completed',upstream=target,timestamp=base){
  writer.writeAttempt({scope:'request',revision:1,requestId:id,accessId:requestId,recordKind:'attempt',timestamp,method:'GET',path:'/test',duration:10,status,transportType:'http',transportOutcome:transport,upstream});
}
async function insert(writer:AccessLogWriter,id:string,options:{status?:number;state?:'succeeded'|'failed'|'incomplete'|'cancelled';transport?:'completed'|'failed'|'cancelled';upstream?:string|null;timestamp?:number}={}){
  const timestamp=options.timestamp??base,status=options.status??200;
  writer.beginRequest(logInit(id,{startedAt:timestamp}));writer.bindObservation(logBinding(id));
  writer.patchTransport(httpTransport(id,options.transport??'completed',status,timestamp+10));
  writer.writeSemantic(closedObservation(id,options.state?{state:options.state,basis:'protocol',observedAt:timestamp+5}:undefined));
  if(options.upstream!==null)attempt(writer,`${id}-attempt`,id,status,options.transport,options.upstream??target,timestamp);
  await writer.flush();
}
describe('dashboard request results and native attempt facts',()=>{
  test('dashboard exposes the exact request window mean independently of rounded and empty buckets',async()=>{
    const {writer,query}=service();const clock=spyOn(Date,'now').mockReturnValue(base+180000);
    const handler=new StatsHandler(query);
    try{
      const request=new Request('http://localhost/api/stats/dashboard?range=1h');
      expect(await(await handler.getDashboard(request)).json()).toMatchObject({avgResponseTime:0,totalRequests:0});
      for(const [id,timestamp,duration] of [['first',base,1],['second',base,2],['third',base+60000,10]] as const){
        writer.beginRequest(logInit(id,{startedAt:timestamp}));writer.bindObservation(logBinding(id));
        writer.patchTransport(httpTransport(id,'completed',200,timestamp+duration));
        writer.writeSemantic({...closedObservation(id),observationEndedAt:timestamp+duration});
      }
      await writer.flush();
      const dto=await(await handler.getDashboard(request)).json();
      expect(dto).toMatchObject({avgResponseTime:13/3,totalRequests:3,successRate:100,failureRate:0});
      expect(dto.history.requests.slice(-3)).toEqual([2,1,0]);
      expect(dto.history.responseTime.slice(-3)).toEqual([2,10,0]);
    }finally{clock.mockRestore();}
  });
  test('connection upstream attempts count real handshakes separately and exclude pending attempts from rate denominators',async()=>{
    const {writer,query}=service();await insert(writer,'request');
    for(const [id,status,transportOutcome] of [
      ['handshake',101,'completed'],['rejected',403,'failed'],['pending',null,'pending'],
    ] as const)writer.writeAttempt({
      scope:'connection',revision:1,requestId:id,accessId:'connection',recordKind:'attempt',timestamp:base,
      method:'GET',path:'/test',duration:10,status,transportType:'websocket',transportOutcome,upstream:target,
    });
    await writer.flush();
    const snapshot=await query.getDashboardStats(base,base+60000,'minute');
    expect(snapshot.upstreams).toMatchObject([{scope:'request',totalRequests:1,successRequests:1,failedRequests:0,successRate:100,failureRate:0}]);
    expect(snapshot.connectionUpstreams).toMatchObject([{
      scope:'connection',totalRequests:3,successRequests:1,failedRequests:1,
      successRate:50,failureRate:50,cancelledRequests:0,transportCounts:{completed:1,failed:1,pending:1},
    }]);
    expect(snapshot.totalRequests).toBe(1);expect(snapshot.totalConnections).toBe(0);
    for(const [id,status] of [['handshake',101],['rejected',403],['pending',null]] as const)
      expect(await query.getById(id)).toMatchObject({diagnostic:true,scope:'connection',status});
  });
  test('mixed native attempts classify WebSocket protocol facts without inventing HTTP statuses or transport completion',async()=>{
    const {writer,query}=service();await insert(writer,'http-ok');await insert(writer,'http-error',{status:503,transport:'cancelled'});
    const facts=[
      ['completed','unknown'],['completed','completed'],['failed','completed'],
      ['completed','failed'],['completed','cancelled'],[undefined,'completed'],
      ['incomplete','unknown'],['cancelled','cancelled'],[undefined,'pending'],
    ] as const;
    for(const [index,[protocolOutcome,transportOutcome]] of facts.entries())writer.writeAttempt({scope:'request',revision:1,requestId:`ws-${index}`,operationId:`operation-${index}`,recordKind:'attempt',timestamp:base,
    method:'WS',path:'/test',duration:10,status:null,transportType:'websocket',protocolOutcome,transportOutcome,upstream:target,});
    await writer.flush();
    const snapshot=await query.getDashboardStats(base,base+60000,'minute');
    expect(snapshot.upstreams).toEqual([expect.objectContaining({totalRequests:11,count:11,percentage:100,successRequests:3,failedRequests:3,
      status2xx:1,status3xx:0,status4xx:0,status5xx:1,statusOther:0,failed2xx:0,
      httpStatusCounts:{status2xx:1,status3xx:0,status4xx:0,status5xx:1,statusOther:0},
      transportCounts:{pending:1,completed:4,failed:1,cancelled:3,unknown:2},
       successRate:37.5,failureRate:37.5,cancelledRequests:2})]);
    expect(snapshot.totalRequests).toBe(2);
  });
  test('protocol, transport and HTTP failures use the primary reducer; cancelled and incomplete remain independent',async()=>{
    const {writer,query}=service();await insert(writer,'completed');await insert(writer,'protocol-error',{state:'failed'});await insert(writer,'incomplete',{state:'incomplete'});
    await insert(writer,'timeout',{transport:'failed'});await insert(writer,'cancelled',{transport:'cancelled'});await insert(writer,'http-error',{status:503});
    const snapshot=await query.getDashboardStats(base,base+60000,'minute');
    expect(snapshot.timeSeries).toEqual([expect.objectContaining({totalRequests:6,successRequests:1,failedRequests:3,requestCounts:{running:0,succeeded:1,failed:3,cancelled:1,incomplete:1,unconfirmed:0}})]);
    expect(snapshot.upstreams).toEqual([expect.objectContaining({unit:'attempt',totalRequests:6,successRequests:3,failedRequests:2,status2xx:5,status5xx:1,failed2xx:1,successRate:60,failureRate:40,cancelledRequests:1})]);
    expect(await query.getStats(base,base+60000)).toMatchObject({totalRequests:6,successRequests:1,failedRequests:3});
    expect(await query.getUpstreamFailureStats(base,base+60000)).toMatchObject([{failedRequests:2}]);
    expect(await query.getUpstreamStatusCodeStats(base,base+60000)).toMatchObject([{status2xx:5,failed2xx:1}]);
    const clock=spyOn(Date,'now').mockReturnValue(base+60000);try{
      const handler=new StatsHandler(query);expect(await(await handler.getSnapshot()).json()).toMatchObject({successRate:20,failureRate:60});
      const dto=await(await handler.getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'))).json();
      expect(dto.history.successRate.at(-1)).toBe(20);expect(dto.history.failureRate.at(-1)).toBe(60);
    }finally{clock.mockRestore();}
  });
  test('request rates exclude cancelled and running while retaining incomplete and unconfirmed',async()=>{
    const {writer,query}=service();const handler=new StatsHandler(query);const clock=spyOn(Date,'now').mockReturnValue(base+60000);
    try{
      expect(await(await handler.getSnapshot()).json()).toMatchObject({successRate:null});
      const empty=await(await handler.getHistoryV2(new Request('http://localhost/api/stats/history/v2?range=1h'))).json();
      expect(empty.successRate).toHaveLength(60);expect(empty.successRate.every((value:unknown)=>value===null)).toBeTrue();expect(empty.failureRate).toEqual(empty.successRate);
      await insert(writer,'cancel',{state:'cancelled'});
      writer.beginRequest(logInit('running'));await writer.flush();
      expect(await(await handler.getSnapshot()).json()).toMatchObject({successRate:null,failureRate:null,totalRequests:2});
      const excluded=await(await handler.getHistoryV2(new Request('http://localhost/api/stats/history/v2?range=1h'))).json();
      expect(excluded.successRate.at(-1)).toBeNull();expect(excluded.failureRate.at(-1)).toBeNull();
      await insert(writer,'partial',{state:'incomplete'});writer.beginRequest(logInit('unknown'));writer.patchTransport(httpTransport('unknown'));writer.writeSemantic(closedObservation('unknown',undefined,'lost'));await writer.flush();
      expect(await(await handler.getSnapshot()).json()).toMatchObject({successRate:0});
      const other=await(await handler.getHistoryV2(new Request('http://localhost/api/stats/history/v2?range=1h'))).json();expect(other.requests.at(-1)).toBe(4);expect(other.successRate.at(-1)).toBe(0);expect(other.failureRate.at(-1)).toBe(0);
      await insert(writer,'success');expect(await(await handler.getSnapshot()).json()).toMatchObject({successRate:33.33333333333333});
      const history=await(await handler.getHistoryV2(new Request('http://localhost/api/stats/history/v2?range=1h'))).json();expect(history.successRate.at(-1)).toBeCloseTo(33.3333,4);expect(history.failureRate.at(-1)).toBe(0);
      expect(history.successRate.slice(0,-1).every((value:unknown)=>value===null)).toBeTrue();expect(history.failureRate.slice(0,-1).every((value:unknown)=>value===null)).toBeTrue();
    }finally{clock.mockRestore();}
  });
  test('distribution filters preserve full native attempt totals without treating cancellation as failure',async()=>{
    const {writer,query}=service();await insert(writer,'ok');await insert(writer,'failed',{transport:'failed'});await insert(writer,'cancel',{transport:'cancelled'});
    for(const [type,count] of [['all',3],['success',1],['failure',1]] as const)expect(await query.getUnifiedUpstreamStats(base,base+60000,type)).toEqual([
      expect.objectContaining({count,totalRequests:3,successRequests:1,failedRequests:1,successRate:50,failureRate:50,cancelledRequests:1,transportCounts:{pending:0,completed:1,failed:1,cancelled:1,unknown:0}})]);
  });
  test('excludes pending and cancelled attempts without losing traffic or double-counting a cancellation',async()=>{
    const {writer,query}=service();
    attempt(writer,'cancelled-http','request',200,'cancelled');
    for(const [id,protocolOutcome] of [['pending',undefined],['cancelled-pending','cancelled']] as const){
      writer.writeAttempt({scope:'request',revision:1,requestId:id,accessId:'request',recordKind:'attempt',timestamp:base,
        method:'GET',path:'/test',duration:10,status:null,transportType:'http',transportOutcome:'pending',protocolOutcome,upstream:target});
    }
    await writer.flush();
    expect((await query.getDashboardStats(base,base+60000,'minute')).upstreams).toMatchObject([{
      totalRequests:3,percentage:100,successRequests:0,failedRequests:0,cancelledRequests:2,pendingAttempts:1,successRate:null,failureRate:null,
    }]);
    attempt(writer,'success','request',200);await writer.flush();
    expect((await query.getDashboardStats(base,base+60000,'minute')).upstreams).toMatchObject([{
      totalRequests:4,successRequests:1,cancelledRequests:2,successRate:100,failureRate:0,
    }]);
    writer.writeAttempt({scope:'request',revision:1,requestId:'failed-pending',accessId:'request',recordKind:'attempt',timestamp:base,
      method:'GET',path:'/test',duration:10,status:502,transportType:'http',transportOutcome:'pending',upstream:target});
    await writer.flush();
    expect((await query.getDashboardStats(base,base+60000,'minute')).upstreams).toMatchObject([{
      pendingAttempts:1,transportCounts:{pending:3},failedRequests:1,successRate:50,failureRate:50,
    }]);
  });
  test('uses HTTP protocol completion with cancelled but not unknown transport',async()=>{
    const {writer,query}=service();
    for(const transportOutcome of ['cancelled','unknown'] as const){
      writer.writeAttempt({scope:'request',revision:1,requestId:transportOutcome,accessId:'request',recordKind:'attempt',timestamp:base,
        method:'GET',path:'/test',duration:10,status:200,transportType:'http',transportOutcome,protocolOutcome:'completed',upstream:target});
      await writer.flush();
      const {upstreams}=await query.getDashboardStats(base,base+60000,'minute');
      expect(upstreams).toMatchObject([{successRequests:1,failedRequests:0,cancelledRequests:0,
        successRate:transportOutcome==='cancelled'?100:50,failureRate:0,transportCounts:{cancelled:1}}]);
    }
  });
  test('a retried request counts once while its distinct native attempts retain their original statuses',async()=>{
    const {writer,query,db}=service();writer.beginRequest(logInit('chain',{startedAt:base}));
    attempt(writer,'first','chain',503,'cancelled');attempt(writer,'last','chain',200,'completed','https://fallback.example');
    writer.patchTransport(httpTransport('chain','completed',200,base+20));writer.writeSemantic(closedObservation('chain'));await writer.flush();
    const snapshot=await query.getDashboardStats(base,base+60000,'minute');expect(snapshot.timeSeries[0]).toMatchObject({totalRequests:1,successRequests:1,failedRequests:0});
    expect(snapshot.upstreams.reduce((sum,row)=>sum+row.totalRequests,0)).toBe(2);expect(snapshot.upstreams.reduce((sum,row)=>sum+row.failedRequests,0)).toBe(1);
    expect(snapshot.upstreams.find(row=>row.upstream===target)).toMatchObject({failedRequests:1,status5xx:1,transportCounts:{cancelled:1}});
    expect(db.query('SELECT status,transport_outcome FROM access_logs WHERE request_id=?').get('first')).toEqual({status:503,transport_outcome:'cancelled'});
  });
  test('half-open windows exclude boundaries and unforwarded failures from upstream attempts without dropping upstreams',async()=>{
    const {writer,query}=service();await insert(writer,'before',{timestamp:base-1});await insert(writer,'end',{timestamp:base+60000});await insert(writer,'no-upstream',{status:401,upstream:null});
    for(let index=0;index<12;index++)await insert(writer,`upstream-${index}`,{upstream:`https://upstream-${index}.example`});
    const snapshot=await query.getDashboardStats(base,base+60000,'minute');expect(snapshot.timeSeries[0]).toMatchObject({totalRequests:13,failedRequests:1});
    expect(snapshot.upstreams).toHaveLength(12);expect(snapshot.upstreams.reduce((sum,row)=>sum+row.totalRequests,0)).toBe(12);
  });
  test('panel reads share one transaction and the next snapshot observes an independent writer',async()=>{
    const {writer,query,path,db}=service();db.run('PRAGMA journal_mode=WAL');await insert(writer,'first');await insert(writer,'second');const other=new Database(path);
    const original=db.query.bind(db);let deleted=false;
    const interception=spyOn(db,'query').mockImplementation((sql:string)=>{
      if(!deleted&&sql.includes('COALESCE(attempt_upstream,upstream) AS target')){
        expect(db.inTransaction).toBeTrue();
        expect(other.run('DELETE FROM access_logs WHERE request_id IN (?,?)','second','second-attempt').changes).toBe(2);deleted=true;
      }
      return original(sql);
    });
    try{const snapshot=await query.getDashboardStats(base,base+60000,'minute');expect(deleted).toBeTrue();expect(snapshot.timeSeries[0].totalRequests).toBe(2);expect(snapshot.upstreams[0].totalRequests).toBe(2);
      const next=await query.getDashboardStats(base,base+60000,'minute');expect(next.timeSeries[0].totalRequests).toBe(1);expect(next.upstreams[0].totalRequests).toBe(1);}
    finally{interception.mockRestore();other.close();}
  },STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);
  test('groups recorded route targets with bounded results and keeps missing routes separate', async () => {
    const { writer, query } = service();
    const end = base + 60_000;
    const clock = spyOn(Date, 'now').mockReturnValue(end);
    try {
      const facts = [
        ['/a', 200, 'completed'], ['/a', 503, 'completed'], ['/a', 200, 'cancelled'], ['/a', null, 'pending'],
        ['/b', 200, 'completed'], ['/c', 200, 'completed'], [undefined, 200, 'completed'], ['', 200, 'completed'],
      ] as const;
      for (const [i, [routePath, status, transportOutcome]] of facts.entries()) {
        writer.writeAttempt({ scope: 'request', revision: 1, requestId: `topology-attempt-${i}`,
          timestamp: base, method: 'GET', path: '/test', duration: 10, status, transportType: 'http',
          transportOutcome, routePath, upstream: target });
      }
      await writer.flush();
      const rows = [
        { routePath: '/a', upstream: target, totalAttempts: 4, successAttempts: 1, failedAttempts: 1,
          cancelledAttempts: 1, pendingAttempts: 1, successRate: 50, failureRate: 50 },
        ...['/b', '/c'].map(routePath => ({ routePath, upstream: target, totalAttempts: 1, successAttempts: 1,
          failedAttempts: 0, cancelledAttempts: 0, pendingAttempts: 0, successRate: 100, failureRate: 0 })),
      ];
      expect(await query.getRouteUpstreamAttempts(base, end, 2)).toEqual({ rows: rows.slice(0, 2), truncated: true, limit: 2, unattributedAttempts: 2 });
      expect(await query.getRouteUpstreamAttempts(base, end, 3)).toEqual({ rows, truncated: false, limit: 3, unattributedAttempts: 2 });
      const request = new Request('http://localhost/api/stats/dashboard?range=1h');
      const response = await new StatsHandler(query).getDashboard(request);
      expect(response.status).toBe(200);
      expect((await response.json()).routeUpstreams).toEqual({ rows, truncated: false, limit: 500, unattributedAttempts: 2 });
    } finally { clock.mockRestore(); }
  });
  test('dashboard declares independent units and six-state rates do not hide cancelled requests among errors',async()=>{
    const {writer,query}=service();await insert(writer,'ok',{timestamp:Date.now()-1000});await insert(writer,'cancel',{timestamp:Date.now()-1000,transport:'cancelled'});
    const response=await new StatsHandler(query).getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'));const dto=await response.json();
    expect(response.status).toBe(200);expect(dto.endTime-dto.startTime).toBe(3600000);expect(dto.units).toEqual({history:'request',upstreams:'upstream_attempt'});
    expect(dto.history.requests.reduce((sum:number,n:number)=>sum+n,0)).toBe(2);expect(dto.history.errors.reduce((sum:number,n:number)=>sum+n,0)).toBe(0);
    expect(dto.history.requestCounts.cancelled.reduce((sum:number,n:number)=>sum+n,0)).toBe(1);
    expect(dto).toMatchObject({successRate:100,failureRate:0,requestCounts:{cancelled:1}});
    const active=dto.history.requests.findIndex((count:number)=>count>0);expect(dto.history.successRate[active]).toBe(100);expect(dto.history.failureRate[active]).toBe(0);
    expect(dto.upstreams[0]).toMatchObject({successRate:100,failureRate:0,cancelledRequests:1,transportCounts:{cancelled:1}});
  });
  test('aggregates topology evidence across plugin dispatch, native edges, activity-only recency and client addresses', async () => {
    const { writer, query } = service();
    const end = base + 120_000;
    const clock = spyOn(Date, 'now').mockReturnValue(end);
    try {
      writer.recordTopologyEdges([
        { timestamp: base + 1_000, fromId: 'route:r-agy', toId: 'route:r-openai', edgeKind: 'route_route', pluginName: 'agy-router', outcome: 'succeeded', durationMs: 120 },
        { timestamp: base + 15_000, fromId: 'route:r-agy', toId: 'route:r-openai', edgeKind: 'route_route', pluginName: 'agy-router', outcome: 'failed', durationMs: 280 },
        { timestamp: base + 65_000, fromId: 'route:r-agy', toId: 'route:r-openai', edgeKind: 'route_route', pluginName: 'agy-router', outcome: 'cancelled', durationMs: 50 },
        { timestamp: base + 65_000, fromId: 'route:r-openai', toId: 'service:svc-oai', edgeKind: 'route_service', outcome: 'succeeded', durationMs: 90 },
        // Activity proves an edge was seen: it refreshes only last_seen_at and adds no request or latency.
        { timestamp: base + 100_000, fromId: 'route:r-agy', toId: 'route:r-openai', edgeKind: 'route_route', pluginName: 'agy-router', outcome: 'activity', durationMs: 700 },
        { timestamp: base + 110_000, fromId: 'route:r-openai', toId: 'service:svc-activity', edgeKind: 'route_service', outcome: 'activity', durationMs: 0 },
        { timestamp: base + 111_000, fromId: 'client:203.0.113.7', toId: 'route:r-agy', edgeKind: 'client_route', outcome: 'succeeded', durationMs: 12 },
      ]);
      await writer.flush();
      const response = await new StatsHandler(query).getDashboard(new Request('http://localhost/api/stats/dashboard?range=1h'));
      expect(response.status).toBe(200);
      const dto = await response.json();
      expect(dto.topologyEdges).toEqual({
        limit: 1000,
        truncated: false,
        rows: [
          {
            fromId: 'client:203.0.113.7',
            toId: 'route:r-agy',
            edgeKind: 'client_route',
            pluginName: '',
            totalCount: 1,
            successCount: 1,
            failedCount: 0,
            cancelledCount: 0,
            avgDurationMs: 12,
            failureRate: 0,
            lastSeenAt: base + 111_000,
          },
          {
            fromId: 'route:r-openai',
            toId: 'service:svc-activity',
            edgeKind: 'route_service',
            pluginName: '',
            totalCount: 0,
            successCount: 0,
            failedCount: 0,
            cancelledCount: 0,
            avgDurationMs: 0,
            failureRate: null,
            lastSeenAt: base + 110_000,
          },
          {
            fromId: 'route:r-agy',
            toId: 'route:r-openai',
            edgeKind: 'route_route',
            pluginName: 'agy-router',
            totalCount: 3,
            successCount: 1,
            failedCount: 1,
            cancelledCount: 1,
            avgDurationMs: 150,
            failureRate: 50,
            lastSeenAt: base + 100_000,
          },
          {
            fromId: 'route:r-openai',
            toId: 'service:svc-oai',
            edgeKind: 'route_service',
            pluginName: '',
            totalCount: 1,
            successCount: 1,
            failedCount: 0,
            cancelledCount: 0,
            avgDurationMs: 90,
            failureRate: 0,
            lastSeenAt: base + 65_000,
          },
        ],
      });
    } finally { clock.mockRestore(); }
  });
});
