import type { Database } from 'bun:sqlite';
import { ConfigRepositoryError } from './repository-types';

/** A conversion revision may not fork history while an earlier operation still owns the outcome. */
export function requireNoUnfinishedOperations(db: Database, upgrade: string): void {
  const unfinished = db.query<{kind:string;identity:string;state:string},[]>(`
    SELECT 'publication' AS kind,mutation_id AS identity,state FROM configuration_operations
      WHERE state IN ('committed','publishing','draining')
    UNION ALL SELECT 'retirement',mutation_id,state FROM configuration_retirements WHERE state<>'released'
    UNION ALL SELECT 'recovery',recovery_id,state FROM configuration_recoveries
      WHERE state IN ('scheduled','running') OR (state='stopped'
        AND target_revision=(SELECT active_revision FROM configuration_state WHERE id=1)
        AND recovery_sequence=(SELECT max(recovery_sequence) FROM configuration_recoveries
          WHERE target_revision=(SELECT active_revision FROM configuration_state WHERE id=1)))
    LIMIT 1`).get();
  if (unfinished) throw new ConfigRepositoryError('migration_failed',
    `${upgrade} cannot resume ${unfinished.kind} ${unfinished.identity} (${unfinished.state}); finish it with the previous executable before upgrading`);
}
