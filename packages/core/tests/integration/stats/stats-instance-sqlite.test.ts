import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MigrationManager } from '../../../src/migrations';
import { LogQueryService } from '../../../src/api/logs';
import { AccessLogWriter } from '../../../src/logger/access-log-writer';
import { STATEFUL_INTEGRATION_TEST_TIMEOUT_MS } from '../../helpers/test-budgets';
import { logInit,httpTransport,closedObservation } from '../../helpers/request-log-facts';

describe('instance stats backed by access.db', () => {
  test('combines independent writers, retries, and a restart without file stats', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bungee-instance-stats-'));
    const dbPath = join(root, 'access.db');
    const base = Math.floor((Date.now() - 20_000) / 10_000) * 10_000;

    try {
      expect((await new MigrationManager(dbPath).migrate()).success).toBeTrue();

      const first = new AccessLogWriter(dbPath);
      const second = new AccessLogWriter(dbPath);
      first.beginRequest(logInit('chain-1',{startedAt:base}));
      second.patchTransport(httpTransport('chain-1','completed',200,base+140));second.writeSemantic(closedObservation('chain-1'));
      second.beginRequest(logInit('chain-2',{startedAt:base+1000}));
      second.patchTransport(httpTransport('chain-2','completed',503,base+1020));second.writeSemantic(closedObservation('chain-2'));
      second.beginRequest(logInit('next-bucket',{startedAt:base+10_000}));
      second.patchTransport(httpTransport('next-bucket','completed',503,base+10_350));
      second.writeSemantic(closedObservation('next-bucket'));
      first.beginRequest(logInit('outside-history',{startedAt:base+3_600_000}));
      first.writeAttempt({scope:'request',revision:1,requestId: 'retry-1',
      accessId:'chain-1',recordKind:'attempt',
      parentRequestId: 'chain-1',
      timestamp: base,
      method: 'GET',
      path: '/test',
      status: 502,
      duration: 30,
      isFailoverAttempt: true,
      attemptNumber: 1,
      requestType: 'retry',});
      second.writeAttempt({scope:'request',revision:1,requestId: 'retry-2',accessId:'chain-1',recordKind:'attempt',
      timestamp: base + 100,
      method: 'GET',
      path: '/test',
      status: 200,
      duration: 40,
      attemptNumber: 2,
      requestType: 'final',});
      second.writeAttempt({scope:'request',revision:1,requestId: 'chain-2-attempt',accessId:'chain-2',recordKind:'attempt',
      timestamp: base + 1_000,
      method: 'GET',
      path: '/test',
      status: 503,
      duration: 20,
      requestType: 'final',});
      await Promise.all([first.close(), second.close()]);

      const restarted = new AccessLogWriter(dbPath);
      const service = new LogQueryService(restarted.getDatabase());
      await expect(service.getStats(base - 1, base + 2_000)).resolves.toMatchObject({
        totalRequests: 2,
        successRequests: 1,
        failedRequests: 1,
        avgResponseTime: 80,
      });

      const history = await service.getCumulativeHistory(base, base + 60 * 60 * 1000, '10s');
      expect(history).toHaveLength(360);
      expect(history.slice(0,2)).toEqual([
        { timestamp: base + 10_000, requests: 2, errors: 1, responseTime: 80 },
        { timestamp: base + 20_000, requests: 3, errors: 2, responseTime: 170 },
      ]);
      expect(history.at(-1)).toEqual({
        timestamp: base + 60 * 60 * 1000,
        requests: 3,
        errors: 2,
        responseTime: 170,
      });
      expect((await service.getCumulativeHistory(
        Math.floor(base / 60_000) * 60_000,
        Math.floor(base / 60_000) * 60_000 + 60 * 60 * 1000,
        '1m',
      ))).toHaveLength(60);
      expect((await service.getCumulativeHistory(
        Math.floor(base / 300_000) * 300_000,
        Math.floor(base / 300_000) * 300_000 + 60 * 60 * 1000,
        '5m',
      ))).toHaveLength(12);

      await restarted.close();
      expect(existsSync(join(root, 'stats'))).toBeFalse();
      expect(existsSync(join(root, 'cumulative.json'))).toBeFalse();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);

  test('returns zero stats for an empty access database', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bungee-empty-stats-'));
    const dbPath = join(root, 'access.db');
    try {
      expect((await new MigrationManager(dbPath).migrate()).success).toBeTrue();
      const writer = new AccessLogWriter(dbPath);
      const service = new LogQueryService(writer.getDatabase());
      await expect(service.getStats()).resolves.toMatchObject({
        totalRequests: 0,
        successRequests: 0,
        failedRequests: 0,
        avgResponseTime: 0,
      });
      expect(await service.getChainCount(0, 60_000)).toBe(0);
      expect((await service.getCumulativeHistory(0, 60 * 60 * 1000, '5m')).every(point => (
        point.requests === 0 && point.errors === 0 && point.responseTime === 0
      ))).toBeTrue();
      await writer.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, STATEFUL_INTEGRATION_TEST_TIMEOUT_MS);
});
