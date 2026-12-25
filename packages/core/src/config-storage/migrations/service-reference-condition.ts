import type { ConfigMigration } from './plan';

export const SERVICE_REFERENCE_CONDITION_MIGRATION: ConfigMigration = {
  version: 21,
  name: 'service_reference_condition',
  up(db) {
    db.run('ALTER TABLE service_references ADD COLUMN condition TEXT');
  },
};
