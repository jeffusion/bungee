import { jest } from 'bun:test';

// Bun 1.4.2 exposes timer controls not yet declared by the pinned bun-types.
interface BunFakeTimerControls {
  useFakeTimers(): void;
  useRealTimers(): void;
  setSystemTime(timestampMs: number): void;
  advanceTimersByTime(ms: number): void;
  clearAllTimers(): void;
  isFakeTimers(): boolean;
}

const timers = jest as unknown as BunFakeTimerControls;

export function isFakeTimersActive(): boolean {
  return timers.isFakeTimers();
}

export interface FakeClock {
  now(): number;
  advance(ms: number): Promise<void>;
  set(timestampMs: number): void;
  flush(turns?: number): Promise<void>;
}

/** Yield to queued promise continuations without running timers. */
export async function flushMicrotasks(turns = 8): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

/** Scope Bun's shared timer state to one serial test. */
export async function withFakeTimers<T>(
  run: (clock: FakeClock) => Promise<T> | T,
  initialTimeMs = 1_700_000_000_000,
): Promise<T> {
  timers.useFakeTimers();
  try {
    timers.setSystemTime(initialTimeMs);
    return await run({
      now: () => Date.now(),
      async advance(ms) {
        timers.advanceTimersByTime(ms);
        await flushMicrotasks();
      },
      set: timestampMs => { timers.setSystemTime(timestampMs); },
      flush: flushMicrotasks,
    });
  } finally {
    timers.clearAllTimers();
    timers.useRealTimers();
  }
}
