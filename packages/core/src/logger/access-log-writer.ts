import { Database } from 'bun:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { initializeAccessDatabaseConnection } from '../access-database';
import { storageMessageBytes } from '../plugin-state/message-size';
import { LogQueryService, type LogEntry } from '../api/logs';
import type { ConfirmedLogOwnerEnd, ContentView, LogContentPatch, LogMetadataPatch, LogRequestMetadata, LogObservationBinding, LogRequestInit,
  LogSemanticFact, LogTransportPatch, RequestLogRecord, RequestResult, RequestLogScope, RequestLogTransportFacts } from '../gateway/request-log-contracts';

export interface ProcessingStep { step: string; detail?: any; timestamp: number; duration?: number }
export interface AccessLogIdentity {
  recordKind?: 'access' | 'operation' | 'attempt'; accessId?: string; operationId?: string;
  protocol?: string; operation?: string; closeCode?: number;
}
/** Attempt fields describe diagnostic executions, never the primary request result. */
export interface AccessLogEntry extends AccessLogIdentity {
  scope: RequestLogScope; revision: number;
  requestId: string; timestamp: number; method: string; path: string; status: number | null; duration: number;
  transportType?: 'http' | 'websocket' | null; query?: string; routePath?: string; upstream?: string;
  transformer?: string; transformedPath?: string; processingSteps?: ProcessingStep[];
  authSuccess?: boolean; authLevel?: string; errorMessage?: string;
  reqBodyId?: string; respBodyId?: string; reqHeaderId?: string; respHeaderId?: string;
  originalReqHeaderId?: string; originalReqBodyId?: string; isFailoverAttempt?: boolean;
  parentRequestId?: string; attemptNumber?: number; attemptUpstream?: string; requestType?: 'final' | 'retry' | 'recovery';
  /** Upstream-attempt diagnostics only; these never project the primary result. */
  transportOutcome?: 'pending'|'completed'|'failed'|'cancelled'|'unknown'; transportCode?: string;
  protocolOutcome?: 'completed'|'failed'|'incomplete'|'cancelled'; protocolCode?: string;
}
type Facts = {
  init?: LogRequestInit; binding?: LogObservationBinding; semantic?: LogSemanticFact;
  transport?: LogTransportPatch; input?: Partial<ContentView>; output?: Partial<ContentView>;
  result?: RequestResult; settledAt?: number; deadline?: number; metadata?: LogRequestMetadata;
  deliveryClosed?: true; deliverySequence?: number;
};
export interface TopologyEdgeObservation {
  readonly timestamp: number;
  readonly fromId: string;
  readonly toId: string;
  readonly edgeKind: 'client_route' | 'route_route' | 'route_service' | 'service_service' | 'route_endpoint' | 'service_endpoint';
  readonly pluginName?: string;
  /** `activity` only refreshes last_seen_at: it never counts a request or adds latency. */
  readonly outcome: 'succeeded' | 'failed' | 'cancelled' | 'activity';
  readonly durationMs: number;
}
type Event = { kind: 'init'; value: LogRequestInit } | { kind: 'binding'; value: LogObservationBinding }
  | { kind: 'semantic'; value: LogSemanticFact } | { kind: 'transport'; value: LogTransportPatch }
  | { kind: 'content'; value: LogContentPatch } | { kind: 'owner'; value: ConfirmedLogOwnerEnd }
  | { kind: 'metadata'; value: LogMetadataPatch }
  | { kind: 'attempt'; value: AccessLogEntry }
  | { kind: 'topology_edges'; value: readonly TopologyEdgeObservation[] };
const DEADLINE_MS = 1000;
const MAX_RETAINED_BYTES = 64 * 1024 * 1024;
function validateContent(content: Partial<ContentView>, complete = false): void {
  if (!content || typeof content !== 'object' || Object.keys(content).some(key=>!['capture','contentRef','nativeRef','projection'].includes(key))) throw new Error('request_log_content_invalid');
  if (content.projection !== undefined && content.projection !== 'complete' && content.projection !== 'partial') throw new Error('request_log_content_invalid');
  for (const key of ['capture','contentRef','nativeRef'] as const) {
    const value=content[key];
    if (complete && !value) throw new Error('request_log_content_invalid');
    if (value && (!['pending','available','empty','unavailable'].includes(value.state)
      || (value.state==='unavailable' && (typeof value.reason!=='string'||!value.reason))
      || (key!=='capture' && value.state==='available' && (typeof (value as any).ref!=='string'||!(value as any).ref)))) throw new Error('request_log_content_invalid');
  }
  if (complete && !content.projection) throw new Error('request_log_content_invalid');
}
function mergeContent(current: Partial<ContentView> = {}, patch: Partial<ContentView>): Partial<ContentView> {
  const merged = { ...current };
  for (const key of ['capture', 'contentRef', 'nativeRef'] as const) {
    const value = patch[key];
    if (value && (!current[key] || current[key]?.state === 'pending')) (merged as any)[key] = value;
  }
  if (patch.projection) merged.projection = current.projection === 'partial' ? 'partial' : patch.projection;
  return merged;
}
function identityEqual(a: LogObservationBinding, b: LogObservationBinding): boolean {
  return a.requestId === b.requestId && a.ownerId === b.ownerId && a.observationOwnerId === b.observationOwnerId;
}

