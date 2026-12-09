import { isAbsolute, join, resolve } from 'node:path';

export type DaemonRuntimeOptions = {
  readonly dataDirectory: string;
  readonly logsDirectory: string;
  readonly workers?: string;
  readonly port?: string;
  readonly inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
};

export type DaemonRuntime = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
};

export function resolveDaemonDatabasePaths(
  dataDirectory: string, logsDirectory: string, env: Readonly<Record<string, string | undefined>> = {},
): { configDbPath: string; accessDbPath: string } {
  return {
    configDbPath: env.BUNGEE_CONFIG_DB_PATH ? resolve(env.BUNGEE_CONFIG_DB_PATH) : join(dataDirectory, 'bungee.db'),
    accessDbPath: env.BUNGEE_ACCESS_DB_PATH ? resolve(env.BUNGEE_ACCESS_DB_PATH) : join(logsDirectory, 'access.db'),
  };
}

export function createDaemonRuntime(options: DaemonRuntimeOptions): DaemonRuntime {
  if (!isAbsolute(options.dataDirectory)) throw new Error('Daemon data directory must be absolute');
  const stripped = new Set([
    'config_path', 'plugins_dir', 'bungee_daemon_metadata_path', 'bungee_daemon_boot_nonce',
    'bungee_daemon_shutdown_secret', 'bungee_role',
  ]);
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(options.inheritedEnvironment ?? {}).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !stripped.has(entry[0].toLowerCase()),
    ),
  );
  const { configDbPath, accessDbPath } = resolveDaemonDatabasePaths(options.dataDirectory, options.logsDirectory, inheritedEnvironment);
  return {
    cwd: options.dataDirectory,
    env: {
      ...inheritedEnvironment,
      BUNGEE_CONFIG_DB_PATH: configDbPath,
      BUNGEE_ACCESS_DB_PATH: accessDbPath,
      WORKER_COUNT: options.workers ?? inheritedEnvironment.WORKER_COUNT ?? '2',
      DAEMON_MODE: 'true',
      ...(options.port === undefined ? {} : { PORT: options.port }),
    },
  };
}
