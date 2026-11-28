import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
const { dataPlaneAccessDb } = dataPlaneRuntime;
const { setWorkerAdmissionSession } = await import('../../../src/data-admission/worker');
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { basename } from 'node:path';
import { registerRequestLogs } from '../../helpers/request-log';
import type { AppConfig } from '@jeffusion/bungee-types';
import { createLogGateway,logInit } from '../../helpers/request-log-facts';
import { LogQueryService,type LogEntry } from '../../../src/api/logs';

import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';
import type { WorkerRateLimitHttpProvider } from '../../../src/config-worker/rate-limit-provider';
const { setWorkerRateLimitClient } = await import('../../../src/config-worker/rate-limit-provider');

setDefaultTimeout(STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

const phaseDiagnosticsEnabled = process.env.BUNGEE_TEST_PHASE_DIAGNOSTICS === '1';

function logPhase(phase: string, startedAt: number, details?: string): void {
  if (!phaseDiagnosticsEnabled) return;
  const suffix = details ? ` ${details}` : '';
  console.log(`[bungee-test-phase] phase=${phase} elapsed_ms=${(performance.now() - startedAt).toFixed(1)}${suffix}`);
}

const { handleRequest } = await import('../../../src/worker/request/handler');
const { createGatewayHooks, runWithGatewayHooks } = await import('../../../src/gateway/runtime');
const gatewayHooks = createGatewayHooks();
registerRequestLogs(gatewayHooks);
let accessLogWriter: typeof import('../../../src/logger/access-log-writer').accessLogWriter;
const paths: string[] = [];
let gateway:Awaited<ReturnType<typeof createLogGateway>>;
let currentConfig:AppConfig={routes:[]};
let currentRuntime:{servingRevision?:number}|undefined;
const settled=new Map<string,()=>void>();

beforeAll(async () => {
  const startedAt = performance.now();
  logPhase('beforeAll:start', startedAt);

  ({ accessLogWriter } = await import('../../../src/logger/access-log-writer'));
  accessLogWriter.setProjectionSink(entry=>settled.get(entry.path)?.());
  gateway=await createLogGateway(accessLogWriter,(request,ownerId)=>runWithGatewayHooks(gatewayHooks,()=>handleRequest(request,currentConfig,{...currentRuntime,logging:{accessLogWriter,ownerId}})));
  logPhase('beforeAll:done', startedAt);
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

afterEach(async () => {
  const startedAt = performance.now();
  logPhase('afterEach:start', startedAt);
  const flushStartedAt = performance.now();
  logPhase('flush:start', flushStartedAt);
  await accessLogWriter.flush();
  logPhase('flush:done', flushStartedAt);
  const db = accessLogWriter.getDatabase();
  const deleteStartedAt = performance.now();
  logPhase('delete:start', deleteStartedAt);
  const pathsToDelete = paths.splice(0);
  for (const path of pathsToDelete) {
    db.prepare('DELETE FROM request_log_facts WHERE request_id IN (SELECT request_id FROM access_logs WHERE path=?)').run(path);
    db.prepare('DELETE FROM access_logs WHERE path = ?').run(path);
  }
  logPhase('delete:done', deleteStartedAt, `count=${pathsToDelete.length}`);
  logPhase('afterEach:done', startedAt);
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

function pathFor(name: string): string {
  const path = `/stats-root-${name}-${crypto.randomUUID()}`;
  paths.push(path);
  return path;
}

async function request(
  path: string,
  config: AppConfig,
  expectedStatus: number,
  init?: RequestInit,
  runtimeContext?: { servingRevision?: number },
): Promise<LogEntry[]> {
  currentConfig=config;currentRuntime=runtimeContext;
  let timeout:ReturnType<typeof setTimeout>;
  const terminal=new Promise<void>((resolve,reject)=>{settled.set(path,resolve);timeout=setTimeout(()=>reject(new Error(`request did not settle: ${path}`)),3000);});
  try{
  const id=expectedStatus===401?crypto.randomUUID():undefined;
   if(id)accessLogWriter.beginRequest(logInit(id,{ownerId:gateway.ownerId,startedAt:Date.now(),path,method:init?.method??'GET',
     input:{capture:{state:'empty'},contentRef:{state:'empty'},nativeRef:{state:'empty'},projection:'complete'},
     output:{capture:{state:'unavailable',reason:'not_captured'},contentRef:{state:'unavailable',reason:'not_captured'},
       nativeRef:{state:'unavailable',reason:'not_captured'},projection:'partial'}}));
  const response=await fetch(`http://127.0.0.1:${id?gateway.workerPort:gateway.port}${path}`,{...init,redirect:'manual'});
  expect(response.status).toBe(expectedStatus);
  if(expectedStatus===401)expect(await response.json()).toEqual({error:'unauthorized'});else await response.arrayBuffer();
  if(id)accessLogWriter.patchTransport({revision:1,requestId:id,ownerId:gateway.ownerId,transport:{transportType:'http',httpStatus:response.status,outcome:'completed',observedAt:Date.now()}});
  await accessLogWriter.flush();await terminal;
  return (await new LogQueryService(accessLogWriter.getDatabase()).query({path})).data;
  }finally{clearTimeout(timeout!);settled.delete(path);}
}

afterAll(async () => {
  await gateway.stop();
  setWorkerRateLimitClient(null);
});

describe('root final access logging', () => {
  test('persists exactly one root final for route/auth/direct/redirect/CORS/no-upstream responses', async () => {
    const startedAt = performance.now();
    logPhase('test:start', startedAt);
    const cases: Array<{ name: string; config: AppConfig; init?: RequestInit; status: number; state:'succeeded'|'failed' }> = [
      { name: '404', config: { routes: [] }, status: 404, state:'failed' },
      {
        name: '401',
        config: { routes: [{ path: '/stats-root-401', endpoints: [] }] },
        init: { headers: { Authorization: 'Bearer wrong' } },
        status: 401,
        state:'failed',
      },
      {
        name: 'direct',
        config: { routes: [{ path: '/stats-root-direct', endpoints: [], direct_response: { enabled: true, status: 200 } }] },
        status: 200,
        state:'succeeded',
      },
      {
        name: 'redirect',
        config: { routes: [{ path: '/stats-root-redirect', endpoints: [], redirect: { enabled: true, url: 'https://example.com' } }] },
        status: 302,
        state:'succeeded',
      },
      {
        name: 'cors',
        config: { routes: [{ path: '/stats-root-cors', endpoints: [], cors: { enabled: true, allowed_origins: ['*'] } }] },
        init: { method: 'OPTIONS', headers: { Origin: 'https://example.com' } },
        status: 204,
        state:'succeeded',
      },
      {
        name: 'no-upstream',
        config: { routes: [{ path: '/stats-root-no-upstream', endpoints: [] }] },
        status: 500,
        state:'failed',
      },
    ];

    for (const testCase of cases) {
      const path = pathFor(testCase.name);
      // With admission enabled, an unsigned worker request must fail before upstream selection.
      if (testCase.status === 401) setWorkerAdmissionSession({ admission: async () => {
        throw new Error('unsigned request must not reach admission RPC');
      } });
      let rows: LogEntry[];
      try { rows = await request(path, testCase.config, testCase.status, testCase.init); }
      finally { setWorkerAdmissionSession(null); }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: testCase.status,
        result:{state:testCase.state},transport:{outcome:'completed',httpStatus:testCase.status},
      });
      expect(rows[0].upstream).toBeUndefined();
      logPhase('test:case-done', startedAt, `scenario=${testCase.name}`);
    }

    const rateLimitConfig: AppConfig = {
      routes: [{
        path: '/stats-root-429',
        id: crypto.randomUUID(),
        endpoints: [],
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: '{{ method }}' },
      }],
    };
    let debitCount = 0;
    const fakeRateLimitProvider: WorkerRateLimitHttpProvider = {
      client: {} as WorkerRateLimitHttpProvider['client'],
      async debit() {
        debitCount += 1;
        return debitCount === 1
          ? { allowed: true, reason: 'consumed', retry_after_ms: 0 }
          : { allowed: false, reason: 'rate_limited', retry_after_ms: 1_000 };
      },
      dispose() {},
    };
    setWorkerRateLimitClient(fakeRateLimitProvider);

    try {
      await request(pathFor('429-first'), rateLimitConfig, 500, undefined, { servingRevision: 1 });
      logPhase('test:case-done', startedAt, 'scenario=429-first');
      const rateLimitedRows = await request(pathFor('429-second'), rateLimitConfig, 429, undefined, { servingRevision: 1 });
      expect(rateLimitedRows).toHaveLength(1);
      expect(debitCount).toBe(2);
      logPhase('test:case-done', startedAt, 'scenario=429-second');
    } finally {
      setWorkerRateLimitClient(null);
    }

    expect(basename(dataPlaneAccessDb)).toBe('access.db');
    logPhase('test:assertions-done', startedAt);
  }, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
