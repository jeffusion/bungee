import {createHash,randomUUID} from 'node:crypto';
import type {GatewayWebSocketInput,WebSocketMessageView} from './websocket-contracts';
import type {ManagedWebSocketSession} from '../websocket';
import type {PluginHooks} from '../hooks';
import {deriveWorkerRequestIdentity,getTrustedDataIdentity} from '../config-worker/private-transport';
import {runGatewayRequest,runWithGatewayHooks} from './runtime';
import {createBodySource} from './body-factory';
import {BodyBufferLease,BodyProcessingError,bodySourceFor,getBodyProcessingDiagnosticCause} from './body-service';
import {controlledBodyHandle} from './controlled-views';
import type {BodyHandle} from './body-contracts';
import {DataAdmissionError, type DataAdmissionErrorDetails} from '../data-admission/errors';
import type {DispatchRequestPreparationInput} from './contracts';
import type {InboundRateLimitSnapshot} from './request-plugin';
import type { RequestLogExecutionMetadata } from './request-log';
import type { BodySettlementOutcome } from './body-observation-stream';
import type { LogExecutionCause } from './request-log-contracts';
import { MANAGED_WEBSOCKET_PEER_CLOSED, NativeResponsesConnection, type NativeResponsesTurn, type UpstreamCloseInfo } from '../websocket/transport';

// Connection-scoped continuation state: it lives exactly as long as the client connection.
interface History {model:string;items:unknown[];bytes:number}
type HostedErrorOutcome = 'failed' | 'cancelled';
const UPSTREAM_CONNECTION_CLOSED = Symbol('upstream-connection-closed');
type ObserveResponse = (message: string, failure: HostedErrorOutcome | undefined, messageSequence: number) => void;
type SendResponse = (message: unknown, failure?: HostedErrorOutcome, onQueued?: () => void) => Promise<void>;
const TERMINALS = new Set(['response.completed','response.incomplete','response.failed','response.cancelled']);
const RESPONSE_CANCELLED = new Error('response.cancel');
const RESPONSE_INTERRUPTED = new Error('response.interrupt');

const DIAGNOSTIC_NAMES = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'AggregateError',
  'AbortError', 'TimeoutError', 'BodyProcessingError', 'DataAdmissionError', 'ResponsesCodecError', 'UpstreamNetworkError', 'UpstreamTimeoutError']);
const DIAGNOSTIC_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'ConnectionClosed',
  'upstream_network_error', 'upstream_timeout',
  'body_buffer_capacity', 'body_decoder_capacity', 'body_disposed', 'body_not_replayable',
  'body_observer_backlog', 'body_processing_timeout', 'body_sse_frame_too_large', 'body_sse_frame_truncated',
  'body_stream_cancelled', 'decoded_body_too_large', 'request_body_too_large', 'invalid_compressed_body',
  'invalid_json_body', 'invalid_response_body', 'invalid_sse_plugin_envelope', 'unsupported_content_encoding',
  'llm_adapter_invalid_payload', 'llm_adapter_invalid_stream', 'llm_adapter_invalid_usage',
  'llm_adapter_missing_terminal', 'llm_adapter_resource_limit', 'llm_adapter_session_disposed',
  'llm_adapter_unknown_terminal', 'llm_adapter_unsupported_content', 'llm_adapter_unsupported_response',
]);
const DIAGNOSTIC_MESSAGES = new Set([
  'Invalid Responses event', 'Invalid Responses JSON', 'Responses event after terminal',
  'Responses stream ended without terminal', 'WebSocket Responses upstream error event',
  'WebSocket Responses stream truncated before terminal event', 'Invalid JSON WebSocket Responses event',
  'Binary WebSocket Responses message', 'WebSocket Responses message too large',
  'WebSocket Responses upstream failed', 'WebSocket Responses request send failed',
  'WebSocket session closed', 'WebSocket message too large', 'WebSocket send budget exceeded',
  'WebSocket downstream send failed',
]);
const RECEIVE_BUDGET_MESSAGES = [
  'WebSocket Responses session receive budget exceeded',
  'WebSocket Responses process receive budget exceeded',
];

