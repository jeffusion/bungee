import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
const { dataPlaneBodyLogDir, dataPlaneFileLogDir } = dataPlaneRuntime;
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import type { AppConfig, ModificationRules } from '@jeffusion/bungee-types';
import { parseLogSse } from '../helpers/request-log';
import type { ExpressionContext } from '../../src/expression-engine';
import { privateRequestHeaders } from '../../src/public-listener/headers';
import { generateWorkerTransportSecret, restoreWorkerTransportRequest } from '../../src/config-worker/private-transport';
import type { RequestLoggerDependencies } from '../../src/logger/request-logger';
import { logInit } from '../helpers/request-log-facts';


const trackedRequestIds: string[] = [];
const trackedBodyIds: string[] = [];
let accessLogWriter: typeof import('../../src/logger/access-log-writer').accessLogWriter;
let bodyStorage: import('../../src/logger/body-storage').BodyStorageManager;
let RequestLogger: typeof import('../../src/logger/request-logger').RequestLogger;
let prepareResponse: typeof import('../../src/worker/response/processor').prepareResponse;
let fileLogWriter: typeof import('../../src/logger/file-log-writer').fileLogWriter;

const baseContext: ExpressionContext = {
  headers: {},
  body: {},
  url: {
    pathname: '/v1/messages',
    search: '',
    host: 'localhost',
    protocol: 'http:',
  },
  method: 'POST',
  env: {},
};

const emptyRules: ModificationRules = {};
async function flushLogs(){await (await import('../../src/logger/body-capture')).flushBodyCaptures();await accessLogWriter.flush();}

beforeAll(async () => {

  ({ accessLogWriter } = await import('../../src/logger/access-log-writer'));
  const { BodyStorageManager } = await import('../../src/logger/body-storage');
  bodyStorage = new BodyStorageManager({}, dataPlaneBodyLogDir);
  ({ RequestLogger } = await import('../../src/logger/request-logger'));
  ({ prepareResponse } = await import('../../src/worker/response/processor'));
  ({ fileLogWriter } = await import('../../src/logger/file-log-writer'));
  accessLogWriter.setProjectionSink(entry => { void fileLogWriter.write(entry); });
});

const ownerId='00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002';
const observationOwnerId='00000000-0000-4000-8000-000000000003:00000000-0000-4000-8000-000000000004';
const accessIds=new Map<string,string>();
let identitySequence=0;
function createLogger(request:Request,dependencies:RequestLoggerDependencies){
  const accessId=`00000000-0000-4000-8000-${String(++identitySequence).padStart(12,'0')}`;
  const secret=generateWorkerTransportSecret();
  const headers=privateRequestHeaders(request,secret,undefined,{requestId:accessId,principal:{domain:'anonymous',keyId:'',credentialVersion:0},requestLog:{ownerId,observationOwnerId}});
  const restored=restoreWorkerTransportRequest(new Request('http://127.0.0.1/private',{method:request.method,headers,body:request.body}),secret);
  if(!restored.ok)throw new Error('fixture rejected');
  accessLogWriter.beginRequest(logInit(accessId,{ownerId,startedAt:Date.now(),method:request.method,path:new URL(request.url).pathname}));
  accessLogWriter.bindObservation({requestId:accessId,ownerId,observationOwnerId});
  const logger=new RequestLogger(restored.request,{accessId},{...dependencies,ownerId:observationOwnerId});
  accessIds.set(logger.getRequestId(),accessId);trackedRequestIds.push(accessId);return logger;
}
function mainId(requestId:string){return accessIds.get(requestId)??requestId;}
function record(requestId:string):any{
  const row=accessLogWriter.getDatabase().query<any,[string]>('SELECT record_json FROM access_logs WHERE request_id=?').get(mainId(requestId));
  return row?JSON.parse(row.record_json):null;
}

