import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { readActivePublication } from '../active-publication';
import { commitTransaction } from '../commit-transaction';
import { hashConfigurationRequest } from '../content-hash';
import { readManagementProtection } from '../management-protection';
import { finalizeOfflineOperation } from '../operation-store';
import { prepareCommitCommand } from '../prepared-command';
import { readRepositorySnapshot } from '../repository-snapshot';
import { ConfigRepositoryError, type ConfigRepositoryOptions } from '../repository-types';
import { sqliteGet } from '../sqlite-query';
import { requireNoUnfinishedOperations } from '../unfinished-operations';
import type { ConfigMigration } from './plan';

const PLUGIN = 'llm-tps';
const UPGRADE = 'LLM TPS global scope upgrade';

export const LLM_TPS_GLOBAL_MIGRATION: ConfigMigration = {
  version: 20,
  name: 'llm_tps_global',
  up() {},
};

export function removeLlmTpsRouteBindings(db: Database, options: ConfigRepositoryOptions): void {
  if (!sqliteGet(db, "SELECT 1 FROM plugin_bindings WHERE scope_kind='route' AND plugin_name=? LIMIT 1", PLUGIN)) {
    // A publication may still own a frozen revision with bindings absent from the latest revision.
    const owner = readActivePublication(db);
    if (owner?.snapshot.aggregate.logical_configuration.routes.some(route => route.plugins.some(p => p.name === PLUGIN))) {
      throw new ConfigRepositoryError('migration_failed', `${UPGRADE} cannot resume publication ${owner.operation.mutation_id}; finish it with the previous executable before upgrading`);
    }
    return;
  }

  requireNoUnfinishedOperations(db, UPGRADE);
  const snapshot = readRepositorySnapshot(db);
  const logical = snapshot.aggregate.logical_configuration;
  const routes = logical.routes.map(route => ({ ...route, plugins: route.plugins.filter(p => p.name !== PLUGIN) }));
  const aggregate = { ...snapshot.aggregate, logical_configuration: { ...logical, routes } };
  const operationId = randomUUID();
  const now = Math.max(Date.now(), sqliteGet<{ updated_at: number }, []>(db,
    'SELECT updated_at FROM configuration_state WHERE id=1')!.updated_at);
  const prepared = prepareCommitCommand({ mutation_id: operationId, expected_revision: snapshot.revision,
    aggregate, kind: 'config', created_at: now, target_worker_slots: [] });
  const provider = readManagementProtection(db).selectedProvider;
  const command = { ...prepared, managementProvider: provider,
    requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
      aggregate: prepared.aggregate, target_worker_slots: [], management_provider: provider }) };
  const result = commitTransaction(db, command, options, snapshot);
  if (result.kind !== 'committed') throw new ConfigRepositoryError('migration_failed', `${UPGRADE} commit failed (${result.kind})`);
  finalizeOfflineOperation(db, operationId, now);
  readRepositorySnapshot(db);
}
