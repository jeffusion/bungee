import { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';
import { StatsHandler } from '../api/handlers/stats';
import { LogQueryService } from '../api/logs';
import { LogsHandler, logCleanupMethod, type LogsHandlerDependencies } from '../api/handlers/logs';
import { BodyStorageManager } from '../logger/body-storage';
import { HeaderStorageManager } from '../logger/header-storage';
import { initializeAccessDatabaseConnection } from '../access-database';
import type { ConfirmedLogOwnerEnd } from '../gateway/request-log-contracts';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;

export const DATABASE_STATS_PATHS = new Set([
  '/api/stats',
  '/api/stats/history',
  '/api/stats/history/v2',
  '/api/stats/dashboard',
  '/api/stats/upstream-stats',
  '/api/stats/upstream-distribution',
  '/api/stats/upstream-failures',
  '/api/stats/upstream-status-codes',
]);

export const LOG_PATHS = new Set([
  '/api/logs', '/api/logs/stream', '/api/logs/export', '/api/logs/stats',
  '/api/logs/stats/timeseries',
]);

export interface MasterStatsApi {
  matches(path: string): boolean;
  handle(request: Request): Promise<Response>;
  /** SQLite leaf/fixture capability; the production IPC facade never exposes it. */
  observationStorage?(): import('../plugin.types').PluginObservationStorage;
  registerObservationAdapter?(namespace: string, modulePath: string): Promise<void>;
  observationAdapter?(namespace: string): Readonly<Record<string, (...args: any[]) => Promise<any>>> | undefined;
  observe?(namespace: string, operation: string, args: readonly unknown[]): Promise<unknown>;
  activeRequests?(): number;
  healthy?(): boolean;
  configureLogging?(logging?: MasterLoggingConfig): void;
  endRequestLogOwner?(fact: ConfirmedLogOwnerEnd): Promise<void>;
  startCleanup?(): void | Promise<void>;
  stopCleanup?(): void;
  close(): Promise<void>;
}

export interface MasterLoggingConfig {
  readonly body?: {
    readonly enabled?: boolean;
    readonly max_size?: number;
    readonly retention_days?: number;
  };
}

export type MasterObservabilityApi = MasterStatsApi;

export type MasterStatsDatabaseFactory = (path: string) => Database;

export interface MasterStatsOptions {
  readonly accessDbPath?: string;
  readonly database?: Database;
  readonly openDatabase?: MasterStatsDatabaseFactory;
  readonly bodyStorage?: LogsHandlerDependencies['bodyStorage'];
  readonly headerStorage?: LogsHandlerDependencies['headerStorage'];
}

export class MasterStatsInitializationError extends AggregateError {
  readonly resourceUnreleased = true;

  constructor(initializationError: unknown, cleanupError: unknown) {
    super([initializationError, cleanupError], 'master stats initialization cleanup failed');
    this.name = 'MasterStatsInitializationError';
  }
}

export function hasUnreleasedMasterStatsResource(error: unknown): boolean {
  return error instanceof MasterStatsInitializationError || (typeof error === 'object' && error !== null && 'resourceUnreleased' in error && error.resourceUnreleased === true);
}

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404, headers: JSON_HEADERS });
}

export function createMasterLogStorage(accessDbPath?: string) {
  const root = accessDbPath === undefined ? join(process.cwd(), 'logs') : dirname(accessDbPath);
  return {
    bodyStorage: new BodyStorageManager({}, process.env.BUNGEE_BODY_LOG_DIR ?? join(root, 'bodies')),
    headerStorage: new HeaderStorageManager({}, process.env.BUNGEE_HEADER_LOG_DIR ?? join(root, 'headers')),
  };
}

