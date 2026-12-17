import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { readActivePublication, readPublicationOwner } from '../active-publication';
import { INLINE_REDACTION_PLUGIN, liftInlineRedactionRules } from '../inline-redaction-rules';
import { requireNoUnfinishedOperations } from '../unfinished-operations';
import { hashConfigurationRequest } from '../content-hash';
import { commitTransaction } from '../commit-transaction';
import { readManagementProtection } from '../management-protection';
import { finalizeOfflineOperation } from '../operation-store';
import { prepareCommitCommand } from '../prepared-command';
import { readRepositorySnapshot } from '../repository-snapshot';
import { canonicalServingAggregate } from '../serving-snapshot';
import { ConfigRepositoryError, type ConfigRepositoryOptions } from '../repository-types';
import { sqliteGet } from '../sqlite-query';
import type { ConfigMigration } from './plan';

const UPGRADE = 'redaction rule catalog upgrade';

/** Data-only step: the marker records that inline rule bindings were lifted into the rule catalog. */
export const REDACTION_RULE_CATALOG_MIGRATION: ConfigMigration = {
  version: 18,
  name: 'redaction_rule_catalog',
  up() {},
};

/** Runs inside the schema migration transaction, never as a runtime format fallback. */
export function convertInlineRedactionRules(db: Database, options: ConfigRepositoryOptions): void {
  // Without a binding of this plugin and without a publication to resume, an unrelated upgrade never reads the old configuration.
  if (readPublicationOwner(db) === null
      && sqliteGet(db, 'SELECT 1 FROM plugin_bindings WHERE plugin_name=? LIMIT 1', INLINE_REDACTION_PLUGIN) === null) return;
  const snapshot = readRepositorySnapshot(db);
  const aggregate = liftInlineRedactionRules(snapshot.aggregate);
  if (aggregate === null) {
    // Nothing to convert. An unfinished publication may only resume from a snapshot this version can load.
    const owner = readPublicationOwner(db);
    if (owner !== null) {
      try { readActivePublication(db); }
      catch (error) {
        if (!(error instanceof ConfigRepositoryError) || error.code !== 'invalid_configuration') throw error;
        throw new ConfigRepositoryError('migration_failed', `${UPGRADE} cannot resume publication ${owner.operation.mutation_id} (${owner.operation.state}); finish it with the previous executable before upgrading`);
      }
    }
    return;
  }
  requireNoUnfinishedOperations(db, UPGRADE);
  // UUIDs and names increase the snapshot size. Reject unpublishable data before committing the upgrade.
  canonicalServingAggregate(aggregate);
  const operationId = randomUUID();
  const now = Math.max(Date.now(), sqliteGet<{ updated_at: number }, []>(db,
    'SELECT updated_at FROM configuration_state WHERE id=1')?.updated_at ?? 0);
  const prepared = prepareCommitCommand({ mutation_id: operationId, expected_revision: snapshot.revision,
    aggregate, kind: 'config', created_at: now, target_worker_slots: [] });
  const provider = readManagementProtection(db).selectedProvider;
  const command = { ...prepared, managementProvider: provider,
    requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
      aggregate: prepared.aggregate, target_worker_slots: [], management_provider: provider }) };
  const result = commitTransaction(db, command, options, snapshot);
  if (result.kind !== 'committed') throw new ConfigRepositoryError('migration_failed', `${UPGRADE} commit failed (${result.kind})`);
  finalizeOfflineOperation(db, operationId, now);
  // Include materialization, request identity and hash auditing in the same rollback boundary.
  readRepositorySnapshot(db);
}
