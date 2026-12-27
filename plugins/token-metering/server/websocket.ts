import { randomUUID, createHash } from 'node:crypto';
import { responsesOutputDelta } from './generation-timing';
import type { AttemptObservationEvent, TokenMeteringResult, WebSocketObservationEvent } from '@jeffusion/bungee-core/plugin';

type JsonRecord = Record<string, unknown>;
type LogicalResponse = { requestId: string; attemptId: string; stream?: string; model?:string; bound?:boolean; sequence?: number };
type Connection = {
  metadata: string;
  pending: LogicalResponse[];
  active: Map<string, LogicalResponse>;
  finished: Set<string>;
  outputOwners: Map<string, LogicalResponse | null>;
  disabled: boolean;
};
export interface ResponsesWebSocketMeteringCallbacks {
  emit(event: AttemptObservationEvent, settlement?: WebSocketMeteringSettlement): Promise<void>;
  prepareRequest(requestId: string): void;
  discardRequest(requestId: string, attemptId: string): void;
  hasDemand(): boolean;
  onCapacityReached?(capacity: number): void;
}
export interface WebSocketMeteringSettlement {
  readonly accountingUsageIncomplete?: boolean;
  readonly generationResponse?: JsonRecord;
  readonly onMeteringResult?: (result: TokenMeteringResult) => void;
}
const MAX_CONNECTIONS = 1024;
const MAX_RESPONSES = 1024;
const MAX_CONNECTION_RESPONSES = 64;
const MAX_TOMBSTONES = 256;
const record = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);
const identifier = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function metadata(event: WebSocketObservationEvent): string {
  return JSON.stringify([event.keyId ?? null, event.routeId, event.routeUid ?? null, event.upstreamId, event.upstreamUrl, event.servingRevision]);
}
function upstreamHostOf(value: string): string | undefined {
  try { return new URL(value).host; } catch { return undefined; }
}
function mayBeResponsesMessage(
  message: Extract<WebSocketObservationEvent, { phase: 'message' }>['message'],
  direction: 'client' | 'upstream',
): boolean {
  if (message.kind !== 'text') return false;
  if (!message.mayContainJsonString) return true;
  return direction === 'client'
    ? message.mayContainJsonString('response.create')
    : message.mayContainJsonString('response.');
}
function consistentId(outer: unknown, inner: unknown): string | undefined | null {
  const a = identifier(outer);
  const b = identifier(inner);
  if ((outer !== undefined && !a) || (inner !== undefined && !b) || (a && b && a !== b)) return null;
  return a ?? b;
}
function stream(body: JsonRecord): string | undefined {
  return identifier(body.stream_id) ?? (record(body.response) ? identifier(body.response.stream_id) : undefined);
}

/** Converts Responses events into the existing per-attempt service, without retaining request input. */
export class ResponsesWebSocketMetering {
  private connections = new Map<string, Connection>();
  private responseCount = 0;
  private closed = false;
  constructor(private readonly callbacks: ResponsesWebSocketMeteringCallbacks) {}

  async observe(event: WebSocketObservationEvent): Promise<void> {
    try { await this.observeActive(event); }
    finally {
      if (!event.isActive()) {
        const connection = this.connections.get(event.connectionId);
        if (connection) { connection.disabled = true; this.discard(connection); }
      }
    }
  }

  private touch(connectionId: string, connection: Connection): void {
    this.connections.delete(connectionId);
    this.connections.set(connectionId, connection);
  }

  private evictIdleConnection(): boolean {
    for (const [id, candidate] of this.connections) {
      if (candidate.pending.length === 0 && candidate.active.size === 0) {
        this.connections.delete(id);
        return true;
      }
    }
    return false;
  }

