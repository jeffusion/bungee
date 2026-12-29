import { authenticationHeaderNames, stripInboundCredentials } from '../data-admission/authentication';
import { PhysicalRequestBudget, serviceById, serviceLayer, layerEndpoints, layerReferences } from '../worker/upstream/service-execution';
import { resolveReachableEndpoints, resolveReachableServices } from '../utils/endpoint-resolver';
import { createStatusCodeMatcher } from '../worker/utils/status-code-matcher';
import { isServiceReference, type EffectiveRouteConfig, type RuntimeCandidate } from '../worker/types';
import { ANONYMOUS_PRINCIPAL, type CredentialCarrier } from '../plugin-extensions';
import type { PrecompiledHooks } from '../scoped-plugin-registry';
import { randomUUID } from 'node:crypto';
import type { Plugin, PluginHooks } from '@jeffusion/bungee-core/plugin';
import type { GatewayWebSocketInput, GatewayWebSocketResult, WebSocketHandshakeContext, WebSocketMessageView, WebSocketObservationEvent } from './websocket-contracts';
import { gatewayHooks, requireGatewayResult } from './runtime';
import { getScopedPluginRegistry } from '../scoped-plugin-registry';
import { deriveWorkerRequestIdentity, getTrustedDataIdentity, getTrustedWorkerPeer } from '../config-worker/private-transport';
import { canStartRequestLogOperation, hasWorkerAdmissionSession, type WorkerRequestAdmission } from '../data-admission/worker';
import { DataAdmissionError, normalizeAdmissionError } from '../data-admission/errors';
import { isUpstreamNetworkError, isUpstreamTimeoutError } from '../worker/request/proxy';
import { rebaseToUpstream } from '../worker/request/context';
import type { ExpressionContext } from '../expression-engine';
import { analyzeExpressionDependencies, hasBodyModification } from '../utils/expression-dependencies';
import { deepMergeRules } from '../worker/rules/deep-merge';
import { WebSocketObservers } from '../websocket/observation';
import { validateWebSocketRequest } from '../websocket';
import { websocketCredential } from './websocket-credential';
import {ResponsesWebSocketSession} from './responses-websocket-session';
import { buildAttemptEdges, normalizeTopologyClientId } from './topology-edges';
import { createRequestLog, hasRequestLogCollector, type RequestLogSession } from './request-log';
import type { RequestLogWebSocketEvent, LogExecutionCause } from './request-log-contracts';
import type { AccessLogEntry } from '../logger/access-log-writer';
import { createWebSocketMessageView } from '../websocket/message';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import { logger } from '../logger';
import { TOKEN_METERING_SERVICE_ID, TOKEN_METERING_CONTRACT_VERSION } from '../plugin-services';

/** Hosted request-log observers serialize large client frames inline; allow them to outlive the admission RPC. */
export const REQUEST_LOG_WS_OBSERVER_DEADLINE_MS = 2_500;
const WS_METERING_PENDING_LIMIT = 64;