/** Access-log query and body/header reads owned by the observation Worker. */
export function createMasterStats(path: string, openDatabase?: MasterStatsDatabaseFactory): MasterStatsApi;
export function createMasterStats(options: MasterStatsOptions): MasterStatsApi;
export function createMasterStats(
  input: string | MasterStatsOptions,
  legacyOpenDatabase?: MasterStatsDatabaseFactory,
): MasterStatsApi {
  const options: MasterStatsOptions = typeof input === 'string'
    ? { accessDbPath: input, openDatabase: legacyOpenDatabase }
    : input;
  const accessDbPath = options.accessDbPath;
  if (options.database === undefined && accessDbPath === undefined) {
    throw new TypeError('accessDbPath or database is required');
  }

  let database: Database | undefined = options.database;
  let logQueryService: LogQueryService;
  try {
    if (database === undefined) {
      database = (options.openDatabase ?? ((databasePath) => new Database(databasePath)))(accessDbPath!);
    }
    initializeAccessDatabaseConnection(database);
    logQueryService = new LogQueryService(database);
  } catch (error) {
    try { database?.close(); }
    catch (cleanupError) { throw new MasterStatsInitializationError(error, cleanupError); }
    throw error;
  }

  const storage = createMasterLogStorage(accessDbPath);
  const stats = new StatsHandler(logQueryService);
  const shutdown = new AbortController();
  const logs = new LogsHandler({
    database,
    logQueryService,
    bodyStorage: options.bodyStorage ?? storage.bodyStorage,
    headerStorage: options.headerStorage ?? storage.headerStorage,
    shutdownSignal: shutdown.signal,
  });

  let closed = false;
  let activeRequests = 0;
  let closePromise: Promise<void> | null = null;
  let resolveIdle: (() => void) | null = null;

  const release = (): void => {
    activeRequests -= 1;
    if (closed && activeRequests === 0) resolveIdle?.();
  };
  const waitForIdle = (): Promise<void> => activeRequests === 0
    ? Promise.resolve()
    : new Promise(resolve => { resolveIdle = resolve; });

  const decodeStorageId = (encodedId: string): string | null => {
    let id: string;
    try { id = decodeURIComponent(encodedId); }
    catch { return null; }
    const parts = id.split('/');
    // Storage must receive no remaining escapes that it could decode again.
    return /[%\\\0]/.test(id) || parts.length !== 2
      || parts.some(part => part.length === 0 || part === '.' || part === '..') ? null : id;
  };
  const knownLogPath = (requestPath: string): boolean => {
    if (LOG_PATHS.has(requestPath)) return true;
    if (logCleanupMethod(requestPath)) return false;
    if (!requestPath.startsWith('/api/logs/')) return false;
    const suffix = requestPath.slice('/api/logs/'.length);
    if (suffix.length === 0) return false;
    if (/^[^/]+\/content\/(input|output)$/.test(suffix)) return true;
    if (suffix.startsWith('body/') || suffix.startsWith('headers/')) {
      return decodeStorageId(suffix.slice(suffix.indexOf('/') + 1)) !== null;
    }
    if (suffix.startsWith('chain/')) return suffix.split('/').length === 2 && suffix.slice('chain/'.length).length > 0;
    return !suffix.includes('/');
  };
  const knownPath = (requestPath: string): boolean => DATABASE_STATS_PATHS.has(requestPath)
    || knownLogPath(requestPath);
  const statsPath = (requestPath: string): boolean => DATABASE_STATS_PATHS.has(requestPath);

  const handleStats = async (request: Request, requestPath: string): Promise<Response> => {
    switch (requestPath) {
      case '/api/stats': return await stats.getSnapshot();
      case '/api/stats/history': return await stats.getHistory(request);
      case '/api/stats/dashboard': return await stats.getDashboard(request);
      case '/api/stats/history/v2': return await stats.getHistoryV2(request);
      case '/api/stats/upstream-stats': return await stats.getUnifiedUpstreamStats(request);
      case '/api/stats/upstream-distribution': return await stats.getUpstreamDistribution(request);
      case '/api/stats/upstream-failures': return await stats.getUpstreamFailures(request);
      case '/api/stats/upstream-status-codes': return await stats.getUpstreamStatusCodes(request);
      default: return notFound();
    }
  };

  const handleLogs = async (request: Request, requestPath: string): Promise<{ response: Response; stream: boolean }> => {
    const contentMatch = /^\/api\/logs\/([^/]+)\/content\/(input|output)$/.exec(requestPath);
    if (contentMatch) return { response: await logs.getContent(decodeURIComponent(contentMatch[1]), contentMatch[2]), stream: false };
    if (requestPath === '/api/logs') return { response: await logs.query(request), stream: false };
    if (requestPath === '/api/logs/stream') {
      const response = await logs.stream(request, release);
      return { response, stream: response.status === 200 };
    }
    if (requestPath === '/api/logs/export') return { response: await logs.export(request), stream: false };
    if (requestPath === '/api/logs/stats') return { response: await logs.getStats(request), stream: false };
    if (requestPath === '/api/logs/stats/timeseries') return { response: await logs.getTimeSeriesStats(request), stream: false };
    if (requestPath.startsWith('/api/logs/body/')) return { response: await logs.getBodyById(decodeStorageId(requestPath.slice('/api/logs/body/'.length))!), stream: false };
    if (requestPath.startsWith('/api/logs/headers/')) return { response: await logs.loadHeader(decodeStorageId(requestPath.slice('/api/logs/headers/'.length))!), stream: false };
    if (requestPath.startsWith('/api/logs/chain/')) return { response: await logs.getChainDetail(requestPath.slice('/api/logs/chain/'.length)), stream: false };
    if (requestPath.startsWith('/api/logs/')) return { response: await logs.getById(requestPath.slice('/api/logs/'.length)), stream: false };
    return { response: notFound(), stream: false };
  };

  const databaseFailure = (error: unknown): Response | null => {
    const value = error as { code?: unknown; name?: unknown; message?: unknown };
    const code = String(value?.code ?? value?.name ?? '').toUpperCase();
    const message = String(value?.message ?? '').toUpperCase();
    if (code.includes('BUSY') || code.includes('LOCKED') || message.includes('DATABASE IS LOCKED')) {
      return Response.json({ error: 'database_busy' }, { status: 503, headers: JSON_HEADERS });
    }
    if (code.includes('CORRUPT') || code.includes('NOTADB') || message.includes('NOT A DATABASE') || message.includes('MALFORMED')) {
      return Response.json({ error: 'database_corrupt' }, { status: 503, headers: JSON_HEADERS });
    }
    return null;
  };

  return Object.freeze({
    observationStorage() { return Object.freeze({withDatabase: <T>(operation: (database: Database) => T): T => operation(database!)}); },
    activeRequests(): number { return activeRequests; },
    matches(requestPath: string): boolean {
      const normalized = requestPath;
      return normalized !== '/api/stats/upstreams/last-used' && knownPath(normalized);
    },
    async handle(request: Request): Promise<Response> {
      const requestPath = new URL(request.url).pathname;
      if (!knownPath(requestPath) || requestPath === '/api/stats/upstreams/last-used') return notFound();
      if (closed) return notFound();
      if (request.method !== 'GET') {
        return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: JSON_HEADERS });
      }
      activeRequests += 1;
      let streamStarted = false;
      try {
        if (statsPath(requestPath)) return await handleStats(request, requestPath);
        const result = await handleLogs(request, requestPath);
        streamStarted = result.stream;
        return result.response;
      } catch (error) {
        return databaseFailure(error) ?? Response.json({ error: 'observability_unavailable' }, { status: 503, headers: JSON_HEADERS });
      } finally {
        // SSE owns the request slot until its body is cancelled or the owner shuts down.
        if (!streamStarted) release();
      }
    },
    close(): Promise<void> {
      if (closePromise !== null) return closePromise;
      closed = true;
      shutdown.abort('master observability stopped');
      closePromise = (async () => {
        await waitForIdle();
        database!.close(true);
      })();
      return closePromise;
    },
  });
}

export const createMasterObservability = createMasterStats;
