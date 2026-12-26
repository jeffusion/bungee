import {parseBodyParserLimit} from '../config-storage/global-scalars';
import {createHash,randomUUID} from 'node:crypto';
import type {AppConfig} from '@jeffusion/bungee-types';
import type {DataPrincipal} from '../plugin-extensions';
import type {GatewayAuxiliaryIdentity,GatewayAuxiliaryRequest,GatewayAuxiliaryResult} from './contracts';
import type {HandleRequestRuntimeContext} from './request-plugin';
import {runGatewayRequest} from './runtime';
import {deriveWorkerRequestIdentity} from '../config-worker/private-transport';
import {DataAdmissionError} from '../data-admission/errors';
import {createBodySource} from './body-factory';
import {controlledBodyHandle} from './controlled-views';
import type {RawResponseCompletion} from '../plugin-control/contracts';
import type {BodySettlementOutcome} from './body-observation-stream';

/** Partition by outbound credentials, or by the authorized inbound principal when no outbound credential exists. */
export function auxiliaryCredentialIdentity(headers:Headers,model:string,upstreamId:string,managedCredentials?:readonly string[],authorizedPrincipal?:DataPrincipal):GatewayAuxiliaryIdentity {
  const credentials=managedCredentials?.length ? [...managedCredentials] : ['authorization','x-api-key','api-key'].flatMap(name=>headers.has(name)?[`${name}:${headers.get(name)}`]:[]);
  const accountSelectors=['chatgpt-account-id','openai-organization','openai-project'].flatMap(name=>headers.has(name)?[`${name}:${headers.get(name)}`]:[]);
  const partition=credentials.length ? ['gateway-credential-scope',upstreamId,credentials.sort(),accountSelectors]
    : authorizedPrincipal && authorizedPrincipal.domain!=='anonymous'
      ? ['gateway-principal-scope',upstreamId,[authorizedPrincipal.domain,authorizedPrincipal.keyId,authorizedPrincipal.credentialVersion],accountSelectors]
      : null;
  return Object.freeze({model,upstreamId,scope:partition ? createHash('sha256').update(JSON.stringify(partition)).digest('base64url') : null});
}

/** Bound by the host to a single parent and frozen serving configuration. */
export async function executeAuxiliaryRequest(parent:Request,config:AppConfig,pluginName:string|undefined,runtime:HandleRequestRuntimeContext|undefined,input:GatewayAuxiliaryRequest,signal:AbortSignal,targets:readonly import('./contracts').GatewayDispatchTarget[],trackSettlement?:(settlement:Promise<BodySettlementOutcome>)=>void):Promise<GatewayAuxiliaryResult> {
  if(runtime?.auxiliary)throw new DataAdmissionError(422,'auxiliary_recursion_forbidden');
  if(!targets.some(target=>target.type===input.target.type && target.id===input.target.id))throw new DataAdmissionError(403,'dispatch_target_not_declared');
  if(input.protocol!=='responses' || typeof input.model!=='string' || !input.model)throw new DataAdmissionError(422,'auxiliary_request_invalid');
  if(!input.body || typeof input.body!=='object' || Array.isArray(input.body))throw new DataAdmissionError(422,'auxiliary_request_invalid');
  const requestId=randomUUID();const controller=new AbortController();
  const requestSignal=AbortSignal.any([input.signal??signal,controller.signal]);
  requestSignal.throwIfAborted();
  const headers=new Headers(parent.headers);
  for(const name of ['connection','upgrade','content-length','content-encoding','transfer-encoding','sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions'])headers.delete(name);
  headers.set('content-type','application/json');headers.set('accept',(input.body as Record<string,unknown>).stream===true?'text/event-stream':'application/json');
  const request=new Request(parent.url,{method:'POST',headers,body:JSON.stringify({...input.body,model:input.model}),signal:requestSignal});
  deriveWorkerRequestIdentity(parent,request,requestId);
  let identity:GatewayAuxiliaryIdentity|undefined;
  let reused:unknown;
  let completion:Promise<RawResponseCompletion>|undefined;
  const child = Promise.withResolvers<BodySettlementOutcome>();
  const wrapper = Promise.withResolvers<BodySettlementOutcome>();
  if (trackSettlement) {
    // Register before any asynchronous handoff, even when the parent aborts first.
    trackSettlement(Promise.all([child.promise, wrapper.promise]).then(([inner, outer]) => inner.clean ? outer : inner));
  }
  let response: Response;
  try {
    response=await runGatewayRequest(request,config,{servingRevision:runtime?.servingRevision,runtimeState:runtime?.runtimeState,
      auxiliary:{target:input.target,pluginName,parentRequestId:runtime?.parentRequestId,onIdentity:async actual=>{identity=actual;reused=await input.reuse?.(actual);return reused!==undefined;}},
      onCompletion:value=>{completion=value;}, onBodySettled: trackSettlement ? child.resolve : undefined});
  } catch (error) {
    wrapper.resolve({ clean: true });
    throw error;
  }
  if (!identity || reused !== undefined) {
    try {
      await response.body?.cancel();
      wrapper.resolve({ clean: true });
    } catch (error) {
      wrapper.resolve({ clean: false, error });
      throw error;
    }
    if (!identity) throw new DataAdmissionError(response.status>=400?response.status:503,'auxiliary_request_rejected');
    return {kind:'reused',value:reused,identity};
  }
  const source=createBodySource(response.body,parseBodyParserLimit(config.body_parser_limit),response.headers.get('content-encoding')??'',requestSignal,
    {requestId,attemptId:requestId,direction:'response',stage:'client-response',version:0,contentType:response.headers.get('content-type')??'',contentEncoding:response.headers.get('content-encoding')??''});
  const wire=source.take() as ReadableStream<Uint8Array>|null;
  const bodyHandle=controlledBodyHandle(source,wire,source.handle(),requestSignal);
  let cancellation: Promise<void> | undefined;
  const cancelSource = (reason?: unknown) => {
    if (!cancellation) {
      cancellation = source.cancelReading(reason).finally(() => source.dispose());
      void cancellation.catch(() => undefined);
    }
    return cancellation;
  };
  const dispose = () => {
    controller.abort('auxiliary disposed');
    void cancelSource('auxiliary disposed');
  };
  const abort = () => { void cancelSource(requestSignal.reason); };
  requestSignal.addEventListener('abort',abort,{once:true});if(requestSignal.aborted)abort();
  const outcome=completion ?? source.completion.then(()=>({status:'completed' as const}),()=>({status:requestSignal.aborted?'cancelled' as const:'failed' as const,code:'auxiliary_body_failed'}));
  void Promise.allSettled([outcome, source.completion]).then(finalizeWrapper);
  async function finalizeWrapper() {
    requestSignal.removeEventListener('abort',abort);
    try {
      await cancellation;
      source.dispose();
      wrapper.resolve({ clean: true });
    } catch (error) {
      wrapper.resolve({ clean: false, error });
    }
  }
  return {kind:'response',status:response.status,bodyHandle,completion:outcome,identity,requestId,dispose};
}
