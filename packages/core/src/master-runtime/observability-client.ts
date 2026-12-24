import type { MasterStatsApi, MasterLoggingConfig } from './master-stats';
import type { ConfirmedLogOwnerEnd, RequestLogFactWriter } from '../gateway/request-log-contracts';
import { logger } from '../logger';
import type { AccessLogEntry, TopologyEdgeObservation } from '../logger/access-log-writer';
import { DEFAULT_CLEANUP_CONFIG } from '../logger/log-cleanup';
import { storageMessageBytes } from '../plugin-state/message-size';
import { handleLogCleanupRequest, logCleanupMethod, LOG_CLEANUP_WAIT_MS } from '../api/handlers/logs';

type FactMethod = Exclude<keyof RequestLogFactWriter, 'flush' | 'close'>;
type QueuedFact = { [M in FactMethod]: { method: M; value: Parameters<RequestLogFactWriter[M]>[0] } }[FactMethod];
export type AccessLogTask = QueuedFact | { method: 'writeAttempt'; value: AccessLogEntry }
  | { method: 'writeFinalAttempt'; value: AccessLogEntry & { recordKind: 'attempt' } }
  | { method: 'recordTopologyEdges'; value: readonly TopologyEdgeObservation[] };
export interface AsyncAccessLog extends RequestLogFactWriter {
  readonly databaseAvailable: boolean;
  readonly fileAvailable: boolean;
  writeAttempt(entry: AccessLogEntry): void;
  writeFinalAttempt(entry: AccessLogEntry & { recordKind: 'attempt' }): boolean;
  recordTopologyEdges?(entries: readonly TopologyEdgeObservation[]): void;
}

