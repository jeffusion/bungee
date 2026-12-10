import type { ConfigMigration } from './plan';

/** Durable ledger for one in-place admission cutover; identity is frozen at creation. */
export const IN_PLACE_PUBLICATION_MIGRATION: ConfigMigration = {
  version: 13,
  name: 'in_place_publication_ledger',
  up(db) {
    db.run(`CREATE TABLE configuration_in_place_publications (
      mutation_id TEXT PRIMARY KEY REFERENCES configuration_operations(mutation_id),
      previous_revision INTEGER NOT NULL CHECK(previous_revision > 0),
      previous_content_hash TEXT NOT NULL,
      plugin_catalog_hash TEXT NOT NULL,
      ingress_instance_id TEXT NOT NULL,
      ingress_boot_nonce TEXT NOT NULL,
      previous_admission_json TEXT NOT NULL CHECK(json_valid(previous_admission_json) AND json_type(previous_admission_json)='object'),
      candidate_admission_json TEXT NOT NULL CHECK(json_valid(candidate_admission_json) AND json_type(candidate_admission_json)='object'),
      worker_proofs_json TEXT NOT NULL CHECK(json_valid(worker_proofs_json) AND json_type(worker_proofs_json)='array'),
      state TEXT NOT NULL CHECK(state IN ('cutover_pending','cutover_confirmed','sealed','released','aborted')),
      updated_at INTEGER NOT NULL CHECK(updated_at >= 0)
    ) STRICT, WITHOUT ROWID`);
    db.run("CREATE TRIGGER in_place_publication_no_delete BEFORE DELETE ON configuration_in_place_publications BEGIN SELECT RAISE(ABORT,'in-place publication history is immutable'); END");
    db.run("CREATE TRIGGER in_place_publication_identity_immutable BEFORE UPDATE OF mutation_id,previous_revision,previous_content_hash,plugin_catalog_hash,ingress_instance_id,ingress_boot_nonce,previous_admission_json,candidate_admission_json,worker_proofs_json ON configuration_in_place_publications BEGIN SELECT RAISE(ABORT,'in-place publication identity is immutable'); END");
    db.run("CREATE TRIGGER in_place_publication_terminal_immutable BEFORE UPDATE ON configuration_in_place_publications WHEN OLD.state IN ('released','aborted') BEGIN SELECT RAISE(ABORT,'terminal in-place publication is immutable'); END");
  },
};
