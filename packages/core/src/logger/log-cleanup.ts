import type { Database } from 'bun:sqlite';
import type { BodyStorageManager } from './body-storage';
import type { HeaderStorageManager } from './header-storage';
import { isSqliteBusyError } from '../config-storage/sqlite-errors';
import { logger } from '../logger';
import { LOG_RETENTION_DAY_MS } from './dated-log-files';

export interface CleanupConfig {
  enabled: boolean;
  retentionDays: number;
  scheduleIntervalHours: number;
}

export interface LogCleanupServiceOptions extends Partial<CleanupConfig> {
  readonly database: Database;
  readonly bodyStorage: Pick<BodyStorageManager, 'cleanup'>;
  readonly headerStorage: Pick<HeaderStorageManager, 'cleanup'>;
  readonly config?: Partial<CleanupConfig>;
  readonly readRetentionDays?: () => number;
}

export const DEFAULT_CLEANUP_CONFIG: Readonly<CleanupConfig> = Object.freeze({
  enabled: true,
  retentionDays: 1,
  scheduleIntervalHours: 1,
});

const BATCH_SIZE = 128;
const MIN_ROWID = -9223372036854775808n;
const BUSY_RETRY_DELAY_MS = 20;

class LogCleanupStopped extends Error {
  readonly code = 'log_cleanup_stopped';

  constructor() {
    super('log_cleanup_stopped');
  }
}

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, delay);
    signal.addEventListener('abort', wake, { once: true });
  });
}

/**
 * 日志清理服务
 *
 * 特性：
 * - 定期自动清理过期日志
 * - 可配置保留天数
 * - 支持手动触发清理
 * - 仅删除过期 SQLite/body/header 数据；live 数据库不执行 VACUUM
 */
export class LogCleanupService {
  private config: CleanupConfig;
  private cleanupTimer: Timer | null = null;
  private initialCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = new AbortController();
  private activeRun: ReturnType<LogCleanupService['runCleanup']> | null = null;
  private readonly database: Database | null;
  private readonly bodyStorage: Pick<BodyStorageManager, 'cleanup'> | null;
  private readonly headerStorage: Pick<HeaderStorageManager, 'cleanup'> | null;
  private readonly readRetentionDays?: () => number;

  constructor(options: LogCleanupServiceOptions);
  constructor(
    database: Database,
    bodyStorage: Pick<BodyStorageManager, 'cleanup'>,
    headerStorage: Pick<HeaderStorageManager, 'cleanup'>,
    config?: Partial<CleanupConfig>,
  );
  constructor(config?: Partial<CleanupConfig>);
  constructor(
    optionsOrDatabase: LogCleanupServiceOptions | Partial<CleanupConfig> | Database = {},
    bodyStorage?: Pick<BodyStorageManager, 'cleanup'>,
    headerStorage?: Pick<HeaderStorageManager, 'cleanup'>,
    config: Partial<CleanupConfig> = {},
  ) {
    if (bodyStorage !== undefined && headerStorage !== undefined && 'prepare' in optionsOrDatabase) {
      this.config = { ...DEFAULT_CLEANUP_CONFIG, ...config };
      this.database = optionsOrDatabase as Database;
      this.bodyStorage = bodyStorage;
      this.headerStorage = headerStorage;
    } else if ('database' in optionsOrDatabase && 'bodyStorage' in optionsOrDatabase && 'headerStorage' in optionsOrDatabase) {
      this.config = {
        ...DEFAULT_CLEANUP_CONFIG,
        enabled: optionsOrDatabase.enabled ?? DEFAULT_CLEANUP_CONFIG.enabled,
        retentionDays: optionsOrDatabase.retentionDays ?? DEFAULT_CLEANUP_CONFIG.retentionDays,
        scheduleIntervalHours: optionsOrDatabase.scheduleIntervalHours ?? DEFAULT_CLEANUP_CONFIG.scheduleIntervalHours,
        ...(optionsOrDatabase.config ?? {}),
      };
      this.database = optionsOrDatabase.database;
      this.bodyStorage = optionsOrDatabase.bodyStorage;
      this.headerStorage = optionsOrDatabase.headerStorage;
      this.readRetentionDays = optionsOrDatabase.readRetentionDays;
    } else {
      this.config = { ...DEFAULT_CLEANUP_CONFIG, ...(optionsOrDatabase as Partial<CleanupConfig>) };
      this.database = null;
      this.bodyStorage = null;
      this.headerStorage = null;
    }
  }

