import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const MAX_ENV_BYTES = 65_536;

export const ALLOWED_INSTALL_ENV_KEYS = [
  'HOST', 'PORT', 'WORKER_COUNT', 'LOG_LEVEL',
  'BUNGEE_MANAGEMENT_HOST', 'BUNGEE_MANAGEMENT_PORT', 'BUNGEE_MASTER_CONTROL_PORT', 'BUNGEE_INGRESS_SUPERVISION_PORT',
  'BUNGEE_PUBLIC_ORIGIN', 'BUNGEE_TRUSTED_MANAGEMENT_PROXIES',
  'BUNGEE_CONFIG_DB_PATH', 'BUNGEE_ACCESS_DB_PATH', 'BUNGEE_BODY_LOG_DIR', 'BUNGEE_HEADER_LOG_DIR', 'BUNGEE_FILE_LOG_DIR',
  'BUNGEE_STARTUP_APPLY_TIMEOUT_MS', 'BUNGEE_DRAIN_TIMEOUT_MS', 'BUNGEE_SHUTDOWN_TIMEOUT_MS', 'BUNGEE_RATE_LIMIT_PROFILE',
] as const;
const allowedKeys: ReadonlySet<string> = new Set(ALLOWED_INSTALL_ENV_KEYS);

export function parseInstallEnvContent(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [index, input] of content.split(/\r?\n/u).entries()) {
    const line = input.trim();
    const invalid = () => new Error(`Invalid installation .env syntax at line ${index + 1}`);
    if (line.includes('\0')) throw invalid();
    if (!line || line.startsWith('#')) continue;
    const entry = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!entry) throw invalid();
    const [, key, raw] = entry as [string, string, string];
    if (!allowedKeys.has(key)) throw new Error(`Unsupported installation .env key: ${key}`);
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quoted = /^(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/u.exec(raw);
      if (!quoted) throw invalid();
      values[key] = quoted[1] ?? quoted[2]!;
    } else {
      values[key] = raw.split('#', 1)[0]!.trimEnd();
    }
  }
  return values;
}

export function loadInstallEnvFile(envFilePath: string): Record<string, string> {
  let fd: number;
  try { fd = openSync(envFilePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    if (code === 'ELOOP') throw new Error('Installation .env must not be a symbolic link');
    throw new Error('Cannot open installation .env');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0) {
      throw new Error('Installation .env must be an owner-controlled regular file with one link');
    }
    const tooLarge = () => new Error('Installation .env exceeds 64 KiB');
    if (stat.size > MAX_ENV_BYTES) throw tooLarge();
    const buffer = Buffer.alloc(MAX_ENV_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytes = readSync(fd, buffer, size, buffer.length - size, null);
      if (bytes === 0) break;
      size += bytes;
    }
    if (size > MAX_ENV_BYTES) throw tooLarge();
    const after = fstatSync(fd);
    if (after.nlink !== 1 || after.uid !== stat.uid || after.mode !== stat.mode || after.size !== size
      || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error('Installation .env changed while reading');
    }
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)); }
    catch { throw new Error('Installation .env is not valid UTF-8'); }
    return parseInstallEnvContent(content);
  } finally { closeSync(fd); }
}

export function mergeDaemonEnvironment(
  file: Readonly<Record<string, string>>,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return { ...file, ...Object.fromEntries(Object.entries(environment).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )) };
}
