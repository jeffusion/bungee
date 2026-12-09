import { lstat, realpath } from 'node:fs/promises';
import { readdir, readFile } from 'node:fs/promises';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { posix } from 'node:path';
import { isSupportedLocalPlatform } from '../config/platform';

const execFile = promisify(nodeExecFile);
const PROBE_TIMEOUT_MS = 5_000;
const EXEC_OPTIONS = { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 };
const PS_OPTIONS = { ...EXEC_OPTIONS, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } };
// A host-wide listing needs more bounded output space than a single-PID probe.
const PROCESS_LIST_EXEC_OPTIONS = { ...PS_OPTIONS, maxBuffer: 1024 * 1024 };
const MARKER_PREFIX = '--bungee-daemon-boot=';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ProcessIdentityProbeOptions = Readonly<{
  readonly platform?: NodeJS.Platform;
  readonly execFile?: (file: string, args: readonly string[], options: object) => Promise<{ stdout: string | Buffer }>;
  readonly readFile?: typeof readFile;
  readonly realpath?: typeof realpath;
  readonly readdir?: typeof readdir;
  readonly liveness?: (pid: number) => Promise<ProcessAliveProbe>;
}>;

function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('process probe timed out')), PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

export type ProcessIdentity = Readonly<{ executable: string; entrypoint: string | null }>;
export type ProcessProbe = 'exact' | 'mismatch' | 'dead' | 'unknown';
export type MarkerProbe = 'found' | 'none' | 'unknown';
export type MarkerProbeReason = 'query_timeout' | 'query_exit' | 'parse_error' | 'incomplete' | 'spawn_error' | 'access_denied' | null;
export type MarkerProbeResult = Readonly<{ status: MarkerProbe; reason: MarkerProbeReason }>;
export type ProcessUserProbe = 'same' | 'different' | 'unknown';
export type ProcessAliveProbe = 'alive' | 'dead' | 'unknown';

export class TargetProcessMissingError extends Error {
  readonly name = 'TargetProcessMissingError';
  readonly code = 'target_process_missing';
}

class ProcessIdentityUnavailableError extends Error {
  readonly argv: readonly string[];
  constructor(argv: readonly string[], message: string) { super(message); this.name = 'ProcessIdentityUnavailableError'; this.argv = argv; }
}

export function canonicalProcessPath(value: string): string {
  return posix.normalize(value);
}

export function parseCommandLine(value: string): string[] {
  // ps output is already argv-like for the supported Unix launch forms.
  return value.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)?.map((part) =>
    part.length > 1 && ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'")))
      ? part.slice(1, -1) : part) ?? [];
}

export function exactBootMarker(argv: readonly string[], bootNonce: string): boolean {
  return argv.filter((argument) => argument === `${MARKER_PREFIX}${bootNonce}`).length === 1
    && argv.every((argument) => !argument.startsWith(MARKER_PREFIX) || argument === `${MARKER_PREFIX}${bootNonce}`)
    && UUID.test(bootNonce);
}

export function parseLinuxProcStatState(value: string): string | null {
  const end = value.lastIndexOf(')');
  if (end < 0 || value.length <= end + 2) return null;
  return value.slice(end + 2).trim().split(/\s+/)[0] ?? null;
}

function expectedMatches(actual: ProcessIdentity, expected: ProcessIdentity): boolean {
  return canonicalProcessPath(actual.executable) === canonicalProcessPath(expected.executable)
    && (actual.entrypoint === null ? expected.entrypoint === null : expected.entrypoint !== null
      && canonicalProcessPath(actual.entrypoint) === canonicalProcessPath(expected.entrypoint));
}

function pidDirectory(pid: number): string { return `/proc/${pid}`; }

function parseLinuxStat(value: string): { readonly state: string } {
  const state = parseLinuxProcStatState(value);
  if (state === null) throw new Error('invalid /proc stat');
  return { state };
}