function createSSEBody(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function enqueueAccessLog(requestId: string): void {
  accessLogWriter.patchTransport({revision:1,requestId:mainId(requestId),ownerId,transport:{transportType:'http',httpStatus:200,outcome:'completed',observedAt:Date.now()}});
}

function getBodyFilePath(bodyId: string): string {
  return path.resolve(dataPlaneBodyLogDir, bodyId);
}

afterEach(async () => {
  await flushLogs();
  const db = accessLogWriter.getDatabase();

  for (const requestId of trackedRequestIds.splice(0)) {
    db.prepare('DELETE FROM access_logs WHERE request_id = ?').run(requestId);
    db.prepare('DELETE FROM request_log_facts WHERE request_id = ?').run(requestId);
  }

  for (const bodyId of trackedBodyIds.splice(0)) {
    const filePath = getBodyFilePath(bodyId);
    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
  }
});

describe('prepareResponse streamed logging', () => {
  test('body logging discards cancelled partial streams without blocking', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages'), { accessLogWriter, fileLogWriter, bodyStorage, bodyParser: () => parseLogSse });
    const steps = spyOn(reqLogger, 'addStep');
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);
    let cancellations = 0;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
      },
      cancel() { cancellations++; },
    }, { highWaterMark: 0 });
    const config: AppConfig = { routes: [], logging: { body: { enabled: true, max_size: 64, retention_days: 1 } } };
    const prepared = await prepareResponse(
      new Response(source, { headers: { 'content-type': 'text/event-stream' } }), emptyRules, baseContext,
      { requestId }, reqLogger, config, undefined, undefined, undefined, undefined, false, true,
    );
    reqLogger.beginTransport(200);
    const reader = (prepared.body as ReadableStream<Uint8Array>).getReader();
    expect((await reader.read()).done).toBe(false);
    const pending = reader.read();
    await reader.cancel('client disconnected');
    expect((await pending).done).toBe(true);
    expect(cancellations).toBe(1);
    await reqLogger.complete(200, { success: false });
    await flushLogs();
    const row = record(requestId);
    expect(row.output.nativeRef.state).not.toBe('available');
    expect(steps).toHaveBeenCalledWith('body_logging_incomplete', { direction: 'response', reason: 'cancelled', observer_incomplete: true });
    steps.mockRestore();
  });

  test('opaque SSE errors retain the HTTP-200 failure reason without forcing capture', async () => {
    for (const withPartialBody of [true, false]) {
      const reqLogger = createLogger(new Request('http://localhost/v1/messages'), { accessLogWriter, fileLogWriter, bodyStorage });
      const requestId = reqLogger.getRequestId();
      trackedRequestIds.push(requestId);
      let sourceController!: ReadableStreamDefaultController<Uint8Array>;
      const source = new ReadableStream<Uint8Array>({ start(controller) {
        sourceController = controller;
        if (withPartialBody) controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"id":"partial"}}\n\n'));
        else controller.error(new Error('upstream body failed'));
      } });
      const config: AppConfig = { routes: [], logging: { body: { enabled: true, max_size: 64, retention_days: 1 } } };
      const prepared = await prepareResponse(
        new Response(source, { headers: { 'content-type': 'text/event-stream' } }), emptyRules, baseContext,
        { requestId }, reqLogger, config, undefined, undefined, undefined, undefined, false, true,
      );
      reqLogger.beginTransport(200);
      const reader = (prepared.body as ReadableStream<Uint8Array>).getReader();
      if (withPartialBody) {
        expect((await reader.read()).value).toBeDefined();
        sourceController.error(new Error('upstream body failed'));
      }
      await expect(reader.read()).rejects.toThrow('upstream body failed');
      // Outcome and body updates can arrive before the final log is enqueued.
      reqLogger.updateProtocolOutcome('failed', false, 'body_limit');
      await reqLogger.complete(200, { success: false });
      accessLogWriter.patchTransport({revision:1,requestId:mainId(requestId),ownerId,transport:{transportType:'http',httpStatus:200,outcome:'failed',code:'stream_read_failed',observedAt:Date.now()}});
      await flushLogs();
      const row = record(requestId);
      expect(row).toMatchObject({ transport:{httpStatus:200,outcome:'failed'},result:{state:'failed',basis:'transport'},errorMessage:'Response stream failed (body_limit)' });
      expect(row.output.nativeRef.state).not.toBe('available');
    }
  });

  test('fills failure reasons on already persisted records without overwriting existing explanations', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages'), { accessLogWriter, fileLogWriter, bodyStorage });
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);
    await reqLogger.complete(200, { errorMessage: 'Specific upstream error' });
    reqLogger.beginTransport(200);
    await flushLogs();
    reqLogger.updateProtocolOutcome('failed', false, 'body_limit');
    await flushLogs();
    expect(record(requestId)).toMatchObject({errorMessage:'Specific upstream error'});
  });

  test('applies pending resp_body_id update when log entry is written later', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages?stream=true', { method: 'POST' }), { accessLogWriter, fileLogWriter, bodyStorage });
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);

    const expectedBodyId = `manual-${requestId}`;
    await flushLogs();
    const init=logInit(mainId(requestId),{ownerId});
    accessLogWriter.getDatabase().query('DELETE FROM access_logs WHERE request_id=?').run(mainId(requestId));
    accessLogWriter.getDatabase().query('DELETE FROM request_log_facts WHERE request_id=?').run(mainId(requestId));
    accessLogWriter.patchContent({requestId:mainId(requestId),direction:'output',content:{nativeRef:{state:'available',ref:expectedBodyId}}});
    await flushLogs();
    accessLogWriter.beginRequest(init);

    enqueueAccessLog(requestId);
    await flushLogs();

    expect(record(requestId)).toMatchObject({output:{nativeRef:{state:'available',ref:expectedBodyId}}});
  });

  test('opaque SSE beyond logging size remains byte-exact and reports incomplete', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages?stream=true', { method: 'POST' }), { accessLogWriter, fileLogWriter, bodyStorage, bodyParser: () => parseLogSse });
    const steps = spyOn(reqLogger, 'addStep');
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);
    enqueueAccessLog(requestId);

    const longSuffix = 'TAIL_END_MARKER';
    const longDeltaText = `${'x'.repeat(1024)}${longSuffix}`;
    const streamChunks: string[] = [
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_full"}}\n\n',
    ];

    for (let i = 0; i < 18; i += 1) {
      const payload = JSON.stringify({
        type: 'content_block_delta',
        index: i,
        delta: {
          text: `segment-${i}-${longDeltaText}`,
        },
      });
      streamChunks.push('event: content_block_delta\n');
      streamChunks.push(`data: ${payload}\n\n`);
    }

    streamChunks.push('data: [DONE]\n\n');


    const config: AppConfig = {
      routes: [],
      logging: {
        body: {
          enabled: true,
          max_size: 64,
          retention_days: 1,
        },
      },
    };

    const upstreamResponse = new Response(
      createSSEBody(streamChunks),
      { headers: { 'content-type': 'text/event-stream' } }
    );

    const prepared = await prepareResponse(
      upstreamResponse,
      emptyRules,
      baseContext,
      { requestId },
      reqLogger,
      config
    );

    expect(prepared.body).not.toBeNull();
    reqLogger.beginTransport(200);
    const emittedText = await new Response(prepared.body as ReadableStream<Uint8Array>).text();
    expect(emittedText.includes('event: message_start')).toBeTrue();
    expect(emittedText.includes('data: [DONE]')).toBeTrue();
    expect(emittedText.includes(longSuffix)).toBeTrue();
    expect(emittedText).toBe(streamChunks.join(''));

    await flushLogs();

    expect(record(requestId).output.nativeRef.state).not.toBe('available');
    expect(steps).toHaveBeenCalledWith('body_logging_incomplete', { direction: 'response', reason: 'size_limit', observer_incomplete: true });
    steps.mockRestore();
  });

  test('does not record streamed body when body logging is disabled', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages?stream=true', { method: 'POST' }), { accessLogWriter, fileLogWriter, bodyStorage, bodyParser: () => parseLogSse });
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);
    enqueueAccessLog(requestId);

    const config: AppConfig = {
      routes: [],
      logging: {
        body: {
          enabled: false,
          max_size: 5_120,
          retention_days: 1,
        },
      },
    };

    const upstreamResponse = new Response(
      createSSEBody([
        'event: message_start\n',
        'data: {"type":"message_start"}\n\n',
        'data: [DONE]\n\n',
      ]),
      { headers: { 'content-type': 'text/event-stream' } }
    );

    const prepared = await prepareResponse(
      upstreamResponse,
      emptyRules,
      baseContext,
      { requestId },
      reqLogger,
      config
    );

    expect(prepared.body).not.toBeNull();
    reqLogger.beginTransport(200);
    await new Response(prepared.body as ReadableStream<Uint8Array>).text();

    await flushLogs();

    expect(record(requestId).output.nativeRef.state).not.toBe('available');
  });

  test('keeps gateway rejection separate from upstream HTTP and protocol evidence in SQLite and file logs', async () => {
    const reqLogger = createLogger(new Request('http://localhost/v1/messages'), { accessLogWriter, fileLogWriter, bodyStorage });
    const requestId = reqLogger.getRequestId();
    trackedRequestIds.push(requestId);

    reqLogger.recordExecutionCause({kind:'rejected',code:'conversion_failed'});
    await reqLogger.complete(502, {
      success: false,
    });
    reqLogger.beginTransport(502);
    accessLogWriter.patchTransport({revision:1,requestId:mainId(requestId),ownerId,transport:{transportType:'http',httpStatus:502,outcome:'completed',observedAt:Date.now()}});
    accessLogWriter.writeSemantic({revision:1,requestId:mainId(requestId),ownerId,observationOwnerId,kind:'closed',observation:'complete',observationEndedAt:Date.now(),
      executionCause:reqLogger.getExecutionCause()});
    await flushLogs();
    expect(record(requestId)).toMatchObject({result:{state:'failed',basis:'gateway',code:'conversion_failed'},transport:{httpStatus:502,outcome:'completed'}});
    expect(reqLogger.getUpstreamResponse()).toBeUndefined();
    const attempt = accessLogWriter.getDatabase().query<{status:number|null;protocol_outcome:string|null;protocol_code:string|null},[string]>(
      "SELECT status, protocol_outcome, protocol_code FROM access_logs WHERE request_id=? AND record_kind='attempt'").get(requestId);
    expect(attempt).not.toBeNull();
    expect(attempt).toEqual({status:null,protocol_outcome:null,protocol_code:null});

    await fileLogWriter.flush();
    const filePath = path.join(dataPlaneFileLogDir, `access-${new Date().toISOString().split('T')[0]}.log`);
    const entries = (await fs.promises.readFile(filePath, 'utf8'))
      .trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(entries.find(entry => entry.requestId === mainId(requestId))).toMatchObject({result:{state:'failed',basis:'gateway',code:'conversion_failed'}});
  });
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