function recordGenerationFailure(requestId: string, stage: string, error: unknown): void {
  try {
    const exceptions: { name: string; code?: string; message: string }[] = [];
    // Exception text can contain raw prompts, credentials or tool output.
    for (let depth = 0; depth < 4; depth++) {
      if (!(error instanceof Error)) {
        exceptions.push({ name: 'NonError', message: '[REDACTED]' });
        break;
      }
      const { name, message, code } = error as Error & { code?: string };
      const cause = error instanceof BodyProcessingError ? getBodyProcessingDiagnosticCause(error) : error.cause;
      const safeMessage = DIAGNOSTIC_MESSAGES.has(message) || DIAGNOSTIC_CODES.has(message) ? message
        : typeof message === 'string' ? RECEIVE_BUDGET_MESSAGES.find(prefix => message.startsWith(`${prefix} (`)) : undefined;
      exceptions.push({
        name: DIAGNOSTIC_NAMES.has(name) ? name : 'Error',
        code: code && DIAGNOSTIC_CODES.has(code) ? code : undefined,
        message: safeMessage ?? '[REDACTED]',
      });
      if (cause === undefined) break;
      error = cause;
    }
    // Production workers inherit stderr and have no application logger transport.
    console.error(JSON.stringify({ event: 'codex_router_generation_failed', requestId, stage, exceptions }));
  } catch { /* Diagnostics must not replace the original failure. */ }
}

