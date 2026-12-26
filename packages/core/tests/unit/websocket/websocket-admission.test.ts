import { afterEach, expect, test } from 'bun:test';
import { WorkerRequestAdmission, setWorkerAdmissionSession } from '../../../src/data-admission/worker';
const base={requestId:'req',principal:{domain:'data',keyId:'key',credentialVersion:1},routeId:'route',serviceId:null};
const input={attemptId:'attempt',upstreamId:'up',url:'https://api.openai.com/v1/responses',model:null,body:undefined,transport:'websocket' as const};
afterEach(()=>setWorkerAdmissionSession(null));
test('WebSocket inspect rejects a required body when the handshake body is absent',async()=>{
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);return {policyVersion:1,requirements:{'key-access':{request:'json-read'}}};}});
  const admission=new WorkerRequestAdmission([],base,async()=>{throw Error('unexpected budget call');});
  await expect(admission.inspect(input,new AbortController().signal)).rejects.toMatchObject({status:422,code:'websocket_body_rules_unsupported'});
  expect(calls).toEqual(['inspect']);
});
test('WebSocket prepare rejects a required body when the handshake body is absent',async()=>{
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);return {policyVersion:1,requirements:{'key-access':{request:'json-read'}}};}});
  const admission=new WorkerRequestAdmission([],base,async()=>{throw Error('unexpected budget call');});
  await expect(admission.prepare(input,new AbortController().signal)).rejects.toMatchObject({status:422,code:'websocket_body_rules_unsupported'});
  expect(calls).toEqual(['inspect']);
});

test('WebSocket handshake skips optional body and releases the original grant',async()=>{
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);return operation==='inspect'?{policyVersion:1,requirements:{budget:{request:'json-if-present'}}}:{version:1,principal:base.principal,snapshots:{budget:{}}};}});
  const admission=new WorkerRequestAdmission([{pluginName:'budget',prepareAdmissionAttempt:async ({body})=>{
    expect(body).toBeUndefined();
    return {};
  }}],base,async()=>{throw Error('unexpected budget call');});
  await admission.prepare(input,new AbortController().signal);await admission.release();
  expect(calls).toEqual(['inspect','preview','admit','release']);
});
test('WS generation passes its JSON to admission even with a required body',async()=>{
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);return operation==='inspect'?{policyVersion:1,requirements:{'key-access':{request:'json-read'}}}:{version:1,principal:base.principal,snapshots:{budget:{}}};}});
  const body = { model: 'external', input: 'hello' };
  const admission=new WorkerRequestAdmission([{pluginName:'budget',prepareAdmissionAttempt:async input=>{
    expect(input.body).toEqual(body);
    return {};
  }}],base,async()=>{throw Error('unexpected budget call');});
  await admission.prepare({...input,model:body.model,body},new AbortController().signal);
  await admission.release();
  expect(calls).toEqual(['inspect','preview','admit','release']);
});
test('WS metering targets a logical response while reusing the handshake grant', async () => {
  const calls: Array<{ operation: string; payload: unknown }> = [];
  const grant = { requestId: base.requestId, version: 1, principal: base.principal, snapshots: { budget: {} } };
  const observedMetering = { requestId: 'response', attemptId: 'response-attempt', routeId: base.routeId, upstreamId: input.upstreamId,
    provider: 'openai', inputSource: 'official', outputSource: 'official', inputAuthority: 'official', outputAuthority: 'official',
    complete: true, observationIncomplete: false, outcome: 'completed', finishedAtMs: 1, settlementVersion: 1 } as const;
  setWorkerAdmissionSession({ admission: async (operation, payload) => {
    calls.push({ operation, payload });
    if (operation === 'inspect') return { policyVersion: 1, requirements: {} };
    return operation === 'observed-attempt' ? { ...grant, requestId: observedMetering.requestId } : grant;
  } });
  const admission = new WorkerRequestAdmission([{
    pluginName: 'budget', prepareAdmissionAttempt: async input => {
      if (input.observedMetering) {
        expect(input.observedMetering).toBe(observedMetering);
        expect(input.target).toMatchObject({ requestId: 'response', attemptId: 'response-attempt', principal: base.principal });
      }
      return {};
    },
  }], base, async () => { throw new Error('unexpected budget call'); });
  const signal = new AbortController().signal;
  await admission.prepare(input, signal);
  await admission.prepare({ ...input, attemptId: observedMetering.attemptId, body: { model: 'model' }, observedMetering }, signal);
  await admission.release();
  expect(calls.map(call => call.operation)).toEqual(['inspect', 'preview', 'admit', 'observed-attempt', 'release']);
  expect(calls[3]!.payload).toMatchObject({ connectionId: base.requestId, target: { requestId: 'response', attemptId: 'response-attempt' } });
  expect(calls[4]!.payload).toEqual({ requestId: base.requestId });
});
test('preparation inspection authorizes WS generation without creating a grant or invoking budget hooks',async()=>{
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);return {policyVersion:1,requirements:{budget:{request:'json-if-present'}}};}});
  const admission=new WorkerRequestAdmission([{pluginName:'budget',prepareAdmissionAttempt:async()=>{throw Error('must not reserve');}}],base,async()=>{throw Error('must not debit');});
  await admission.inspect({...input,body:{model:'m'}},new AbortController().signal);
  await admission.release();expect(calls).toEqual(['inspect','authorize']);
});
test('inspection propagates access denial without planning or granting',async()=>{
  const {DataAdmissionError}=await import('../../../src/data-admission/errors');
  const calls:string[]=[];
  setWorkerAdmissionSession({admission:async operation=>{calls.push(operation);throw new DataAdmissionError(403,'scope_denied');}});
  const admission=new WorkerRequestAdmission([],base,async()=>undefined);
  await expect(admission.inspect(input,new AbortController().signal)).rejects.toMatchObject({status:403,code:'scope_denied'});
  await admission.release();expect(calls).toEqual(['inspect']);
});
test('access-only inspection authorizes the resolved model at the inspected version without budget or grant',async()=>{
  const calls:{operation:string;payload:any}[]=[];
  setWorkerAdmissionSession({admission:async(operation,payload)=>{
    calls.push({operation,payload});return operation==='inspect'?{policyVersion:7,principal:base.principal,stripCarriers:[],requirements:{}}:{policyVersion:7};
  }});
  const admission=new WorkerRequestAdmission([{pluginName:'model',resolveAdmissionModel:()=> 'mapped-model',prepareAdmissionAttempt:async()=>{throw Error('budget must not run');}}],base,async()=>{throw Error('budget RPC must not run');});
  await admission.inspect({...input,model:'client-model'},new AbortController().signal);
  await admission.release();
  expect(calls.map(call=>call.operation)).toEqual(['inspect','authorize']);
  expect(calls[0].payload.model).toBe('mapped-model');
  expect(calls[1].payload).toMatchObject({version:7,target:{model:'mapped-model',routeId:base.routeId}});
});