async function linuxProcess(pid: number, options: ProcessIdentityProbeOptions): Promise<{ identity: ProcessIdentity; argv: string[] }> {
  const read = options.readFile ?? readFile;
  const resolveRealpath = options.realpath ?? realpath;
  const procRead = async (path: string, encoding?: BufferEncoding): Promise<string | Buffer> => {
    try { return await read(path, encoding as any); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && path.startsWith(`${pidDirectory(pid)}/`)) {
        throw new TargetProcessMissingError(`target process ${pid} is missing`);
      }
      throw error;
    }
  };
  const stat = parseLinuxStat(await procRead(`${pidDirectory(pid)}/stat`, 'utf8') as string);
  if (stat.state === 'Z') throw new TargetProcessMissingError(`target process ${pid} is a zombie`);
  const command = await procRead(`${pidDirectory(pid)}/cmdline`);
  const argv = (command as Buffer).toString().split('\0').filter(Boolean);
  let executable: string;
  try { executable = await resolveRealpath(`${pidDirectory(pid)}/exe`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new TargetProcessMissingError(`target process ${pid} is missing`);
    throw new ProcessIdentityUnavailableError(argv, 'Linux process executable could not be canonicalized');
  }
  executable = executable.endsWith(' (deleted)') ? executable.slice(0, -' (deleted)'.length) : executable;
  return { identity: { executable, entrypoint: argv[1]?.match(/\.(?:js|ts)$/i) ? argv[1] : null }, argv };
}

async function psProcess(pid: number, options: ProcessIdentityProbeOptions, expected?: ProcessIdentity, bootNonce?: string): Promise<{ identity: ProcessIdentity; argv: string[] }> {
  let stdout: string | Buffer;
  try { ({ stdout } = await (options.execFile ?? execFile)('ps', ['-ww', '-p', String(pid), '-o', 'command='], PS_OPTIONS)); }
  catch (error) {
    const code: unknown = (error as { readonly code?: unknown }).code;
    if (code === 1 || code === '1') {
      const alive = await (options.liveness ?? ((target: number) => probeProcessAlive(target, { ...options, platform: 'darwin' })))(pid).catch(() => 'unknown' as const);
      if (alive === 'dead') throw new TargetProcessMissingError(`target process ${pid} is missing`);
    }
    throw error;
  }
  const line = stdout.toString().trim();
  if (line.length === 0) throw new TargetProcessMissingError(`target process ${pid} is missing`);
  const expectedPrefix = expected === undefined || bootNonce === undefined ? null
    : `${expected.executable}${expected.entrypoint === null ? '' : ` ${expected.entrypoint}`} --bungee-daemon-boot=${bootNonce}`;
  if (expected !== undefined && bootNonce !== undefined && expectedPrefix !== null && line === expectedPrefix) {
    return { identity: expected, argv: [expected.executable, ...(expected.entrypoint === null ? [] : [expected.entrypoint]), `--bungee-daemon-boot=${bootNonce}`] };
  }
  const argv = parseCommandLine(line);
  if (argv.length === 0) throw new Error('invalid ps process');
  let executable: string;
  try { executable = await (options.realpath ?? realpath)(argv[0]!); }
  catch (error) { throw new ProcessIdentityUnavailableError(argv, `process executable could not be canonicalized: ${String(error)}`); }
  return { identity: { executable, entrypoint: argv[1]?.match(/\.(?:js|ts)$/i) ? argv[1]! : null }, argv };
}

async function inspectProcess(pid: number, options: ProcessIdentityProbeOptions, expected: ProcessIdentity, bootNonce: string): Promise<{ identity: ProcessIdentity; argv: string[] }> {
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') return linuxProcess(pid, options);
  if (platform === 'darwin') return psProcess(pid, options, expected, bootNonce);
  throw new Error('unsupported process probe platform');
}

export async function probeDaemonProcess(pid: number, expected: ProcessIdentity, bootNonce: string, options: ProcessIdentityProbeOptions = {}): Promise<ProcessProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'mismatch';
  try {
    const actual = await bounded(inspectProcess(pid, options, expected, bootNonce));
    if (!exactBootMarker(actual.argv, bootNonce)) return 'mismatch';
    if (!expectedMatches(actual.identity, expected)) return 'unknown';
    return 'exact';
  } catch (error) {
    if (error instanceof TargetProcessMissingError) return 'dead';
    if (error instanceof ProcessIdentityUnavailableError && !exactBootMarker(error.argv, bootNonce)) return 'mismatch';
    return 'unknown';
  }
}

