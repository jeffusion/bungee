import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSqliteVersion, selectAccessJournalMode } from '../../../src/config-storage/sqlite-version';
import { MigrationManager } from '../../../src/migrations/migration-manager';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { BodyStorageManager } from '../../../src/logger/body-storage';
import { HeaderStorageManager } from '../../../src/logger/header-storage';
import { createMasterStats, MasterStatsInitializationError } from '../../../src/master-runtime/master-stats';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/canonical-temp';
import { httpTransport, logBinding, logInit } from '../../helpers/request-log-facts';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test('queries only the configured access database and closes its read-only connection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-master-stats-'));
  directories.push(directory);
  const databasePath = join(directory, 'persisted-access.db');
  expect((await new MigrationManager(databasePath).migrate()).success).toBe(true);

  const writer = new AccessLogWriter(databasePath);
  try {
    writer.beginRequest(logInit('completed', { method: 'GET', path: '/completed', startedAt: 1_000 }));
    writer.bindObservation(logBinding('completed'));
    writer.writeSemantic({revision:1,...logBinding('completed'), kind: 'closed', observation: 'complete', observationEndedAt: 1_020});
    writer.patchTransport(httpTransport('completed', 'completed', 200, 1_025));
    await writer.flush();
  } finally { await writer.close(); }

  const stats = createMasterStats(databasePath);
  const snapshot = await stats.handle(new Request('http://localhost/api/stats'));
  expect(snapshot.status).toBe(200);
  expect((await snapshot.json()).totalRequests).toBe(1);
  expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(200);
  expect((await stats.handle(new Request('http://localhost/api/stats/history?interval=bad'))).status).toBe(400);
  expect(stats.matches('/api/stats/dashboard')).toBeTrue();
  const dashboard = await stats.handle(new Request('http://localhost/api/stats/dashboard?range=1h'));
  expect(dashboard.status).toBe(200);
  expect(await dashboard.json()).toMatchObject({ units: { history: 'request', upstreams: 'upstream_attempt' }, upstreams: [] });
  expect((await stats.handle(new Request('http://localhost/api/stats/dashboard?range=bad'))).status).toBe(400);
  expect((await stats.handle(new Request('http://localhost/api/stats/dashboard', { method: 'POST' }))).status).toBe(405);
  expect((await stats.handle(new Request('http://localhost/api/stats/not-a-route'))).status).toBe(404);

  await stats.close();
  await stats.close();
  expect((await stats.handle(new Request('http://localhost/api/stats'))).status).toBe(404);
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