  /**
   * 启动自动清理服务
   */
  start(): void {
    if (this.stopping.signal.aborted) {
      if (this.activeRun) return;
      this.stopping = new AbortController();
    }
    if (!this.config.enabled) {
      logger.info('Log cleanup service is disabled');
      return;
    }

    if (this.cleanupTimer) {
      logger.warn('Log cleanup service is already running');
      return;
    }

    logger.info(
      { config: this.getConfig() },
      'Starting log cleanup service'
    );

    // Defer the first pass so startup observers can finish their first request.
    this.initialCleanupTimer = setTimeout(() => {
      this.initialCleanupTimer = null;
      this.runCleanup().catch(error => {
        if (!(error instanceof LogCleanupStopped)) logger.error({ error }, 'Initial log cleanup failed');
      });
    }, 0);

    // 设置定期清理
    const intervalMs = this.config.scheduleIntervalHours * 60 * 60 * 1000;
    this.cleanupTimer = setInterval(() => {
      this.runCleanup().catch(error => {
        if (!(error instanceof LogCleanupStopped)) logger.error({ error }, 'Scheduled log cleanup failed');
      });
    }, intervalMs);

    logger.info(
      { intervalHours: this.config.scheduleIntervalHours },
      'Log cleanup service started'
    );
  }

  /**
   * 停止自动清理服务
   */
  async stop(): Promise<void> {
    this.stopping.abort(new LogCleanupStopped());
    if (this.initialCleanupTimer !== null) {
      clearTimeout(this.initialCleanupTimer);
      this.initialCleanupTimer = null;
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
      logger.info('Log cleanup service stopped');
    }
    // runCleanup reports the job outcome. Wait until it no longer uses the connection.
    await this.activeRun?.catch(() => undefined);
  }

