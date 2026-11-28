import { describe,it,expect,beforeAll,beforeEach,afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { LogQueryService } from '../../../src/api/logs';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { migrateAccessDatabase } from '../../../src/migrations/migration-manager';
import { logInit,httpTransport,closedObservation,logOwner } from '../../helpers/request-log-facts';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';

describe('stats request and attempt dimensions',()=>{
  let db:Database,writer:AccessLogWriter,query:LogQueryService;
  const root=makeCanonicalTempDir('bungee-stats-chains');
  beforeAll(()=>{db=new Database(join(root,'access.db'));migrateAccessDatabase(db);writer=new AccessLogWriter(db);query=new LogQueryService(db);});
  beforeEach(async()=>{await writer.flush();db.run('DELETE FROM access_logs');db.run('DELETE FROM request_log_facts');db.run('DELETE FROM request_log_owner_ends');});
  afterAll(async()=>{await writer.close();await rm(root,{recursive:true,force:true});});
  function begin(id:string,start:number){writer.beginRequest(logInit(id,{startedAt:start,method:'GET',path:'/api/test'}));}
  function attempt(id:string,root:string,start:number,status:number,duration:number,number:number){writer.writeAttempt({scope:'request',revision:1,requestId:id,accessId:root,parentRequestId:root,timestamp:start,method:'GET',path:'/api/test',status,duration,attemptNumber:number,recordKind:'attempt',requestType:'retry'});}
  async function end(id:string,status:number,at:number){writer.patchTransport(httpTransport(id,'completed',status,at));writer.writeSemantic(closedObservation(id));await writer.flush();}
  it('two failed attempts and a successful public response count one successful request',async()=>{
    const base=1000000;begin('chain-1',base);attempt('req-1','chain-1',base,502,60000,1);attempt('req-2','chain-1',base+1000,503,60000,2);attempt('req-3','chain-1',base+2000,200,100,3);await end('chain-1',200,base+2100);
    expect(await query.getStats(base-1,base+100000)).toMatchObject({totalRequests:1,successRequests:1,failedRequests:0});
  });
  it('all failed attempts and a failed public response count one failed request',async()=>{
    const base=2000000;begin('chain-2',base);attempt('req-4','chain-2',base,502,60000,1);attempt('req-5','chain-2',base+1000,503,60000,2);attempt('req-6','chain-2',base+2000,503,60000,3);await end('chain-2',503,base+62000);
    expect(await query.getStats(base-1,base+100000)).toMatchObject({totalRequests:1,successRequests:0,failedRequests:1});
  });
  it('two independent requests preserve distinct success and failure counts',async()=>{
    const base=3000000;begin('chain-A',base);begin('chain-B',base+1000);await end('chain-A',200,base+100);await end('chain-B',500,base+1100);
    expect(await query.getStats(base-1,base+100000)).toMatchObject({totalRequests:2,successRequests:1,failedRequests:1});
  });
  it('response time uses public request lifetime rather than attempt averages or persistence delay',async()=>{
    const base=4000000;begin('chain-3',base);attempt('req-7','chain-3',base,502,60000,1);attempt('req-8','chain-3',base+65000,503,60000,2);attempt('req-9','chain-3',base+130000,200,100,3);await end('chain-3',200,base+130100);
    expect((await query.getStats(base-1,base+200000)).avgResponseTime).toBe(130100);
  });
  it('missing final response is not guessed from the last failed attempt',async()=>{
    const base=5000000;begin('chain-4',base);attempt('req-A','chain-4',base,502,30000,1);attempt('req-B','chain-4',base+5000,503,30000,2);await writer.flush();
    expect(await query.getStats()).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{running:1}});
    writer.endOwner({ownerId:logOwner(1),endedAt:base+35000,reason:'process_exit'});await writer.flush();
    expect(await query.getStats()).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{unconfirmed:1}});
  });
  it('a request spanning buckets is assigned to its ingress start, not the final attempt',async()=>{
    const bucketA=6000000,bucketB=bucketA+60000;begin('chain-5',bucketA);attempt('req-10','chain-5',bucketA,502,30000,1);attempt('req-11','chain-5',bucketB+500,503,30000,2);await end('chain-5',503,bucketB+30500);
    const nonEmpty=(await query.getTimeSeriesStats(bucketA-1,bucketB+60000,'minute')).filter(point=>point.totalRequests>0);
    expect(nonEmpty).toHaveLength(1);expect(nonEmpty[0]).toMatchObject({timestamp:bucketA,totalRequests:1,failedRequests:1});
  });
  it('multiple buckets contain independent request-level totals',async()=>{
    const bucketA=7000000,bucketB=bucketA+60000;begin('chain-A',bucketA);begin('chain-B',bucketB);await end('chain-A',200,bucketA+100);await end('chain-B',500,bucketB+200);
    const nonEmpty=(await query.getTimeSeriesStats(bucketA-1,bucketB+60000,'minute')).filter(point=>point.totalRequests>0);
    expect(nonEmpty).toHaveLength(2);expect(nonEmpty[0]).toMatchObject({totalRequests:1,successRequests:1});expect(nonEmpty[1]).toMatchObject({totalRequests:1,failedRequests:1});
  });
  it('cancelled HTTP 200 is counted separately rather than as a failure',async()=>{
    begin('cancelled-200',8000000);writer.patchTransport(httpTransport('cancelled-200','cancelled',200,8000010));writer.writeSemantic(closedObservation('cancelled-200'));await writer.flush();
    expect(await query.getStats()).toMatchObject({totalRequests:1,successRequests:0,failedRequests:0,requestCounts:{cancelled:1}});
  });
});
