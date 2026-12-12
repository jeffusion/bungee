import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, rmSync } from 'node:fs';
import type { AppConfig } from '@jeffusion/bungee-types';
import type { BodyStorageManager } from '../../../src/logger/body-storage';
import { createDataPlaneRuntime } from '../../helpers/data-plane-runtime';

const config: AppConfig = { config_version: 4, routes: [] };
const ownerId = '00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002';

test('disables body storage when a later production config removes logging.body', async () => {
  const runtime = await createDataPlaneRuntime();
  const { loadProductionResources } = await import('../../../src/config-worker/lifecycle');
  const environment = {
    BUNGEE_ACCESS_DB_PATH: runtime.dataPlaneAccessDb,
    BUNGEE_FILE_LOG_DIR: runtime.dataPlaneFileLogDir,
    BUNGEE_BODY_LOG_DIR: runtime.dataPlaneBodyLogDir,
    BUNGEE_HEADER_LOG_DIR: runtime.dataPlaneHeaderLogDir,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const resources = await loadProductionResources(ownerId);
  try {
    expect(resources.requestLogging).toBeUndefined();
    await resources.initializeRequestLogging!(undefined, true);
    expect(resources.requestLogging?.fileLogWriter).toBeDefined();
    const bodyStorage = resources.requestLogging?.bodyStorage as BodyStorageManager;
    const enabledConfig: AppConfig = {
      ...config,
      logging: { body: { enabled: true, max_size: 321, retention_days: 7 } },
    };

    resources.configureBodyStorage(enabledConfig);
    expect(bodyStorage.getConfig()).toMatchObject({
      enabled: true,
      maxSize: 321,
      retentionDays: 7,
    });

    resources.configureBodyStorage(config);
    expect(bodyStorage.getConfig().enabled).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await resources.closeAccessLog();
    await runtime.close();
  }
});

test('records topology history without the request-log collector and drops client addresses only then', async () => {
  const runtime = await createDataPlaneRuntime();
  const { loadProductionResources } = await import('../../../src/config-worker/lifecycle');
  const environment = {
    BUNGEE_ACCESS_DB_PATH: runtime.dataPlaneAccessDb,
    BUNGEE_FILE_LOG_DIR: runtime.dataPlaneFileLogDir,
    BUNGEE_BODY_LOG_DIR: runtime.dataPlaneBodyLogDir,
    BUNGEE_HEADER_LOG_DIR: runtime.dataPlaneHeaderLogDir,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  /** Reports one client edge and one activity edge through a production runtime state; returns the stored timestamp. */
  const record = async (requestLogging: boolean, name: string): Promise<number> => {
    const resources = await loadProductionResources(ownerId);
    await resources.initializeRequestLogging!(undefined, requestLogging);
    expect(resources.requestLogging !== undefined).toBe(requestLogging);
    expect(existsSync(runtime.dataPlaneFileLogDir)).toBe(requestLogging);
    const state = resources.createRuntimeState(config);
    const timestamp = Date.now();
    state.recordTopologyEdges([
      { timestamp, fromId: 'client:203.0.113.7', toId: `route:${name}`, edgeKind: 'client_route', pluginName: '', outcome: 'succeeded', durationMs: 5 },
      { timestamp, fromId: `route:${name}`, toId: `service:${name}`, edgeKind: 'route_service', pluginName: '', outcome: 'activity', durationMs: 0 },
    ]);
    await resources.closeAccessLog(true);
    resources.cleanupRuntimeState(state);
    return timestamp;
  };
  try {
    // Collector active: the file sink opens and the real address is kept for the client ranking.
    const withCollector = await record(true, 'on');
    rmSync(runtime.dataPlaneFileLogDir, { recursive: true, force: true });
    // No collector afterwards: the file sink stays closed, the route is still counted, the address
    // never reaches the storage worker, and the earlier history is left exactly as it was stored.
    const withoutCollector = await record(false, 'off');
    const database = new Database(runtime.dataPlaneAccessDb, { readonly: true });
    try {
      expect(database.query('SELECT from_id,to_id,total_count,last_seen_at FROM topology_edge_stats ORDER BY to_id').all()).toEqual([
        { from_id: 'client:unknown', to_id: 'route:off', total_count: 1, last_seen_at: withoutCollector },
        { from_id: 'client:203.0.113.7', to_id: 'route:on', total_count: 1, last_seen_at: withCollector },
        { from_id: 'route:off', to_id: 'service:off', total_count: 0, last_seen_at: withoutCollector },
        { from_id: 'route:on', to_id: 'service:on', total_count: 0, last_seen_at: withCollector },
      ]);
    } finally { database.close(); }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await runtime.close();
  }
});
