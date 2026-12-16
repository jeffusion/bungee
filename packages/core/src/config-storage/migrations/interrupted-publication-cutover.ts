import type { ConfigMigration } from './plan';

export const INTERRUPTED_PUBLICATION_CUTOVER_MIGRATION: ConfigMigration = {
  version: 14,
  name: 'interrupted_publication_runtime_cutovers',
  up(db) {
    db.run(`CREATE TABLE runtime_cutovers_next (
      runtime_epoch INTEGER PRIMARY KEY CHECK(runtime_epoch BETWEEN 0 AND 9007199254740991),
      source TEXT NOT NULL,
      stopped_container_id TEXT UNIQUE,
      source_mutation_id TEXT UNIQUE,
      host_boot_id TEXT,
      saved_revision INTEGER NOT NULL REFERENCES configuration_revisions(revision),
      confirmed_at INTEGER NOT NULL CHECK(confirmed_at BETWEEN 0 AND 9007199254740991),
      recovery_budget_json TEXT CHECK(recovery_budget_json IS NULL OR
        (json_valid(recovery_budget_json) AND json_type(recovery_budget_json)='object')),
      FOREIGN KEY(source_mutation_id,saved_revision) REFERENCES configuration_operations(mutation_id,committed_revision),
      CHECK((source='initial' AND runtime_epoch=0 AND stopped_container_id IS NULL AND source_mutation_id IS NULL
        AND host_boot_id IS NULL AND saved_revision=1 AND confirmed_at=0 AND recovery_budget_json IS NULL)
      OR (source='stopped_docker' AND runtime_epoch>0 AND stopped_container_id IS NOT NULL
        AND length(stopped_container_id)=64 AND stopped_container_id NOT GLOB '*[^0-9a-f]*'
        AND source_mutation_id IS NULL AND host_boot_id IS NULL AND recovery_budget_json IS NOT NULL)
      OR (source='interrupted_publication' AND runtime_epoch>0 AND stopped_container_id IS NULL
        AND source_mutation_id IS NOT NULL AND host_boot_id IS NOT NULL AND length(host_boot_id)=42
        AND substr(host_boot_id,1,6)='linux:' AND substr(host_boot_id,7) NOT GLOB '*[^0-9a-f-]*'
        AND recovery_budget_json IS NOT NULL))
    ) STRICT`);
    db.run(`INSERT INTO runtime_cutovers_next(runtime_epoch,source,stopped_container_id,saved_revision,confirmed_at,recovery_budget_json)
      SELECT runtime_epoch,CASE WHEN runtime_epoch=0 THEN 'initial' ELSE 'stopped_docker' END,
        stopped_container_id,saved_revision,confirmed_at,recovery_budget_json FROM runtime_cutovers`);
    db.run('DROP TABLE runtime_cutovers');
    db.run('ALTER TABLE runtime_cutovers_next RENAME TO runtime_cutovers');
    db.run(`CREATE TRIGGER runtime_cutovers_no_delete BEFORE DELETE ON runtime_cutovers
      BEGIN SELECT RAISE(ABORT,'runtime cutover history is immutable'); END`);
    db.run(`CREATE TRIGGER runtime_cutovers_no_update BEFORE UPDATE ON runtime_cutovers
      BEGIN SELECT RAISE(ABORT,'runtime cutover history is immutable'); END`);
    db.run(`CREATE TRIGGER runtime_cutovers_no_replace BEFORE INSERT ON runtime_cutovers
      WHEN EXISTS(SELECT 1 FROM runtime_cutovers WHERE runtime_epoch=NEW.runtime_epoch
        OR stopped_container_id=NEW.stopped_container_id OR source_mutation_id=NEW.source_mutation_id)
      BEGIN SELECT RAISE(ABORT,'runtime cutover history is immutable'); END`);
    db.run(`CREATE TABLE runtime_ingress_locks (
      runtime_epoch INTEGER NOT NULL REFERENCES runtime_cutovers(runtime_epoch),
      controller_epoch INTEGER NOT NULL CHECK(controller_epoch BETWEEN 1 AND 9007199254740990),
      lock_path TEXT NOT NULL CHECK(length(lock_path)>0),
      device TEXT NOT NULL CHECK(length(device)>0 AND device NOT GLOB '*[^0-9]*'),
      inode TEXT NOT NULL CHECK(length(inode)>0 AND inode NOT GLOB '*[^0-9]*' AND substr(inode,1,1)<>'0'),
      PRIMARY KEY(runtime_epoch,controller_epoch)
    ) STRICT, WITHOUT ROWID`);
    db.run(`CREATE TRIGGER runtime_ingress_locks_no_delete BEFORE DELETE ON runtime_ingress_locks
      BEGIN SELECT RAISE(ABORT,'runtime ingress lock history is immutable'); END`);
    for (const event of ['INSERT', 'UPDATE'] as const) {
      db.run(`CREATE TRIGGER runtime_ingress_locks_before_${event.toLowerCase()} BEFORE ${event} ON runtime_ingress_locks
        WHEN NEW.runtime_epoch<>(SELECT max(runtime_epoch) FROM runtime_cutovers)
          OR NEW.controller_epoch IS NOT (SELECT controller_epoch FROM supervision_state WHERE id=1 AND current_controller_id IS NOT NULL)
          ${event === 'UPDATE' ? 'OR OLD.runtime_epoch<>NEW.runtime_epoch OR OLD.controller_epoch<>NEW.controller_epoch' : ''}
          OR EXISTS(SELECT 1 FROM configuration_operations WHERE runtime_epoch=NEW.runtime_epoch
            AND state IN ('committed','publishing','draining'))
        BEGIN SELECT RAISE(ABORT,'runtime ingress lock binding cannot change'); END`);
    }
    db.run(`CREATE TABLE runtime_publication_ingress_locks (
      mutation_id TEXT NOT NULL REFERENCES configuration_operations(mutation_id),
      drain_recovery_generation INTEGER NOT NULL CHECK(drain_recovery_generation BETWEEN 0 AND 9007199254740991),
      runtime_epoch INTEGER NOT NULL,
      controller_epoch INTEGER NOT NULL,
      lock_path TEXT NOT NULL CHECK(length(lock_path)>0),
      device TEXT NOT NULL CHECK(length(device)>0 AND device NOT GLOB '*[^0-9]*'),
      inode TEXT NOT NULL CHECK(length(inode)>0 AND inode NOT GLOB '*[^0-9]*' AND substr(inode,1,1)<>'0'),
      PRIMARY KEY(mutation_id,drain_recovery_generation),
      FOREIGN KEY(runtime_epoch,controller_epoch) REFERENCES runtime_ingress_locks(runtime_epoch,controller_epoch)
    ) STRICT, WITHOUT ROWID`);
    for (const event of ['DELETE', 'UPDATE'] as const) {
      db.run(`CREATE TRIGGER runtime_publication_ingress_locks_no_${event.toLowerCase()} BEFORE ${event} ON runtime_publication_ingress_locks
        BEGIN SELECT RAISE(ABORT,'publication ingress lock history is immutable'); END`);
    }
    db.run(`CREATE TRIGGER runtime_publication_ingress_locks_no_replace BEFORE INSERT ON runtime_publication_ingress_locks
      WHEN EXISTS(SELECT 1 FROM runtime_publication_ingress_locks
        WHERE mutation_id=NEW.mutation_id AND drain_recovery_generation=NEW.drain_recovery_generation)
      BEGIN SELECT RAISE(ABORT,'publication ingress lock history is immutable'); END`);
    db.run(`CREATE TRIGGER configuration_operations_freeze_ingress_lock
      AFTER UPDATE OF state,drain_recovery_generation ON configuration_operations
      WHEN NEW.state='draining' AND (OLD.state<>'draining' OR OLD.drain_recovery_generation<>NEW.drain_recovery_generation)
        AND NOT EXISTS(SELECT 1 FROM configuration_in_place_publications WHERE mutation_id=NEW.mutation_id)
      BEGIN
        INSERT INTO runtime_publication_ingress_locks(mutation_id,drain_recovery_generation,runtime_epoch,controller_epoch,lock_path,device,inode)
        SELECT NEW.mutation_id,NEW.drain_recovery_generation,i.runtime_epoch,i.controller_epoch,i.lock_path,i.device,i.inode
        FROM runtime_ingress_locks i JOIN supervision_state s USING(controller_epoch)
        WHERE i.runtime_epoch=NEW.runtime_epoch AND s.id=1 AND s.current_controller_id IS NOT NULL;
      END`);
  },
};