  /** Update the authoritative retention before the next scheduled/manual pass. */
  configure(config: Partial<CleanupConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 执行清理任务
   */
  async runCleanup(): Promise<{
    deletedSqliteRecords: number;
    deletedFileLogFiles: number;
    deletedBodyDirs: number;
    deletedBodyFiles: number;
    durationMs: number;
  }> {
    const { signal } = this.stopping;
    signal.throwIfAborted();
    if (this.activeRun) return this.activeRun;

    if (this.database === null || this.bodyStorage === null || this.headerStorage === null) {
      throw new Error('log cleanup dependencies are unavailable');
    }

    const startTime = Date.now();
    const config = this.getConfig();
    const database = this.database;
    const bodyStorage = this.bodyStorage;
    const headerStorage = this.headerStorage;
    const run = (async () => {
      try {
        logger.info({ retentionDays: config.retentionDays }, 'Starting log cleanup');
        const cutoffTime = startTime - config.retentionDays * LOG_RETENTION_DAY_MS;
        const deletedSqliteRecords = await this.cleanupDatabase(database, cutoffTime, signal);
        signal.throwIfAborted();

        const { deletedDirs: deletedBodyDirs, deletedFiles: deletedBodyFiles } = await bodyStorage.cleanup(cutoffTime, signal);
        signal.throwIfAborted();
        await headerStorage.cleanup(cutoffTime, signal);
        signal.throwIfAborted();
        const deletedFileLogFiles = 0;
        const durationMs = Date.now() - startTime;
        const result = {
          deletedSqliteRecords,
          deletedFileLogFiles,
          deletedBodyDirs,
          deletedBodyFiles,
          durationMs
        };
        logger.info({ ...result, retentionDays: config.retentionDays }, 'Log cleanup completed');
        return result;
      } catch (error) {
        if (!(error instanceof LogCleanupStopped)) logger.error({ error }, 'Log cleanup failed');
        throw error;
      }
    })();
    this.activeRun = run;
    try {
      return await run;
    } finally {
      this.activeRun = null;
    }
  }

  private async cleanupDatabase(database: Database, cutoff: number, signal: AbortSignal): Promise<number> {
    const { timeout } = database.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!;
    const bounds = await this.runSqliteStep(database, signal, timeout, true, () => {
      // Publish the fence before any deletions so writers cannot recreate expired history.
      database.query('UPDATE request_log_retention SET cutoff=MAX(cutoff,?) WHERE id=1').run(cutoff);
      return database.query<{ logs: string | null; facts: string | null }, []>(`SELECT
        (SELECT CAST(MAX(id) AS TEXT) FROM access_logs) AS logs,
        (SELECT CAST(MAX(rowid) AS TEXT) FROM request_log_facts) AS facts`).get()!;
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    const hasOldLogs = bounds.logs !== null && await this.runSqliteStep(database, signal, timeout, false, () =>
      database.query('SELECT 1 FROM access_logs INDEXED BY idx_timestamp WHERE timestamp<? LIMIT 1').get(cutoff) !== null);
    let deletedLogs = 0;
    for (const [table, key, bound, columns, eligible] of [
      ['access_logs', 'id', hasOldLogs ? bounds.logs : null, 'timestamp, result_state', "timestamp<? AND result_state IS NOT 'running'"],
      ['request_log_facts', 'rowid', bounds.facts, 'received_at, facts', "CASE WHEN received_at<? THEN json_extract(facts,'$.init') IS NULL ELSE 0 END"],
    ] as const) {
      if (bound === null) continue;
      const last = BigInt(bound);
      for (let from = MIN_ROWID; from <= last;) {
        const page = await this.runSqliteStep(database, signal, timeout, false, () =>
          database.query<{ end: string | null; has_expired: number | null }, [number, bigint, bigint, number]>(
            `SELECT CAST(MAX(page_key) AS TEXT) AS end,
              MAX(CASE WHEN ${eligible} THEN 1 ELSE 0 END) AS has_expired FROM
              (SELECT ${key} AS page_key, ${columns} FROM ${table} WHERE ${key} BETWEEN ? AND ? ORDER BY ${key} LIMIT ?)`
          ).get(cutoff, from, last, BATCH_SIZE)!);
        if (page.end === null) break;
        const to = BigInt(page.end);
        if (page.has_expired === 1) {
          // Recheck eligibility inside the write transaction; facts may have arrived since the read.
          deletedLogs += await this.runSqliteStep(database, signal, timeout, true, () => {
            const expired = `${key} BETWEEN ? AND ? AND (${eligible})`;
            if (table === 'access_logs') {
              database.query(`DELETE FROM request_log_facts INDEXED BY sqlite_autoindex_request_log_facts_1
                WHERE request_id IN (SELECT request_id FROM access_logs NOT INDEXED WHERE ${expired})`).run(from, to, cutoff);
              return database.query(`DELETE FROM access_logs NOT INDEXED WHERE ${expired}`).run(from, to, cutoff).changes;
            }
            database.query(`DELETE FROM request_log_facts WHERE ${expired}`).run(from, to, cutoff);
            return 0;
          });
        }
        from = to + 1n;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    // A minute bucket can straddle the cutoff. Keep it if it contains newer activity.
    const expiredEdges = 'SELECT bucket_ts,from_id,to_id,edge_kind,plugin_name FROM topology_edge_stats WHERE bucket_ts < ? AND last_seen_at < ? LIMIT ?';
    while (await this.runSqliteStep(database, signal, timeout, false, () =>
      database.query(expiredEdges).get(cutoff, cutoff, 1) !== null)) {
      await this.runSqliteStep(database, signal, timeout, true, () =>
        database.query(`DELETE FROM topology_edge_stats WHERE (bucket_ts,from_id,to_id,edge_kind,plugin_name) IN (${expiredEdges})`)
          .run(cutoff, cutoff, BATCH_SIZE));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return deletedLogs;
  }

  private async runSqliteStep<T>(database: Database, signal: AbortSignal, timeout: number, transactional: boolean, operation: () => T): Promise<T> {
    signal.throwIfAborted();
    const deadline = performance.now() + timeout;
    for (;;) {
      if (database.inTransaction) throw new Error('log_cleanup_requires_idle_connection');
      let began = false;
      let busyError: unknown;
      if (timeout !== 0) database.run('PRAGMA busy_timeout=0');
      try {
        if (transactional) {
          database.run('BEGIN IMMEDIATE');
          began = true;
        }
        const result = operation();
        if (began) database.run('COMMIT');
        return result;
      } catch (error) {
        const open = database.inTransaction;
        if (open) {
          try {
            database.run('ROLLBACK');
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], 'log_cleanup_rollback_failed');
          }
        }
        // Retry read contention, a failed BEGIN or a confirmed rollback. A lost transaction may have committed.
        if ((began && !open) || database.inTransaction || !isSqliteBusyError(error)) {
          throw error;
        }
        busyError = error;
      } finally {
        if (timeout !== 0) database.run(`PRAGMA busy_timeout=${timeout}`);
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw busyError;
      await waitForRetry(Math.min(BUSY_RETRY_DELAY_MS, remaining), signal);
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw busyError;
    }
  }

  /**
   * 获取当前配置
   */
  getConfig(): CleanupConfig {
    return { ...this.config, retentionDays: this.readRetentionDays?.() ?? this.config.retentionDays };
  }

  /**
   * 检查服务状态
   */
  isActive(): boolean {
    return this.cleanupTimer !== null;
  }
}
