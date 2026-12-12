import type { Database } from 'bun:sqlite';

export const TOPOLOGY_EDGE_STATS = {
  version: '010',
  name: 'topology_edge_stats',
  up(db: Database): void {
    db.run(`CREATE TABLE topology_edge_stats (
      bucket_ts INTEGER NOT NULL,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      edge_kind TEXT NOT NULL,
      plugin_name TEXT NOT NULL DEFAULT '',
      total_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      cancelled_count INTEGER NOT NULL DEFAULT 0,
      total_duration_ms INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (bucket_ts, from_id, to_id, edge_kind, plugin_name)
    ) WITHOUT ROWID`);
    db.run('CREATE INDEX idx_topology_edge_stats_bucket ON topology_edge_stats(bucket_ts)');
  },
};
