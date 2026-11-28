import type { ContentView, LogRequestInit, LogSemanticFact, LogTerminalCandidate, LogTransportPatch } from '../../src/gateway/request-log-contracts';
import type { RequestLogFactWriter } from '../../src/gateway/request-log-contracts';
import type { IngressPublicListenerOptions } from '../../src/public-listener/listener';

export const pendingContent = (): ContentView => ({ capture: { state: 'pending' }, projection: 'complete', contentRef: { state: 'pending' }, nativeRef: { state: 'pending' } });
export const logOwner=(index:number)=>`10000000-0000-4000-8000-${index.toString(16).padStart(12,'0')}:20000000-0000-4000-8000-${index.toString(16).padStart(12,'0')}`;
export function logInit(requestId: string, extra: Partial<LogRequestInit> = {}): LogRequestInit {
  return { scope:'request', requestId, accessId: requestId, ownerId: logOwner(1), transportType: 'http', startedAt: 60000,
    method: 'POST', path: '/test', input: pendingContent(), output: pendingContent(), ...extra };
}
export function logBinding(requestId: string, ownerId = logOwner(1), observationOwnerId = logOwner(2)) {
  return { requestId, ownerId, observationOwnerId };
}
export function httpTransport(requestId: string, outcome: 'pending'|'completed'|'failed'|'cancelled'|'unknown' = 'completed', status: number | null = 200, observedAt = 60020): LogTransportPatch {
  return { revision:outcome==='pending'?1:2, requestId, ownerId: logOwner(1), transport: { transportType: 'http', httpStatus: status, outcome, observedAt,
    ...(outcome === 'cancelled' ? { code: 'client_cancelled' } : {}) } };
}
export function closedObservation(requestId: string, candidate?: LogTerminalCandidate, observation: 'complete'|'lost' = 'complete'): LogSemanticFact {
  return { ...logBinding(requestId), revision:2, kind: 'closed', observation, observationEndedAt: 60015,
    ...(candidate ? { claim: { protocol: 'responses', operation: 'response.create', requireTerminal: true }, candidate } : {}) };
}

/** Real ingress transport and signed worker identity for SQLite/API integration fixtures. */
export async function createLogGateway(writer:RequestLogFactWriter,handle:(request:Request,observationOwnerId:string)=>Response|Promise<Response>,authenticate?:IngressPublicListenerOptions['authenticate']) {
  const { createIngressPublicListener }=await import('../../src/public-listener');
  const { restoreWorkerTransportRequest }=await import('../../src/config-worker/private-transport');
  const { TEST_WORKER_TRANSPORT_SECRET }=await import('../fixtures/config-worker-private-transport');
  const { servingWorker,localAdmissionSelector }=await import('../fixtures/public-listener');
  const ownerId=`${crypto.randomUUID()}:${crypto.randomUUID()}`;
  let observationOwnerId:string;
  const worker=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
    const restored=restoreWorkerTransportRequest(request,TEST_WORKER_TRANSPORT_SECRET);
    return handle(restored.ok?restored.request:request,observationOwnerId);
  }});
  const selected=servingWorker(0,worker.port!);
  observationOwnerId=`${selected.process.identity.worker_instance_id}:${selected.boot_nonce}`;
  const listener=createIngressPublicListener({admission:{...localAdmissionSelector(()=>selected),requestLoggingEnabled:true},
    transportSecret:TEST_WORKER_TRANSPORT_SECRET,hostname:'127.0.0.1',port:0,ownerId,requestLogWriter:writer,authenticate});
  try{listener.start();}catch(error){await worker.stop(true);throw error;}
  return {port:listener.port!,workerPort:worker.port!,ownerId,async stop(){try{await listener.stop();}finally{await worker.stop(true);}}};
}
