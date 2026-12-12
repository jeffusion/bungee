import type { GatewayClock } from '../../src/worker/request/proxy';

type TimerHandle = ReturnType<typeof setTimeout>;

type ScheduledTimer = { at: number; seq: number; callback: () => void; handle: TimerHandle; cancelled: boolean };

const flushMicrotasks = async (turns = 8): Promise<void> => {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
};

/**
 * Deterministic GatewayClock for deadline tests. Timers fire only when the test
 * advances time, so a deadline is checked at its exact boundary instead of
 * racing a real short timer. Reading `now` never moves time.
 */
export class ManualClock implements GatewayClock {
  private current: number;
  private queue: ScheduledTimer[] = [];
  private sequence = 0;

  constructor(initialMs = 1_000) {
    this.current = initialMs;
  }

  now(): number {
    return this.current;
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const handle = { manualClockTimer: true } as unknown as TimerHandle;
    this.queue.push({ at: this.current + Math.max(0, delayMs), seq: this.sequence++, callback, handle, cancelled: false });
    return handle;
  }

  clearTimeout(handle: TimerHandle): void {
    for (const timer of this.queue) {
      if (timer.handle === handle) timer.cancelled = true;
    }
    this.queue = this.queue.filter(timer => !timer.cancelled);
  }

  pendingCount(): number {
    return this.queue.length;
  }

  /** Lets callbacks, promise chains and stream pulls started so far run. */
  async flush(turns = 8): Promise<void> {
    await flushMicrotasks(turns);
  }

  /**
   * Moves time forward by `ms`, firing every timer due on the way and letting
   * callbacks register follow-up timers before the next due batch.
   */
  async advanceAsync(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      this.queue.sort((left, right) => left.at - right.at || left.seq - right.seq);
      const due = this.queue[0];
      if (!due || due.at > target) break;
      const batch = this.queue.filter(timer => timer.at === due.at);
      this.queue = this.queue.filter(timer => timer.at !== due.at);
      this.current = due.at;
      for (const timer of batch) {
        if (!timer.cancelled) timer.callback();
      }
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }
}