  private ensureConnection(event: WebSocketObservationEvent, disabled = false): Connection | undefined {
    const existing = this.connections.get(event.connectionId);
    if (existing) {
      this.touch(event.connectionId, existing);
      return existing;
    }
    if (!(this.callbacks.hasDemand() || event.onMeteringResult)) return undefined;
    if (this.connections.size >= MAX_CONNECTIONS && !this.evictIdleConnection()) {
      if (!disabled) this.callbacks.onCapacityReached?.(MAX_CONNECTIONS);
      return undefined;
    }
    const created: Connection = { metadata: metadata(event), pending: [], active: new Map(), finished: new Set(), outputOwners: new Map(), disabled };
    this.connections.set(event.connectionId, created);
    return created;
  }

  private async observeActive(event: WebSocketObservationEvent): Promise<void> {
    if (this.closed || !event.isActive()) return;
    if (event.phase === 'open') return;
    let connection = this.connections.get(event.connectionId);
    if (connection && connection.metadata !== metadata(event)) {
      this.discard(connection);
      this.connections.delete(event.connectionId);
      return;
    }
    if (event.phase === 'close' || event.phase === 'incomplete') {
      if (connection) {
        await this.interrupt(connection, event, event.phase === 'close' ? 'cancelled' : 'failed');
        if (event.phase === 'close') this.connections.delete(event.connectionId);
      } else if (event.phase === 'incomplete') {
        this.ensureConnection(event, true);
      }
      return;
    }
    if (connection?.disabled || event.phase !== 'message' || !mayBeResponsesMessage(event.message, event.direction)) return;
    const body = event.message.json();
    if (!record(body)) return;
    if (event.direction === 'client') {
      if (body.type !== 'response.create' || !(typeof body.input === 'string' || Array.isArray(body.input) || identifier(body.previous_response_id) || identifier(body.model))) return;
      connection ??= this.ensureConnection(event);
      if (!connection) return;
      this.touch(event.connectionId, connection);
      if (!this.hasCapacity(connection)) { await this.interrupt(connection, event, 'failed'); return; }
      const response = await this.start(event, identifier(body.model), stream(body));
      if (response && event.isActive()) connection.pending.push(response);
      return;
    }
    const type = identifier(body.type);
    if (!type?.startsWith('response.')) return;
    const envelope = record(body.response) ? body.response : undefined;
    const opening = type === 'response.created' || type === 'response.in_progress';
    const terminal = type === 'response.completed' || type === 'response.failed' || type === 'response.incomplete' || type === 'response.cancelled';
    if ((terminal || opening) && (envelope?.object !== 'response'
      || ((terminal || envelope.output !== undefined) && !Array.isArray(envelope.output))
      || (terminal && envelope.status !== undefined && envelope.status !== type.slice('response.'.length)))) return;
    const responseId = consistentId(body.response_id, envelope?.id);
    const key = consistentId(body.stream_id, envelope?.stream_id);
    if (responseId === null || key === null) return;
    if (responseId === undefined) {
      if (opening || terminal || body.response !== undefined || !connection) return;
      const itemAdded = type === 'response.output_item.added';
      if (!itemAdded && !responsesOutputDelta(type, body.delta)) return;
      const itemId = identifier(itemAdded && record(body.item) ? body.item.id : body.item_id);
      if (!itemId) return;
      const candidates = [...connection.active.values()].filter(item => key === undefined || item.stream === key);
      // A pending create without a lane can claim any lane.
      const pending = connection.pending.some(item => key === undefined || item.stream === undefined || item.stream === key);
      const response = !pending && candidates.length === 1 ? candidates[0] : undefined;
      const owner = connection.outputOwners.get(itemId);
      if (!response) {
        // Remember ambiguous item identities so a replay cannot claim another turn once the ambiguity clears.
        if (owner === undefined) this.rememberOutputItem(connection, itemId, null);
        return;
      }
      const sequence = body.sequence_number;
      if (sequence !== undefined && (!count(sequence) || (response.sequence !== undefined && sequence <= response.sequence))) return;
      if (itemAdded) {
        if (owner !== undefined) return;
        this.rememberOutputItem(connection, itemId, response);
      } else if (owner !== response) return;
      if (typeof sequence === 'number') response.sequence = sequence;
      if (itemAdded) return;
      this.touch(event.connectionId, connection);
      await this.emit(response, event, { phase: 'response', status: 200, protocol: 'sse', body });
      return;
    }
    if (connection?.finished.has(responseId)) return;
    let response = connection?.active.get(responseId);
    if (response && key !== undefined && response.stream !== undefined && key !== response.stream) return;
    if (!response) {
      if (!envelope || !(opening || terminal)) return;
      connection ??= this.ensureConnection(event);
      if (!connection) return;
      let pendingIndex = connection.pending.findIndex(item => item.stream === key);
      if (pendingIndex < 0 && key !== undefined) pendingIndex = connection.pending.findIndex(item => item.stream === undefined);
      // A terminal alone cannot prove it belongs to a pending create: it may be an old replay.
      if (pendingIndex >= 0 && opening) response = connection.pending.splice(pendingIndex, 1)[0];
      else {
        if (!this.hasCapacity(connection)) { await this.interrupt(connection, event, 'failed'); return; }
        response = await this.start(event, identifier(envelope.model), key);
      }
      if (!response || !event.isActive()) return;
      connection.active.set(responseId, response);
    }
    if (!connection) return;
    this.touch(event.connectionId, connection);
    response.stream ??= key;
    if (responsesOutputDelta(type, body.delta) && !this.acceptOutputItem(connection, response, body.item_id)) return;
    if (type === 'response.output_item.added' && record(body.item)) this.acceptOutputItem(connection, response, body.item.id);
    if (count(body.sequence_number)) response.sequence = Math.max(response.sequence ?? -1, body.sequence_number);
    if (!response.bound && !await this.bind(response, event, responseId)) return;
    if (!await this.emit(response, event, { phase: 'response', status: 200, protocol: 'sse', body })) return;
    if (!terminal) return;
    connection.active.delete(responseId);
    connection.finished.add(responseId);
    // Earlier usage may be intermediate. Only a terminal envelope proves both final totals.
    const usage = record(envelope?.usage) ? envelope.usage : undefined;
    const usageComplete = count(usage?.input_tokens) && count(usage?.output_tokens);
    const outcome = type === 'response.cancelled' ? 'cancelled' : type === 'response.completed' && usageComplete ? 'completed' : 'failed';
    await this.finish(response, event, outcome, !usageComplete, type === 'response.completed' ? body : undefined);
    if (connection.finished.size > MAX_TOMBSTONES) connection.finished.delete(connection.finished.values().next().value!);
  }

