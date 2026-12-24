/// <reference lib="webworker" />
import { Database } from 'bun:sqlite';
import { dirname } from 'node:path';
import { createMasterLogStorage, createMasterStats, MasterStatsInitializationError, type MasterStatsApi } from './master-stats';
import { initializeAccessDatabaseConnection, initializeAccessDatabaseForMaster } from '../access-database';
import { MigrationManager } from '../migrations';
import { AccessLogWriter } from '../logger/access-log-writer';
import type { AccessLogTask } from './observability-client';
import { FileLogWriter, isReleasedFileLogDataLoss } from '../logger/file-log-writer';
import type { ConfirmedLogOwnerEnd } from '../gateway/request-log-contracts';
import { readKernelBootSessionId } from './process-identity';
import { kernelMonotonicNowMs } from './kernel-monotonic-clock';
import { WORKER_RPC_ATTEMPT_TIMEOUT_MS } from '../data-admission/errors';
import { LogCleanupService } from '../logger/log-cleanup';

function headerEntries(headers:Headers):[string,string][] {const values:[string,string][]=[];headers.forEach((value,key)=>values.push([key,value]));return values;}
const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
let stats: MasterStatsApi | null = null;
let database: Database | null = null;
let cleanupDatabase: Database | null = null;
let cleanup: LogCleanupService | null = null;
let accessLog: AccessLogWriter | undefined;
let accessFile: FileLogWriter | undefined;
let accessLogLabel = 'Ingress';
const adapters = new Map<string, Readonly<Record<string, (...args: any[]) => unknown>>>();
const bodies = new Map<number, {reader:ReadableStreamDefaultReader<Uint8Array>;lifetime:AbortController}>();
let sequence = 0;
let closing = false;
let creatingResponses = 0;
const operations = new Set<Promise<void>>();
async function sampleRequestLogBootId(): Promise<string | undefined> {
  try { return await readKernelBootSessionId(); }
  catch { console.warn('Request log kernel boot identity unavailable'); }
}
function openAccessLog(databaseOrPath: Database | string, directory: string, optional = false, label = 'Ingress', kernelBootId?: string, fileStorage = true, ownsDatabase = typeof databaseOrPath === 'string') {
  accessLogLabel = label;
  try { accessLog = new AccessLogWriter(databaseOrPath, 4096, kernelBootId, ownsDatabase); }
  catch (error) {
    if (!optional) throw error;
    console.error(`${label} request log database unavailable`);
  }
  if (fileStorage) {
    try { accessFile = new FileLogWriter(directory, 4096); }
    catch { console.error(`${label} request log file storage unavailable`); }
  }
  // Every physical reducer, including owner-end/deadline recovery, emits only committed projection.
  // Without the file sink none is installed: a no-op sink would still consume pending JSONL corrections.
  if (fileStorage) accessLog?.setProjectionSink(entry => {
    void accessFile?.write(entry).catch(() => console.error(`${label} file access log write failed`));
  });
  return { database: accessLog !== undefined, file: accessFile !== undefined };
}
async function closeAccessLog(): Promise<void> {
  const errors: unknown[] = [];
  try { await accessLog?.close(); } catch (error) { errors.push(error); }
  try { await accessFile?.close(); } catch (error) {
    if (isReleasedFileLogDataLoss(error)) console.error(`${accessLogLabel} file access log data lost during close`);
    else errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, 'Access log close failed');
  accessLog = undefined; accessFile = undefined;
}
function openCleanup(path: string, retention: BigInt64Array): void {
  if (cleanupDatabase) throw new Error('log_cleanup_already_open');
  const database = cleanupDatabase = new Database(path, { create: false, readwrite: true });
  try {
    initializeAccessDatabaseConnection(database);
    const { bodyStorage, headerStorage } = createMasterLogStorage(path);
    const retentionBits = new DataView(new ArrayBuffer(8));
    cleanup = new LogCleanupService({
      database, bodyStorage, headerStorage,
      readRetentionDays() {
        retentionBits.setBigInt64(0, Atomics.load(retention, 0));
        return retentionBits.getFloat64(0);
      },
    });
  } catch (error) {
    try { database.close(true); cleanupDatabase = null; }
    catch (closeError) { throw new MasterStatsInitializationError(error, closeError); }
    throw error;
  }
}

