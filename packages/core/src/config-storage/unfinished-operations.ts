import type { Database } from 'bun:sqlite';
import { ConfigRepositoryError } from './repository-types';
import { CURRENT_RUNTIME_EPOCH } from './runtime-cutover';

/** A conversion revision may not fork history while an earlier operation still owns the outcome.
 *  Records frozen by a runtime cutover belong to a previous epoch and never block the current one. */
export function requireNoUnfinishedOperations(db: Database, upgrade: string): void {
  const unfinished = db.query<{kind:string;identity:string;state:string},[]>(`
    SELECT 'publication' AS kind,mutation_id AS identity,state FROM configuration_operations
      WHERE state IN ('committed','publishing','draining') AND runtime_epoch=${CURRENT_RUNTIME_EPOCH}
    UNION ALL SELECT 'retirement',r.mutation_id,r.state FROM configuration_retirements r
      JOIN configuration_operations o USING(mutation_id)
      WHERE r.state<>'released' AND o.runtime_epoch=${CURRENT_RUNTIME_EPOCH}
    UNION ALL SELECT 'in-place publication',p.mutation_id,p.state FROM configuration_in_place_publications p
      JOIN configuration_operations o USING(mutation_id)
      WHERE p.state NOT IN ('released','aborted') AND o.runtime_epoch=${CURRENT_RUNTIME_EPOCH}
    UNION ALL SELECT 'recovery',recovery_id,state FROM configuration_recoveries
      WHERE runtime_epoch=${CURRENT_RUNTIME_EPOCH} AND (state IN ('scheduled','running') OR (state='stopped'
        AND target_revision=(SELECT active_revision FROM configuration_state WHERE id=1)
        AND recovery_sequence=(SELECT max(recovery_sequence) FROM configuration_recoveries
          WHERE runtime_epoch=${CURRENT_RUNTIME_EPOCH}
            AND target_revision=(SELECT active_revision FROM configuration_state WHERE id=1))))
    LIMIT 1`).get();
  if (unfinished) throw new ConfigRepositoryError('migration_failed',
    `${upgrade} cannot resume ${unfinished.kind} ${unfinished.identity} (${unfinished.state}); finish it with the previous executable before upgrading`);
}
