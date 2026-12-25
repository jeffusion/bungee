import { expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { PluginObservationStorage, TokenStatsAttempt } from '@jeffusion/bungee-core/plugin';
import { SQLiteTokenStatsMetering } from '../../server/storage';

const busyError = () => Object.assign(new Error('locked'), { name: 'SQLiteError', code: 'SQLITE_BUSY' });
const attemptRow = (): TokenStatsAttempt => ({
  attempt_id: 'attempt', request_id: 'request', finished_at_ms: Date.now(),
  route_id: 'route', upstream_id: 'upstream', provider: 'openai', outcome: 'completed', model: 'model',
  input_tokens: 7, output_tokens: 2, input_source: 'usage', output_source: 'usage',
  cache_read_tokens: null, cache_write_tokens: null, cost_usd: null, observation_incomplete: false,
});

function fixture(options: {
  error?: Error; stage?: 'adapter' | 'read' | 'set' | 'restore'; inTransaction?: boolean;
  failures?: number; onImmediate?(): void; kernelNowMs?: () => number;
} = {}) {
  const state = { calls: 0, attempts: 0, timeout: 5000, inserts: [] as unknown[][] };
  const db = {
    inTransaction: options.inTransaction ?? false,
    query(sql: string) {
      return {
        get() {
          if (options.stage === 'read') throw options.error;
          return { timeout: state.timeout };
        },
        run(...values: unknown[]) {
          if (sql.includes('INSERT')) state.inserts.push(values);
          return { changes: 1 };
        },
      };
    },
    run(sql: string) {
      const timeout = Number(sql.split(' = ')[1]);
      if (options.stage === (timeout === 5000 ? 'restore' : 'set')) throw options.error;
      state.timeout = timeout;
    },
    transaction(operation: () => void) {
      return { immediate() {
        state.attempts++;
        options.onImmediate?.();
        if (state.attempts <= (options.failures ?? Infinity)) throw options.error;
        operation();
      } };
    },
  };
  const observation: PluginObservationStorage = {
    withDatabase<T>(operation: (db: Database) => T): T {
      state.calls++;
      if (options.stage === 'adapter') throw options.error;
      return operation(db as unknown as Database);
    },
    writeBudgetMs: options.kernelNowMs && (deadlineAt => () => deadlineAt - options.kernelNowMs!()),
  };
  return { state, db, metering: new SQLiteTokenStatsMetering(observation) };
}

async function controlled(run: (clock: { now: number; yields: number; onYield?: () => void }) => Promise<void>) {
  const clock = { now: 0, yields: 0, onYield: undefined as (() => void) | undefined };
  const nativeSetTimeout = globalThis.setTimeout;
  let guard: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    guard = nativeSetTimeout(() => reject(new Error('storage policy did not settle')), 1000);
  });
  const now = spyOn(performance, 'now').mockImplementation(() => clock.now);
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
    expect(delay).toBe(0);
    clock.yields++;
    clock.onYield?.();
    return nativeSetTimeout(callback, 0);
  }) as typeof setTimeout);
  try { await Promise.race([run(clock), deadline]); }
  finally { timer.mockRestore(); now.mockRestore(); clearTimeout(guard); }
}

for (const scenario of ['non-busy', 'unrolled', 'adapter', 'read', 'set', 'restore'] as const) {
  test(`only rolled-back transaction BUSY is recoverable: ${scenario}`, async () => {
    await controlled(async clock => {
      const error = scenario === 'non-busy' ? new Error('constraint') : busyError();
      const f = fixture({
        error, inTransaction: scenario === 'unrolled',
        failures: scenario === 'restore' ? 0 : undefined,
        stage: ['adapter', 'read', 'set', 'restore'].includes(scenario)
          ? scenario as 'adapter' | 'read' | 'set' | 'restore' : undefined,
      });
      await expect(f.metering.recordAttempt(attemptRow())).rejects.toBe(error);
      expect(f.state.calls).toBe(1);
      expect(clock.yields).toBe(0);
      expect(f.state.attempts).toBe(['adapter', 'read', 'set'].includes(scenario) ? 0 : 1);
    });
  });
}

test('BUSY recovery stops at eight attempts and preserves the final native error', async () => {
  await controlled(async clock => {
    const error = busyError();
    const f = fixture({ error });
    await expect(f.metering.recordAttempt(attemptRow())).rejects.toBe(error);
    expect(f.state.attempts).toBe(8);
    expect(clock.yields).toBe(7);
    expect(f.state.timeout).toBe(5000);
  });
});