export async function probeDaemonProcessUser(pid: number, options: ProcessIdentityProbeOptions = {}): Promise<ProcessUserProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'different';
  try {
    const platform = options.platform ?? process.platform;
    if (platform === 'linux') {
      const value = String(await (options.readFile ?? readFile)(`/proc/${pid}/status`, 'utf8'));
      const match = /^Uid:\s+(\d+)/m.exec(value);
      if (match === null || typeof process.getuid !== 'function') return 'unknown';
      return Number(match[1]) === process.getuid() ? 'same' : 'different';
    }
    if (platform !== 'darwin') return 'unknown';
    const { stdout } = await (options.execFile ?? execFile)('ps', ['-p', String(pid), '-o', 'uid='], PS_OPTIONS);
    const text = stdout.toString().trim();
    const uid = Number(text);
    if (!/^\d+$/u.test(text) || !Number.isSafeInteger(uid) || typeof process.getuid !== 'function') return 'unknown';
    return uid === process.getuid() ? 'same' : 'different';
  } catch (error) {
    if (error instanceof TargetProcessMissingError) return 'different';
    return 'unknown';
  }
}

export async function probeProcessAlive(pid: number, options: ProcessIdentityProbeOptions = {}): Promise<ProcessAliveProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'dead';
  if ((options.platform ?? process.platform) === 'linux') {
    try { await lstat(`/proc/${pid}`); return 'alive'; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'dead' : 'unknown'; }
  }
  if ((options.platform ?? process.platform) !== 'darwin') return 'unknown';
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'; }
}

function markerResult(status: MarkerProbe, reason: MarkerProbeReason = null): MarkerProbeResult {
  return { status, reason };
}

function markerQueryErrorReason(error: unknown): Exclude<MarkerProbeReason, null> {
  const value = error as { readonly code?: unknown; readonly killed?: unknown; readonly signal?: unknown; readonly stderr?: unknown };
  const stderr = typeof value.stderr === 'string' ? value.stderr.toLowerCase() : '';
  if (value.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'incomplete';
  if (value.killed === true || value.code === 'ETIMEDOUT' || value.signal === 'SIGKILL') return 'query_timeout';
  if (value.code === 'EACCES' || value.code === 'EPERM' || value.code === 5 || value.code === '5'
    || stderr.includes('access denied') || stderr.includes('access is denied')) return 'access_denied';
  if (value.code === 'ENOENT') return 'spawn_error';
  return 'query_exit';
}

export async function findExactDaemonProcessDetailed(
  bootNonce: string,
  options: ProcessIdentityProbeOptions = {},
): Promise<MarkerProbeResult> {
  if (!isSupportedLocalPlatform(options.platform)) return markerResult('unknown');
  try {
    const platform = options.platform ?? process.platform;
    if (platform === 'linux') {
      const entries = await bounded((options.readdir ?? readdir)('/proc'));
      const pids = entries.filter((entry) => /^\d+$/.test(entry));
      const results = await bounded(Promise.all(pids.map(async (entry) => {
        try { return exactBootMarker((await linuxProcess(Number(entry), options)).argv, bootNonce); }
        catch (error) {
          if (error instanceof TargetProcessMissingError) return false;
          if (error instanceof ProcessIdentityUnavailableError && !exactBootMarker(error.argv, bootNonce)) return false;
          throw error;
        }
      })));
      return markerResult(results.includes(true) ? 'found' : 'none');
    }
    const { stdout } = await (options.execFile ?? execFile)('ps', ['-ww', '-axo', 'command='], PROCESS_LIST_EXEC_OPTIONS);
    return markerResult(stdout.toString().split('\n').some((line: string) => exactBootMarker(parseCommandLine(line.trim()), bootNonce)) ? 'found' : 'none');
  } catch (error) { return markerResult('unknown', markerQueryErrorReason(error)); }
}

export async function findExactDaemonProcess(bootNonce: string, options: ProcessIdentityProbeOptions = {}): Promise<MarkerProbe> {
  return (await findExactDaemonProcessDetailed(bootNonce, options)).status;
}