  private acceptOutputItem(connection: Connection, response: LogicalResponse, value: unknown): boolean {
    if (value === undefined) return true;
    const id = identifier(value);
    if (!id) return false;
    // Item IDs have connection-wide ownership, even after their response has settled.
    const owner = connection.outputOwners.get(id);
    if (owner) return owner === response;
    this.rememberOutputItem(connection, id, response);
    return true;
  }

  private rememberOutputItem(connection: Connection, id: string, response: LogicalResponse | null): void {
    connection.outputOwners.set(id, response);
    if (connection.outputOwners.size > MAX_TOMBSTONES) connection.outputOwners.delete(connection.outputOwners.keys().next().value!);
  }

  private hasCapacity(connection: Connection): boolean {
    return this.responseCount < MAX_RESPONSES && connection.pending.length + connection.active.size < MAX_CONNECTION_RESPONSES;
  }
  private async start(event: WebSocketObservationEvent, model?: string, streamId?: string): Promise<LogicalResponse | undefined> {
    const response: LogicalResponse = { requestId: randomUUID(), attemptId: randomUUID(), stream: streamId, model };
    const upstreamHost = upstreamHostOf(event.upstreamUrl);
    this.responseCount++;
    this.callbacks.prepareRequest(response.requestId);
    try {
      if (await this.emit(response, event, { phase: 'selected' })
        && await this.emit(response, event, { phase: 'request', url: event.upstreamUrl, ...(upstreamHost ? { upstreamHost } : {}), body: { model, stream: true } })) return response;
    } catch (error) {
      this.responseCount--;
      this.callbacks.discardRequest(response.requestId, response.attemptId);
      throw error;
    }
    this.responseCount--;
    return undefined;
  }
  private async bind(response:LogicalResponse,event:WebSocketObservationEvent,responseId:string):Promise<boolean> {
    // Stable identities let the durable stats table deduplicate old replays even after the recent-ID cache rotates.
    this.callbacks.discardRequest(response.requestId,response.attemptId);
    const uuid=(kind:string)=>{
      const hex=createHash('sha256').update(JSON.stringify(['bungee.ws.response.v1',event.connectionId,responseId,kind])).digest('hex');
      return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
    };
    const upstreamHost = upstreamHostOf(event.upstreamUrl);
    response.requestId=uuid('request');response.attemptId=uuid('attempt');response.bound=true;
    this.callbacks.prepareRequest(response.requestId);
    return await this.emit(response,event,{phase:'selected'})
      && await this.emit(response,event,{phase:'request',url:event.upstreamUrl,...(upstreamHost ? { upstreamHost } : {}),body:{model:response.model,stream:true}});
  }
  private async emit(response: LogicalResponse, event: WebSocketObservationEvent, phase: Record<string, unknown>, settlement?: WebSocketMeteringSettlement): Promise<boolean> {
    if (this.closed || !event.isActive()) { this.callbacks.discardRequest(response.requestId, response.attemptId); return false; }
    await this.callbacks.emit({ requestId: response.requestId, attemptId: response.attemptId, observedAtMonotonicMs:event.observedAtMonotonicMs, keyId: event.keyId, routeId: event.routeId, ...(event.routeUid ? { routeUid: event.routeUid } : {}), serviceIds: event.serviceIds, upstreamId: event.upstreamId, isActive: event.isActive, ...phase } as AttemptObservationEvent, settlement);
    if (this.closed || !event.isActive()) { this.callbacks.discardRequest(response.requestId, response.attemptId); return false; }
    return true;
  }
  private async finish(response: LogicalResponse, event: WebSocketObservationEvent, outcome: 'completed' | 'failed' | 'cancelled', incomplete: boolean, generationResponse?: JsonRecord): Promise<void> {
    this.responseCount--;
    if (incomplete && !await this.emit(response, event, { phase: 'incomplete', reason: 'raw-response-incomplete' },
      { accountingUsageIncomplete: generationResponse !== undefined })) return;
    const onMeteringResult = response.bound && event.onMeteringResult
      ? (result: TokenMeteringResult) => event.onMeteringResult!(result, response.model)
      : undefined;
    if (!await this.emit(response, event, { phase: 'end', sent: true, outcome }, { generationResponse, onMeteringResult })) return;
    await this.emit(response, event, { phase: 'request-end' });
  }
  private async interrupt(connection: Connection, event: WebSocketObservationEvent, outcome: 'failed' | 'cancelled'): Promise<void> {
    connection.disabled = true;
    const unfinished = [...connection.pending, ...connection.active.values()];
    connection.pending.length = 0;
    connection.active.clear();
    for (const response of unfinished) await this.finish(response, event, outcome, true);
  }
  private discard(connection: Connection): void {
    for (const response of [...connection.pending, ...connection.active.values()]) {
      this.responseCount--;
      this.callbacks.discardRequest(response.requestId, response.attemptId);
    }
    connection.pending.length = 0; connection.active.clear();
  }
  dispose(): void {
    this.closed = true;
    for (const connection of this.connections.values()) this.discard(connection);
    this.connections.clear();
  }
}