test('reads encoded and raw storage IDs while rejecting unsafe log paths', async () => {
  const directory = makeCanonicalTempDir('bungee-master-stats-storage');
  directories.push(directory);
  const databasePath = join(directory, 'access.db');
  expect((await new MigrationManager(databasePath).migrate()).success).toBe(true);
  const headerStorage = new HeaderStorageManager({}, join(directory, 'headers'));
  const bodyStorage = new BodyStorageManager({}, join(directory, 'bodies'));
  const headers = { 'x-attempt': 'persisted' };
  const content = { message: 'persisted body' };
  const headerId = await headerStorage.save('attempt', headers, 'request');
  const bodyId = await bodyStorage.save('attempt', content, 'response');
  expect(headerId).not.toBeNull();
  expect(bodyId).not.toBeNull();
  const secret = 'outside-storage-secret';
  await writeFile(join(directory, 'request-secret.json'), JSON.stringify({ secret }));
  const stats = createMasterStats({ accessDbPath: databasePath, headerStorage, bodyStorage });
  try {
    for (const [route, id, expected] of [
      ['headers', headerId!, headers],
      ['body', bodyId!, { bodyId, content, redaction: { hits: [], truncated: false } }],
    ] as const) {
      for (const representation of [encodeURIComponent(id), id]) {
        const path = `/api/logs/${route}/${representation}`;
        expect(stats.matches(path)).toBeTrue();
        const response = await stats.handle(new Request(`http://localhost${path}`));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(expected);
      }
      const missingPath = `/api/logs/${route}/${encodeURIComponent(id + '-missing')}`;
      expect(stats.matches(missingPath)).toBeTrue();
      expect((await stats.handle(new Request(`http://localhost${missingPath}`))).status).toBe(404);
      for (const invalidId of [
        '2026-11-09%2Frequest-%',
        '2026-11-09%2Frequest-%E0%A4',
        encodeURIComponent(encodeURIComponent(id)),
        '..%2Frequest-secret',
        '2026-11-09%2F..%2F..%2Frequest-secret',
        '2026-11-09%2Frequest-%5Csecret',
        '2026-11-09%2Frequest-%00secret',
      ]) {
        const path = `/api/logs/${route}/${invalidId}`;
        expect(stats.matches(path)).toBeFalse();
        const response = await stats.handle(new Request(`http://localhost${path}`));
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain(secret);
      }
    }
  } finally { await stats.close(); }
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

test('uses the runtime-selected journal and synchronous modes for master stats', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-master-stats-journal-'));
  directories.push(directory);
  const databasePath = join(directory, 'access.db');
  expect((await new MigrationManager(databasePath).migrate()).success).toBe(true);
  const setup = new Database(databasePath);
  const journalMode = selectAccessJournalMode(readSqliteVersion(setup));
  expect(setup.query<{ readonly journal_mode: string }, []>(`PRAGMA journal_mode = ${journalMode}`).get()?.journal_mode).toBe(journalMode);
  setup.close(true);

  const stats = createMasterStats(databasePath);
  expect(stats.observationStorage!().withDatabase(db=>db.query<{ readonly journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode)).toBe(journalMode);
  expect(stats.observationStorage!().withDatabase(db=>db.query<{ readonly synchronous: number }, []>('PRAGMA synchronous').get()?.synchronous)).toBe(journalMode === 'wal' ? 1 : 2);
  await stats.close();
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

test('closes after an in-flight query and preserves its response when close succeeds', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-master-stats-drain-'));
  directories.push(directory);
  const databasePath = join(directory, 'access.db');
  expect((await new MigrationManager(databasePath).migrate()).success).toBe(true);
  const stats = createMasterStats(databasePath);

  const response = stats.handle(new Request('http://localhost/api/stats'));
  const closing = stats.close();
  expect((await response).status).toBe(200);
  await closing;
}, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

test('closes an initialized database when initialization fails', () => {
  const failure = new Error('pragma failed');
  let closeCalls = 0;
  const database = {
    run() { throw failure; },
    query(sql: string) { return { get: () => sql.includes('sqlite_version') ? { v: '3.53.0' } : { journal_mode: 'delete' } }; },
    close() { closeCalls += 1; },
  } as unknown as Database;

  expect(() => createMasterStats('/unused.db', () => database)).toThrow(failure);
  expect(closeCalls).toBe(1);
});

test('marks the resource unreleased when initialization and close both fail', () => {
  const initializationFailure = new Error('pragma failed');
  const cleanupFailure = new Error('close failed');
  const database = {
    run() { throw initializationFailure; },
    query(sql: string) { return { get: () => sql.includes('sqlite_version') ? { v: '3.53.0' } : { journal_mode: 'delete' } }; },
    close() { throw cleanupFailure; },
  } as unknown as Database;

  const failure = (() => {
    try { createMasterStats('/unused.db', () => database); }
    catch (error) { return error; }
  })();
  expect(failure).toBeInstanceOf(MasterStatsInitializationError);
  expect((failure as AggregateError).errors).toEqual([initializationFailure, cleanupFailure]);
});

test('reports a close failure once without leaving close callers pending', async () => {
  const failure = new Error('close failed');
  let closeCalls = 0;
  const database = {
    run() {},
    query(sql: string) {
      return { get: () => sql.includes('sqlite_version') ? { v: '3.53.0' }
        : sql.includes('journal_mode') ? { journal_mode: 'delete' }
          : sql.includes('synchronous') ? { synchronous: 2 }
            : sql.includes('foreign_keys') ? { foreign_keys: 1 } : { timeout: 5000 }, all: () => [] };
    },
    close() { closeCalls += 1; throw failure; },
  } as unknown as Database;
  const stats = createMasterStats('/unused.db', () => database);

  const first = stats.close();
  expect(stats.close()).toBe(first);
  await expect(first).rejects.toBe(failure);
  expect(closeCalls).toBe(1);
});

test('does not turn an in-flight successful stats response into a close failure', async () => {
  const failure = new Error('close failed');
  const database = {
    run() {},
    query(sql: string) {
      return { get: () => sql.includes('sqlite_version') ? { v: '3.53.0' }
        : sql.includes('journal_mode') ? { journal_mode: 'delete' }
          : sql.includes('synchronous') ? { synchronous: 2 }
            : sql.includes('foreign_keys') ? { foreign_keys: 1 } : { timeout: 5000 }, all: () => [] };
    },
    close() { throw failure; },
    prepare(sql: string) {
      return {
        get() {
          return sql.includes('WHERE chain_start_ts')
            ? { total_requests: 0 }
            : { total_requests: 1, success_requests: 1, failed_requests: 0, avg_response_time: 10 };
        },
      };
    },
  } as unknown as Database;
  const stats = createMasterStats('/unused.db', () => database);

  const response = stats.handle(new Request('http://localhost/api/stats'));
  const closing = stats.close();
  expect((await response).status).toBe(200);
  await expect(closing).rejects.toBe(failure);
});
