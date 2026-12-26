import { ANONYMOUS_PRINCIPAL } from '../plugin-extensions';
import { selectedObservationOwner, type ForwardPublicRequestOptions } from './forwarding';
import type { TrustedDataIdentity } from '../config-worker/private-transport';
import { privateRequestHeaders } from './headers';
import { validateWebSocketRequest, type WebSocketBridge } from '../websocket';

/** Pin the admitted worker for this connection; publication never migrates an open socket. */
export async function forwardPublicWebSocket(request: Request, server: Bun.Server<import('../websocket').WebSocketBridgeData>, bridge: WebSocketBridge,
  options: ForwardPublicRequestOptions, requestId: string, peer?: string): Promise<Response|undefined> {
  const writer = options.ownerId && options.admission.requestLoggingEnabled ? options.requestLogWriter : undefined;
  const original = new URL(request.url);
  const unavailable = { capture: { state: 'unavailable' as const, reason: 'not_captured' }, projection: 'partial' as const,
    contentRef: { state: 'unavailable' as const, reason: 'not_captured' }, nativeRef: { state: 'unavailable' as const, reason: 'not_captured' } };
  const fact = (write: () => void) => { try { write(); } catch { /* logging never owns admission */ } };
  fact(() => writer?.beginRequest({ scope: 'connection', requestId, accessId: requestId, connectionId: requestId,
    ownerId: options.ownerId!, transportType: 'websocket', method: request.method, path: original.pathname,
    startedAt: Date.now(), input: unavailable, output: unavailable }));
  let revision = 0;
  const reject = (response: Response, code: string) => {
    fact(() => writer?.writeSemantic({ requestId, ownerId: options.ownerId!, observationOwnerId: options.ownerId!,
      revision: 1, kind: 'closed', observation: 'complete', observationEndedAt: Date.now(), executionCause: { kind: 'rejected', code } }));
    fact(() => writer?.patchTransport({ requestId, ownerId: options.ownerId!, revision: ++revision,
      transport: { transportType: 'websocket', httpStatus: null, delivery: 'failed', code, observedAt: Date.now() } }));
    return response;
  };
  const invalid=validateWebSocketRequest(request);
  if (invalid) return reject(invalid, 'invalid_websocket_upgrade');
  const auth = options.authenticate?.(request);
  const identity: TrustedDataIdentity = { requestId, principal: ANONYMOUS_PRINCIPAL,
    ...(auth?.authentication && { authentication: auth.authentication }) };
  const lease=options.admission.acquire();
  try {
    if (!lease.worker) return reject(Response.json({error:'service_unavailable'},{status:503,headers:{'retry-after':'1'}}), 'service_unavailable');
    const observationOwnerId = writer && selectedObservationOwner(lease.worker);
    if (observationOwnerId && options.ownerId) {
      identity.requestLog = { ownerId: options.ownerId, observationOwnerId };
      fact(() => writer?.bindObservation({ requestId, ...identity.requestLog! }));
    }
    const response = await bridge.upgrade(request,server,{
      url:`ws://127.0.0.1:${lease.worker.private_port}${original.pathname}${original.search}`,
      headers:privateRequestHeaders(request,options.transportSecret,peer,identity,lease.servingTarget),signal:request.signal,
      retirementSignal:lease.retirementSignal,
      onDownstreamTransport: transport => fact(() => writer?.patchTransport({ requestId, ownerId: options.ownerId!, revision: ++revision, transport })),
    });
    if (response) {
      fact(() => writer?.patchTransport({ requestId, ownerId: options.ownerId!, revision: ++revision,
        transport: { transportType: 'websocket', httpStatus: null, delivery: 'failed', code: 'websocket_handshake_failed', observedAt: Date.now() } }));
    }
    return response;
  } finally {lease.release();}
}
