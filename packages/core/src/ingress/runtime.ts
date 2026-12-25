import { holdInheritedProcessLifetimeGuard, writeProcessLifetimeHeldAck } from '../supervision/process-lifetime-guard';
import { DataAdmissionHost } from '../data-admission/host';
import { createDataAdmissionRpcServer, createSignedWorkerRpcServer, DATA_ADMISSION_RPC_PATH, REQUEST_LOG_RPC_PATH } from '../data-admission/rpc';
import { dirname, isAbsolute, normalize, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import { acquireInstanceLock, type MasterInstanceLock } from '../instance-lock';
import { createIngressPublicListener, type IngressPublicListenerOptions, type PublicListener } from '../public-listener';
import { createAsyncAccessLog } from '../master-runtime/observability-client';
import { logger } from '../logger';
import {
  RATE_LIMIT_HTTP_PATH,
  IngressTokenBucketStore,
  createRateLimitCredential,
  createRateLimitHttpServer,
  createRateLimitProfileCollector,
  rateLimitProfileEnabled,
  writeRateLimitProfileSummary,
  type RateLimitHttpServer,
  type RateLimitProfileCollector,
} from '../rate-limit';
import { SupervisionProtocolError, type SupervisionProcessCredential } from '../supervision';
import { IngressAdmissionRegistry } from './admission-registry';
import { IngressSupervisionHttpServer } from './supervision-http';

export const INGRESS_SUPERVISION_HOST = '127.0.0.1';
const activeLocks = new Set<MasterInstanceLock>();

export type IngressRuntimeOptions = {
  readonly instanceLockPath: string;
  readonly accessLogDbPath?: string;
  readonly fileLogDir?: string;
  readonly credential: SupervisionProcessCredential;
  readonly transportSecret: string;
  readonly publicHost: string;
  readonly publicPort: number;
  readonly supervisionPort: number;
  readonly acquireLock?: typeof acquireInstanceLock;
  /** Startup attach watchdog: self-stops when no authenticated attach arrives in time. */
  readonly startupWatchdogMs?: number;
};

export type IngressProcessHandle = {
  readonly publicPort: number | null;
  readonly supervisionPort: number | null;
  stop(): Promise<void>;
};

function port(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`${name} must be a valid TCP port`);
  }
}

