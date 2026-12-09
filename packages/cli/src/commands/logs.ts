import { DaemonManager } from '../daemon/manager';

type LogsOptions = { follow?: boolean; lines?: string; error?: boolean };

export async function logsCommand(options: LogsOptions = {}): Promise<void> {
  try {
    const count = options.lines ?? '50';
    if (!/^\d+$/u.test(count)) throw new Error('Log line count must be a positive safe integer');
    const daemonManager = new DaemonManager();
    await daemonManager.getLogs(Number(count), options.follow ?? false, { error: options.error });
  } catch (error) {
    console.error('Failed to get logs:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
