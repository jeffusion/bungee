import { credentialCarrierKey } from './authentication';
import type { AdmissionTarget, AdmissionDenial, CredentialCarrier, DataPrincipal } from '../plugin-extensions';
import type { DurableJson } from '../plugin-durable-state';
import type { AttemptObservationEvent, AttemptObservationOutcome } from '../hooks/plugin-hooks';
import type { TokenMeteringResult } from '../plugin-services';
import type { InternalAnonymousProof, ObservationProof } from './rpc';
import type { AdmissionGrant } from './host';
import { DataAdmissionError } from './host';
export interface PreparedAdmissionAttempt {
  readonly denial?: AdmissionDenial;
  observeResponse?(event: AttemptObservationEvent): Promise<void>;
  onResult?(result: { sent: boolean; outcome: AttemptObservationOutcome }): Promise<void>;
  cancel?(): Promise<void>;
}
export interface WorkerAdmissionPlugin {
  readonly pluginName: string;
  resolveAdmissionModel?(input: {url: string;body: unknown}): string | null;
  prepareAdmissionAttempt?(input: {
    target: AdmissionTarget; snapshot: DurableJson; body: unknown; observedMetering?: TokenMeteringResult;
    callBudget(method: string, payload: unknown): Promise<unknown>;
  }): Promise<PreparedAdmissionAttempt>;
}
type Rpc = (operation: string,payload: unknown,signal?:AbortSignal)=>Promise<unknown>;
export type RequestLogAdmissionStage = 'signal-created' | 'signal-aborted' | 'rpc-sign-begin' | 'rpc-sign-end'
  | 'rpc-fetch-begin' | 'rpc-fetch-end' | 'rpc-body-begin' | 'rpc-body-end' | 'rpc-verify-begin' | 'rpc-verify-end' | 'rpc-end';