/** Every physical writer uses this same persisted transaction reducer. */
export class AccessLogWriter {
  private readonly db: Database;
  private queue: { event: Event; bytes: number }[] = [];
  private retainedBytes = 0;
  private inFlight: Promise<void> | undefined;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private scheduled = false;
  private closed = false;
  private projectionSink?: (entry: LogEntry) => void;
  private pendingNotifications = 0;
  private notifications = new Set<Promise<void>>();
  private projected = new Set<string>();
  private correctionCursor = '';
  private correctionsPending = false;
  constructor(databaseOrPath: Database | string, private readonly maxQueuedEntries = 4096, private readonly kernelBootId?: string, private readonly ownsDatabase = true) {
    if (typeof databaseOrPath === 'string') fs.mkdirSync(path.dirname(databaseOrPath), { recursive: true });
    this.db = typeof databaseOrPath === 'string' ? new Database(databaseOrPath) : databaseOrPath;
    try {
      initializeAccessDatabaseConnection(this.db);
      this.db.query('SELECT facts,deadline,settled,owner_pending,kernel_boot_id FROM request_log_facts LIMIT 0').all();
      this.db.query('SELECT record_json,result_state,main_request,scope,revision FROM access_logs LIMIT 0').all();
      this.retentionWatermark();
      this.armDeadline();
    } catch (error) { if (this.ownsDatabase) this.db.close(true); throw error; }
  }
  beginRequest(value: LogRequestInit): boolean { return this.enqueue({ kind: 'init', value }); }
  bindObservation(value: LogObservationBinding): boolean { return this.enqueue({ kind: 'binding', value }); }
  writeSemantic(value: LogSemanticFact): boolean { return this.enqueue({ kind: 'semantic', value }); }
  patchTransport(value: LogTransportPatch): boolean { return this.enqueue({ kind: 'transport', value }); }
  patchContent(value: LogContentPatch): boolean { return this.enqueue({ kind: 'content', value }); }
  patchMetadata(value: LogMetadataPatch): boolean { return this.enqueue({ kind: 'metadata', value }); }
  endOwner(value: ConfirmedLogOwnerEnd): boolean { return this.enqueue({ kind: 'owner', value }); }
  writeAttempt(value: AccessLogEntry): boolean { return this.enqueue({ kind: 'attempt', value }); }
  recordTopologyEdges(value: readonly TopologyEdgeObservation[]): boolean {
    if (!value.length) return true;
    return this.enqueue({ kind: 'topology_edges', value });
  }
  getDatabase(): Database { return this.db; }
  setProjectionSink(sink: (entry: LogEntry) => void): void {
    this.projectionSink = sink;this.correctionsPending=true;this.correctionCursor='';this.scheduleFlush();
  }
  /** Called by the master holding the access database instance lock, before starting producers. */
  recoverKernelBoot(bootId: string): void {
    this.recoverOwners(() => {
      this.db.query(`INSERT INTO request_log_owner_ends(owner_id,ended_at,reason)
        SELECT DISTINCT owner.value,?,'process_exit' FROM request_log_facts AS pending,
        json_each(json_array(json_extract(pending.facts,'$.init.ownerId'),
          json_extract(pending.facts,'$.binding.ownerId'),json_extract(pending.facts,'$.binding.observationOwnerId'),
          json_extract(pending.facts,'$.transport.ownerId'))) AS owner
        WHERE pending.owner_pending=1 AND pending.kernel_boot_id<>? AND owner.type='text' AND owner.value<>''
        ON CONFLICT(owner_id) DO NOTHING`).run(Date.now(), bootId);
      const pending = this.db.query<{request_id: string; facts: string}, [string,string]>(`SELECT request_id,facts FROM request_log_facts
        WHERE owner_pending=1 AND kernel_boot_id<>? AND request_id>? ORDER BY request_id LIMIT 256`);
      let after = '';
      for (let rows = pending.all(bootId, after); rows.length; rows = pending.all(bootId, after)) {
        for (const row of rows) this.save(row.request_id, JSON.parse(row.facts));
        after = rows.at(-1)!.request_id;
      }
    });
  }
  /** Called by ingress after acquiring the same exclusive lock file and before serving requests. */
  replaceIngressOwner(lockId: string, ownerId: string): void {
    this.recoverOwners(() => {
      const previous = this.db.query<{owner_id: string}, [string]>('SELECT owner_id FROM request_log_ingress_owners WHERE lock_id=?').get(lockId);
      if (previous?.owner_id === ownerId) return;
      if (previous) this.applyOwnerEnd({ownerId: previous.owner_id, endedAt: Date.now(), reason: 'process_replaced'});
      this.db.query(`INSERT INTO request_log_ingress_owners VALUES(?,?)
        ON CONFLICT(lock_id) DO UPDATE SET owner_id=excluded.owner_id`).run(lockId, ownerId);
    });
  }
  private recoverOwners(recover: () => void): void {
    try { this.db.transaction(recover).immediate(); }
    catch (error) { this.projected.clear(); throw error; }
    this.emitProjections();
    this.armDeadline();
  }
  private enqueue(event: Event): boolean {
    if (this.closed || this.queue.length >= Math.min(this.maxQueuedEntries,4096)) return false;
    // Copy producer-owned objects before returning to proxy traffic.
    try {
      const bytes = storageMessageBytes([event]);
      if (this.retainedBytes + bytes > MAX_RETAINED_BYTES) return false;
      this.queue.push({ event: structuredClone(event), bytes });
      this.retainedBytes += bytes;
    } catch { console.error('Rejected request log fact: uncloneable value'); return false; }
    this.scheduleFlush();
    return true;
  }
  private scheduleFlush():void{
    if (!this.scheduled && !this.closed) {
      this.scheduled = true;
      queueMicrotask(() => { this.scheduled = false; if (!this.closed) void this.flush().catch(error => console.error('Access log flush failed:', error)); });
    }
  }
  async flush(): Promise<void> {
    if (this.inFlight) { await this.inFlight; if (this.queue.length) return this.flush(); return; }
    this.inFlight = Promise.resolve().then(() => {
      while (this.queue.length) {
        const batch = this.queue.splice(0);
        try {
          this.db.run('BEGIN IMMEDIATE');
          for (const { event } of batch) {
            this.db.run('SAVEPOINT request_log_event');
            try { this.apply(event); this.db.run('RELEASE request_log_event'); }
            catch (error) {
              this.db.run('ROLLBACK TO request_log_event'); this.db.run('RELEASE request_log_event');
              if (!(error instanceof Error) || !error.message.startsWith('request_log_')) throw error;
              console.error('Rejected request log fact:', error.message);
            }
          }
          this.settleDeadlines();
          this.db.run('COMMIT');
        } catch (error) {
          if (this.db.inTransaction) this.db.run('ROLLBACK'); this.projected.clear();
          const pending = batch.concat(this.queue), limit = Math.min(this.maxQueuedEntries,4096);
          this.retainedBytes -= pending.slice(limit).reduce((sum, entry) => sum + entry.bytes, 0);
          this.queue = pending.slice(0,limit); throw error;
        }
        // The transaction committed; projection and later maintenance do not own its credit.
        this.retainedBytes -= batch.reduce((sum, entry) => sum + entry.bytes, 0);
        this.emitProjections();
      }
      this.db.run('BEGIN IMMEDIATE');
      try { this.settleDeadlines(); this.recoverCorrections(); this.db.run('COMMIT'); this.emitProjections(); }
      catch (error) { if(this.db.inTransaction)this.db.run('ROLLBACK');this.projected.clear();this.correctionCursor='';throw error; }
      this.armDeadline();
    });
    let succeeded=false;
    try { await this.inFlight;succeeded=true; } finally {
      this.inFlight = undefined;
      if(succeeded && this.correctionsPending && this.pendingNotifications<4096)this.scheduleFlush();
    }
  }
  private read(requestId: string): Facts {
    const row = this.db.query<{ facts: string }, [string]>('SELECT facts FROM request_log_facts WHERE request_id=?').get(requestId);
    return row ? JSON.parse(row.facts) : {};
  }
  private applyOwnerEnd(value: ConfirmedLogOwnerEnd): void {
    if (!value.ownerId || !Number.isFinite(value.endedAt) || !['process_exit','process_replaced','observation_ended'].includes(value.reason)) throw new Error('request_log_owner_invalid');
    this.db.query('INSERT INTO request_log_owner_ends VALUES(?,?,?) ON CONFLICT(owner_id) DO NOTHING')
      .run(value.ownerId, value.endedAt, value.reason);
    const rows = this.db.query<{ request_id: string; facts: string }, [string,string,string,string]>(`SELECT request_id,facts FROM request_log_facts WHERE owner_pending=1 AND
      (json_extract(facts,'$.init.ownerId')=? OR json_extract(facts,'$.binding.observationOwnerId')=?
      OR json_extract(facts,'$.binding.ownerId')=? OR json_extract(facts,'$.transport.ownerId')=?)`)
      .all(value.ownerId,value.ownerId,value.ownerId,value.ownerId);
    for (const row of rows) this.save(row.request_id, JSON.parse(row.facts));
  }
  private apply(event: Event): void {
    if (event.kind === 'owner') { this.applyOwnerEnd(event.value); return; }
    if (event.kind === 'attempt') { this.saveAttempt(event.value); return; }
    if (event.kind === 'topology_edges') { this.saveTopologyEdges(event.value); return; }
    const id = event.value.requestId;
    if (!id) throw new Error('request_log_identity_invalid');
    const facts = this.read(id);
    const previousTransport=facts.transport?.transport;
    const previous=JSON.stringify(facts);
    if (!facts.init && this.db.query('SELECT 1 FROM access_logs WHERE request_id=?').get(id)) throw new Error('request_log_identity_conflict');
    if (event.kind==='init' && !facts.init && event.value.startedAt<this.retentionWatermark()) return;
    if (event.kind === 'content') {
      if (event.value.direction!=='input' && event.value.direction!=='output') throw new Error('request_log_content_invalid');
      validateContent(event.value.content);
      facts[event.value.direction] = mergeContent(facts[event.value.direction], event.value.content);
    } else if (event.kind === 'init') {
      const init = event.value;
      if (!['request','connection'].includes(init.scope) || !init.ownerId || !init.accessId || typeof init.method!=='string' || !init.method || typeof init.path!=='string'
        || !Number.isFinite(init.startedAt) || !['http','websocket'].includes(init.transportType) || (init.transportType === 'http' && init.accessId !== id)) throw new Error('request_log_init_invalid');
      validateContent(init.input,true);validateContent(init.output,true);
      if (facts.init && ['scope','requestId','accessId','ownerId','transportType','startedAt','method','path'].some(key => (facts.init as any)[key] !== (init as any)[key])) throw new Error('request_log_init_conflict');
      if (!facts.init) {
        const {query: _query, ...publicInit} = init;
        facts.init = publicInit;
      }
    } else if (event.kind === 'binding' || event.kind === 'semantic' || event.kind === 'metadata') {
      const value = event.value;
      if (!value.ownerId || !value.observationOwnerId || (facts.init && facts.init.ownerId !== value.ownerId)) throw new Error('request_log_owner_conflict');
      if (facts.binding && !identityEqual(facts.binding, value)) throw new Error('request_log_binding_conflict');
      if (facts.transport && facts.transport.ownerId !== value.ownerId) throw new Error('request_log_owner_conflict');
      facts.binding ??= { requestId: id, ownerId: value.ownerId, observationOwnerId: value.observationOwnerId };
      if (event.kind === 'semantic') {
        const semantic=event.value;
        if (!Number.isSafeInteger(semantic.revision) || semantic.revision<1) throw new Error('request_log_revision_invalid');
        if (semantic.kind!=='claim' && semantic.kind!=='closed') throw new Error('request_log_semantic_invalid');
        if (semantic.kind==='claim' && !semantic.claim) throw new Error('request_log_semantic_invalid');
        if (semantic.claim && (!semantic.claim.protocol || !semantic.claim.operation || typeof semantic.claim.requireTerminal!=='boolean')) throw new Error('request_log_semantic_invalid');
        if (semantic.kind==='closed' && (!['complete','lost'].includes(semantic.observation) || !Number.isFinite(semantic.observationEndedAt)
          || (semantic.candidate && (!['succeeded','failed','cancelled','incomplete'].includes(semantic.candidate.state)
            || !['protocol','gateway'].includes(semantic.candidate.basis) || !Number.isFinite(semantic.candidate.observedAt))))) throw new Error('request_log_semantic_invalid');
        if (semantic.kind==='closed' && ((semantic.requiredOutputSequence!==undefined && (!Number.isSafeInteger(semantic.requiredOutputSequence)||semantic.requiredOutputSequence<1))
          || (semantic.requiredHttpBodyBytes!==undefined && (!Number.isSafeInteger(semantic.requiredHttpBodyBytes)||semantic.requiredHttpBodyBytes<1
            || !semantic.claim?.requireTerminal || semantic.candidate?.state!=='succeeded' || semantic.candidate.basis!=='protocol'))
          || (semantic.finalUpstreamResponse && (!semantic.finalUpstreamResponse.attemptId || !Number.isInteger(semantic.finalUpstreamResponse.httpStatus)
            || semantic.finalUpstreamResponse.httpStatus<100 || semantic.finalUpstreamResponse.httpStatus>599)))) throw new Error('request_log_semantic_invalid');
        if(semantic.kind==='closed' && semantic.executionCause){
          const cause=semantic.executionCause;
          if(!['cancelled','timeout','rejected','transport_error','interrupted'].includes(cause.kind)
            || (cause.kind==='cancelled' && !['caller','gateway','unknown'].includes(cause.source))
            || (['timeout','rejected','transport_error'].includes(cause.kind) && (typeof cause.code!=='string'||!cause.code))
            || (cause.code!==undefined && typeof cause.code!=='string')) throw new Error('request_log_semantic_invalid');
        }
        if ((!facts.semantic || semantic.revision>facts.semantic.revision) && !(facts.semantic?.kind==='closed' && semantic.kind==='claim')) facts.semantic=semantic;
      }
      if (event.kind === 'metadata') {
        const metadata = { ...facts.metadata };
        const keys=['routePath','upstream','transformer','transformedPath','authSuccess','authLevel','errorMessage','reqHeaderId','respHeaderId','originalReqHeaderId','processingSteps'];
        if (!event.value.metadata || Object.keys(event.value.metadata).some(key=>!keys.includes(key))) throw new Error('request_log_metadata_invalid');
        for (const [key,value] of Object.entries(event.value.metadata)) if (value!==undefined && (key==='authSuccess'?typeof value!=='boolean':key==='processingSteps'?!Array.isArray(value):typeof value!=='string')) throw new Error('request_log_metadata_invalid');
        try { JSON.stringify(event.value.metadata); } catch { throw new Error('request_log_metadata_invalid'); }
        for (const key of ['routePath','upstream','transformer','transformedPath','authSuccess','authLevel','errorMessage','reqHeaderId','respHeaderId','originalReqHeaderId','processingSteps'] as const) {
          if (event.value.metadata[key] !== undefined) (metadata as any)[key] = event.value.metadata[key];
        }
        facts.metadata = metadata;
      }
    } else {
      const transport=event.value.transport;
      if (!Number.isSafeInteger(event.value.revision) || event.value.revision<1) throw new Error('request_log_revision_invalid');
      if (!event.value.ownerId || !transport || !Number.isFinite(transport.observedAt) || (transport.transportType==='http'
        ? !['pending','completed','failed','cancelled','unknown'].includes(transport.outcome) || (transport.httpStatus!==null && (!Number.isInteger(transport.httpStatus)||transport.httpStatus<100||transport.httpStatus>599))
        : transport.transportType!=='websocket' || transport.httpStatus!==null || (transport.delivery!==undefined && !['pending','accepted','failed','cancelled'].includes(transport.delivery))
        || (transport.closedBy!==undefined && transport.closedBy!=='client'))) throw new Error('request_log_transport_invalid');
      if (facts.init && facts.init.ownerId !== event.value.ownerId) throw new Error('request_log_owner_conflict');
      if ((facts.binding && facts.binding.ownerId!==event.value.ownerId) || (facts.transport && facts.transport.ownerId!==event.value.ownerId)) throw new Error('request_log_owner_conflict');
      if (transport.transportType==='websocket' && transport.deliveredThrough!==undefined && (!Number.isSafeInteger(transport.deliveredThrough)||transport.deliveredThrough<1)) throw new Error('request_log_transport_invalid');
      if (event.value.committedBodyBytes!==undefined && (!Number.isSafeInteger(event.value.committedBodyBytes)||event.value.committedBodyBytes<0
        || transport.transportType!=='http' || transport.outcome==='pending')) throw new Error('request_log_transport_invalid');
      if (!facts.transport || event.value.revision>facts.transport.revision) facts.transport=event.value;
    }
    if (facts.init && ((facts.binding && facts.binding.ownerId !== facts.init.ownerId) || (facts.transport && facts.transport.ownerId !== facts.init.ownerId)
      || (facts.transport && facts.transport.transport.transportType !== facts.init.transportType))) throw new Error('request_log_owner_conflict');
    if (JSON.stringify(facts)!==previous) {
      this.save(id, facts);
      if(facts.init?.scope==='connection' && (event.kind==='transport'||event.kind==='init')){
        const transport=facts.transport?.transport;
        if(transport?.transportType==='websocket'){
          const ended=transport.closeCode!==undefined||transport.delivery==='failed'||transport.delivery==='cancelled';
          const lower=event.kind==='init'?-1:previousTransport?.transportType==='websocket'?previousTransport.deliveredThrough??-1:-1;
          const rows=ended
            ?this.db.query<{request_id:string;facts:string},[string]>(`SELECT request_id,facts FROM request_log_facts
              WHERE connection_id=? AND delivery_closed=0`).all(id)
            :this.db.query<{request_id:string;facts:string},[string,number,number]>(`SELECT request_id,facts FROM request_log_facts
              WHERE connection_id=? AND delivery_closed=0 AND required_output_sequence>? AND required_output_sequence<=?`)
              .all(id,lower,transport.deliveredThrough??-1);
          for(const row of rows)this.save(row.request_id,JSON.parse(row.facts));
        }
      }
    }
  }
  private ownerEnd(ownerId:string|undefined):number|undefined{
    return ownerId?this.db.query<{ended_at:number},[string]>('SELECT ended_at FROM request_log_owner_ends WHERE owner_id=?').get(ownerId)?.ended_at:undefined;
  }
  private publicTransport(facts:Facts):RequestLogTransportFacts|undefined{
    const init=facts.init;
    if(init?.transportType!=='websocket'||init.scope==='connection')return facts.transport?.transport;
    const closed=facts.semantic?.kind==='closed'?facts.semantic:undefined;
    const required=closed?.requiredOutputSequence;
    if(facts.deliveryClosed && facts.deliverySequence===required)return facts.transport?.transport;
    delete facts.deliveryClosed;delete facts.deliverySequence;delete facts.transport;
    if(!init.connectionId)return;
    const connection=this.read(init.connectionId);
    if(!connection.init)return;
    if(connection.init.scope!=='connection'||connection.init.transportType!=='websocket'
      ||connection.init.ownerId!==init.ownerId||connection.init.accessId!==init.accessId
      ||connection.transport?.ownerId!==init.ownerId||connection.transport.transport.transportType!=='websocket')return;
    const transport=connection.transport.transport;
    // Intermediate frames reaching the wire do not deliver an operation that has no terminal yet.
    if((closed?.candidate!==undefined && required!==undefined && transport.deliveredThrough!==undefined && transport.deliveredThrough>=required)
      ||transport.closeCode!==undefined||transport.delivery==='failed'||transport.delivery==='cancelled'){
      facts.transport={...connection.transport,requestId:init.requestId};
      facts.deliveryClosed=true;
      facts.deliverySequence=required;
    }
    return transport;
  }
  private projectResult(facts: Facts, now: number): void {
    const closed = facts.semantic?.kind === 'closed' ? facts.semantic : undefined;
    const transport = this.publicTransport(facts);
    const transportEnded = transport?.transportType === 'http' && transport.outcome !== 'pending';
    const init = facts.init;
    if (!init) {
      if (transportEnded && !closed) {
        facts.deadline ??= now + DEADLINE_MS;
        if (now >= facts.deadline) { facts.result={state:'unconfirmed',reason:'settlement_deadline'};facts.settledAt=now;delete facts.deadline; }
      } else delete facts.deadline;
      return;
    }
    const candidate = closed?.candidate;
    let result: RequestResult | undefined;
    if(init.scope==='connection' && transport?.transportType==='websocket'){
      if(transport.delivery==='failed')result={state:'failed',basis:'transport',code:transport.code};
      else if(transport.delivery==='cancelled')result={state:'cancelled',basis:'transport',code:transport.code};
      else if(transport.closeCode!==undefined)result=transport.closeCode===1000||transport.closeCode===1001
        ?{state:'succeeded',basis:'transport'}:{state:'failed',basis:'transport',code:String(transport.closeCode)};
    }
    if(!closed && transport?.transportType==='http' && transport.outcome==='failed') result={state:'failed',basis:'transport',code:transport.code};
    else if(!closed && transport?.transportType==='http' && transport.outcome==='completed' && transport.httpStatus!==null && transport.httpStatus>=400) result={state:'failed',basis:'http',code:String(transport.httpStatus)};
    if (init.scope==='request' && closed && (init.transportType === 'websocket' || transportEnded)) {
      const cause=closed.executionCause;
      const delivered=transport?.transportType==='http' ? transport.outcome==='completed'
        : transport?.transportType==='websocket' && closed.requiredOutputSequence!==undefined
          && transport.deliveredThrough!==undefined && transport.deliveredThrough>=closed.requiredOutputSequence;
      // Only a delivered terminal survives a later transport failure or client close.
      const terminalDelivered=candidate!==undefined && delivered;
      if(candidate?.state==='failed')result={state:'failed',basis:candidate.basis,code:candidate.code};
      else if(init.transportType==='websocket' && closed.finalUpstreamResponse && closed.finalUpstreamResponse.httpStatus>=400)result={state:'failed',basis:'http',code:String(closed.finalUpstreamResponse.httpStatus)};
      else if (cause && cause.kind!=='interrupted' && cause.kind!=='cancelled') result={state:'failed',basis:'gateway',code:cause.code};
      else if (transport?.transportType==='http' && (transport.outcome==='cancelled'
        || (transport.outcome==='completed' && cause?.kind==='cancelled'))
        && transport.httpStatus!==null && transport.httpStatus>=200 && transport.httpStatus<400
        && closed.observation==='complete' && closed.claim?.requireTerminal
        && candidate?.state==='succeeded' && candidate.basis==='protocol'
        && facts.binding && identityEqual(facts.binding,closed)
        && facts.transport?.requestId===init.requestId && facts.transport.ownerId===init.ownerId
        && closed.requiredHttpBodyBytes!==undefined && facts.transport.committedBodyBytes!==undefined
        && facts.transport.committedBodyBytes>=closed.requiredHttpBodyBytes) result={state:'succeeded',basis:'protocol',code:candidate.code};
      else if (cause?.kind==='cancelled') result={state:'cancelled',basis:'gateway',code:cause.code};
      else if (!terminalDelivered && (transport?.transportType==='http' ? transport.outcome==='failed' : transport?.delivery==='failed')) result={state:'failed',basis:'transport',code:transport?.code};
      else if (!terminalDelivered && (transport?.transportType==='http' ? transport.outcome==='cancelled'
        : transport?.delivery==='cancelled' || transport?.closedBy==='client'))
        result={state:'cancelled',basis:'transport',code:transport?.code ?? (transport?.transportType==='websocket' && transport.closedBy==='client' ? 'websocket_client_closed' : undefined)};
      else if (transport?.transportType==='http' && transport.httpStatus!==null && transport.httpStatus>=400) result={state:'failed',basis:'http',code:String(transport.httpStatus)};
      else if (candidate && candidate.state!=='succeeded') result = { state: candidate.state, basis: candidate.basis, code: candidate.code };
      else if (candidate && delivered) result = { state:'succeeded', basis:candidate.basis, code:candidate.code };
      else if (closed.observation === 'lost') result = { state: 'unconfirmed', reason: 'observation_lost' };
      else if (candidate) result = { state: 'unconfirmed', reason: 'transport_unconfirmed' };
      else if (closed.claim?.requireTerminal) result = { state: 'unconfirmed', reason: 'terminal_missing' };
      else if (transport?.transportType === 'http' && transport.outcome==='completed' && transport.httpStatus !== null)
        result=transport.httpStatus>=200 && transport.httpStatus<400 ? {state:'succeeded',basis:'http',code:String(transport.httpStatus)}
          : transport.httpStatus>=400 ? {state:'failed',basis:'http',code:String(transport.httpStatus)} : {state:'unconfirmed',reason:'transport_unconfirmed'};
      else if (transport?.transportType === 'http' && transport.outcome==='cancelled') result = {state:'cancelled',basis:'transport',code:transport.code};
      else result = { state: 'unconfirmed', reason: 'terminal_missing' };
    }
    const ownerEnded = (id: string | undefined) => this.ownerEnd(id)!==undefined;
    const missingTransport = init.transportType === 'http' ? !transportEnded : !facts.deliveryClosed;
    const missingObservation = !closed && ownerEnded(facts.binding?.observationOwnerId ?? (init.transportType === 'websocket' ? init.ownerId : undefined));
    if (!result && ((missingTransport && ownerEnded(init.ownerId)) || missingObservation)) {
      result = { state: 'unconfirmed', reason: 'owner_ended' };
    }
    if (!result && transportEnded && !closed) {
      facts.deadline ??= facts.result?.state==='unconfirmed' && facts.result.reason==='settlement_deadline' ? now : now + DEADLINE_MS;
      if (now >= facts.deadline) result = { state: 'unconfirmed', reason: 'settlement_deadline' };
    } else delete facts.deadline;
    facts.result = result ?? { state: 'running' };
    if (result) { facts.settledAt ??= now; delete facts.deadline; }
  }
  private save(id: string, facts: Facts): void {
    const now = Date.now();
    this.projectResult(facts, now);
    const init = facts.init;
    const semantic = facts.semantic;
    const claim = semantic?.claim;
    let record:RequestLogRecord|undefined;
    if(init){
    const observerEnd=this.ownerEnd(facts.binding?.observationOwnerId??init.ownerId);
    const publicTransport=this.publicTransport(facts);
    const connectionEnded=init.scope==='connection' && publicTransport?.transportType==='websocket'
      && (publicTransport.closeCode!==undefined || publicTransport.delivery==='failed' || publicTransport.delivery==='cancelled');
    const content=(direction:'input'|'output'):ContentView=>{
      const view=mergeContent(init[direction],facts[direction]??{}) as ContentView;
      if(observerEnd===undefined)return view;
      const unavailable={state:'unavailable',reason:'owner_ended'} as const;
      const contentRef=view.contentRef.state==='pending'?unavailable:view.contentRef;
      const nativeRef=view.nativeRef.state==='pending'?unavailable:view.nativeRef;
      const capture=view.capture.state!=='pending'?view.capture
        :contentRef.state==='available'||nativeRef.state==='available'?{state:'available'} as const
        :contentRef.state==='empty'&&nativeRef.state==='empty'?{state:'empty'} as const:unavailable;
      return {...view,capture,contentRef,nativeRef};
    };
    record = { ...init, ...facts.metadata, input: content('input'),output: content('output'),
      observationOwnerId: facts.binding?.observationOwnerId, protocol: claim?.protocol, operation: claim?.operation,
      settledAt: facts.settledAt, observationEndedAt: connectionEnded ? publicTransport?.observedAt : semantic?.kind === 'closed' ? semantic.observationEndedAt : observerEnd,
      observation: connectionEnded ? 'complete' : semantic?.kind === 'closed' ? semantic.observation : observerEnd!==undefined ? 'lost' : 'active',
      requireTerminal: claim?.requireTerminal ?? false, result: facts.result!,
      transport: publicTransport ?? (init.transportType === 'http'
        ? { transportType: 'http', httpStatus: null, outcome: 'pending', observedAt: init.startedAt }
         : { transportType: 'websocket', httpStatus: null, delivery: 'pending', observedAt: init.startedAt }) };
    }
    const ownerPending=!record||record.result.state==='running'||record.observation==='active'
      ||[record.input,record.output].some(view=>view.capture.state==='pending'||view.contentRef.state==='pending'||view.nativeRef.state==='pending');
    const connectionId=init?.scope==='request' && init.transportType==='websocket'?init.connectionId:undefined;
    this.db.query(`INSERT INTO request_log_facts(request_id,facts,deadline,settled,owner_pending,received_at,connection_id,required_output_sequence,delivery_closed,kernel_boot_id) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET facts=excluded.facts,deadline=excluded.deadline,settled=excluded.settled,owner_pending=excluded.owner_pending,
      connection_id=excluded.connection_id,required_output_sequence=excluded.required_output_sequence,delivery_closed=excluded.delivery_closed`)
      .run(id, JSON.stringify(facts), facts.deadline ?? null, facts.result && facts.result.state !== 'running' ? 1 : 0,Number(ownerPending), now,
        connectionId??null,semantic?.kind==='closed'?semantic.requiredOutputSequence??null:null,Number(!!facts.deliveryClosed),this.kernelBootId??null);
    if(!record||!init)return;
    const serialized=JSON.stringify(record);
    if(this.db.query<{record_json:string},[string]>('SELECT record_json FROM access_logs WHERE request_id=?').get(id)?.record_json===serialized){
      this.claimProjection(id,facts.result);return;
    }
    this.db.query(`INSERT INTO access_logs(request_id,timestamp,method,path,query,status,duration,route_path,created_at,
      transport_type,record_kind,access_id,operation_id,record_json,result_state,scope,main_request)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1) ON CONFLICT(request_id) DO UPDATE SET
      status=excluded.status,duration=excluded.duration,record_json=excluded.record_json,result_state=excluded.result_state`)
      .run(id, init.startedAt, init.method, init.path, null, record.transport.httpStatus,
        Math.max(0,(record.transport.transportType==='http' && record.transport.outcome!=='pending' ? record.transport.observedAt
          : record.observationEndedAt ?? facts.settledAt ?? now)-init.startedAt), init.routePath ?? null, Math.floor(init.startedAt/1000),
        init.transportType, init.transportType === 'http' || init.scope==='connection' ? 'access' : 'operation', init.accessId,
        init.transportType === 'websocket' && init.scope==='request' ? id : null, serialized, record.result.state,init.scope);
    const metadata = facts.metadata;
    if (metadata) this.db.query(`UPDATE access_logs SET route_path=?,upstream=?,transformer=?,transformed_path=?,auth_success=?,auth_level=?,error_message=?,
      req_header_id=?,resp_header_id=?,original_req_header_id=?,processing_steps=? WHERE request_id=?`)
      .run(metadata.routePath ?? init.routePath ?? null,metadata.upstream ?? null,metadata.transformer ?? null,metadata.transformedPath ?? null,
        metadata.authSuccess === undefined ? null : Number(metadata.authSuccess),metadata.authLevel ?? null,metadata.errorMessage ?? null,
        metadata.reqHeaderId ?? null,metadata.respHeaderId ?? null,metadata.originalReqHeaderId ?? null,
        metadata.processingSteps ? JSON.stringify(metadata.processingSteps) : null,id);
    this.db.run('UPDATE request_log_cursor SET value=value+1 WHERE singleton=1');
    this.db.query('UPDATE access_logs SET change_id=(SELECT value FROM request_log_cursor WHERE singleton=1) WHERE request_id=?').run(id);
    this.claimProjection(id,facts.result);
  }
  private claimProjection(id:string,result:RequestResult|undefined):void{
    if (this.projectionSink && result && result.state !== 'running' && this.pendingNotifications + this.projected.size < 4096) {
      const fingerprint=JSON.stringify(result);
      const claimed = this.db.query(`UPDATE request_log_facts AS facts SET jsonl_result=?,jsonl_pending=0
        FROM access_logs AS logs WHERE facts.request_id=? AND logs.request_id=facts.request_id
        AND facts.jsonl_result IS NOT ? AND facts.settled=1
        AND (json_extract(logs.record_json,'$.result.state')='unconfirmed' OR (
          json_extract(logs.record_json,'$.input.capture.state')<>'pending'
          AND json_extract(logs.record_json,'$.input.contentRef.state')<>'pending'
          AND json_extract(logs.record_json,'$.input.nativeRef.state')<>'pending'
          AND json_extract(logs.record_json,'$.output.capture.state')<>'pending'
          AND json_extract(logs.record_json,'$.output.contentRef.state')<>'pending'
          AND json_extract(logs.record_json,'$.output.nativeRef.state')<>'pending'
        ))`).run(fingerprint,id,fingerprint);
      if (claimed.changes) this.projected.add(id);
      else this.db.query('UPDATE request_log_facts SET jsonl_pending=0 WHERE request_id=? AND jsonl_result=? AND jsonl_pending=1').run(id,fingerprint);
    }
  }
  private recoverCorrections():void{
    if(!this.projectionSink||!this.correctionsPending)return;
    const limit=Math.min(128,4096-this.pendingNotifications-this.projected.size);
    if(limit<=0)return;
    const rows=this.db.query<{request_id:string;facts:string},[string,number]>(`SELECT request_id,facts FROM request_log_facts
      WHERE jsonl_pending=1 AND request_id>? ORDER BY request_id LIMIT ?`).all(this.correctionCursor,limit);
    for(const row of rows){
      this.claimProjection(row.request_id,(JSON.parse(row.facts) as Facts).result);
      this.correctionCursor=row.request_id;
    }
    this.correctionsPending=rows.length===limit;
  }
  private emitProjections(): void {
    const ids = [...this.projected]; this.projected.clear();
    if (!this.projectionSink) return;
    const query = new LogQueryService(this.db);
    for (const id of ids) {
      this.pendingNotifications++;
      const notification = query.getById(id).then(entry => { if (entry && !('diagnostic' in entry)) this.projectionSink?.(entry); })
        .catch(error => console.error('Access log projection sink failed:',error))
        .finally(() => {
          this.pendingNotifications--; this.notifications.delete(notification);
          if(this.correctionsPending)this.scheduleFlush();
        });
      this.notifications.add(notification);
    }
  }
  private settleDeadlines(): void {
    const rows = this.db.query<{ request_id: string; facts: string }, [number]>(
      'SELECT request_id,facts FROM request_log_facts WHERE deadline<=? AND settled=0').all(Date.now());
    for (const row of rows) this.save(row.request_id, JSON.parse(row.facts));
  }
  private armDeadline(): void {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    if (this.closed) return;
    const row = this.db.query<{ deadline: number | null }, []>('SELECT MIN(deadline) AS deadline FROM request_log_facts WHERE settled=0 AND deadline IS NOT NULL').get();
    if (row?.deadline != null) this.deadlineTimer = setTimeout(() => { void this.flush().catch(error => console.error('Access log deadline failed:', error)); }, Math.max(0,row.deadline-Date.now()));
  }
  private saveAttempt(entry: AccessLogEntry): void {
    if (!['request','connection'].includes(entry.scope) || !Number.isSafeInteger(entry.revision) || entry.revision<1
      || (entry.status!==null && (!Number.isInteger(entry.status)||entry.status<100||entry.status>599))) throw new Error('request_log_attempt_invalid');
    if (!entry.requestId || !Number.isFinite(entry.timestamp) || (entry.recordKind!==undefined && entry.recordKind!=='attempt')) throw new Error('request_log_attempt_invalid');
    if (this.db.query("SELECT 1 FROM access_logs WHERE request_id=? AND (main_request=1 OR record_kind IS NOT 'attempt')").get(entry.requestId)) throw new Error('request_log_attempt_identity_conflict');
    if (!this.db.query('SELECT 1 FROM access_logs WHERE request_id=?').get(entry.requestId) && entry.timestamp<this.retentionWatermark()) return;
    const previous=this.db.query<{revision:number;scope:string},[string]>('SELECT revision,scope FROM access_logs WHERE request_id=?').get(entry.requestId);
    if(previous && previous.scope!==entry.scope) throw new Error('request_log_attempt_identity_conflict');
    if(previous && previous.revision>=entry.revision) return;
    this.db.query(`INSERT INTO access_logs(request_id,timestamp,method,path,status,duration,created_at,record_kind,
      access_id,operation_id,parent_request_id,attempt_number,attempt_upstream,upstream,request_type,
      req_body_id,resp_body_id,req_header_id,resp_header_id,original_req_header_id,original_req_body_id,processing_steps)
      VALUES(?,?,?,?,?,?,?,'attempt',?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING`)
      .run(entry.requestId,entry.timestamp,entry.method,entry.path,entry.status,entry.duration,Math.floor(entry.timestamp/1000),
        entry.accessId ?? entry.parentRequestId ?? null,entry.operationId ?? null,entry.parentRequestId ?? null,
        entry.attemptNumber ?? null,entry.attemptUpstream ?? null,entry.upstream ?? null,entry.requestType ?? 'retry',
        entry.reqBodyId ?? null,entry.respBodyId ?? null,entry.reqHeaderId ?? null,entry.respHeaderId ?? null,
        entry.originalReqHeaderId ?? null,entry.originalReqBodyId ?? null,JSON.stringify(entry.processingSteps ?? []));
    this.db.query(`UPDATE access_logs SET status=?,duration=?,transport_type=?,transport_outcome=?,transport_code=?,
      protocol_outcome=?,protocol_code=?,error_message=?,req_body_id=?,resp_body_id=?,req_header_id=?,resp_header_id=?,
       original_req_header_id=?,original_req_body_id=?,processing_steps=?,upstream=?,query=?,route_path=?,transformed_path=?,
       is_failover_attempt=?,request_type=?,scope=?,revision=? WHERE request_id=? AND main_request=0 AND record_kind='attempt'`)
      .run(entry.status,entry.duration,entry.transportType ?? null,entry.transportOutcome ?? null,entry.transportCode ?? null,
        entry.protocolOutcome ?? null,entry.protocolCode ?? null,entry.errorMessage ?? null,
        entry.reqBodyId ?? null,entry.respBodyId ?? null,entry.reqHeaderId ?? null,entry.respHeaderId ?? null,
        entry.originalReqHeaderId ?? null,entry.originalReqBodyId ?? null,JSON.stringify(entry.processingSteps ?? []),entry.upstream ?? null,
        null,entry.routePath ?? null,entry.transformedPath ?? null,entry.isFailoverAttempt ? 1 : 0,
        entry.requestType ?? 'retry',entry.scope,entry.revision,entry.requestId);
  }
  private saveTopologyEdges(entries: readonly TopologyEdgeObservation[]): void {
    const stmt = this.db.query(`INSERT INTO topology_edge_stats(
      bucket_ts, from_id, to_id, edge_kind, plugin_name,
      total_count, success_count, failed_count, cancelled_count, total_duration_ms, last_seen_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(bucket_ts, from_id, to_id, edge_kind, plugin_name) DO UPDATE SET
      total_count = total_count + excluded.total_count,
      success_count = success_count + excluded.success_count,
      failed_count = failed_count + excluded.failed_count,
      cancelled_count = cancelled_count + excluded.cancelled_count,
      total_duration_ms = total_duration_ms + excluded.total_duration_ms,
      last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`);
    // One cutoff per batch: a late observation must not resurrect history that cleanup already removed.
    const cutoff = this.retentionWatermark();
    for (const entry of entries) {
      if (!entry.fromId || !entry.toId || !Number.isFinite(entry.timestamp)) continue;
      const ts = Math.max(0, Math.floor(entry.timestamp));
      if (ts < cutoff) continue;
      const bucketTs = Math.floor(ts / 60_000) * 60_000;
      const activity = entry.outcome === 'activity';
      const durationMs = activity || !Number.isFinite(entry.durationMs) ? 0 : Math.max(0, Math.round(entry.durationMs));
      stmt.run(
        bucketTs, entry.fromId, entry.toId, entry.edgeKind, entry.pluginName ?? '',
        activity ? 0 : 1,
        entry.outcome === 'succeeded' ? 1 : 0,
        entry.outcome === 'failed' ? 1 : 0,
        entry.outcome === 'cancelled' ? 1 : 0,
        durationMs, ts,
      );
    }
  }
  private retentionWatermark(): number {
    return this.db.query<{cutoff:number},[]>('SELECT cutoff FROM request_log_retention WHERE id=1').get()!.cutoff;
  }
  async close(): Promise<void> {
    this.closed = true;
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    try { await this.flush(); await Promise.all(this.notifications); }
    finally { if (this.ownsDatabase) this.db.close(true); }
  }
}
let defaultWriter: AccessLogWriter | undefined;
const defaultDatabasePath = process.env.BUNGEE_ACCESS_DB_PATH ?? path.resolve(process.cwd(), 'logs', 'access.db');
function writer(): AccessLogWriter { return defaultWriter ??= new AccessLogWriter(defaultDatabasePath); }
export const accessLogWriter = {
  beginRequest: (value: LogRequestInit) => writer().beginRequest(value),
  bindObservation: (value: LogObservationBinding) => writer().bindObservation(value),
  writeSemantic: (value: LogSemanticFact) => writer().writeSemantic(value),
  patchTransport: (value: LogTransportPatch) => writer().patchTransport(value),
  patchContent: (value: LogContentPatch) => writer().patchContent(value),
  patchMetadata: (value: LogMetadataPatch) => writer().patchMetadata(value),
  endOwner: (value: ConfirmedLogOwnerEnd) => writer().endOwner(value),
  writeAttempt: (value: AccessLogEntry) => writer().writeAttempt(value),
  recordTopologyEdges: (value: readonly TopologyEdgeObservation[]) => writer().recordTopologyEdges(value),
  getDatabase: () => writer().getDatabase(),
  setProjectionSink: (sink: (entry: LogEntry) => void) => writer().setProjectionSink(sink),
  flush: () => defaultWriter?.flush() ?? Promise.resolve(),
  close: async () => { await defaultWriter?.close(); defaultWriter = undefined; },
};
