import type { PluginObservationStorage, PluginStorage } from '@jeffusion/bungee-core/plugin';
import { TPS_RETENTION_MS, type TpsRange, type TpsSample, type TpsStatsResponse } from '../contract';
import { aggregate, identifier, rangeDuration, safeCount, validateSample, validateUpstreamHost } from './metrics';

export interface TpsObservationClient {
  recordSample(sample: TpsSample): Promise<void>;
  queryStats(input: { range: TpsRange; asOfMs: number }): Promise<TpsStatsResponse>;
}

/** Runtime and control use only the host's namespaced observation adapter. */
export function observationClient(storage: PluginStorage): TpsObservationClient {
  if (typeof storage.invokeObservation !== 'function') throw new Error('llm-tps observation storage is unavailable');
  const invoke = storage.invokeObservation.bind(storage);
  return {
    recordSample: sample => invoke<void>('recordSample', [sample]),
    queryStats: input => invoke<TpsStatsResponse>('queryStats', [input]),
  };
}

const metrics = `COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(generation_duration_ms), 0) AS generationDurationMs,
  COUNT(*) AS sampleCount, COALESCE(SUM(output_source = 'estimated'), 0) AS estimatedSampleCount,
  COALESCE(SUM(CASE WHEN typeof(output_tokens) != 'integer' OR output_tokens < 0 OR output_tokens > 9007199254740991
    OR typeof(generation_duration_ms) NOT IN ('integer', 'real') OR NOT(generation_duration_ms > 0)
    OR generation_duration_ms > 1.7976931348623157e308 OR output_source NOT IN ('official','estimated')
    OR typeof(finished_at_ms) != 'integer' OR finished_at_ms < 0 OR finished_at_ms > 9007199254740991
    THEN 1 ELSE 0 END), 0) AS invalidSamples`;

/** SQL is confined to the trusted access.db adapter callback. */
export function createObservationAdapter(observation: PluginObservationStorage): TpsObservationClient {
  return Object.freeze({
    async recordSample(sample: TpsSample): Promise<void> {
      validateSample(sample);
      observation.withDatabase(db => {
        db.transaction(() => {
          db.query(`INSERT OR IGNORE INTO llm_tps_samples
            (attempt_id, request_id, route_id, endpoint_id, finished_at_ms, output_tokens, generation_duration_ms, output_source, model, upstream_host)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sample.attemptId, sample.requestId, sample.routeId, sample.endpointId,
            sample.finishedAtMs, sample.outputTokens, sample.generationDurationMs, sample.outputSource, sample.model, sample.upstreamHost);
          db.query(`DELETE FROM llm_tps_samples WHERE attempt_id IN (
            SELECT attempt_id FROM llm_tps_samples INDEXED BY idx_llm_tps_samples_finished
            WHERE finished_at_ms < ? ORDER BY finished_at_ms LIMIT 500
          )`).run(Date.now() - TPS_RETENTION_MS);
        }).immediate();
      });
    },
    async queryStats(input: { range: TpsRange; asOfMs: number }): Promise<TpsStatsResponse> {
      safeCount(input.asOfMs, 'asOfMs');
      const start = input.asOfMs - rangeDuration(input.range);
      return observation.withDatabase(db => db.transaction(() => {
        const where = 'WHERE finished_at_ms >= ? AND finished_at_ms <= ?';
        const totalRow = db.query<Record<string, unknown>, [number, number]>(`SELECT ${metrics} FROM llm_tps_samples ${where}`).get(start, input.asOfMs)!;
        const rows = db.query<Record<string, unknown>, [number, number]>(`SELECT upstream_host AS upstreamHost, ${metrics}
          FROM llm_tps_samples ${where} AND upstream_host IS NOT NULL GROUP BY upstream_host`).all(start, input.asOfMs);
        const checked = (row: Record<string, unknown>) => {
          if (safeCount(row.invalidSamples, 'invalid sample count') !== 0) throw new RangeError('invalid persisted llm-tps sample');
          return aggregate(row);
        };
        const total = checked(totalRow);
        const bucketMs = input.range === '1h' ? 60_000 : input.range === '12h' ? 1_800_000 : 3_600_000;
        const historyRows = db.query<Record<string, unknown>, [number, number, number]>(
          `SELECT CAST(finished_at_ms / ? AS INTEGER) AS bucket, ${metrics}
           FROM llm_tps_samples ${where} GROUP BY bucket ORDER BY bucket`,
        ).all(bucketMs, start, input.asOfMs);
        const buckets = new Map(historyRows.map(row => [safeCount(row.bucket, 'bucket'), checked(row)]));
        const firstBucket = Math.floor(Math.max(0, start) / bucketMs), lastBucket = Math.floor(input.asOfMs / bucketMs);
        const history = Array.from({ length: lastBucket - firstBucket + 1 }, (_, index) => ({
          bucketStartMs: (firstBucket + index) * bucketMs,
          ...(buckets.get(firstBucket + index) ?? { tps: null, outputTokens: 0, generationDurationMs: 0, sampleCount: 0, estimatedSampleCount: 0 }),
        }));
        const endpoints = rows.map(row => {
          validateUpstreamHost(row.upstreamHost);
          return { upstreamHost: row.upstreamHost, ...checked(row) };
        }).sort((a, b) => (b.tps! - a.tps!) || compare(a.upstreamHost, b.upstreamHost));
        const models = db.query<Record<string, unknown>, [number, number]>(`SELECT model, ${metrics}
          FROM llm_tps_samples ${where} AND model IS NOT NULL GROUP BY model`).all(start, input.asOfMs).map(row => {
          identifier(row.model, 'model');
          return { model: row.model, ...checked(row) };
        }).sort((a, b) => (b.tps! - a.tps!) || compare(a.model, b.model));
        const routes = db.query<Record<string, unknown>, [number, number]>(`SELECT route_id AS routeId, ${metrics}
          FROM llm_tps_samples ${where} GROUP BY route_id`).all(start, input.asOfMs).map(row => {
          identifier(row.routeId, 'routeId');
          return { routeId: row.routeId, ...checked(row) };
        }).sort((a, b) => (b.tps! - a.tps!) || compare(a.routeId, b.routeId));
        return { range: input.range, asOfMs: input.asOfMs, total, endpoints, models, routes, history, reportingIncomplete: false };
      })());
    },
  });
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
