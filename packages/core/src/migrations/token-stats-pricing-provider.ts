import type { Database } from 'bun:sqlite';

export const TOKEN_STATS_PRICING_PROVIDER = {
  version: '011',
  name: 'token_stats_pricing_provider',
  up(db: Database): void {
    db.run(`ALTER TABLE token_stats_attempts ADD COLUMN pricing_provider TEXT
      CHECK (pricing_provider IS NULL OR (typeof(pricing_provider) = 'text' AND length(pricing_provider) > 0 AND length(pricing_provider) <= 160))`);
    db.run('CREATE INDEX idx_token_stats_attempts_provider_finished ON token_stats_attempts(pricing_provider, finished_at_ms)');
  },
};
