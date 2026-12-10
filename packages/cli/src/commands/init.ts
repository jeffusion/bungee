import { ConfigPaths } from '../config/paths';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolveCoreLaunchDescriptor, type LaunchDescriptor } from '../daemon/manager';
import { initializePluginSecretsKey, pluginSecretsKeyPath, withPluginSecretsKey } from '../config/plugin-secrets-key';
import { BinaryManager } from '../binary/manager';
import { loadInstallEnvFile, mergeDaemonEnvironment } from '../config/env-file';
import { assertSupportedLocalPlatform } from '../config/platform';
import { resolveDaemonDatabasePaths } from '../daemon/runtime';

export async function initCommand(options: { pluginSecretsKey?: string; directLaunch?: LaunchDescriptor; launchDescriptor?: LaunchDescriptor; http?: typeof fetch } = {}): Promise<void> {
  assertSupportedLocalPlatform();
  const environment = mergeDaemonEnvironment(loadInstallEnvFile(ConfigPaths.ENV_FILE), process.env);
  const { configDbPath, accessDbPath } = resolveDaemonDatabasePaths(ConfigPaths.DATA_DIR, ConfigPaths.LOGS_DIR, environment);
  const launch = await resolveCoreLaunchDescriptor({ ...options, installIfMissing: true });
  const key = await initializePluginSecretsKey(configDbPath, options.pluginSecretsKey ?? process.env.BUNGEE_PLUGIN_SECRETS_KEY);
  await mkdir(dirname(accessDbPath), { recursive: true, mode: 0o700 });
  await new Promise<void>((accept, reject) => {
    const child = spawn(launch.executable, [...(launch.entrypoint === null ? [] : [launch.entrypoint]), '--initialize-config', configDbPath], {
      cwd: dirname(configDbPath), stdio: 'inherit', env: {
        ...withPluginSecretsKey(environment, key), BUNGEE_ROLE: 'master', DAEMON_MODE: 'true',
        ...(options.directLaunch === undefined && options.launchDescriptor === undefined ? { BUNGEE_INSTALL_ROOT: BinaryManager.root } : {}),
        BUNGEE_CONFIG_DB_PATH: configDbPath, BUNGEE_ACCESS_DB_PATH: accessDbPath,
      },
    });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? accept() : reject(new Error(`Configuration initialization failed (${code})`)));
  });
  console.log(`Bungee data directory initialized at: ${dirname(configDbPath)}`);
  console.log(`Configuration database: ${configDbPath}`);
  console.log(`Plugin state database: ${join(dirname(configDbPath), 'plugin-state.db')}`);
  console.log(`Plugin secrets key file: ${pluginSecretsKeyPath(configDbPath)}`);
  console.log(`Telemetry database: ${accessDbPath}`);
  console.log('Start Bungee with: bungee start');
}
