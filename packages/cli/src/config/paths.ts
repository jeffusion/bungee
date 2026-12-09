import path from 'path';
import os from 'os';
import fs from 'fs';

export class ConfigPaths {
  public static readonly CONFIG_DIR = process.env.BUNGEE_INSTALL_ROOT ?? path.join(os.homedir(), '.bungee');
  public static readonly ENV_FILE = path.join(ConfigPaths.CONFIG_DIR, '.env');
  public static readonly LOG_FILE = path.join(ConfigPaths.CONFIG_DIR, 'bungee.log');
  public static readonly ERROR_LOG_FILE = path.join(ConfigPaths.CONFIG_DIR, 'bungee.error.log');
  public static readonly DATA_DIR = path.join(ConfigPaths.CONFIG_DIR, 'data');
  public static readonly LOGS_DIR = path.join(ConfigPaths.CONFIG_DIR, 'logs');
  public static readonly RUNTIME_DIR = path.join(ConfigPaths.CONFIG_DIR, 'run');
  public static readonly METADATA_FILE = path.join(ConfigPaths.RUNTIME_DIR, 'daemon.json');
  public static readonly STATS_DIR = path.join(ConfigPaths.DATA_DIR, 'stats');

  /**
   * 确保配置目录存在
   */
  public static ensureConfigDir(): void {
    fs.mkdirSync(ConfigPaths.CONFIG_DIR, { recursive: true, mode: 0o700 });
  }

  public static ensureDataDir(): void {
    fs.mkdirSync(ConfigPaths.DATA_DIR, { recursive: true, mode: 0o700 });
  }

  public static ensureLogsDir(): void {
    fs.mkdirSync(ConfigPaths.LOGS_DIR, { recursive: true, mode: 0o700 });
  }

}
