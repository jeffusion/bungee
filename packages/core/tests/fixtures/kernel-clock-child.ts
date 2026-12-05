import { kernelMonotonicNowNs, readKernelDeadlineClockId } from '../../src/master-runtime/kernel-monotonic-clock';
const startWindowMs = Number(process.argv[2] ?? '5000');
if (!Number.isSafeInteger(startWindowMs) || startWindowMs <= 0) throw new Error('invalid start window');
const clockId = await readKernelDeadlineClockId();
const now = kernelMonotonicNowNs();
// This one-shot probe is complete once its sample reaches the parent.
process.stdout.write(JSON.stringify({ clockId, now: now.toString(), startDeadline: (now + BigInt(startWindowMs) * 1_000_000n).toString(),
  exitDeadline: (now + 10_000_000_000n).toString() }) + '\n', () => process.exit(0));