async function closeCleanup(database: Database): Promise<void> {
  const errors: unknown[] = [];
  try { await cleanup?.stop(); } catch (error) { errors.push(error); }
  await Promise.allSettled([...operations]);
  try { database.close(true); } catch (error) { errors.push(error); }
  if (errors.length) throw Object.assign(new AggregateError(errors, 'Log cleanup close failed'), { resourceUnreleased: true });
  cleanup = null;
  cleanupDatabase = null;
}

async function execute(method: string, args: readonly any[]): Promise<unknown> {
  if (method === 'openCleanup') { openCleanup(args[0], args[1]); return null; }
  if (cleanup) {
    if (method === 'runCleanup') return cleanup.runCleanup();
    if (method === 'startCleanup') { cleanup.start(); return null; }
    throw new Error('unknown_log_cleanup_operation');
  }
  if (method === 'migrate') {
    const settings = initializeAccessDatabaseForMaster(args[0]);
    const result = await new MigrationManager(args[0]).migrate();
    if (!result.success) throw new Error('access_database_migration_failed');
    return settings;
  }
  if (method === 'open') {
    if (stats) throw new Error('observability_already_open');
    database = new Database(args[0]);
    try { stats = createMasterStats({accessDbPath:args[0],database}); }
    catch (error) { database = null; throw error; }
    try {
      const bootId = args[1] === true ? await sampleRequestLogBootId() : undefined;
      openAccessLog(database, process.env.BUNGEE_FILE_LOG_DIR ?? dirname(args[0]), false, 'Ingress', undefined, true, false);
      if (bootId !== undefined) accessLog?.recoverKernelBoot(bootId);
    }
    catch { console.error('Request log owner settlement storage unavailable'); }
    return null;
  }
  if (method === 'openAccessLog') {
    if (accessLog || accessFile) throw new Error('access_log_already_open');
    const available = openAccessLog(args[0], args[1], args[2], args[3], await sampleRequestLogBootId(), args[5] !== false);
    try {
      if (args[4]) accessLog?.replaceIngressOwner(args[4].lockId, args[4].ownerId);
      return available;
    } catch (error) { await closeAccessLog(); throw error; }
  }
  if (method === 'writeAccessLogFacts') {
    const errors: unknown[] = [];
    let lost = 0;
    for (const fact of args[0] as AccessLogTask[]) {
      if (fact.method === 'writeFinalAttempt') {
        // Optional file failure cannot poison SQL or prevent later accepted file tasks.
        try {
          if (!accessFile) throw new Error('access_log_file_unavailable');
          void accessFile.write(fact.value).catch(() => console.error(`${accessLogLabel} final attempt file write failed`));
        } catch { console.error(`${accessLogLabel} final attempt file write failed`); }
        continue;
      }
      try {
        if (!accessLog) throw new Error('access_log_storage_unavailable');
        let accepted: boolean;
        switch (fact.method) {
          case 'beginRequest': accepted = accessLog.beginRequest(fact.value); break;
          case 'bindObservation': accepted = accessLog.bindObservation(fact.value); break;
          case 'writeSemantic': accepted = accessLog.writeSemantic(fact.value); break;
          case 'patchTransport': accepted = accessLog.patchTransport(fact.value); break;
          case 'patchContent': accepted = accessLog.patchContent(fact.value); break;
          case 'patchMetadata': accepted = accessLog.patchMetadata(fact.value); break;
          case 'endOwner': accepted = accessLog.endOwner(fact.value); break;
          case 'writeAttempt': accepted = accessLog.writeAttempt(fact.value); break;
          case 'recordTopologyEdges': accepted = accessLog.recordTopologyEdges(fact.value); break;
          default: throw new Error('unknown_access_log_fact');
        }
        if (accepted === false) {
          if (fact.method === 'endOwner') throw new Error('access_log_owner_end_admission_rejected');
          lost++;
        }
      } catch (error) {
        errors.push(error);
      }
    }
    try { await accessLog?.flush(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Access log fact commit failed');
    return { lost };
  }
  if (method === 'flushAccessLog' || method === 'endRequestLogOwner') {
    if (!accessLog) throw new Error('access_log_storage_unavailable');
    if (method === 'endRequestLogOwner' && accessLog.endOwner(args[0] as ConfirmedLogOwnerEnd) === false) {
      throw new Error('access_log_owner_end_admission_rejected');
    }
    await accessLog.flush();
    return null;
  }
  if (method === 'close') {
    const errors: unknown[] = [];
    try { await closeAccessLog(); } catch (error) { errors.push(error); }
    try {
      await Promise.all([...bodies.values()].map(async body=>{body.lifetime.abort();await body.reader.cancel();body.reader.releaseLock();}));
      bodies.clear(); adapters.clear(); await stats?.close(); stats=null; database=null;
    } catch (error) { errors.push(error); }
    if (errors.length) throw Object.assign(new AggregateError(errors, 'Observability close failed'), {resourceUnreleased:true});
    return null;
  }
  if (!stats || !database) throw new Error('observability_unavailable');
  if (method === 'register') {
    const [namespace, modulePath] = args;
    const module = await import(modulePath);
    if (typeof module.createObservationAdapter !== 'function') return [];
    const adapter = await module.createObservationAdapter(Object.freeze({
      withDatabase: <T>(operation: (db: Database) => T): T => operation(database!),
      writeBudgetMs(deadlineAt: number): () => number {
        if (!Number.isSafeInteger(deadlineAt) || deadlineAt > kernelMonotonicNowMs() + WORKER_RPC_ATTEMPT_TIMEOUT_MS) {
          throw new Error('invalid observation write deadline');
        }
        return () => deadlineAt - kernelMonotonicNowMs();
      },
    }));
    if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) throw new Error('invalid_observation_adapter');
    const entries = Object.entries(adapter);
    if (entries.length > 32 || entries.some(([name, method])=> !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(name) || typeof method !== 'function')) throw new Error('invalid_observation_adapter');
    adapters.set(namespace,Object.freeze(adapter));
    return entries.map(([name])=>name);
  }
  if (method === 'observe') {
    const [namespace, operation, values] = args;
    const adapter = adapters.get(namespace);
    if (!adapter || !Object.hasOwn(adapter,operation) || !Array.isArray(values)) throw new Error('observation_capability_unavailable');
    return await adapter[operation]!(...values) ?? null;
  }
  if (method === 'request') {
    if (bodies.size + creatingResponses >= 128) throw new Error('observability_response_capacity');
    creatingResponses++;
    try {
    const [wire] = args;
    const lifetime = new AbortController();
    const response = await stats.handle(new Request(wire.url,{method:wire.method,headers:wire.headers,
      ...(wire.body?.byteLength ? {body:wire.body} : {}),signal:lifetime.signal}));
    const id = response.body ? ++sequence : null;
    if (id !== null) bodies.set(id,{reader:response.body!.getReader(),lifetime});
    return {status:response.status,statusText:response.statusText,headers:headerEntries(response.headers),bodyId:id};
    } finally { creatingResponses--; }
  }
  if (method === 'pull') {
    const body = bodies.get(args[0]);
    if (!body) return {done:true};
    const part = await body.reader.read();
    if (part.done) {bodies.delete(args[0]);body.reader.releaseLock();}
    return part;
  }
  if (method === 'cancel') {
    const body = bodies.get(args[0]);
    if (body) {bodies.delete(args[0]);body.lifetime.abort();await body.reader.cancel();body.reader.releaseLock();}
    return null;
  }
  throw new Error('unknown_observability_operation');
}
scope.onmessage = event => {
  const {id,method,args} = event.data;
  const reply = (work: Promise<unknown>) => work.then(value=>scope.postMessage({id,value}),error=>scope.postMessage({id,error:{
    code: method === 'runCleanup' && typeof error?.code === 'string' ? error.code : 'observability_storage_failure',
    message:error instanceof Error ? error.message : 'storage failure',resourceUnreleased:error?.resourceUnreleased===true,
  }}));
  if (closing) {void reply(Promise.reject(new Error('observability_closing')));return;}
  if (method === 'close') {
    closing = true;
    if (cleanupDatabase) { void reply(closeCleanup(cleanupDatabase)); return; }
    void reply((async()=>{
      // End stream pulls before draining adapter tasks and acknowledging database close.
      await Promise.all([...bodies.values()].map(async body=>{body.lifetime.abort();await body.reader.cancel();}));
      await Promise.allSettled([...operations]);
      return execute(method,args);
    })());
    return;
  }
  const task = reply(execute(method,args)); operations.add(task);
  void task.finally(()=>operations.delete(task));
};
scope.postMessage({type:'ready'});
