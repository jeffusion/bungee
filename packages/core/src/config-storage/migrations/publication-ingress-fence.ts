import type { ConfigMigration } from './plan';

/** Bind the verified ingress lock as soon as the complete publication authority is durable. */
export const PUBLICATION_INGRESS_FENCE_MIGRATION: ConfigMigration = {
  version: 15,
  name: 'committed_publication_ingress_fence',
  up(db) {
    db.run('DROP TRIGGER configuration_operations_freeze_ingress_lock');
    const freeze = (mutation: string, generation: string) => `
      INSERT INTO runtime_publication_ingress_locks(mutation_id,drain_recovery_generation,runtime_epoch,controller_epoch,lock_path,device,inode)
      SELECT o.mutation_id,o.drain_recovery_generation,i.runtime_epoch,i.controller_epoch,i.lock_path,i.device,i.inode
      FROM configuration_operations o
      JOIN runtime_ingress_locks i ON i.runtime_epoch=o.runtime_epoch
      JOIN supervision_state s ON s.controller_epoch=i.controller_epoch
      WHERE o.mutation_id=${mutation} AND o.drain_recovery_generation=${generation}
        AND s.id=1 AND s.current_controller_id IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM runtime_publication_ingress_locks f
          WHERE f.mutation_id=o.mutation_id AND f.drain_recovery_generation=o.drain_recovery_generation);
    `;
    db.run(`CREATE TRIGGER configuration_operations_freeze_ingress_lock
      AFTER UPDATE OF state,drain_recovery_generation ON configuration_operations
      WHEN NEW.state='draining' AND (OLD.state<>'draining' OR OLD.drain_recovery_generation<>NEW.drain_recovery_generation)
        AND NOT EXISTS(SELECT 1 FROM configuration_in_place_publications WHERE mutation_id=NEW.mutation_id)
      BEGIN ${freeze('NEW.mutation_id', 'NEW.drain_recovery_generation')} END`);
    db.run(`CREATE TRIGGER configuration_retirements_freeze_ingress_lock
      AFTER INSERT ON configuration_retirements
      WHEN EXISTS(SELECT 1 FROM configuration_operations o JOIN configuration_publication_serving_sets s USING(mutation_id)
        WHERE o.mutation_id=NEW.mutation_id AND o.state='publishing' AND o.prepare_started=1 AND o.cancel_requested=0
          AND s.generation=o.drain_recovery_generation AND NEW.generation=s.generation)
      BEGIN ${freeze('NEW.mutation_id', 'NEW.generation')} END`);
    db.run(`CREATE TRIGGER configuration_in_place_publications_freeze_ingress_lock
      AFTER INSERT ON configuration_in_place_publications
      WHEN EXISTS(SELECT 1 FROM configuration_operations o WHERE o.mutation_id=NEW.mutation_id
        AND o.state='publishing' AND o.prepare_started=1 AND o.cancel_requested=0 AND o.drain_recovery_generation=0)
      BEGIN ${freeze('NEW.mutation_id', '0')} END`);
  },
};
