import type { Database } from 'bun:sqlite';
import { initializePluginStateDatabase } from '../../src/plugin-state/schema';
import { ACCESS_BASELINE } from '../../src/migrations/baseline';
import { TOKEN_STATS_PRICING_PROVIDER } from '../../src/migrations/token-stats-pricing-provider';
/** In-memory component fixture; production stores these tables in separate files. */
export function initializeTokenStatsTestDatabase(db:Database):void {
  initializePluginStateDatabase(db);
  ACCESS_BASELINE.up(db);
  TOKEN_STATS_PRICING_PROVIDER.up(db);
}