for (const boundary of ['before-wait', 'after-wait', 'exact-window'] as const) {
  test(`BUSY recovery respects the remaining five millisecond window: ${boundary}`, async () => {
    await controlled(async clock => {
      const error = busyError();
      const f = fixture({ error, failures: 1, onImmediate() {
        if (boundary === 'before-wait') clock.now = 46;
      } });
      clock.onYield = () => { clock.now = boundary === 'exact-window' ? 45 : 46; };
      if (boundary === 'exact-window') {
        await f.metering.recordAttempt(attemptRow());
        expect(f.state.attempts).toBe(2);
      } else {
        await expect(f.metering.recordAttempt(attemptRow())).rejects.toBe(error);
        expect(f.state.attempts).toBe(1);
      }
      expect(clock.yields).toBe(boundary === 'before-wait' ? 0 : 1);
      expect(f.state.timeout).toBe(5000);
    });
  });
}

for (const lock of ['released', 'held'] as const) {
  test(`observation uses the remaining RPC deadline when a lock is ${lock} past the direct-write budget`, async () => {
    await controlled(async clock => {
      let kernelNow = 10_000;
      const error = busyError();
      const f = fixture({ error, failures: lock === 'released' ? 1 : undefined, kernelNowMs: () => kernelNow });
      clock.onYield = () => { kernelNow = clock.yields === 1 ? 10_060 : 10_096; };

      const write = f.metering.recordAttempt(attemptRow(), 10_100);
      if (lock === 'released') {
        await write;
        expect(f.state.inserts).toHaveLength(1);
      } else {
        await expect(write).rejects.toBe(error);
        expect(f.state.inserts).toHaveLength(0);
      }
      expect(f.state.attempts).toBe(2);
      expect(f.state.timeout).toBe(5000);
    });
  });
}

test('wall clock rollback does not refund observation transit time or lock waiting', async () => {
  const row = attemptRow();
  const date = spyOn(Date, 'now').mockReturnValue(row.finished_at_ms + 700 - 1_000);
  try {
    await controlled(async clock => {
      const sentAt = 10_000;
      let kernelNow = sentAt + 700;
      const error = busyError();
      const f = fixture({ error, failures: 1, kernelNowMs: () => kernelNow });
      clock.onYield = () => {
        clock.now = 400;
        kernelNow = sentAt + 1_100;
        date.mockReturnValue(row.finished_at_ms + 1_100 - 1_000);
      };

      await expect(f.metering.recordAttempt(row, sentAt + 1_000)).rejects.toBe(error);
      expect(f.state.attempts).toBe(1);
      expect(f.state.inserts).toHaveLength(0);
    });
  } finally { date.mockRestore(); }
});

test('an expired observation deadline refuses before opening SQLite', async () => {
  const f = fixture({ kernelNowMs: () => 1_001 });
  await expect(f.metering.recordAttempt(attemptRow(), 1_000)).rejects.toThrow('token-stats write deadline expired');
  expect(f.state.calls).toBe(0);
});

test('a lock acquired after the observation deadline starts no writes', async () => {
  let kernelNow = 1_000;
  const f = fixture({ failures: 0, kernelNowMs: () => kernelNow, onImmediate() { kernelNow = 1_101; } });
  await expect(f.metering.recordAttempt(attemptRow(), 1_100)).rejects.toThrow('token-stats write deadline expired');
  expect(f.state.attempts).toBe(1);
  expect(f.state.inserts).toHaveLength(0);
  expect(f.state.timeout).toBe(5000);
});

test('recovery writes the original finalized snapshot after caller mutation', async () => {
  await controlled(async clock => {
    const row = attemptRow();
    const original = { ...row };
    const f = fixture({ error: busyError(), failures: 1 });
    clock.onYield = () => {
      expect(f.state.timeout).toBe(5000);
      expect(f.db.inTransaction).toBe(false);
      Object.assign(row, { attempt_id: 'changed', request_id: 'changed', finished_at_ms: 0, input_tokens: 999 });
    };
    await f.metering.recordAttempt(row);
    expect(f.state.calls).toBe(2);
    expect(f.state.inserts).toHaveLength(1);
    expect(f.state.inserts[0]).toEqual([
      original.attempt_id, original.request_id, original.finished_at_ms, original.route_id, original.upstream_id,
      original.provider, null, original.outcome, original.model, null, original.input_tokens, original.output_tokens,
      original.input_source, original.output_source, null, null, null, 0,
    ]);
  });
});