export type RequestLogAdmissionTrace = (stage: RequestLogAdmissionStage, signal?: AbortSignal) => void;
export function emitRequestLogAdmissionTrace(trace: RequestLogAdmissionTrace | undefined, stage: RequestLogAdmissionStage, signal?: AbortSignal): void {
  try { trace?.(stage, signal); } catch { /* diagnostics cannot alter admission */ }
}
export interface WorkerAdmissionSession { admission: Rpc; requestLogActive?: (trace?: RequestLogAdmissionTrace) => Promise<boolean> }
let session: WorkerAdmissionSession | null = null;
export function setWorkerAdmissionSession(value: WorkerAdmissionSession | null): void { session=value; }
export function hasWorkerAdmissionSession(): boolean { return session!==null; }
export type RequestLogAdmissionRejection = 'ingress-false' | 'rpc-timeout' | 'rpc-error';
export async function canStartRequestLogOperation(onRejected?: (reason: RequestLogAdmissionRejection) => void, trace?: RequestLogAdmissionTrace): Promise<boolean> {
  const rejected = (reason: RequestLogAdmissionRejection) => {
    try { onRejected?.(reason); } catch { /* diagnostics cannot alter admission */ }
  };
  try {
    const active = await (session?.requestLogActive?.(trace) ?? true);
    if (!active) rejected('ingress-false');
    return active;
  }
  catch (error) {
    rejected(error instanceof DOMException && error.name === 'TimeoutError' ? 'rpc-timeout' : 'rpc-error');
    return false;
  }
}
type InboundDecision = { policyVersion: number; principal: DataPrincipal; stripCarriers: readonly CredentialCarrier[] };
type InspectResponse = InboundDecision & { requirements: Record<string, {request:'none'|'json-read'|'json-if-present'}> };
export class WorkerRequestAdmission {
  private grant: AdmissionGrant | null = null;
  private admittedBody: unknown;
  private inbound: Pick<InboundDecision, 'principal' | 'stripCarriers'> | undefined;
  get admittedPrincipal(): DataPrincipal | undefined { return this.grant?.principal; }
  async resolveInbound(input: Pick<AdmissionTarget, 'attemptId' | 'upstreamId' | 'url' | 'model'>, signal: AbortSignal): Promise<InboundDecision> {
    if (!session) throw new DataAdmissionError(503, 'admission_unavailable');
    signal.throwIfAborted();
    const target = {...this.targetBase, ...input, now: Date.now()};
    const result = await session.admission('inspect', target, signal) as InspectResponse;
    if (!result || !Number.isSafeInteger(result.policyVersion) || !result.principal || !Array.isArray(result.stripCarriers)) {
      throw new DataAdmissionError(503, 'admission_inspect_failed');
    }
    return result;
  }
  pinInbound(principal: DataPrincipal, stripCarriers: readonly CredentialCarrier[]): void {
    this.inbound = { principal, stripCarriers };
  }
  private checkInbound(result: InspectResponse): void {
    if (!this.inbound) return;
    const applied = new Set(this.inbound.stripCarriers.map(credentialCarrierKey));
    const principal = this.inbound.principal;
    if (result.principal?.domain !== principal.domain || result.principal.keyId !== principal.keyId
      || result.principal.credentialVersion !== principal.credentialVersion || !Array.isArray(result.stripCarriers)
      || result.stripCarriers.some(carrier => !applied.has(credentialCarrierKey(carrier)))) {
      throw new DataAdmissionError(409, 'admission_policy_changed');
    }
  }
  constructor(private readonly plugins: readonly WorkerAdmissionPlugin[], private readonly targetBase: Omit<AdmissionTarget,'attemptId'|'upstreamId'|'url'|'model'|'now'>, private readonly invokeBudget: (plugin: string, method: string, payload: unknown, target: AdmissionTarget, proof?: ObservationProof, admissionProof?: InternalAnonymousProof) => Promise<unknown>) {}
  /** Access checks without planning, admission or budget reservation. */
  async inspect(input: {attemptId:string;upstreamId:string;url:string;model:string|null;clientModel?:string|null;body:unknown;transport?:'websocket';serviceId?:string|null;serviceIds?:readonly string[]},signal:AbortSignal):Promise<void> {
    if (!session) throw new DataAdmissionError(503,'admission_unavailable');
    signal.throwIfAborted();
    let model=input.model;
    for(const plugin of this.plugins) if(plugin.resolveAdmissionModel) {
      const resolved = plugin.resolveAdmissionModel(input);
      if (resolved !== null) model = resolved;
    }
    const {body:_body,transport,...target}=input;
    const authorizationTarget={...this.targetBase,...target,model,now:Date.now()};
    const result=await session.admission('inspect',authorizationTarget,signal) as InspectResponse;
    if(!result || !Number.isSafeInteger(result.policyVersion) || !result.requirements)throw new DataAdmissionError(503,'admission_inspect_failed');
    this.checkInbound(result);
    if (transport === 'websocket' && input.body === undefined && Object.values(result.requirements).some(value => value.request === 'json-read')) {
      throw new DataAdmissionError(422, 'websocket_body_rules_unsupported');
    }
    const authorized=await session.admission('authorize',{target:authorizationTarget,version:result.policyVersion},signal) as {policyVersion:number};
    if(authorized?.policyVersion!==result.policyVersion)throw new DataAdmissionError(503,'admission_authorize_failed');
    signal.throwIfAborted();
  }
  async prepare(input: { attemptId: string; upstreamId: string; url: string; model: string | null; clientModel?: string | null; body: unknown; transport?: 'websocket'; serviceId?:string|null; serviceIds?:readonly string[]; observedMetering?: TokenMeteringResult },signal: AbortSignal, loadBody?: (optional: boolean) => Promise<unknown>): Promise<PreparedAdmissionAttempt[]> {
    if (!session) throw new DataAdmissionError(503,'admission_unavailable');
    const {body: _body,transport,observedMetering,...targetInput}=input;
    if (observedMetering && !this.grant) throw new DataAdmissionError(503, 'admission_grant_missing');
    const targetBase = observedMetering ? { ...this.targetBase, requestId: observedMetering.requestId } : this.targetBase;
    let body = input.body === undefined && this.grant ? this.admittedBody : input.body;
    for(let revisionAttempt=0;revisionAttempt<3;revisionAttempt++) {
      let target = Object.freeze({...targetBase,...targetInput,now:Date.now()});
      // Retry/drain attempts remain bound to the original grant's policy and
      // identity. Only a new request inspects the current publication.
      const inspected = this.grant ? {policyVersion:this.grant.version, requirements:{}}
        : await session.admission('inspect',target,signal) as InspectResponse;
      if (!inspected || !Number.isSafeInteger(inspected.policyVersion) || !inspected.requirements) throw new DataAdmissionError(503,'admission_inspect_failed');
      if (!this.grant) this.checkInbound(inspected as InspectResponse);
      const requirements = Object.values(inspected.requirements);
      const needsRequiredBody = requirements.some(requirement => requirement.request === 'json-read');
      if (body === undefined && (needsRequiredBody || requirements.some(requirement => requirement.request === 'json-if-present'))) {
        if (loadBody) body = await loadBody(!needsRequiredBody);
        else if (needsRequiredBody) {
          if (transport === 'websocket') throw new DataAdmissionError(422, 'websocket_body_rules_unsupported');
          throw new DataAdmissionError(503, 'admission_body_unavailable');
        }
      }
      for (const plugin of this.plugins) if (plugin.resolveAdmissionModel && !observedMetering) {
        const resolved = plugin.resolveAdmissionModel({...input,body});
        if (resolved !== null) targetInput.model = resolved;
      }
      target = Object.freeze({...targetBase,...targetInput,now:Date.now()});
      const snapshot = (observedMetering
        ? await session.admission('observed-attempt', { connectionId: this.targetBase.requestId, target }, signal)
        : await session.admission(this.grant ? 'attempt' : 'preview', target, signal)) as AdmissionGrant & { proofs?: Record<string, ObservationProof>; admissionProof?: InternalAnonymousProof };
      if (observedMetering && (snapshot?.requestId !== target.requestId || snapshot.version !== this.grant?.version)) {
        throw new DataAdmissionError(503, 'admission_observation_failed');
      }
      if (!this.grant && snapshot.version !== inspected.policyVersion) continue;
      const prepared: PreparedAdmissionAttempt[]=[];
      try {
        const effectiveTarget = Object.freeze({...target, principal: snapshot.principal});
        for(const plugin of this.plugins) {
          if(!plugin.prepareAdmissionAttempt || !(plugin.pluginName in snapshot.snapshots)) continue;
          const result=await plugin.prepareAdmissionAttempt({target: effectiveTarget,snapshot:snapshot.snapshots[plugin.pluginName]!,body,
            ...(observedMetering && { observedMetering }),
            callBudget: (method,payload) => {
              return this.invokeBudget(plugin.pluginName, method, payload, effectiveTarget, observedMetering ? snapshot.proofs?.[plugin.pluginName] : undefined,
                !observedMetering && method === 'prepare' ? snapshot.admissionProof : undefined);
            }});
          prepared.push(result);
          if(result.denial) throw new DataAdmissionError(result.denial.status,result.denial.error,result.denial.retryAfter);
        }
        if(signal.aborted) throw signal.reason;
        if(!this.grant) {
          this.grant=await session.admission('admit',{target,version:snapshot.version},signal) as AdmissionGrant;
          this.admittedBody = body;
        }
        return prepared;
      } catch(error) {
        await Promise.allSettled(prepared.map(p=>p.cancel?.()));
        if(error instanceof DataAdmissionError && ['admission_version_changed', 'admission_preview_changed'].includes(error.code) && !this.grant) continue;
        if (error instanceof DataAdmissionError || signal.aborted) throw error;
        throw new DataAdmissionError(503, 'admission_prepare_failed');
      }
    }
    throw new DataAdmissionError(503,'admission_publication_busy');
  }
  async release(options?: { readonly strict?: boolean }): Promise<void> {
    if (!this.grant) return;
    if (!session) {
      if (options?.strict) throw new DataAdmissionError(503, 'admission_release_session_missing');
      return;
    }
    const released = session.admission('release', { requestId: this.targetBase.requestId });
    await (options?.strict ? released : released.catch(() => undefined));
  }
}
