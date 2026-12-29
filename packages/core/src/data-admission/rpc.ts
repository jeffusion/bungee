import { canonicalJson } from '../config-storage/content-hash';
import { parseAuthenticationEvidence, parseDataPrincipal } from './authentication';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRateLimitCredential, deriveRateLimitDomainKey, signRateLimitDebitRequest, verifyRateLimitDebitRequest,
  type RateLimitWorkerIdentity, type RateLimitIngressIdentity } from '../rate-limit';
import type { AdmissionTarget } from '../plugin-extensions';
import { DataAdmissionError, type AdmissionGrant, type DataAdmissionHost } from './host';
import { WORKER_RPC_ATTEMPT_TIMEOUT_MS } from './errors';
import { emitRequestLogAdmissionTrace, type RequestLogAdmissionTrace } from './worker';

export const PLUGIN_STORAGE_RPC_PATH = '/__bungee/internal/plugin-storage/v1';
export const DATA_ADMISSION_RPC_PATH = '/__bungee/internal/data-admission/v1';
export const REQUEST_LOG_RPC_PATH = '/__bungee/internal/request-log/v1';
const MAX_BYTES = 262_144;
const digest = (value: unknown) => `rlb-v1:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
function mac(key: Uint8Array, value: unknown): string { return createHmac('sha256', key).update('bungee-data-rpc/v1\0').update(JSON.stringify(value)).digest('hex'); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid RPC object');
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).sort().join() !== keys.sort().join()) throw new Error('invalid RPC fields');
}
export function parseAdmissionTarget(value: unknown): AdmissionTarget {
  const target = object(value);
  exact(target, [
    ...(Object.hasOwn(target,'authentication') ? ['authentication'] : []),
    'requestId','attemptId','principal','routeId','serviceId','upstreamId','url','model','now',
    ...(Object.hasOwn(target,'entryRouteId') ? ['entryRouteId'] : []),
    ...(Object.hasOwn(target,'internalDispatch') ? ['internalDispatch'] : []),
    ...(Object.hasOwn(target,'serviceIds') ? ['serviceIds'] : []),
    ...(Object.hasOwn(target,'clientModel') ? ['clientModel'] : []),
  ]);
  if (Object.hasOwn(target,'entryRouteId') && (typeof target.entryRouteId !== 'string' || !target.entryRouteId || target.entryRouteId.length > 256)) throw new Error('invalid RPC entry route');
  if (Object.hasOwn(target, 'internalDispatch')) {
    const dispatch = object(target.internalDispatch);
    exact(dispatch, ['plugin', 'targetType', ...(Object.hasOwn(dispatch, 'auxiliary') ? ['auxiliary'] : [])]);
    if (typeof dispatch.plugin !== 'string' || !dispatch.plugin.length || dispatch.plugin.length > 128
      || (dispatch.targetType !== 'route' && dispatch.targetType !== 'service')
      || (Object.hasOwn(dispatch, 'auxiliary') && dispatch.auxiliary !== true)) throw new Error('invalid RPC dispatch');
  }
  if (Object.hasOwn(target,'serviceIds')) {
    if (!Array.isArray(target.serviceIds) || target.serviceIds.length > 64 || target.serviceIds.some(id => typeof id !== 'string' || !id || id.length > 256)) {
      throw new Error('invalid RPC serviceIds');
    }
  }
  if (Object.hasOwn(target,'clientModel') && target.clientModel !== null && (typeof target.clientModel !== 'string' || target.clientModel.length > 512)) {
    throw new Error('invalid RPC clientModel');
  }
  for (const name of ['requestId','attemptId','routeId','upstreamId','url']) if (typeof target[name] !== 'string' || !(target[name] as string).length || (target[name] as string).length > (name === 'url' ? 65536 : 256)) throw new Error('invalid RPC target');
  if (!Number.isSafeInteger(target.now) || (target.serviceId !== null && typeof target.serviceId !== 'string') || (target.model !== null && typeof target.model !== 'string')) throw new Error('invalid RPC target');
  return { ...target, principal: parseDataPrincipal(target.principal),
    ...(Object.hasOwn(target, 'authentication') && { authentication: parseAuthenticationEvidence(target.authentication) }) } as unknown as AdmissionTarget;
}
async function read(request: Request): Promise<unknown> {
  if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') throw new Error('invalid RPC request');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('missing RPC body');
  let total = 0; const chunks: Uint8Array[] = [];
  const timer = setTimeout(() => { void reader.cancel('RPC body deadline'); }, 1000);
  try {
    while (true) { const part = await reader.read(); if (part.done) break; total += part.value.byteLength;
      if (total > MAX_BYTES) { void reader.cancel(); throw new Error('RPC body too large'); } chunks.push(part.value); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { clearTimeout(timer); reader.releaseLock(); }
}
export interface WorkerStateRpcCall { readonly plugin: string; readonly method: string; readonly payload: unknown; readonly target: AdmissionTarget; readonly proof?: ObservationProof; readonly admissionProof?: InternalAnonymousProof }
export function createSignedWorkerRpcServer(options: {
  transportSecret: string;
  identity: RateLimitIngressIdentity;
  authorizeWorker(worker: RateLimitWorkerIdentity, operation?: string): string;
  handle(operation: string, payload: unknown, worker: RateLimitWorkerIdentity): Promise<unknown> | unknown;
}) {
  const credential = createRateLimitCredential(options.transportSecret, options.identity);
  const key = deriveRateLimitDomainKey(options.transportSecret);
  const decisions = new Map<string,{ fingerprint: string; pending: Promise<unknown>; expires: number }>();
  let bodyReads = 0;
  let pendingOperations = 0;
  return async (request: Request): Promise<Response> => {
    try {
      if (bodyReads >= 64) throw new DataAdmissionError(503,'rpc_busy');
      bodyReads++;
      let wire: unknown;
      try { wire = await read(request); } finally { bodyReads--; }
      const envelope = object(wire); exact(envelope,['proof','payload']);
      const proof = verifyRateLimitDebitRequest(envelope.proof, credential);
      if (proof.deadline_at < Date.now() || proof.deadline_at > Date.now() + 15000) throw new Error('RPC deadline invalid');
      if (!['active','retired'].includes(options.authorizeWorker(proof.worker, proof.body.policy_id))) throw new DataAdmissionError(403,'worker_not_admitted');
      if (proof.body.bucket_id !== digest(envelope.payload)) throw new Error('RPC payload signature mismatch');
      const fingerprint = JSON.stringify([proof.worker,proof.body.policy_id,envelope.payload]);
      for (const [id, decision] of decisions) if (decision.expires <= Date.now()) decisions.delete(id);
      const previous = decisions.get(proof.debit_id);
      if (previous && previous.fingerprint !== fingerprint) throw new Error('RPC replay conflict');
      if (!previous && decisions.size >= 100000) throw new DataAdmissionError(503,'rpc_capacity');
      if (!previous && pendingOperations >= 64) throw new DataAdmissionError(503,'rpc_busy');
      if (!previous) pendingOperations++;
      const pending = previous?.pending ?? Promise.resolve().then(() => options.handle(proof.body.policy_id, envelope.payload, proof.worker)).finally(() => { pendingOperations--; });
      if (!previous) decisions.set(proof.debit_id,{fingerprint,pending,expires:proof.deadline_at});
      const result = await pending;
      const body = { requestId: proof.request_id, worker: proof.worker, server: options.identity,
        result: result === undefined ? null : result };
      return Response.json({body,mac:mac(key,body)});
    } catch (error) {
      return Response.json({ error: error instanceof DataAdmissionError ? error.code : 'invalid_worker_rpc' }, {status: error instanceof DataAdmissionError ? error.status : 400,
        headers: error instanceof DataAdmissionError && error.retryAfter !== undefined ? {'retry-after':String(error.retryAfter)} : {}});
    }
  };
}
export interface ObservationProof {
  readonly connectionId: string;
  readonly expires: number;
  readonly signature: string;
}

export interface ObservationScope {
  worker: RateLimitWorkerIdentity;
  target: AdmissionTarget;
  plugin: string;
  snapshot: unknown;
}

// Only ingress and its controller hold this process key. Workers relay the proof unchanged.
function observationMac(key: Readonly<Uint8Array>, scope: ObservationScope, connectionId: string, expires: number) {
  return createHmac('sha256', key).update('bungee-observed-attempt/v1\0')
    .update(canonicalJson([connectionId, expires, scope.worker, scope.target, scope.plugin, scope.snapshot])).digest();
}

export function verifyObservation(key: Readonly<Uint8Array>, scope: ObservationScope, proof: ObservationProof): boolean {
  return typeof proof?.connectionId === 'string' && Number.isSafeInteger(proof.expires) && proof.expires >= Date.now()
    && typeof proof.signature === 'string' && /^[0-9a-f]{64}$/.test(proof.signature)
    && timingSafeEqual(Buffer.from(proof.signature, 'hex'), observationMac(key, scope, proof.connectionId, proof.expires));
}

export interface InternalAnonymousProof {
  readonly expires: number;
  readonly policyVersion: number;
  readonly signature: string;
}

function internalAnonymousMac(key: Readonly<Uint8Array>, worker: RateLimitWorkerIdentity, target: AdmissionTarget, policyVersion: number, expires: number) {
  return createHmac('sha256', key).update('bungee-internal-anonymous-admission/v1\0')
    .update(canonicalJson([expires, policyVersion, worker, target])).digest();
}

export function verifyInternalAnonymousAdmission(key: Readonly<Uint8Array>, worker: RateLimitWorkerIdentity, target: AdmissionTarget, proof: InternalAnonymousProof): boolean {
  return Number.isSafeInteger(proof?.expires) && proof.expires >= Date.now() && Number.isSafeInteger(proof.policyVersion)
    && typeof proof.signature === 'string' && /^[0-9a-f]{64}$/.test(proof.signature)
    && timingSafeEqual(Buffer.from(proof.signature, 'hex'), internalAnonymousMac(key, worker, target, proof.policyVersion, proof.expires));
}

export function createDataAdmissionRpcServer(options: { observationKey?: Readonly<Uint8Array>; host: DataAdmissionHost; transportSecret: string; identity: RateLimitIngressIdentity; authorizeWorker(worker: RateLimitWorkerIdentity): string }) {
  return createSignedWorkerRpcServer({...options, handle(operation,payload,worker) {
    if (operation === 'release') { const input=object(payload); exact(input,['requestId']); if(typeof input.requestId!=='string') throw new Error('invalid release'); options.host.release(input.requestId,worker); return null; }
    if (operation === 'admit' || operation === 'authorize') { const input=object(payload); exact(input,['target','version']);
      if (!Number.isSafeInteger(input.version)) throw new Error('invalid admission version');
      return operation === 'authorize' ? options.host.authorize(parseAdmissionTarget(input.target),worker,input.version as number) : options.host.admit(parseAdmissionTarget(input.target),worker,false,input.version as number); }
    if (operation === 'observed-attempt') {
      const input = object(payload);
      exact(input, ['connectionId', 'target']);
      if (typeof input.connectionId !== 'string' || !input.connectionId || input.connectionId.length > 256) throw new Error('invalid connection ID');
      const connectionId = input.connectionId;
      const target = parseAdmissionTarget(input.target);
      const grant = options.host.beforeAttempt(target, worker, connectionId);
      const key = options.observationKey;
      if (!key) throw new DataAdmissionError(503, 'observation_key_unavailable');
      const expires = Date.now() + 15000;
      const proofs = Object.fromEntries(Object.entries(grant.snapshots).filter(([, snapshot]) => snapshot !== null)
        .map(([plugin, snapshot]) => [plugin, { connectionId, expires, signature: observationMac(key,
          { worker, target: { ...target, principal: grant.principal }, plugin, snapshot }, connectionId, expires).toString('hex') }]));
      return { ...grant, proofs };
    }
    const target = parseAdmissionTarget(payload);
    if (operation === 'inspect') return options.host.inspect(target,worker);
    if (operation === 'preview') {
      const { grant, internalAnonymousAllowed } = options.host.preview(target, worker);
      if (!internalAnonymousAllowed || !options.observationKey) return grant;
      const expires = Date.now() + 15000;
      const policyVersion = grant.version;
      return { ...grant, admissionProof: { expires, policyVersion, signature: internalAnonymousMac(options.observationKey, worker,
        { ...target, principal: grant.principal }, policyVersion, expires).toString('hex') } };
    }
    if (operation === 'attempt') return options.host.beforeAttempt(target,worker);
    throw new Error('unknown admission operation');
  }});
}
export function createSignedWorkerRpcClient(options: {
  transportSecret: string; worker: RateLimitWorkerIdentity; expectedServer: RateLimitIngressIdentity; url: string;
  retry?: boolean;
  /** Per-attempt wire timeout; the signed deadline always outlives it. */
  attemptTimeoutMs?: number;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}) {
  const attemptTimeoutMs = options.attemptTimeoutMs ?? WORKER_RPC_ATTEMPT_TIMEOUT_MS;
  const credential = createRateLimitCredential(options.transportSecret, options.worker);
  const key=deriveRateLimitDomainKey(options.transportSecret);
  return async (operation: string,payload: unknown,signal?: AbortSignal, requestLogTrace?: RequestLogAdmissionTrace): Promise<unknown> => {
    const trace = operation === 'request-log-active' ? requestLogTrace : undefined;
    try {
      emitRequestLogAdmissionTrace(trace, 'rpc-sign-begin');
      const requestId=randomUUID(); const debitId=randomUUID();
      const proof=signRateLimitDebitRequest({request_id:requestId,debit_id:debitId,deadline_at:Date.now()+Math.max(2000,attemptTimeoutMs+500),
        body:{bucket_id:digest(payload),policy_id:operation,revision:1,rps:1,burst:1}},credential);
      const wire=JSON.stringify({proof,payload}); if(Buffer.byteLength(wire)>MAX_BYTES) throw new Error('RPC payload too large');
      emitRequestLogAdmissionTrace(trace, 'rpc-sign-end');
      // Retry the exact operation identity after an uncertain ACK; server returns its original decision.
      for(let attempt=0;attempt<(options.retry === false ? 1 : 2);attempt++) {
        try {
          emitRequestLogAdmissionTrace(trace, 'rpc-fetch-begin');
          const response=await (options.fetch ?? fetch)(options.url,{method:'POST',headers:{'content-type':'application/json'},body:wire,
            signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(attemptTimeoutMs)]) : AbortSignal.timeout(attemptTimeoutMs)});
          emitRequestLogAdmissionTrace(trace, 'rpc-fetch-end');
          emitRequestLogAdmissionTrace(trace, 'rpc-body-begin');
          const text=await response.text(); if(Buffer.byteLength(text)>MAX_BYTES) throw new Error('RPC response too large');
          emitRequestLogAdmissionTrace(trace, 'rpc-body-end');
          emitRequestLogAdmissionTrace(trace, 'rpc-verify-begin');
          const envelope=object(JSON.parse(text));
          if(!response.ok) throw new DataAdmissionError(response.status,String(envelope.error));
          exact(envelope,['body','mac']); const body=object(envelope.body); exact(body,['requestId','worker','server','result']);
          const expected=Buffer.from(mac(key,body),'hex'); const actual=typeof envelope.mac==='string' ? Buffer.from(envelope.mac,'hex') : Buffer.alloc(0);
          if(expected.length!==actual.length || !timingSafeEqual(expected,actual) || body.requestId!==requestId
            || Object.entries(options.worker).some(([name,value]) => object(body.worker)[name] !== value)
            || Object.entries(options.expectedServer).some(([name,value]) => object(body.server)[name] !== value)) throw new Error('RPC response identity mismatch');
          emitRequestLogAdmissionTrace(trace, 'rpc-verify-end');
          return body.result;
        } catch(error) { if(error instanceof DataAdmissionError || signal?.aborted || attempt===(options.retry === false ? 0 : 1)) throw error; }
      }
    } finally { emitRequestLogAdmissionTrace(trace, 'rpc-end'); }
  };
}
export type DataAdmissionRpc = (operation: 'inspect'|'authorize'|'preview'|'admit'|'attempt'|'observed-attempt'|'release',payload: AdmissionTarget|{connectionId:string;target:AdmissionTarget}|{requestId:string}|{target:AdmissionTarget;version:number},signal?:AbortSignal)=>Promise<AdmissionGrant|unknown>;
