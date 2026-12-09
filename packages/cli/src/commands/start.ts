import { DaemonManager } from '../daemon/manager';

interface StartOptions {
  readonly port?: string;
  readonly workers?: string;
}

export async function startCommand(options: StartOptions = {}): Promise<void> {
  try {
    const daemonManager = new DaemonManager();
    console.log('Starting Bungee daemon...');
    if (options.workers !== undefined) console.log(`Workers override: ${options.workers}`);
    if (options.port !== undefined) console.log(`Port override: ${options.port}`);
    await daemonManager.start(options);
  } catch (error) {
    console.error('Failed to start Bungee:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