function headerEntries(headers:Headers):[string,string][] {const values:[string,string][]=[];headers.forEach((value,key)=>values.push([key,value]));return values;}
export function resolveObservabilityWorkerUrl(moduleUrl: string | URL): URL {
  const url = new URL(moduleUrl);
  return new URL(url.pathname.endsWith('.ts') && !url.pathname.includes('/$bunfs/')
    ? (url.pathname.includes('/master-runtime/') ? './observability-worker.ts' : './master-runtime/observability-worker.ts')
    : './observability-worker.js',url);
}
class ObservationTransport {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private readonly rejectReady: (error: Error) => void;
  private sequence = 0;
  private failed: Error | null = null;
  private closing: Promise<void> | null = null;
  private readonly exited: Promise<void>;
  private resolveExit!: () => void;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout>; method: string; startedAt: number; posted: boolean; endpoint?: string }>();
  constructor(
    url: string | URL,
    private readonly role: 'master-stats' | 'migration' | 'access-log' | 'log-cleanup',
    private readonly timeoutMs = 30_000,
    private readonly openTimeoutMs = 30_000,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000
      || !Number.isSafeInteger(openTimeoutMs) || openTimeoutMs < 1 || openTimeoutMs > 300_000) {
      throw new Error('invalid_observability_timeout');
    }
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    this.ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    this.rejectReady = rejectReady;
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    void this.ready.catch(() => undefined);
    this.worker = new Worker(url, { type: 'module', name: 'bungee-observability' });
    this.worker.onmessage = event => {
      if (event.data?.type === 'ready') { resolveReady(); return; }
      const response = event.data, request = this.pending.get(response.id);
      if (!request) return;
      this.pending.delete(response.id); clearTimeout(request.timer);
      if (response.error) request.reject(Object.assign(new Error(response.error.message), {
        code: response.error.code, resourceUnreleased: response.error.resourceUnreleased,
      }));
      else request.resolve(response.value);
    };
    this.worker.onerror = event => { event.preventDefault(); this.fail('observability_worker_failed'); };
    this.worker.addEventListener('close', () => {
      this.resolveExit();
      this.fail('observability_worker_closed');
    });
  }
  private fail(message: string): void {
    if (this.failed) return;
    const error = Object.assign(new Error(message), { code: 'observability_unavailable', resourceUnreleased: true });
    this.failed = error; this.rejectReady(error);
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear(); this.worker.terminate();
  }
  call<T = any>(method: string, args: readonly unknown[] = []): Promise<T> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.closing && method !== 'close') return Promise.reject(new Error('observability_client_closing'));
    if (this.pending.size >= 128 && method !== 'close') return Promise.reject(new Error('observability_queue_full'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const startedAt = Date.now();
      let endpoint: string | undefined;
      if (method === 'request') {
        try {
          const pathname = new URL((args[0] as { url: string }).url).pathname;
          endpoint = pathname === '/api/logs' || pathname.startsWith('/api/logs/') ? 'logs'
            : pathname === '/api/stats' || pathname.startsWith('/api/stats/') ? 'stats' : 'other';
        } catch { endpoint = 'other'; }
      }
      // HTTP cleanup requests have a response deadline separate from their Worker RPC.
      const cleanupHttpCall = this.role === 'log-cleanup' && method === 'runCleanup';
      const opening = method === 'open' || method === 'openCleanup' || method === 'openAccessLog';
      const callTimeoutMs = opening ? this.openTimeoutMs : this.timeoutMs;
      const timer = cleanupHttpCall ? undefined : setTimeout(() => {
        if (this.failed) return;
        try {
          const now = Date.now();
          logger.error({
            code: 'observability_timeout', role: this.role, callId: id, method, startedAt,
            posted: this.pending.get(id)?.posted ?? false,
            pending: [...this.pending].map(([callId, call]) => ({
              callId, method: call.method, startedAt: call.startedAt, ageMs: now - call.startedAt,
              posted: call.posted, ...(call.endpoint === undefined ? {} : { endpoint: call.endpoint }),
            })),
          }, 'Observability transport timed out');
        } catch { /* Diagnostics must not delay fail-closed settlement. */ }
        finally { this.fail('observability_result_unknown'); }
      }, callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, startedAt, posted: false, endpoint });
      void this.ready.then(() => {
        if (!this.pending.has(id)) return;
        try { this.worker.postMessage({ id, method, args }); this.pending.get(id)!.posted = true; }
        catch { this.fail('observability_message_failed'); }
      }, () => { /* fail settles all queued requests. */ });
    });
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const acknowledgement = this.call('close');
    this.closing = (async () => {
      const errors: unknown[] = [];
      try { await acknowledgement; } catch (error) { errors.push(error); }
      try { this.terminate(); await this.waitForExit(); } catch (error) { errors.push(error); }
      try { this.fail('observability_client_closed'); } catch (error) { errors.push(error); }
      // Exit alone cannot replace a missing successful storage-close ACK.
      if (errors.length === 1) throw Object.assign(errors[0] as Error, { resourceUnreleased: true });
      if (errors.length) throw Object.assign(new AggregateError(errors, 'Observability close failed'), {
        resourceUnreleased: true,
      });
    })();
    return this.closing;
  }
  terminate(): void { this.worker.terminate(); }
  async terminateAndWaitForExit(): Promise<void> {
    this.terminate();
    await this.waitForExit();
  }
  async waitForExit(): Promise<void> {
    const exitTimeoutMs = Math.max(this.timeoutMs, 30_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('observability_worker_exit_unknown'), { resourceUnreleased: true })), exitTimeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  healthy(): boolean { return this.failed === null; }
}
function matches(path:string):boolean {
  if (path === '/api/stats/upstreams/last-used')return false;
  return ['/api/stats','/api/stats/history','/api/stats/history/v2','/api/stats/dashboard','/api/stats/upstream-stats',
    '/api/stats/upstream-distribution','/api/stats/upstream-failures','/api/stats/upstream-status-codes'].includes(path)
    || path === '/api/logs' || path.startsWith('/api/logs/');
}
/** Supervision thread only serializes control messages; SQL and scans run in the leaf. */
export async function createAsyncMasterStats(path:string,options:{workerUrl?:string|URL;openTimeoutMs?:number;requestTimeoutMs?:number;recoverRequestLogBoot?:boolean}={}):Promise<MasterStatsApi> {
  const workerUrl = options.workerUrl ?? resolveObservabilityWorkerUrl(import.meta.url);
  const transport=new ObservationTransport(workerUrl,'master-stats',options.requestTimeoutMs,options.openTimeoutMs);
  try {await transport.call('open',[path,options.recoverRequestLogBoot===true]);}catch(error){transport.terminate();throw error;}
  const adapters=new Map<string,Readonly<Record<string,(...args:any[])=>Promise<any>>>>();
  const retention = new BigInt64Array(new SharedArrayBuffer(8));
  const retentionBits = new DataView(new ArrayBuffer(8));
  let retentionDays = 30;
  const configureLogging = (logging?: MasterLoggingConfig): void => {
    // Retention permits fractional days. Publish the number's bits as one atomic field.
    retentionDays = logging?.body?.retention_days ?? 30;
    retentionBits.setFloat64(0, retentionDays);
    Atomics.store(retention, 0, retentionBits.getBigInt64(0));
  };
  configureLogging();
  let cleanupTransport: ObservationTransport | undefined;
  let cleanupOpen: Promise<ObservationTransport> | undefined;
  let cleanupClose: Promise<void> | undefined;
  let cleanupStopped = false;
  let cleanupActive = false;
  let cleanupStart: Promise<void> | undefined;
  type CleanupResult = { value: unknown } | { error: unknown };
  type CleanupWaiter = (result: CleanupResult) => void;
  let cleanupHttpJob: ((signal: AbortSignal) => Promise<unknown>) | undefined;
  let cleanupHttpWaiters = 0;
  const unavailable = () => Object.assign(new Error('log_cleanup_unavailable'), { code: 'observability_unavailable' });
  const reportCleanupFailure = (message: string, error: unknown) => {
    try { logger.error({ error }, message); } catch { /* Diagnostics cannot reject cleanup RPCs. */ }
  };
  const callCleanup = async (method: string, args: readonly unknown[] = []): Promise<unknown> => {
    if (cleanupStopped) throw unavailable();
    if (!cleanupOpen) {
      let leaf: ObservationTransport;
      try {
        leaf = cleanupTransport = new ObservationTransport(workerUrl, 'log-cleanup', options.requestTimeoutMs, options.openTimeoutMs);
      } catch (error) {
        reportCleanupFailure('Log cleanup connection unavailable', error);
        throw unavailable();
      }
      cleanupOpen = leaf.call('openCleanup', [path, retention]).then(() => leaf, async error => {
        reportCleanupFailure('Log cleanup connection unavailable', error);
        if (leaf.healthy()) {
          try {
            await leaf.close();
            cleanupTransport = undefined;
            cleanupOpen = undefined;
          } catch (closeError) {
            reportCleanupFailure('Log cleanup connection release unconfirmed', closeError);
          }
        }
        throw unavailable();
      });
    }
    const leaf = await cleanupOpen;
    if (cleanupStopped) throw unavailable();
    return leaf.call(method, args);
  };
  const startCleanupHttpJob = () => {
    const waiters = new Set<CleanupWaiter>();
    const job = callCleanup('runCleanup');
    let deadlineError: Error | undefined;
    const notify = (result: CleanupResult) => {
      for (const waiter of waiters) waiter(result);
    };
    const timer = setTimeout(() => {
      deadlineError = new Error('log_cleanup_result_unknown');
      notify({ error: deadlineError });
    }, LOG_CLEANUP_WAIT_MS);
    const finish = (result: CleanupResult) => {
      clearTimeout(timer);
      cleanupHttpJob = undefined;
      notify(result);
    };
    // Keep the RPC registered through its own settlement, even after the last HTTP waiter leaves.
    void job.then(value => finish({ value }), error => finish({ error }));
    return (signal: AbortSignal): Promise<unknown> => {
      if (deadlineError) return Promise.reject(deadlineError);
      return new Promise((resolve, reject) => {
        const abort = () => settle({ error: new Error('observability_request_cancelled') });
        const settle: CleanupWaiter = result => {
          waiters.delete(settle);
          signal.removeEventListener('abort', abort);
          cleanupHttpWaiters--;
          if ('error' in result) reject(result.error);
          else resolve(result.value);
        };
        cleanupHttpWaiters++;
        waiters.add(settle);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    };
  };
  const stopCleanup = (): void => {
    if (cleanupStopped) return;
    cleanupStopped = true;
    cleanupActive = false;
    cleanupClose = cleanupTransport?.close();
    void cleanupClose?.catch(() => undefined);
  };
  let closed=false;
  let closePromise: Promise<void> | undefined;
  return Object.freeze({matches,
    healthy:()=>!closed && transport.healthy(),
    async registerObservationAdapter(namespace:string,modulePath:string) {
      const methods=await transport.call<readonly string[]>('register',[namespace,modulePath]);
      if(methods.length)adapters.set(namespace,Object.freeze(Object.fromEntries(methods.map(method=>[method,(...args:unknown[])=>transport.call('observe',[namespace,method,args])]))));
    },
    observationAdapter:namespace=>adapters.get(namespace),
    observe:(namespace,operation,args)=>transport.call('observe',[namespace,operation,args]),
    configureLogging,
    endRequestLogOwner: async (fact: ConfirmedLogOwnerEnd) => {
      if (cleanupClose) await cleanupClose.catch(() => undefined);
      await transport.call<void>('endRequestLogOwner', [fact]);
    },
    startCleanup() {
      if (cleanupStopped) return;
      return cleanupStart ??= callCleanup('startCleanup').then(() => {
        if (!cleanupStopped) cleanupActive = true;
      }, error => {
        cleanupStart = undefined;
        throw error;
      });
    },
    stopCleanup,
    async handle(request:Request) {
      if(closed)return Response.json({error:'observability_unavailable'},{status:503});
      const cleanupMethod = logCleanupMethod(new URL(request.url).pathname);
      if (cleanupMethod === 'GET') {
        return handleLogCleanupRequest(request, 'GET', async () => {
          if (cleanupStopped || request.signal.aborted || (cleanupTransport && !cleanupTransport.healthy())) throw unavailable();
          return { ...DEFAULT_CLEANUP_CONFIG, retentionDays, isActive: cleanupActive };
        });
      }
      if (cleanupMethod === 'POST') {
        return handleLogCleanupRequest(request, 'POST', () => {
          if (cleanupStopped || request.signal.aborted || cleanupHttpWaiters >= 128) return Promise.reject(unavailable());
          const wait = cleanupHttpJob ??= startCleanupHttpJob();
          return wait(request.signal);
        });
      }
      const requestBody=request.body ? new Uint8Array(await request.arrayBuffer()) : null;
      if(requestBody && requestBody.byteLength>1024*1024)throw new Error('observability_request_too_large');
      const response=await transport.call('request',[{url:request.url,method:request.method,headers:headerEntries(request.headers),body:requestBody}]);
      const id=response.bodyId as number|null;
      const cancel=()=>{if(id!==null)void transport.call('cancel',[id]).catch(()=>undefined);};
      request.signal.addEventListener('abort',cancel,{once:true});
      if(request.signal.aborted){cancel();throw new Error('observability_request_cancelled');}
      const body=id===null ? null : new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {const part=await transport.call('pull',[id]);if(part.done){request.signal.removeEventListener('abort',cancel);controller.close();}else controller.enqueue(part.value);}
          catch(error){request.signal.removeEventListener('abort',cancel);controller.error(error);cancel();}
        },
        async cancel(){request.signal.removeEventListener('abort',cancel);await transport.call('cancel',[id]);},
      });
      if(id===null)request.signal.removeEventListener('abort',cancel);
      return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      stopCleanup();
      closePromise = (async () => {
        const cleanupResult = await Promise.resolve(cleanupClose).then(
          () => ({ status: 'fulfilled' as const }),
          reason => ({ status: 'rejected' as const, reason }),
        );
        const statsResult = await transport.close().then(
          () => ({ status: 'fulfilled' as const }),
          reason => ({ status: 'rejected' as const, reason }),
        );
        if (statsResult.status === 'rejected' && cleanupResult.status === 'rejected') {
          throw Object.assign(new AggregateError([statsResult.reason, cleanupResult.reason], 'Observability close failed'), {
            resourceUnreleased: true,
          });
        }
        if (statsResult.status === 'rejected') throw statsResult.reason;
        if (cleanupResult.status === 'rejected') throw cleanupResult.reason;
      })();
      return closePromise;
    },
  } satisfies MasterStatsApi);
}
/** Selection and migrations run in a short-lived leaf before any observation connection. */
export async function migrateAccessDatabaseAsync(path:string,workerUrl=resolveObservabilityWorkerUrl(import.meta.url)):Promise<void> {
  const transport=new ObservationTransport(workerUrl,'migration');
  let migrationError: unknown;
  try { await transport.call('migrate',[path]); }
  catch (error) { migrationError = error; }
  try { await transport.terminateAndWaitForExit(); }
  catch (closeError) {
    if (migrationError !== undefined) {
      throw Object.assign(new AggregateError([migrationError, closeError], 'Access database migration cleanup failed'), {
        resourceUnreleased: true,
      });
    }
    throw closeError;
  }
  if (migrationError !== undefined) throw migrationError;
}

function openAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('access_log_open_aborted');
}

/** Keep SQLite lock waits and file rotation off the public listener. */
export async function createAsyncAccessLog(path: string, directory: string,
  options: {
    role?: 'worker' | 'ingress';
    optionalStorage?: boolean;
    /** `false` keeps the JSONL file sink closed; topology history needs only the database. */
    fileStorage?: boolean;
    ingressOwner?: { lockId: string; ownerId: string };
    workerUrl?: string | URL;
    openTimeoutMs?: number;
    requestTimeoutMs?: number;
    reconnectDelayMs?: number;
    signal?: AbortSignal;
  } = {}): Promise<AsyncAccessLog> {
  const signal = options.signal;
  if (signal?.aborted) throw openAbortError(signal);
  const workerUrl = options.workerUrl ?? resolveObservabilityWorkerUrl(import.meta.url);
  let transport = new ObservationTransport(workerUrl, 'access-log', options.requestTimeoutMs, options.openTimeoutMs);
  const label = options.role === 'worker' ? 'Worker' : 'Ingress';
  let available: { database: boolean; file: boolean };
  let onAbort: (() => void) | undefined;
  try {
    const openCall = transport.call<typeof available>('openAccessLog', [path, directory, options.optionalStorage === true, label, options.ingressOwner, options.fileStorage !== false]);
    void openCall.catch(() => undefined);
    if (signal) {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(openAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      available = await Promise.race([openCall, aborted]);
      if (signal.aborted) throw openAbortError(signal);
    } else available = await openCall;
  } catch (error) {
    if (options.role === 'worker') {
      try { await transport.terminateAndWaitForExit(); }
      catch (cleanupError) {
        throw Object.assign(new AggregateError([error, cleanupError], 'Worker access log open cleanup failed'), { resourceUnreleased: true });
      }
    } else transport.terminate();
    throw error;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }

  const queue: { task: AccessLogTask; bytes: number }[] = [];
  let retainedBytes = 0;
  let pendingUnknownBytes = 0;
  let lost = 0;
  let reportedLost = 0;
  let inFlight: Promise<void> | undefined;
  let reconnectPromise: Promise<void> | undefined;
  let reconnectAbandoned = false;
  let reconnectAttempts = 0;
  let reconnectWake: (() => void) | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: unknown;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const baseReconnectDelayMs = options.reconnectDelayMs ?? 1_000;
  const diagnose = (message: string, detail: unknown): void => {
    try { console.error(message, detail); } catch { /* diagnostics cannot own storage settlement */ }
  };
  const reportLoss = (force = false) => {
    if (lost !== reportedLost && (force || reportedLost === 0 || lost - reportedLost >= 256)) {
      reportedLost = lost;
      diagnose(`${label} access log admission lost entries:`, lost);
    }
  };
  const cancelReconnectWait = (): void => {
    if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
    const wake = reconnectWake;
    reconnectWake = undefined;
    wake?.();
  };
  const waitReconnectDelay = (delayMs: number): Promise<void> => new Promise<void>(resolve => {
    if (closing || delayMs <= 0) { resolve(); return; }
    reconnectWake = resolve;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      reconnectWake = undefined;
      resolve();
    }, delayMs);
    reconnectTimer.unref?.();
  });
  const scheduleReconnect = (failedTransport: ObservationTransport): void => {
    if (closing || reconnectAbandoned || reconnectPromise) return;
    reconnectPromise = (async () => {
      let currentFailed: ObservationTransport | null = failedTransport;
      try {
        while (!closing) {
          if (currentFailed !== null) {
            try {
              await currentFailed.terminateAndWaitForExit();
            } catch (exitError) {
              // Never open a replacement worker while the previous worker's exit is unconfirmed.
              reconnectAbandoned = true;
              failure ??= exitError;
              diagnose(`${label} access log worker exit unconfirmed; recovery halted:`, exitError);
              return;
            }
            if (pendingUnknownBytes > 0) {
              retainedBytes = Math.max(0, retainedBytes - pendingUnknownBytes);
              pendingUnknownBytes = 0;
            }
            currentFailed = null;
          }
          const delayMs = Math.min(30_000, baseReconnectDelayMs * (2 ** Math.min(reconnectAttempts, 5)));
          await waitReconnectDelay(delayMs);
          if (closing) return;
          const next = new ObservationTransport(workerUrl, 'access-log', options.requestTimeoutMs, options.openTimeoutMs);
          try {
            const nextAvailable = await next.call<{ database: boolean; file: boolean }>(
              'openAccessLog',
              [path, directory, options.optionalStorage === true, label, undefined, options.fileStorage !== false],
            );
            if (closing) {
              await next.close().catch(() => next.terminateAndWaitForExit().catch(() => undefined));
              return;
            }
            transport = next;
            available = nextAvailable;
            reconnectAttempts = 0;
            return;
          } catch (openError) {
            reconnectAttempts++;
            diagnose(`${label} access log worker recovery failed:`, openError);
            currentFailed = next;
          }
        }
      } finally {
        reconnectPromise = undefined;
        if (!closing && transport.healthy() && queue.length) void drain().catch(() => undefined);
      }
    })();
  };
  const drain = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      while (queue.length && transport.healthy()) {
        const activeTransport = transport;
        const batch = queue.splice(0, 256);
        const batchBytes = batch.reduce((sum, entry) => sum + entry.bytes, 0);
        try {
          const result = await activeTransport.call<{ lost: number }>('writeAccessLogFacts', [batch.map(entry => entry.task)]);
          lost += result.lost;
          reportLoss();
          retainedBytes = Math.max(0, retainedBytes - batchBytes);
        } catch (error) {
          failure ??= error;
          diagnose(`${label} access log delivery failed:`, error);
          if (activeTransport.healthy()) {
            retainedBytes = Math.max(0, retainedBytes - batchBytes);
          } else {
            // Unknown transport results retain their reservation until the old worker exit is confirmed.
            pendingUnknownBytes += batchBytes;
            lost += batch.length;
            reportLoss();
            if (!closing) scheduleReconnect(activeTransport);
            return;
          }
        }
      }
      if (queue.length && !transport.healthy() && !reconnectPromise) {
        if (!closing && !reconnectAbandoned) scheduleReconnect(transport);
        else throw new Error('access_log_storage_unavailable');
      }
    })().catch(error => {
      failure ??= error;
      diagnose(`${label} access log delivery failed:`, error);
      throw error;
    }).finally(() => {
      inFlight = undefined;
      if (queue.length && transport.healthy()) void drain().catch(() => undefined);
    });
    return inFlight;
  };
  const enqueue = (task: AccessLogTask): boolean => {
    try {
      const canRecover = !reconnectAbandoned && (transport.healthy() || reconnectPromise !== undefined);
      if (closing || queue.length >= 4096 || !canRecover
        || (task.method === 'writeFinalAttempt' ? !available.file : !available.database)) throw new Error('access_log_admission_unavailable');
      const payloadBytes = storageMessageBytes([task]);
      // Charge sender/leaf clone payloads until ACK; this is not an estimate of total JS heap.
      const bytes = payloadBytes * 2;
      if (payloadBytes > 256 * 1024 || retainedBytes + bytes > 64 * 1024 * 1024) throw new Error('access_log_admission_capacity');
      queue.push({ task: structuredClone(task), bytes });
      retainedBytes += bytes;
    } catch {
      if (task.method === 'endOwner') failure ??= new Error('access_log_owner_end_admission_rejected');
      lost++;
      reportLoss();
      return false;
    }
    // Control facts must cross the leaf promptly, before the persisted settlement deadline.
    if (transport.healthy()) void drain().catch(() => undefined);
    return true;
  };
  return {
    databaseAvailable: available.database,
    fileAvailable: available.file,
    beginRequest: value => { enqueue({method:'beginRequest',value}); },
    bindObservation: value => { enqueue({method:'bindObservation',value}); },
    writeSemantic: value => { enqueue({method:'writeSemantic',value}); },
    patchTransport: value => { enqueue({method:'patchTransport',value}); },
    patchContent: value => { enqueue({method:'patchContent',value}); },
    patchMetadata: value => { enqueue({method:'patchMetadata',value}); },
    endOwner: value => { enqueue({method:'endOwner',value}); },
    writeAttempt: value => { enqueue({method:'writeAttempt',value}); },
    writeFinalAttempt: value => enqueue({method:'writeFinalAttempt',value}),
    recordTopologyEdges: value => { if (value.length) enqueue({method:'recordTopologyEdges',value}); },
    async flush() {
      reportLoss(true);
      if (reconnectPromise) await reconnectPromise;
      await drain();
      if (available.database && transport.healthy()) await transport.call<void>('flushAccessLog');
      if (failure) throw failure;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      cancelReconnectWait();
      return closePromise = (async () => {
        reportLoss(true);
        const errors: unknown[] = [];
        try { if (reconnectPromise) await reconnectPromise; } catch (error) { errors.push(error); }
        try { await drain(); } catch (error) { errors.push(error); }
        try { await transport.close(); } catch (error) { errors.push(error); }
        if (failure && !errors.includes(failure)) errors.push(failure);
        if (errors.length) throw new AggregateError(errors, `${label} access log close failed`);
      })();
    },
  };
}
