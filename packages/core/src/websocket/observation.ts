import type { PluginHooks } from '../hooks';
import type { WebSocketObservationEvent, WebSocketSessionContext } from '../gateway/websocket-contracts';

type Detail = WebSocketObservationEvent extends infer E ? E extends WebSocketObservationEvent ? Omit<E, keyof WebSocketSessionContext | 'isActive' | 'observedAtMonotonicMs' | 'onMeteringResult'> : never : never;
type TimedDetail = Detail & { readonly observedAtMonotonicMs: number };
export type WebSocketObservationIncompleteReason = Extract<Detail, { phase: 'incomplete' }>['reason'];
export interface WebSocketObservationFailureDetail {
  readonly source: 'hook' | 'close-drain';
  readonly phase?: Detail['phase'];
  readonly direction?: 'client' | 'upstream';
  readonly queueDepth: number;
  readonly elapsedMs?: number;
  readonly hookEnterMs?: number;
  readonly timerFiredMs?: number;
  readonly timerDelayMs?: number;
}
type Owner = {
  pluginName: string;
  hooks: Pick<PluginHooks['onWebSocketObservation'], 'hasCallbacks' | 'promise'>;
  onIncomplete?: (reason: WebSocketObservationIncompleteReason, detail?: WebSocketObservationFailureDetail, message?: Extract<Detail, { phase: 'message' }>['message']) => void;
  recoverClientTimeout?: (message: Extract<Detail, { phase: 'message' }>['message'], detail: WebSocketObservationFailureDetail) => boolean;
  onMeteringResult?: WebSocketObservationEvent['onMeteringResult'];
  /** Per-owner hook budget; owners that serialize large frames inline raise it. */
  readonly deadlineMs?: number;
};
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PROCESS_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGES = 64;
const DEADLINE_MS = 250;
let processBytes = 0;
let scopedRecoveries = 0;

/** Independent, ordered queues: an optional observer cannot block forwarding or another owner. */
export class WebSocketObservers {
  private branches: Branch[];
  constructor(context: WebSocketSessionContext, owners: readonly Owner[]) {
    this.branches = owners.filter(owner=>owner.hooks.hasCallbacks()).map(owner => new Branch(context, owner));
  }
  emit(detail: Detail): void {
    const timed = {...detail, observedAtMonotonicMs: performance.now()};
    for (const branch of this.branches) branch.push(timed);
  }
  async close(detail: Extract<Detail, {phase:'close'}>): Promise<void> {
    this.emit(detail);
    await Promise.all(this.branches.map(branch => branch.closeDrain()));
  }
}
class Branch {
  private queue: TimedDetail[] = [];
  private bytes = 0;
  private running: Promise<void> | undefined;
  private disabled = false;
  private inFlight?: TimedDetail;
  private expiredPending = false;
  constructor(private context: WebSocketSessionContext, private owner: Owner) {}
  push(detail: TimedDetail): void {
    if (this.disabled && detail.phase !== 'close') return;
    const bytes = detail.phase === 'message' ? detail.message.byteLength : 0;
    if (detail.phase === 'message' && (this.queue.length >= MAX_MESSAGES || this.bytes + bytes > MAX_BYTES || processBytes + bytes > MAX_PROCESS_BYTES)) {
      this.fail('buffer-limit');
      return;
    }
    this.queue.push(detail); this.bytes += bytes; processBytes += bytes;
    this.kick();
  }
  private fail(reason: WebSocketObservationIncompleteReason, detail?: WebSocketObservationFailureDetail): void {
    if (this.disabled) return;
    this.disabled = true;
    this.owner.onIncomplete?.(reason, detail, detail?.source === 'hook' && detail.phase === 'message' && detail.direction === 'client'
      && this.inFlight?.phase === 'message' ? this.inFlight.message : undefined);
    const terminal = this.queue.find(detail=>detail.phase==='close');
    this.drop();
    this.queue.push({phase:'incomplete',reason,observedAtMonotonicMs:performance.now()});
    if (terminal) this.queue.push(terminal);
    this.kick();
  }
  private drop(): void {
    // In-flight delivery stays accounted until its lease expires.
    for (const detail of this.queue) if (detail.phase === 'message') {
      this.bytes -= detail.message.byteLength; processBytes -= detail.message.byteLength;
    }
    this.queue.length = 0;
  }
  private kick(): void {
    if (this.running) return;
    this.running = this.run().finally(() => { this.running = undefined; if (this.queue.length) this.kick(); });
  }
  private async run(): Promise<void> {
    while (this.queue.length) {
      const detail = this.queue.shift()!;
      this.inFlight = detail;
      const startedAt = performance.now();
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let hookEnterMs: number | undefined;
      let timerFiredMs: number | undefined;
      const onMeteringResult = this.owner.onMeteringResult;
      const event = Object.freeze({...this.context,...detail,isActive:()=>active,
        ...(onMeteringResult && { onMeteringResult: (...args: Parameters<typeof onMeteringResult>) => {
          if (active) onMeteringResult(...args);
        } }),
      }) as WebSocketObservationEvent;
      const deadlineMs = this.owner.deadlineMs ?? DEADLINE_MS;
      const hook = Promise.resolve().then(() => { hookEnterMs = performance.now() - startedAt; return this.owner.hooks.promise(event); }).then(()=>'ok' as const,()=> 'observer-error' as const);
      const outcome = await Promise.race([
        hook,
        new Promise<'observer-timeout'>(resolve => {timer = setTimeout(()=>{timerFiredMs=performance.now()-startedAt;active=false;resolve('observer-timeout');},deadlineMs);}),
      ]);
      active = false; clearTimeout(timer);
      const failure: WebSocketObservationFailureDetail = {
        source: 'hook', phase: detail.phase, direction: detail.phase === 'message' ? detail.direction : undefined,
        queueDepth: this.queue.length, elapsedMs: performance.now() - startedAt,
        ...(outcome === 'observer-timeout' && detail.phase === 'message' && detail.direction === 'client'
          ? { hookEnterMs, timerFiredMs, timerDelayMs: Math.max(0, timerFiredMs! - deadlineMs) } : {}),
      };
      let recovered = false;
      if (!this.disabled && !this.expiredPending && scopedRecoveries < MAX_MESSAGES
        && outcome === 'observer-timeout' && detail.phase === 'message' && detail.direction === 'client') {
        scopedRecoveries++;
        try { recovered = this.owner.recoverClientTimeout?.(detail.message, failure) === true; }
        catch { /* recovery is optional; default to losing the branch */ }
        if (!recovered) scopedRecoveries--;
      }
      const release = () => {
        if (detail.phase === 'message') { this.bytes -= detail.message.byteLength; processBytes -= detail.message.byteLength; }
      };
      if (recovered) {
        this.expiredPending = true;
        void hook.then(() => { this.expiredPending = false; scopedRecoveries--; release(); });
      } else {
        release();
        if (outcome !== 'ok' && detail.phase !== 'incomplete' && detail.phase !== 'close') this.fail(outcome, failure);
      }
      this.inFlight = undefined;
    }
  }
  async closeDrain(): Promise<void> {
    const startedAt = performance.now();
    const timer=setTimeout(()=>this.fail('observer-timeout', {
      source: 'close-drain', phase: this.inFlight?.phase,
      direction: this.inFlight?.phase === 'message' ? this.inFlight.direction : undefined,
      queueDepth: this.queue.length, elapsedMs: performance.now() - startedAt,
    }),500);
    try {await this.done();} finally {clearTimeout(timer);}
  }
  async done(): Promise<void> { while (this.running) await this.running; }
}
