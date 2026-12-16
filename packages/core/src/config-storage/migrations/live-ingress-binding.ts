import type { ConfigMigration } from './plan';

/** Only the current controller's live binding may change. Frozen publication rows remain immutable. */
export const LIVE_INGRESS_BINDING_MIGRATION: ConfigMigration = {
  version: 17,
  name: 'live_ingress_binding',
  up(db) {
    for (const event of ['INSERT', 'UPDATE'] as const) {
      const trigger = 'runtime_ingress_locks_before_' + event.toLowerCase();
      db.run(`DROP TRIGGER ${trigger}`);
      db.run(`CREATE TRIGGER ${trigger} BEFORE ${event} ON runtime_ingress_locks
        WHEN NEW.runtime_epoch<>(SELECT max(runtime_epoch) FROM runtime_cutovers)
          OR NEW.controller_epoch IS NOT (SELECT controller_epoch FROM supervision_state WHERE id=1 AND current_controller_id IS NOT NULL)
          ${event === 'UPDATE' ? 'OR OLD.runtime_epoch<>NEW.runtime_epoch OR OLD.controller_epoch<>NEW.controller_epoch' : ''}
        BEGIN SELECT RAISE(ABORT,'runtime ingress lock binding cannot change'); END`);
    }
  },
};