function generationError(payload: unknown): {code: string; type: string; details?: DataAdmissionErrorDetails} {
  const fallback = {code: 'codex_router_generation_rejected', type: 'invalid_request_error'};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fallback;
  const body = payload as Record<string, unknown>;
  const error = typeof body.error === 'string' ? {...body, code: body.error}
    : body.error && typeof body.error === 'object' && !Array.isArray(body.error) ? body.error as Record<string, unknown> : undefined;
  if (!error) return fallback;
  const identifier = (value: unknown, otherwise: string) => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) ? value : otherwise;
  // Upstream diagnostics are untrusted: redact before bounding the client-visible message.
  const message = typeof error.message === 'string' ? error.message.slice(0, 16_384)
    .replace(/\b(Bearer|Basic)\s+[^\s,;"'<>]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, '[REDACTED]')
    .replace(/((?:authorization|access_token|refresh_token|id_token|api[_-]?key|cookie)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,<>]+)/gi, '$1[REDACTED]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 512) : undefined;
  return {code: identifier(error.code, fallback.code), type: identifier(error.type, fallback.type),
    details: {message: message || undefined, param: typeof error.param === 'string' ? error.param : undefined}};
}
/** One connection owns one active logical generation; the transport owns all queues. */
export class ResponsesWebSocketSession {
  private active:AbortController|undefined;
  private activeControl:((payload:Record<string,unknown>)=>boolean)|undefined;
  private readonly connectionId=randomUUID();
  private readonly activeTurns=new Set<Promise<void>>();
  private uncleanFailure:unknown;
  private readonly history=new Map<string,History>();
  private readonly historyLease=new BodyBufferLease();
  private historyBytes=0;
  private native:NativeResponsesConnection|undefined;
  private transport: ManagedWebSocketSession | undefined;
  private sendingTerminal = false;
  private pendingClose: UpstreamCloseInfo | 'awaiting' | undefined;
  private disposed = false;
  private activeDispatched = false;

  private handleUpstreamClose(info?: UpstreamCloseInfo): void {
    if (this.disposed || this.transport?.signal.aborted) return;
    if (info && (!this.pendingClose || this.pendingClose === 'awaiting')) this.pendingClose = info;
    else this.pendingClose ??= 'awaiting';
    if (this.active && !this.activeDispatched) this.active.abort(UPSTREAM_CONNECTION_CLOSED);
    this.flushPendingClose();
  }

  private flushPendingClose(): void {
    const pending = this.pendingClose;
    if (this.disposed || !pending || pending === 'awaiting' || this.active || this.sendingTerminal) return;
    this.pendingClose = undefined;
    if (this.transport && !this.transport.signal.aborted) this.transport.close(pending.code, pending.reason);
  }

  constructor(
    private readonly input:GatewayWebSocketInput,
    private readonly hooks:PluginHooks,
    private readonly inboundRateLimit?:InboundRateLimitSnapshot,
  ){}
  async dispose():Promise<void> {
    this.disposed = true; this.pendingClose = undefined; this.sendingTerminal = false;
    this.active?.abort();
    // Settle every accepted turn against the real transport instead of racing
    // it: a generation still owning an upstream body cannot be dropped silently.
    while(this.activeTurns.size>0)await Promise.allSettled([...this.activeTurns]);
    this.history.clear();this.historyBytes=0;this.historyLease.dispose();
    try { await this.native?.dispose(); }
    finally { if (this.uncleanFailure !== undefined) throw this.uncleanFailure; }
  }
  private remember(id:string,model:string,items:unknown[]):void {
    const bytes=Buffer.byteLength(JSON.stringify(items))*2;
    if(bytes>8*1024*1024)return;
    const previous=this.history.get(id);if(previous){this.historyBytes-=previous.bytes;this.historyLease.release(previous.bytes);this.history.delete(id);}
    while(this.history.size>=32 || this.historyBytes+bytes>8*1024*1024){const oldest=this.history.keys().next().value!;const item=this.history.get(oldest)!;this.history.delete(oldest);this.historyBytes-=item.bytes;this.historyLease.release(item.bytes);}
    this.historyLease.add(bytes);this.historyBytes+=bytes;this.history.set(id,{model,items:structuredClone(items),bytes});
  }
  private error(send:SendResponse,code:string,status=422,details?:DataAdmissionErrorDetails,type='invalid_request_error',outcome:HostedErrorOutcome='failed',onQueued?:()=>void):Promise<void> {
    const safe=new DataAdmissionError(status,code,undefined,details).details;
    return send({type:'error',status,error:{type,code,message:safe?.message ?? code,...(safe?.param ? {param:safe.param}:{})}},outcome,onQueued);
  }
  onMessage(session:ManagedWebSocketSession,message:WebSocketMessageView,requestId:string,observe?:ObserveResponse,operationId?:string,connectionId?:string,onExecutionMetadata?:(metadata:RequestLogExecutionMetadata)=>void):void|Promise<void> {
    this.transport = session;
    this.native?.pollUpstreamClose();
    if (this.pendingClose || session.signal.aborted) { this.flushPendingClose(); return; }
    const send: SendResponse = (payload, failure, onQueued) => {
      const wire = JSON.stringify(payload);
      const callback = observe || onQueued ? (sequence: number) => {
        try { observe?.(wire, failure, sequence); }
        finally { onQueued?.(); }
      } : undefined;
      return session.send(wire, callback);
    };
    const reject = (code: string, status = 422) => {
      try { onExecutionMetadata?.({ settled: true, responseOrigin: 'gateway', executionCause: { kind: 'rejected', code } }); } catch { /* logging only */ }
      return this.error(send, code, status);
    };
    const value=message.json() as Record<string,any>|undefined;
    if(message.kind!=='text' || !value || typeof value!=='object' || Array.isArray(value))return reject('codex_router_invalid_websocket_event');
    if(value.type==='response.cancel'){
      if(!this.active)return reject('codex_router_no_active_response');
      this.active.abort(RESPONSE_CANCELLED);return;
    }
    if(value.type==='response.interrupt'){
      if((value.response_id!==undefined && (typeof value.response_id!=='string' || !value.response_id || value.response_id.length>256))
        || (value.mode!==undefined && (typeof value.mode!=='string' || !value.mode || value.mode.length>128)))return reject('codex_router_invalid_websocket_event');
      // Without a running turn the interrupt has nothing to stop: it must not disturb the connection.
      if(!this.active)return;
      // A live native turn receives the frame itself, so the provider ends it with its own terminal event.
      if(this.activeControl?.(value))return;
      this.active.abort(RESPONSE_INTERRUPTED);return;
    }
    if(value.type!=='response.create'){
      // Client event types are diagnostic identifiers; free-form payloads can carry prompts or credentials.
      try {
        const rawType=value.type;
        const eventType=typeof rawType==='string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(rawType)?rawType:rawType===undefined?'[MISSING]':`[INVALID:${typeof rawType}]`;
        console.error(JSON.stringify({event:'codex_router_unsupported_websocket_event',requestId,...(connectionId?{connectionId}:{}),eventType,
          hasActiveTurn:this.active!==undefined}));
      } catch { /* Diagnostics must not alter rejection. */ }
      return reject('codex_router_unsupported_websocket_event');
    }
    if(this.active)return reject('codex_router_response_busy',409);
    const controller=new AbortController();this.active=controller;this.activeDispatched=false;
    const releaseActive = () => { if (this.active === controller) { this.active = undefined; this.activeDispatched = false; this.activeControl = undefined; } };
    // Reserve the generation synchronously before starting any asynchronous work.
    const turn=this.generate(session,controller,send,value,requestId,AbortSignal.any([session.signal,controller.signal]),releaseActive,operationId,connectionId,
       this.input.logging && this.input.config.logging?.body?.enabled && this.input.logging.captureBody !== false ? message : undefined,onExecutionMetadata).finally(releaseActive);
    this.activeTurns.add(turn);
    void turn.then(()=>this.activeTurns.delete(turn),()=>this.activeTurns.delete(turn));
    return turn;
  }
  private async generate(session:ManagedWebSocketSession,controller:AbortController,send:SendResponse,value:Record<string,any>,requestId:string,signal:AbortSignal,releaseActive:()=>void,operationId?:string,connectionId?:string,message?:WebSocketMessageView,onExecutionMetadata?:(metadata:RequestLogExecutionMetadata)=>void):Promise<void> {
    let source:ReturnType<typeof createBodySource>|undefined;
    let terminalLease:BodyBufferLease|undefined;
    let stage = 'request_setup';
    let inner: RequestLogExecutionMetadata = { settled: true, responseOrigin: 'gateway' };
    let outerFinished = false;
    let executionCause: LogExecutionCause | undefined;
    let fallbackCause: LogExecutionCause | undefined;
    let syntheticTerminal: true | undefined;
    let nativeTurn: NativeResponsesTurn | undefined;
    let delivered: string | undefined;
    let terminalSent = false;
    // An upstream error frame is the turn's terminal event; the client then owns any retry.
    let upstreamErrorDelivered = false;
    let completed = false;
    let nativeFinish: Promise<void> | undefined;
    // This generation stops owning the connection's control channel once its terminal frame is sent.
    let owning = true;
    // The gateway reports the real body settlement; an unreported settlement is
    // never treated as clean, so a version slot cannot be reclaimed on a guess.
    const turnBodySettled = Promise.withResolvers<BodySettlementOutcome>();
    let gatewayRequested = false;
    let response: Response | undefined;
    const recordUnclean = (error: unknown) => { this.uncleanFailure ??= error ?? new Error('websocket_turn_unsettled'); };
    // Exactly one physical owner is cancelled: the unread body source, or an
    // untaken response body, so a released turn never leaves upstream bytes.
    const settleSource = async (reason: string): Promise<void> => {
      if (source !== undefined) {
        const pending = source; source = undefined;
        try { await pending.cancelReading(reason); }
        catch (error) { recordUnclean(error); }
        finally { pending.dispose(); }
      } else if (response !== undefined && response.body !== null && !response.bodyUsed) {
        const body = response.body;
        try { await body.cancel(reason); }
        catch (error) { recordUnclean(error); }
        finally { response = undefined; }
      }
    };
    const commitNative = (): Promise<void> => {
      if (nativeFinish) return nativeFinish;
      nativeFinish = nativeTurn
        ? nativeTurn.connection.finish(nativeTurn.turnId, completed && !signal.aborted, delivered)
        : (!completed && value.generate !== false && this.native ? this.native.reset() : Promise.resolve());
      return nativeFinish;
    };
    const finishTerminal = () => {
      terminalSent = true;
      owning = false;
      // Native turn ownership changes synchronously; keep awaiting its close in finally.
      void commitNative().catch(() => undefined);
      releaseActive();
    };
    const publish = () => {
      try { onExecutionMetadata?.({ ...inner, syntheticTerminal, settled: outerFinished && inner.settled, executionCause: executionCause ?? inner.executionCause ?? fallbackCause }); } catch { /* logging only */ }
    };
    // An acknowledgement after the terminal event follows the terminal frame instead of preceding it.
    let lateControls: Record<string, unknown>[] | undefined = [];
    let lateControlDirect = false;
    const flushLateControls = () => {
      const pending = lateControls; lateControls = undefined;
      for (const event of pending ?? []) void session.send(JSON.stringify(event)).catch(() => undefined);
      // Later acknowledgements belong to no running generation; they are forwarded as they arrive.
      lateControlDirect = true;
    };
    const receiveLateControl = (event: Record<string, unknown>) => {
      if (session.signal.aborted) return;
      if (lateControlDirect) { void session.send(JSON.stringify(event)).catch(() => undefined); return; }
      if (lateControls && lateControls.length < 4) lateControls.push(event);
    };
    const receiveMetadata = (metadata: RequestLogExecutionMetadata) => { inner = metadata; publish(); };
    publish();
    try {
      const body=structuredClone(value);delete body.type;delete body.generate;delete body.client_metadata;
      if(typeof body.model!=='string' || !body.model)throw new DataAdmissionError(422,'codex_router_model_required');
      let logicalInput=typeof body.input==='string'?[{role:'user',content:body.input}]:body.input;
      if(!Array.isArray(logicalInput))throw new DataAdmissionError(422,'codex_router_invalid_history');
      let completeHistory=true;
      let crossModelHistory: DispatchRequestPreparationInput['crossModelHistory'];
      let webSocketHistoryLookup: 'connection' | 'shared' | undefined;
      const identity=getTrustedDataIdentity(this.input.request);
      let nativeReference:object|undefined;
      if(body.previous_response_id){
        const previous=this.history.get(body.previous_response_id);
        if(previous && !previous.items.some((item:any)=>item?.encrypted_content || item?.type==='compaction')){
          logicalInput=[...previous.items,...logicalInput];body.input=logicalInput;delete body.previous_response_id;
        }else {
          nativeReference=identity && typeof body.previous_response_id==='string'
            ? this.native?.reference(body.previous_response_id,body.model) : undefined;
          if(typeof body.previous_response_id==='string' && this.native?.hasReference(body.previous_response_id) && !nativeReference)
            throw new DataAdmissionError(422,'codex_router_unrestorable_history_start_new_conversation');
          if(nativeReference) {
            completeHistory=false;
          }else if(previous){
            if(!identity) {
              try {
                console.error(JSON.stringify({
                  event: 'codex_router_history_rejected', code: 'codex_router_unrestorable_history_start_new_conversation',
                  ...(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId) ? {requestId} : {}),
                  branch: 'ws_connection_history', reason: 'identity_missing',
                }));
              } catch { /* Diagnostics must not change admission. */ }
              throw new DataAdmissionError(422,'codex_router_unrestorable_history_start_new_conversation');
            }
            webSocketHistoryLookup='connection';
            if(previous.model!==body.model)crossModelHistory={responseId:body.previous_response_id,items:previous.items};
            // Retain the reference for provider/endpoint verification or an opted-in Chat conversion.
            completeHistory=false;
          }else {
            if(!identity)throw new DataAdmissionError(422,'codex_router_history_missing_start_new_conversation');
            webSocketHistoryLookup='shared';
            // A bound model resolves the reference through the shared history RPC.
            completeHistory=false;
          }
        }
      }
      if(value.generate===false){
        if(!completeHistory)throw new DataAdmissionError(422,'codex_router_history_missing_start_new_conversation');
        const id=`resp_bungee_prewarm_${randomUUID()}`;
        const response={id,object:'response',model:body.model,status:'completed',output:[],usage:null};
        stage = 'client_send';
        await send({type:'response.created',sequence_number:0,response:{...response,status:'in_progress'}});
        await send({type:'response.completed',sequence_number:1,response}, undefined, () => {
          terminalSent = true;
          try { this.remember(id, body.model, logicalInput); }
          finally { releaseActive(); }
        });
        return;
      }
      body.stream=true;
      const headers=new Headers(this.input.request.headers);
      for(const name of ['connection','upgrade','content-length','content-encoding','transfer-encoding','sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions'])headers.delete(name);
      headers.set('content-type','application/json');headers.set('accept','text/event-stream');
      const request=new Request(this.input.request.url,{method:'POST',headers,body:JSON.stringify(body),signal});
      deriveWorkerRequestIdentity(this.input.request,request,requestId);
      if(identity)nativeTurn={connection:this.native ??= new NativeResponsesConnection(this.input.bridge, info => this.handleUpstreamClose(info)),turnId:requestId,
        sourceModel:body.model,previousId:body.previous_response_id,reference:nativeReference,inboundHeaders:new Headers(headers)};
      stage = 'gateway_request';
      gatewayRequested = true;
      response = await runWithGatewayHooks(this.hooks,()=>runGatewayRequest(request,this.input.config,{servingRevision:this.input.servingRevision,runtimeState:this.input.runtimeState,webSocketConnection:{id:this.connectionId,signal:session.signal},transport:'websocket',webSocketRequestId:requestId,websocketBridge:this.input.bridge,skipEntryRate:true,
        ...(this.inboundRateLimit ? {inboundRateLimit:this.inboundRateLimit} : {}),
        crossModelHistory,webSocketHistoryLookup,
        nativeResponses:nativeTurn,onNativeExecutionMetadata:receiveMetadata,
        onBeforeDispatch: () => {
          this.native?.pollUpstreamClose();
          if (this.pendingClose) {
            if (this.active === controller) controller.abort(UPSTREAM_CONNECTION_CLOSED);
            return;
          }
          if (this.active === controller) this.activeDispatched = true;
        },
        onNativeControl: sendControl => { if (owning) this.activeControl = sendControl; }, onNativeLateControl: receiveLateControl,
        onBodySettled:outcome=>{turnBodySettled.resolve(outcome);},
        ...(this.input.trackAuxiliary===undefined?{}:{trackAuxiliary:settlement=>this.input.trackAuxiliary!(settlement)}),
        ...(operationId && connectionId && this.input.logging ? {operationLog:{operationId,connectionId,message,logging:this.input.logging,onExecutionMetadata:receiveMetadata}}:{}),
        onCanonicalInput(input){logicalInput=[...input];if(crossModelHistory)completeHistory=true;}}));
      signal.throwIfAborted();
      if (this.active === controller) this.activeDispatched = true;
      stage = 'response_body';
      source=createBodySource(response.body,this.input.bridge.limits.maxMessageBytes,response.headers.get('content-encoding')??'',signal,{requestId,attemptId:requestId,direction:'response',stage:'client-response',version:1,contentType:response.headers.get('content-type')??'',contentEncoding:response.headers.get('content-encoding')??''});
      const wire=response.body && bodySourceFor(response.body)===source ? response.body : source.take() as ReadableStream<Uint8Array>|null;
      const handle:BodyHandle=controlledBodyHandle(source,wire,source.handle(),signal);
      if(!response.ok){
        if (!inner.finalUpstreamResponse && !signal.aborted && response.status !== 499) {
          executionCause ??= inner.executionCause ?? {
            kind: 'rejected',
            code: inner.responseOrigin === 'gateway' ? 'gateway_response_rejected' : 'upstream_response_rejected',
          };
          publish();
        }
        let error=generationError(undefined);
        try{error=generationError(await handle.json({id:'websocket.error',mandatory:true,signal}));}catch{}
        signal.throwIfAborted();
        await settleSource('websocket rejection body settled');
        stage = 'client_send';
        await this.error(send,error.code,response.status,error.details,error.type,'failed',finishTerminal);return;
      }
      let heldTerminal: {type: string; response?: {id?: unknown; output?: unknown}} | undefined;
      const deliver=async(event:any)=>{
        stage = 'response_event';
        if(!event || typeof event.type!=='string')throw new Error('Invalid Responses event');
        if(heldTerminal || upstreamErrorDelivered)throw new Error('Responses event after terminal');
        if(TERMINALS.has(event.type)){
          const bytes=Buffer.byteLength(JSON.stringify(event));
          if(bytes>this.input.bridge.limits.maxMessageBytes)throw new Error('WebSocket message too large');
          terminalLease=new BodyBufferLease();terminalLease.add(bytes*2);
          heldTerminal=event;return;
        }
        if(event.type==='error'){
          // Forwarding the frame as-is preserves the provider's error code, which tells the client whether to reconnect.
          stage = 'client_send';
          await send(event, undefined, () => {
            upstreamErrorDelivered = true;
            finishTerminal();
          });
          return;
        }
        stage = 'client_send';
        await send(event);
      };
      if(response.headers.get('content-type')?.includes('text/event-stream')){
        stage = 'response_sse';
        for await(const event of handle.events({id:'websocket.responses',mandatory:true,signal,backlogEvents:16,backlogBytes:this.input.bridge.limits.maxBufferedBytes})){
          if(event.data==='[DONE]' || !event.hasData)continue;
          await deliver(event.json);
          stage = 'response_sse';
        }
      }else {
        stage = 'response_json';
        const result:any=await handle.json({id:'websocket.responses',mandatory:true,signal});
        if(result?.object!=='response')throw new Error('Invalid Responses JSON');
        await deliver({type:'response.created',response:{...result,status:'in_progress',output:[]}});
        const eventType = typeof result.status === 'string' ? `response.${result.status}` : '';
        if (!TERMINALS.has(eventType) && inner.responseOrigin === 'upstream') {
          syntheticTerminal = true;
          publish();
        }
        await deliver({type:TERMINALS.has(eventType) ? eventType : 'response.completed',response:result});
      }
      stage = 'response_terminal';
      // The provider closed a rejected turn with its own error frame; nothing is held back.
      if(upstreamErrorDelivered){ await settleSource('websocket upstream error settled'); return; }
      const terminalEvent = heldTerminal;
      if (!terminalEvent) throw new Error('Responses stream ended without terminal');
      signal.throwIfAborted();
      const reusableTerminal = terminalEvent.type === 'response.completed' || terminalEvent.type === 'response.incomplete' || terminalEvent.type === 'response.cancelled';
      const terminalDigest = reusableTerminal ? createHash('sha256').update(JSON.stringify(terminalEvent)).digest('hex') : undefined;
      const {id, output} = terminalEvent.response ?? {};
      // An interrupted response is committed like a completed one; other unfinished responses are not continued from.
      const interruptedIncomplete = terminalEvent.type === 'response.incomplete' && (terminalEvent.response as Record<string,any>|undefined)?.incomplete_details?.reason === 'interrupted';
      const terminalHistory = (terminalEvent.type === 'response.completed' || interruptedIncomplete) && terminalDigest && completeHistory && typeof id === 'string' && Array.isArray(output)
        ? {id, items: [...logicalInput, ...output]} : undefined;
      await settleSource('websocket terminal read');
      stage = 'client_send';
      this.sendingTerminal = true;
      try {
        await send(terminalEvent, undefined, () => {
          terminalSent = true;
          if (terminalDigest !== undefined) {
            delivered = terminalDigest;
            completed = !signal.aborted && nativeTurn?.connection.hostCompleted(nativeTurn.turnId) === true;
          }
          try {
            if (terminalHistory) this.remember(terminalHistory.id, body.model, terminalHistory.items);
          } finally { finishTerminal(); }
          flushLateControls();
        });
      } finally {
        this.sendingTerminal = false;
        this.flushPendingClose();
      }
    }catch(error){
      const innerCause = inner.executionCause;
      const callerCancelled = signal.reason === RESPONSE_CANCELLED || signal.reason === RESPONSE_INTERRUPTED;
      const interruptedByPeer = signal.reason === MANAGED_WEBSOCKET_PEER_CLOSED
        && (!innerCause || (innerCause.kind === 'cancelled' && innerCause.code === 'request_aborted'));
      // The gateway only sees an aborted signal; the caller knows which of its own commands caused it.
      const stoppedByCaller = callerCancelled
        && (!innerCause || (innerCause.kind === 'cancelled' && innerCause.code === 'request_aborted'));
      const interruptedByUpstream = signal.reason === UPSTREAM_CONNECTION_CLOSED;
      executionCause = interruptedByPeer ? { kind: 'interrupted', code: 'websocket_peer_closed' }
        : interruptedByUpstream ? { kind: 'interrupted', code: 'upstream_websocket_closed' }
        : stoppedByCaller ? { kind: 'cancelled', source: 'caller', code: signal.reason === RESPONSE_INTERRUPTED ? 'response_interrupted' : 'response_cancelled' }
        : innerCause ?? (error instanceof DataAdmissionError ? { kind: 'rejected', code: error.code }
          : stage === 'client_send' ? { kind: 'transport_error', code: 'websocket_send_failed' } : undefined);
      // An upstream error frame already reached the client: it is the turn's outcome, not a gateway failure.
      if (!executionCause && !upstreamErrorDelivered) fallbackCause = { kind: 'transport_error', code: 'codex_router_generation_failed' };
      if (!signal.aborted && !(error instanceof DataAdmissionError) && !upstreamErrorDelivered) recordGenerationFailure(requestId, stage, error);
      await settleSource('websocket turn failed');
      const interruptedOutcome = callerCancelled ? 'cancelled' : 'failed';
      if(!session.signal.aborted && !terminalSent && !interruptedByUpstream)await this.error(send,signal.aborted?'codex_router_generation_cancelled':error instanceof DataAdmissionError?error.code:'codex_router_generation_failed',error instanceof DataAdmissionError?error.status:signal.aborted?499:502,error instanceof DataAdmissionError?error.details:undefined,undefined,interruptedOutcome,finishTerminal);
    }finally {
      terminalLease?.dispose();
      await settleSource('websocket turn settled');
      if (gatewayRequested) {
        const outcome = await turnBodySettled.promise;
        if (!outcome.clean) recordUnclean(outcome.error);
      }
      await commitNative();
      lateControls = undefined;
      owning = false;
      releaseActive();
      this.flushPendingClose();
      outerFinished = true; publish();
    }
  }
}
