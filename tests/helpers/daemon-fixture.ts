import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { DaemonFileOptions } from '@jeffusion/bungee-types/daemon-file';
import { DaemonManager, type DaemonManagerDependencies, type DaemonSpawn } from '../../packages/cli/src/daemon/manager';

export { makeCanonicalTempDir } from './canonical-temp';

export function optionsFor(runtimeDirectory: string): DaemonFileOptions {
  return { runtimeDirectory };
}

export function createTestManager(
  spawnDaemon?: DaemonSpawn,
  processControl?: { readonly kill: (pid: number, signal: NodeJS.Signals | number) => void },
  dependencies: DaemonManagerDependencies = {},
): DaemonManager {
  const isolated = dependencies.runtimeDirectory;
  return new DaemonManager(spawnDaemon, processControl, {
    processPlatform: process.platform,
    readPluginSecretsKey: async () => randomBytes(32).toString('base64'),
    ...(isolated === undefined ? {} : {
      configDirectory: join(isolated, 'config'), dataDirectory: join(isolated, 'data'),
      logsDirectory: join(isolated, 'logs'),
      logFile: join(isolated, 'logs', 'bungee.log'), errorLogFile: join(isolated, 'logs', 'bungee.error.log'),
    }),
    ...dependencies,
  });
}