export async function startIngressProcess(options: IngressRuntimeOptions): Promise<IngressProcessHandle> {
  if (options.credential.identity.role !== 'ingress') {
    throw new SupervisionProtocolError('identity_mismatch', 'ingress runtime requires an ingress credential');
  }
  port(options.publicPort, 'publicPort');
  port(options.supervisionPort, 'supervisionPort');
  if (options.publicHost.length === 0 || options.instanceLockPath.length === 0) throw new Error('ingress paths are invalid');
  if (options.accessLogDbPath !== undefined && (!isAbsolute(options.accessLogDbPath)
    || normalize(options.accessLogDbPath) !== options.accessLogDbPath)) {
    throw new Error('ingress access log database path must be a normalized absolute path');
  }
  const lifetimeGuard = holdInheritedProcessLifetimeGuard(process.env, options.credential.identity.process_instance_id);
  if (process.env.BUNGEE_ROLE === 'ingress' && lifetimeGuard === null && process.platform !== 'win32') throw new Error('ingress lifetime guard is required; offline conversion is required for older launch formats');
  if (lifetimeGuard !== null) writeProcessLifetimeHeldAck(`${options.instanceLockPath}.held`, lifetimeGuard, options.credential.identity.boot_nonce, options.credential.process_key);
  const lock = await (options.acquireLock ?? acquireInstanceLock)(options.instanceLockPath);
  activeLocks.add(lock);
  let control: ReturnType<typeof Bun.serve> | null = null;
  let publicListener: PublicListener | null = null;
  let accessLog: Awaited<ReturnType<typeof createAsyncAccessLog>> | undefined;
  const ownerId = `${options.credential.identity.process_instance_id}:${options.credential.identity.boot_nonce}`;
  let publicClosed = true;
  let controlClosed = true;
  let supervision: IngressSupervisionHttpServer | null = null;
  let admissionHost: DataAdmissionHost | null = null;
  let rateLimitStore: IngressTokenBucketStore | null = null;
  let rateLimit: RateLimitHttpServer | null = null;
  const profile: RateLimitProfileCollector | null = rateLimitProfileEnabled() ? createRateLimitProfileCollector() : null;
  let profileWritten = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelStartupWatchdog = (): void => {
    if (watchdogTimer !== null) clearTimeout(watchdogTimer);
    watchdogTimer = null;
  };
  const writeProfile = (): void => {
    if (profile === null || profileWritten) return;
    profileWritten = true;
    writeRateLimitProfileSummary('ingress', profile);
  };
  const closeLogs = async (errors: unknown[]): Promise<boolean> => {
    let closed = true;
    try {
      if (publicClosed && controlClosed) accessLog?.endOwner({ownerId, endedAt:Date.now(), reason:'observation_ended'});
      await accessLog?.flush();
    } catch (error) { errors.push(error); }
    try { await accessLog?.close(); } catch (error) { closed = false; errors.push(error); }
    return closed;
  };
  try {
    const registry = new IngressAdmissionRegistry(undefined, options.credential.identity.boot_nonce);
    const dataAdmission = admissionHost = new DataAdmissionHost({
      authorizeWorker: registry.authorizeRateLimitWorker.bind(registry),
      catalogHash: (sequence) => {
        const status=registry.status();
        return (sequence === undefined ? status.active ?? status.prepared : [status.active,status.prepared].find(set => set?.admission_sequence === sequence))?.plugin_catalog_hash ?? null;
      },
      admissionSequence: () => registry.status().active?.admission_sequence ?? null,
    });
    const rpcOptions = {
      transportSecret: options.transportSecret,
      identity: { role: 'ingress' as const, process_instance_id: options.credential.identity.process_instance_id, boot_nonce: options.credential.identity.boot_nonce },
      authorizeWorker: registry.authorizeRateLimitWorker.bind(registry),
    };
    const admissionRpc = createDataAdmissionRpcServer({ ...rpcOptions, host: dataAdmission, observationKey: options.credential.process_key });
    const requestLogRpc = createSignedWorkerRpcServer({ ...rpcOptions,
      handle: (operation, payload, worker) => operation === 'request-log-active' && payload === null
        && registry.requestLoggingEnabled && registry.authorizeRateLimitWorker(worker) === 'active',
    });
    rateLimitStore = new IngressTokenBucketStore({
      credential: createRateLimitCredential(options.transportSecret, {
        role: 'ingress',
        process_instance_id: options.credential.identity.process_instance_id,
        boot_nonce: options.credential.identity.boot_nonce,
      }),
      authorizeWorker: registry.authorizeRateLimitWorker.bind(registry),
    });
    rateLimit = createRateLimitHttpServer({ store: rateLimitStore, observer: profile?.observer });
    let stopProcess: (() => Promise<void>) | null = null;
    supervision = new IngressSupervisionHttpServer({
      credential: options.credential,
      registry,
      dataAdmission,
      onAttached: cancelStartupWatchdog,
      onShutdown: () => stopProcess?.(),
    });
    control = Bun.serve({
      hostname: INGRESS_SUPERVISION_HOST,
      port: options.supervisionPort,
      reusePort: false,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path === DATA_ADMISSION_RPC_PATH) return admissionRpc(request);
        if (path === REQUEST_LOG_RPC_PATH) return requestLogRpc(request);
        if (path === RATE_LIMIT_HTTP_PATH) return rateLimit!.fetch(request);
        return supervision!.fetch(request);
      },
    });
    controlClosed = false;
    let requestLogWriter: IngressPublicListenerOptions['requestLogWriter'];
    if (options.accessLogDbPath !== undefined) {
      try {
        const lockFile = await stat(lock.path, { bigint: true });
        accessLog = await createAsyncAccessLog(options.accessLogDbPath, options.fileLogDir ?? dirname(options.accessLogDbPath), {
          ingressOwner: lockFile.ino > 0n ? {lockId: `${lockFile.dev}:${lockFile.ino}`, ownerId} : undefined,
        });
        requestLogWriter = accessLog;
      } catch {
        logger.warn('Ingress request log storage unavailable');
      }
    }
    publicListener = createIngressPublicListener({
      admission: registry,
      authenticate: dataAdmission.authenticate.bind(dataAdmission),
      transportSecret: options.transportSecret,
      hostname: options.publicHost,
      port: options.publicPort,
      ownerId,
      requestLogWriter,
    });
    publicClosed = false;
    publicListener.start();
    if (options.startupWatchdogMs !== undefined) {
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        // Guards only the startup window before the first authenticated attach; a lease
        // freeze after the master disappears must never self-stop a serving ingress.
        if (supervision?.isAttached() !== true) void stopProcess?.().catch(() => { process.exitCode = 1; });
      }, options.startupWatchdogMs);
    }
    const currentControl = control;
    const currentPublic = publicListener;
    let stopped: Promise<void> | null = null;
    const onSignal = () => {
      void stopProcess?.().catch(() => { process.exitCode = 1; });
    };
    const stop = async (): Promise<void> => {
      if (stopped !== null) return stopped;
      const errors: unknown[] = [];
      stopped = (async () => {
        try { cancelStartupWatchdog(); } catch (error) { errors.push(error); }
        try { supervision?.stop(); } catch (error) { errors.push(error); }
        try { admissionHost?.dispose(); } catch (error) { errors.push(error); }
        try { rateLimit?.dispose(); } catch (error) { errors.push(error); }
        try { rateLimitStore?.dispose(); } catch (error) { errors.push(error); }
        try { await currentPublic.stop(); publicClosed = true; } catch (error) { errors.push(error); }
        try { await currentControl.stop(false); controlClosed = true; } catch (error) { errors.push(error); }
        const logsClosed = await closeLogs(errors);
        if (publicClosed && controlClosed && logsClosed) {
          try { await lock.release(); activeLocks.delete(lock); } catch (error) { errors.push(error); }
        }
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        writeProfile();
        if (errors.length > 0) throw new AggregateError(errors, 'ingress shutdown failed');
      })();
      return stopped;
    };
    stopProcess = stop;
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    return {
      get publicPort() { return currentPublic.port; },
      get supervisionPort() { return currentControl.port ?? null; },
      stop,
    };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try { cancelStartupWatchdog(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { supervision?.stop(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { admissionHost?.dispose(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { rateLimit?.dispose(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { rateLimitStore?.dispose(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { if (publicListener !== null) await publicListener.stop(); publicClosed = true; } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    try { if (control !== null) await control.stop(false); controlClosed = true; } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    const logsClosed = await closeLogs(cleanupErrors);
    if (publicClosed && controlClosed && logsClosed) {
      try { await lock.release(); activeLocks.delete(lock); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    writeProfile();
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'ingress startup and cleanup failed');
    throw error;
  }
}

export type IngressEnvironmentOptions = Omit<IngressRuntimeOptions, 'instanceLockPath' | 'publicHost' | 'publicPort' | 'supervisionPort'> & {
  readonly instanceLockPath?: string;
  readonly publicHost?: string;
  readonly publicPort?: number;
  readonly supervisionPort?: number;
};

export function ingressOptionsFromEnvironment(
  credential: SupervisionProcessCredential,
  transportSecret: string,
  environment: Record<string, string | undefined> = process.env,
): IngressRuntimeOptions {
  const path = environment.BUNGEE_INGRESS_INSTANCE_LOCK_PATH ?? 'data/ingress.instance.lock';
  const productionPort = (name: string, fallback: string): number => {
    const value = Number(environment[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value <= 0 || value > 65_535) throw new Error(`${name} must be between 1 and 65535`);
    return value;
  };
  const restrictedPositiveInteger = (name: string): number | undefined => {
    const raw = environment[name];
    if (raw === undefined || raw === '') return undefined;
    if (!/^(0|[1-9]\d*)$/.test(raw)) throw new Error(`${name} must be a decimal integer`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a safe integer >= 1`);
    return value;
  };
  return {
    credential,
    transportSecret,
    instanceLockPath: resolve(process.cwd(), path),
    accessLogDbPath: environment.BUNGEE_INGRESS_ACCESS_DB_PATH,
    fileLogDir: environment.BUNGEE_FILE_LOG_DIR,
    publicHost: environment.BUNGEE_INGRESS_PUBLIC_HOST ?? '0.0.0.0',
    publicPort: productionPort('BUNGEE_INGRESS_PUBLIC_PORT', '3000'),
    supervisionPort: productionPort('BUNGEE_INGRESS_SUPERVISION_PORT', '3010'),
    startupWatchdogMs: restrictedPositiveInteger('BUNGEE_INGRESS_STARTUP_WATCHDOG_MS'),
  };
}