function headerRecord(headers:Headers):Record<string,string> {const result:Record<string,string>={};headers.forEach((value,name)=>{result[name]=value;});return result;}
/** WebSocket is a registered gateway provider, with handshake and read-only message hooks. */
export class WebSocketGatewayPlugin implements Plugin {
  bodyRequirements() { return {request:'none' as const}; }
  register(hooks: PluginHooks): void {
    hooks.onGatewayWebSocket.tapPromise('builtin.websocket', input=>this.upgrade(input));
  }
  private async upgrade(input: GatewayWebSocketInput): Promise<GatewayWebSocketResult> {
    const {request,config,bridge,nativeRequest,server,servingRevision} = input;
    const runtimeState = input.runtimeState;
    const identity = getTrustedDataIdentity(request);
    const logging = input.logging && hasRequestLogCollector(gatewayHooks()) ? input.logging : undefined;
    const binding = identity?.requestLog && identity.requestLog.observationOwnerId === logging?.ownerId
      ? { requestId: identity.requestId, ...identity.requestLog } : undefined;
    let connectionClosed = false;
    let connectionCause: LogExecutionCause | undefined;
    let requestLogApplication: RequestLogSession | undefined;
    const fact = (write: () => void) => { try { write(); } catch { /* logging cannot alter forwarding */ } };
    const closeConnection = () => {
      if (connectionClosed || !binding) return;
      connectionClosed = true;
      fact(() => logging?.accessLogWriter?.writeSemantic({ ...binding, revision: 1, kind: 'closed',
        observation: 'complete', observationEndedAt: Date.now(), executionCause: connectionCause }));
    };
    const reject = (status: number, error: string): GatewayWebSocketResult => {
      connectionCause = { kind: 'rejected', code: error };
      closeConnection();
      return { response: Response.json({ error }, { status }) };
    };
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(bridge.limits.handshakeTimeoutMs)]);
    let settleFailure: unknown;
    let settlementReported = false;
    const reportSettlement = () => {
      if (settlementReported) return;
      settlementReported = true;
      const outcome = settleFailure === undefined ? { clean: true as const } : { clean: false as const, error: settleFailure };
      try { input.onSessionSettled?.(outcome); } catch { /* Settlement is independent from forwarding. */ }
    };
    const invalid = validateWebSocketRequest(request);
    if (invalid) { connectionCause = { kind: 'rejected', code: 'invalid_websocket_upgrade' }; closeConnection(); reportSettlement(); return {response:invalid}; }
    if (hasWorkerAdmissionSession() && !identity) { const result = reject(401,'unauthorized'); reportSettlement(); return result; }
    const connectionId = identity?.requestId ?? randomUUID();
    const registry = getScopedPluginRegistry();
    const leases = new Map<string,()=>void>();
    const retain = (plugin:string,scope='global') => {
      const key = `${plugin}\0${scope}`;
      if (!leases.has(key) && registry?.serviceHost) leases.set(key,registry.serviceHost.acquireLease(plugin,scope));
    };
    let admission: WorkerRequestAdmission | undefined;
    const pendingMetering = new Map<string, Promise<void>>();
    const frames:Array<{phase:PrecompiledHooks|null;id:string;kind:'service'|'endpoint';release:()=>void;closed:boolean}>=[];
    const closeFrame=async(frame:typeof frames[number],ok:boolean)=>{
      if(frame.closed)return;frame.closed=true;
      const context={requestId:connectionId,method:'GET',originalUrl:new URL(request.url),clientIP:'unknown',
        success:ok,latencyMs:0,...(frame.kind==='service'?{serviceName:frame.id}:{upstreamId:frame.id}),headers:{},body:undefined,error:new Error('websocket_handshake_failed')};
      try{if(!ok)await frame.phase?.hooks.onError.promise(context);}
      finally{try{await frame.phase?.hooks.onFinally.promise(context);}finally{frame.release();}}
    };
    let settled = false;
    let committed = false;
    let resolveCompletion!:()=>void;
    const completion = new Promise<void>(resolve=>{resolveCompletion=resolve;});
    input.retain(completion);
    const finish = async () => {
      if (settled) return; settled=true;
      try {
        await Promise.all(pendingMetering.values());
        for(const frame of [...frames].reverse()){
          try { await closeFrame(frame,committed); } catch (error) { settleFailure ??= error; }
        }
        try { await admission?.release({ strict: Boolean(input.onSessionSettled) }); }
        catch (error) { settleFailure ??= error; }
      } finally {
        // Every owner released before the version slot learns this session ended.
        for (const release of leases.values()) {
          try { release(); } catch (error) { settleFailure ??= error; }
        }
        reportSettlement();
        resolveCompletion();
      }
    };
    try {
      const decision = requireGatewayResult(await gatewayHooks().onGatewayRoute.promise({request,config}),'onGatewayRoute');
      const route = decision.route;
      if (!route) return reject(404,'route_not_found');
      if (route.websocket?.enabled!==true) return reject(426,'websocket_disabled');
      if (decision.response) { connectionCause = { kind: 'rejected', code: 'websocket_route_rejected' }; return {response:decision.response}; }
      const routeHooks = registry?.getRoutePrecompiledHooks(route.path)?.hooks;
      const effective = requireGatewayResult(decision.effective,'onGatewayRoute');
      const headers = new Headers(request.headers);
      const url = new URL(request.url);
      // Captured before inbound credential stripping and scoped strictly to onGatewayAdmission.
      const rateLimitHeaders = headerRecord(headers);
      const rateLimitUrl = new URL(url);
      const credentialHeaderNames = authenticationHeaderNames(identity?.authentication);
      let effectivePrincipal = identity?.principal;
      let handshakeStrippedCarriers: CredentialCarrier[] = [];
      if (identity && hasWorkerAdmissionSession()) {
        const handlers = registry?.getGlobalAdmissionHandlers() ?? [];
        for (const handler of handlers) retain(handler.pluginName);
        admission = requireGatewayResult(await gatewayHooks().onGatewayAdmissionSession.promise({ handlers,
          identity: { requestId: connectionId, principal: identity.principal, authentication: identity.authentication,
            routeId: route.id ?? route.path, serviceId: null },
          invoke: (plugin, method, payload, target, proof, admissionProof) => registry!.invokeAdmissionRpc(plugin, method, payload, target,
            leases.get(`${plugin}\0global`)!, proof, admissionProof)}), 'onGatewayAdmissionSession');
        const inbound = await admission.resolveInbound({ attemptId: connectionId, upstreamId: 'entry', url: url.origin + url.pathname, model: null }, signal);
        effectivePrincipal = inbound.principal;
        handshakeStrippedCarriers = [...inbound.stripCarriers];
        stripInboundCredentials(headers, url, inbound.stripCarriers);
        admission.pinInbound(effectivePrincipal, inbound.stripCarriers);
      }
      // The Responses session receives the sanitized original path, not the upstream rewrite.
      const sessionUrl = url.href;
      for (const [pattern,replacement] of Object.entries(route.path_rewrite ?? {})) {
        const expression = new RegExp(pattern);
        if (expression.test(url.pathname)) {url.pathname=url.pathname.replace(expression,replacement);break;}
      }
      const rateLimitContext = (): ExpressionContext => ({headers:rateLimitHeaders,body:undefined,request:{headers:rateLimitHeaders},
        url:{pathname:url.pathname,search:rateLimitUrl.search,host:rateLimitUrl.host,protocol:rateLimitUrl.protocol},method:'GET',env:process.env as Record<string,string>});
      const reachableServices = resolveReachableServices(effective, config.services);
      const wsConditions = [
        ...resolveReachableEndpoints(effective,config.services).map(e=>e.condition),
        ...(effective.service_references ?? []).map(ref=>ref.condition),
        ...reachableServices.flatMap(service => (service.service_references ?? []).map(ref=>ref.condition)),
      ];
      if (analyzeExpressionDependencies({request:route.request,selection:wsConditions,hash:effective.load_balancing?.hash_policy?.expression,rate:route.rate_limit?.key_expression},'request').requestBody || hasBodyModification(route.request?.body)) return reject(422,'websocket_body_rules_unsupported');
      const rate = requireGatewayResult(await gatewayHooks().onGatewayAdmission.promise({route,trustedPeer:getTrustedWorkerPeer(request),context:rateLimitContext(),servingRevision,signal}),'onGatewayAdmission');
      if (!rate.allowed) { connectionCause = { kind: 'rejected', code: rate.retryAfterMs===undefined?'rate_limit_unavailable':'rate_limited' }; return {response:Response.json({error:rate.retryAfterMs===undefined?'rate_limit_unavailable':'rate_limited'},{status:rate.retryAfterMs===undefined?503:429,
        headers:rate.retryAfterMs===undefined?{}:{'retry-after':String(Math.max(1,Math.ceil(rate.retryAfterMs/1000)))}})};
      }
      const sessionMode=await routeHooks?.onWebSocketSessionMode.promise(new URL(request.url));
      const bodyConfig = config.logging?.body;
      requestLogApplication = createRequestLog(registry?.getRequestLogHooks?.(route.path), gatewayHooks(),
        request, route.path, 'websocket', connectionId, logging, {
          acceptsOperations: async (onRejected, trace) => {
            if (!bridge.accepting) { onRejected?.('bridge-closing'); return false; }
            if (!await canStartRequestLogOperation(onRejected, trace)) return false;
            if (!bridge.accepting) { onRejected?.('bridge-closing'); return false; }
            return true;
          },
          webSocketMode: sessionMode,
          maxBodyBytes: bodyConfig?.enabled ? bodyConfig.max_size ?? DEFAULT_BODY_LOG_MAX_BYTES : undefined,
        });
      const protocolObservers = requestLogApplication && new WebSocketObservers(
        { connectionId, routeId: route.path, upstreamId: '', upstreamUrl: '', servingRevision },
        [{
          pluginName: 'request-log-application',
          deadlineMs: REQUEST_LOG_WS_OBSERVER_DEADLINE_MS,
          recoverClientTimeout: (message, detail) => requestLogApplication?.recoverWebSocketOperation(message, detail) === true,
          onIncomplete: (reason, detail, message) => requestLogApplication?.close('lost', { observationCause: reason, observationDetail: detail, observationMessage: message }),
          hooks: {
            hasCallbacks: () => true,
            promise: async event => {
              if (event.phase === 'message') await requestLogApplication?.observeWebSocket(event.message, event.isActive);
            },
          },
        }],
      );
      const observeProtocolMessage = (direction: 'client' | 'upstream', message: WebSocketMessageView,
        relatedOperationId?: string, disposition?: Pick<RequestLogWebSocketEvent, 'hostedErrorOutcome' | 'settled'>, messageSequence?: number) => {
        const projection = requestLogApplication?.prepareWebSocket({ kind: 'websocket', direction, message, relatedOperationId, messageSequence, ...disposition });
        if (projection) protocolObservers?.emit({ phase: 'message', direction, message: projection });
      };
      const closeRequestLog = async (code: number, reason: string, metrics: import('./websocket-contracts').WebSocketSessionMetrics) => {
        try { await protocolObservers?.close({ phase: 'close', code, reason, metrics }); }
        finally {
          requestLogApplication?.close('complete', {
            closeCode: code,
            ...(metrics.clientDisconnected ? { clientDisconnected: true as const } : {}),
            ...(metrics.closedBy ? { closedBy: metrics.closedBy } : {}),
          });
          closeConnection();
        }
      };
      const routeId = route.id ?? route.path;
      const handlers = registry?.getGlobalAdmissionHandlers() ?? [];
      const serviceHost = registry?.serviceHost;
      const declarations = serviceHost?.serviceDeclarations();
      const meteringProviders = new Set(handlers.filter(handler => handler.prepareAdmissionAttempt).flatMap(handler =>
        (declarations?.get(handler.pluginName)?.consumes ?? []).filter(service => service.process === 'worker'
          && service.id === TOKEN_METERING_SERVICE_ID && service.version === TOKEN_METERING_CONTRACT_VERSION).map(service => service.plugin)));
      if(sessionMode==='responses'){
        for(const owner of registry?.getRoutePluginOwners(route.path) ?? [])retain(owner.pluginName,owner.scopeKey);
        if (admission) {
          const endpoint = resolveReachableEndpoints(effective, config.services)[0];
          if (!endpoint) return reject(503, 'upstream_unavailable');
          await admission.prepare({attemptId:connectionId,upstreamId:endpoint.id ?? '0',url:endpoint.target,model:null,body:undefined,transport:'websocket'},signal);
          effectivePrincipal = admission.admittedPrincipal;
        }
        const sessionRequest = new Request(sessionUrl, { method: request.method, headers, signal: request.signal });
        deriveWorkerRequestIdentity(request, sessionRequest, connectionId, effectivePrincipal);
        const inboundRateLimit = handshakeStrippedCarriers.length > 0
          ? Object.freeze({
              headers: Object.freeze({ ...rateLimitHeaders }),
              url: rateLimitUrl.href,
              strippedCarriers: Object.freeze(handshakeStrippedCarriers.map(carrier => Object.freeze({ ...carrier }))),
            })
          : undefined;
        const session = new ResponsesWebSocketSession({ ...input, request: sessionRequest, logging }, gatewayHooks(), inboundRateLimit);
        const response = await bridge.upgradeSession(nativeRequest, server, {
          signal,
          onMessage: (transport, message, messageSequence) => {
            const receivedAt = Date.now();
            const operationId = randomUUID();
            if (!protocolObservers) return session.onMessage(transport, message, operationId);
            const receiveMetadata = requestLogApplication!.createExecutionMetadataReceiver(operationId, receivedAt);
            const observationActive = requestLogApplication!.webSocketOperationActive(operationId);
            observeProtocolMessage('client', message, operationId, undefined, messageSequence);
            const handling = session.onMessage(transport, message, operationId, (value, hostedErrorOutcome, sequence) => {
              if (observationActive()) observeProtocolMessage('upstream', createWebSocketMessageView(value), operationId, { hostedErrorOutcome }, sequence);
            }, operationId, connectionId, receiveMetadata);
            return Promise.resolve(handling).finally(() => {
              if (observationActive()) observeProtocolMessage('upstream', createWebSocketMessageView(''), operationId, { settled: true });
            });
          },
          onClose: async (code, reason, metrics) => {
            try {
              try { await session.dispose(); } catch (error) { settleFailure ??= error; }
              try { await closeRequestLog(code, reason, metrics); } catch (error) { settleFailure ??= error; }
            } finally { await finish(); }
          },
        });
        if(response){
          try { await session.dispose(); } catch (error) { settleFailure ??= error; }
          connectionCause = { kind: 'rejected', code: 'websocket_upgrade_rejected' };
          return {response};
        }
        committed=true;return {};
      }
      const budget=new PhysicalRequestBudget(config,effective,signal);
      const clientId = normalizeTopologyClientId(getTrustedWorkerPeer(request));
      let attemptNumber = 0;
      let handshake:WebSocketHandshakeContext={connectionId,routeId:route.path,upstreamId:'',url:new URL(url),headers:new Headers(headers),signal};
      for(const owner of registry?.getRoutePluginOwners(route.path) ?? [])retain(owner.pluginName,owner.scopeKey);
      const routePhase=registry?.getPrecompiledHooks(route.path).routePhase;
      if(routePhase){const run=()=>routePhase.hooks.onWebSocketHandshake.promise(handshake);handshake=registry?await registry.runWithRequestLeases(leases,run):await run();}
      const contextFor=(context:WebSocketHandshakeContext):ExpressionContext=>({headers:headerRecord(context.headers),body:undefined,request:{headers:headerRecord(context.headers)},
        url:{pathname:context.url.pathname,search:context.url.search,host:context.url.host,protocol:context.url.protocol},method:'GET',env:process.env as Record<string,string>});
      const dial=async(layer:EffectiveRouteConfig,parent:WebSocketHandshakeContext,ids:string[]):Promise<Response|undefined>=>{
        const upstreams=layerEndpoints(layer,runtimeState);
        const baseContext=contextFor(parent);
        const inputFor=(candidate:RuntimeCandidate)=>({
          routeId:route.id ?? route.path,
          entryRouteId:route.id,
          serviceIds:ids,
          candidateKind:isServiceReference(candidate)?'service' as const:'endpoint' as const,
          candidateId:isServiceReference(candidate)?candidate.service_id:candidate.upstream_id,
          principal:effectivePrincipal ?? ANONYMOUS_PRINCIPAL,
          headers:baseContext.headers,
          body:undefined,
          url:baseContext.url,
          method:'GET',
          now:Date.now(),
        });
        const candidateContext=(candidate:RuntimeCandidate):ExpressionContext=>({
          ...baseContext,
          pluginCondition:(pluginName,conditionKey)=>registry?.evaluateRoutingCondition(pluginName,{key:conditionKey,...inputFor(candidate)}) ?? false,
        });
        const candidateFilter=(candidate:RuntimeCandidate):boolean=>
          registry?.shouldIncludeRoutingCandidate(route.path, inputFor(candidate)) ?? true;
        const coordinator=requireGatewayResult(await gatewayHooks().onGatewayFailover.promise({upstreams,runtimeState,references:layerReferences(config,layer,runtimeState),
          route:layer,recoveryIntervalMs:layer.failover?.recovery?.backoff_base_ms ?? 5000,context:baseContext,candidateContext,candidateFilter}),'onGatewayFailover');
        let last:Response|undefined;
        while(coordinator.hasNext()){
          signal.throwIfAborted();
          const selected=requireGatewayResult(await gatewayHooks().onGatewaySelect.promise({upstreams,route:layer,runtimeState,context:baseContext,candidateContext,candidateFilter,coordinator}),'onGatewaySelect');
          if(!selected.upstream && !selected.reference)break;
          let frame:typeof frames[number]|undefined;
          let release:()=>void=()=>{};
          try{
            let current:WebSocketHandshakeContext={...parent,url:new URL(parent.url),headers:new Headers(parent.headers)};
            if(selected.reference){
              const reference=selected.reference;const service=serviceById(config,reference.service_id);
              if(ids.includes(service.id))throw new DataAdmissionError(422,'service_reference_cycle');
              const phase=registry?.getPrecompiledHooks(route.path,undefined,service.id).servicePhase ?? null;
              for(const owner of registry?.getServicePluginOwners?.(route.path,service.id) ?? [])retain(owner.pluginName,owner.scopeKey);
              const key=layer.state_key ?? layer.path;runtimeState?.incrementActiveConnections(key,reference.id);
              frame={phase,id:service.id,kind:'service',release:()=>runtimeState?.decrementActiveConnections(key,reference.id),closed:false};frames.push(frame);
              if(phase){const run=()=>phase.hooks.onWebSocketHandshake.promise(current);current=registry?await registry.runWithRequestLeases(leases,run):await run();}
              last=await dial(serviceLayer(layer,service),current,[...ids,service.id]);
            }else{
              const upstream=selected.upstream!;
              if(selected.shouldTransitionToHalfOpen)upstream.status='HALF_OPEN';
              const stateKey=layer.state_key ?? layer.path;
              const edges = buildAttemptEdges(clientId, route, route, undefined, undefined, ids, upstream.target);
              runtimeState?.incrementActiveConnections(stateKey,upstream.upstream_id);
              let released=false;
              release=()=>{
                if(released)return;
                released=true;
                runtimeState?.decrementActiveConnections(stateKey,upstream.upstream_id);
                runtimeState?.releaseHalfOpenSlot(stateKey,upstream.upstream_id);
              };
              const rules=deepMergeRules(route.request ?? {},upstream.request ?? {});
              if(hasBodyModification(rules.body)||analyzeExpressionDependencies(rules,'request').requestBody)throw new DataAdmissionError(422,'websocket_body_rules_unsupported');
              await gatewayHooks().onGatewayHeaderRules.promise(current.headers,rules.headers,contextFor(current));
              current.url.search=requireGatewayResult(await gatewayHooks().onGatewayQueryRules.promise(current.url.searchParams,rules.query,contextFor(current),{}),'onGatewayQueryRules').toString();
              rebaseToUpstream({url:current.url,method:'GET',headers:headerRecord(current.headers)},upstream);
              current={...current,upstreamId:upstream.upstream_id};
              const owners=registry?.getWebSocketOwners(route.path,upstream.upstream_id,ids) ?? [];
              for(const owner of [...owners,...(registry?.getWebSocketHandshakeOwners(route.path,upstream.upstream_id,ids) ?? []),...(registry?.getBoundControlOwners(route.path,upstream.upstream_id) ?? [])])retain(owner.pluginName,owner.scopeKey);
              const phase=registry?.getPrecompiledHooks(route.path,upstream.upstream_id,ids).upstreamPhase ?? null;
              frame={phase,id:upstream.upstream_id,kind:'endpoint',release,closed:false};frames.push(frame);
              if(phase){const run=()=>phase.hooks.onWebSocketHandshake.promise(current);current=registry?await registry.runWithRequestLeases(leases,run):await run();}
              await admission?.prepare({attemptId:connectionId,upstreamId:upstream.upstream_id,url:current.url.href,model:null,body:undefined,transport:'websocket',serviceId:ids.at(-1) ?? null},signal);
              const acquire=()=>websocketCredential(upstream,current.url,current.headers,servingRevision,connectionId,signal,credentialHeaderNames);
              const outbound=registry?await registry.runWithRequestLeases(leases,acquire):await acquire();
              const target=new URL(current.url);
              if(!['http:','https:','ws:','wss:'].includes(target.protocol)||target.username||target.password||target.hash)throw new DataAdmissionError(422,'websocket_target_invalid');
              target.protocol=target.protocol==='https:'?'wss:':target.protocol==='http:'?'ws:':target.protocol;
              const upstreamUrl = current.url.href.replace(/^wss:/,'https:').replace(/^ws:/,'http:');
              const connectionAdmission = admission;
              const onMeteringResult: WebSocketObservationEvent['onMeteringResult'] =
                connectionAdmission && meteringProviders.size ? (result, clientModel) => {
                  if (pendingMetering.has(result.requestId)) return;
                  if (pendingMetering.size >= WS_METERING_PENDING_LIMIT) {
                    if (!settleFailure) logger.warn({ connectionId }, 'WebSocket metering limit reached');
                    settleFailure ??= new Error('websocket_metering_capacity');
                    return;
                  }
                  const task = (async () => {
                    const model = result.model ?? null;
                    const prepared = await connectionAdmission.prepare({
                      attemptId: result.attemptId, upstreamId: upstream.upstream_id, url: upstreamUrl, model, clientModel: clientModel ?? null,
                      serviceId: ids.at(-1) ?? null, serviceIds: ids, body: { model, stream: true },
                      observedMetering: { ...result, routeId, ...(route.id ? { routeUid: route.id } : {}), upstreamId: upstream.upstream_id, serviceIds: ids },
                    }, AbortSignal.timeout(bridge.limits.handshakeTimeoutMs));
                    const outcome = result.outcome === 'aborted' ? 'cancelled' : result.outcome;
                    const results = await Promise.allSettled(prepared.map(entry => entry.onResult?.({ sent: true, outcome })));
                    for (const entry of results) if (entry.status === 'rejected') throw entry.reason;
                  })().catch(error => {
                    settleFailure ??= error;
                    logger.warn({ connectionId, requestId: result.requestId,
                      code: normalizeAdmissionError(error)?.code ?? 'websocket_metering_failed' }, 'WebSocket metering settlement failed');
                  }).finally(() => { pendingMetering.delete(result.requestId); });
                  pendingMetering.set(result.requestId, task);
                } : undefined;
              const attemptObservers=new WebSocketObservers({connectionId,keyId:effectivePrincipal?.domain==='data'?effectivePrincipal.keyId:null,routeId:route.path,
                ...(route.id ? { routeUid: route.id } : {}), upstreamId:upstream.upstream_id,upstreamUrl,servingRevision,serviceIds:Object.freeze([...ids])},
              owners.map(owner => onMeteringResult && meteringProviders.has(owner.pluginName)
                && serviceHost?.hasLocalService(owner.pluginName, owner.scopeKey, TOKEN_METERING_SERVICE_ID, TOKEN_METERING_CONTRACT_VERSION)
                ? { ...owner, onMeteringResult } : owner));
              budget.take();
              let attempt: AccessLogEntry | undefined;
              let attemptCause: LogExecutionCause | undefined;
              let attemptSettled = false;
              connectionCause = undefined;
              const writeAttempt = () => {
                if (!attempt) return;
                attempt.revision++;
                const snapshot = { ...attempt };
                fact(() => logging?.accessLogWriter?.writeAttempt(snapshot));
              };
              last=await bridge.upgrade(nativeRequest,server,{url:target,headers:outbound,signal,
                onTransfer: (tx, rx) => runtimeState?.recordEdgeActivity(edges, tx, rx),
                onExecutionCause: cause => {
                  if (connectionClosed) return;
                  connectionCause ??= cause;
                  if (!attemptSettled && !attemptCause) attemptCause = cause;
                },
                onExecution: () => {
                  if (!binding || !logging?.accessLogWriter) return;
                  const attemptUpstream = `${target.origin}${target.pathname}`;
                  fact(() => logging.accessLogWriter?.patchMetadata({ ...binding, metadata: { routePath: route.path, upstream: attemptUpstream } }));
                  attempt = { requestId: randomUUID(), revision: 0, scope: 'connection', recordKind: 'attempt',
                    accessId: connectionId, parentRequestId: connectionId, timestamp: Date.now(), method: 'WS',
                    path: new URL(request.url).pathname, status: null, duration: 0, transportType: 'websocket',
                    routePath: route.path, upstream: attemptUpstream, attemptUpstream,
                    attemptNumber: ++attemptNumber, requestType: 'final', transportOutcome: 'pending' };
                  writeAttempt();
                },
                onUpstreamResponse: status => { if (attempt) { attempt.status = status; writeAttempt(); } },
                onOpen:()=>attemptObservers.emit({phase:'open'}),
                onMessage:(direction,message,messageSequence)=>{
                  attemptObservers.emit({phase:'message',direction,message,messageSequence});
                  if (direction === 'client') observeProtocolMessage(direction, message, undefined, undefined, messageSequence);
                },
                onDownstreamMessage: protocolObservers ? ((message, sequence) => observeProtocolMessage('upstream', message, undefined, undefined, sequence)) : undefined,
                onDispatch: (message, outcome) => requestLogApplication?.dispatchWebSocket(message, outcome, `${target.origin}${target.pathname}`),
                onClose:async(code,reason,metrics)=>{
                  try {
                    const results=await Promise.allSettled([attemptObservers.close({phase:'close',code,reason,metrics}),
                      closeRequestLog(code,reason,metrics)]);
                    for(const entry of results){if(entry.status==='rejected')settleFailure ??= entry.reason;}
                  }
                  finally { await finish(); }
                  }});
              attemptSettled = true;
              if (attempt) {
                attempt.duration = Math.max(0, Date.now() - attempt.timestamp);
                attempt.transportOutcome = attemptCause?.kind === 'cancelled' ? 'cancelled'
                  : attemptCause ? 'failed' : attempt.status === 101 ? 'completed' : 'failed';
                attempt.transportCode = attemptCause?.code;
                writeAttempt();
              }
            }
            if(!last)return undefined;
            release();if(frame)await closeFrame(frame,false);
            const retry=layer.failover?.enabled && layer.failover.retry_on && createStatusCodeMatcher(layer.failover.retry_on)(last.status);
            if(!retry||!coordinator.hasNext())return last;
            await last.body?.cancel();
          }catch(error){
            release();if(frame)await closeFrame(frame,false);
            const admissionError=normalizeAdmissionError(error);
            if(admissionError)throw admissionError;
            if(signal.aborted||!layer.failover?.enabled||!(isUpstreamNetworkError(error)||isUpstreamTimeoutError(error)))throw error;
            if(!coordinator.hasNext())throw error;
          }
        }
        return last ?? Response.json({error:'upstream_unavailable'},{status:503});
      };
      const routeContext = contextFor(handshake);
      const routeCondition = registry?.evaluateRouteConditions(route.path, {
        routeId: route.id ?? route.path, entryRouteId: route.id,
        serviceIds: [], candidateKind: 'route', candidateId: route.id ?? route.path,
        principal: effectivePrincipal ?? ANONYMOUS_PRINCIPAL,
        headers: routeContext.headers, body: undefined, url: routeContext.url, method: 'GET', now: Date.now(),
      });
      if (routeCondition?.allowed === false) {
        throw new DataAdmissionError(routeCondition.status ?? 429, routeCondition.error ?? 'routing_condition_denied');
      }
      const response=await dial(effective,handshake,[]);
      if(response){connectionCause ??= { kind: 'rejected', code: 'websocket_handshake_rejected' };return {response};}
      committed=true;return {};
    } catch (error) {
      const admissionError=normalizeAdmissionError(error);
      connectionCause ??= admissionError ? { kind: 'rejected', code: admissionError.code }
        : { kind: 'transport_error', code: 'websocket_handshake_failed' };
      return { response: Response.json({ error: admissionError?.code ?? 'websocket_handshake_failed' }, { status: admissionError?.status ?? 502 }) };
    } finally {
      // Successful upgrade transfers ownership to native close + observation cleanup.
      if (!committed) {
        requestLogApplication?.close('complete', { executionCause: connectionCause });
        closeConnection();
        try { await finish(); }
        catch (error) { settleFailure ??= error; reportSettlement(); }
      }
    }

  }
}
