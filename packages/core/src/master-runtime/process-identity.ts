import { dlopen, ptr, type Pointer } from 'bun:ffi';
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { posix, win32 } from 'node:path';
import { recordShutdownFailure, shutdownElapsedMs } from './shutdown-diagnostics';

const PROBE_TIMEOUT_MS = 5_000;
const EXEC_OPTIONS = { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024, windowsHide: true };
const PS_OPTIONS = { ...EXEC_OPTIONS, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } };
const MARKER_PREFIX = '--bungee-process-identity=';
const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WINDOWS_MISSING_EXIT = 3;

export type DarwinSysctlFn = (name: string) => Uint8Array;
export type ExecFileFn = (file: string, args: readonly string[], options: object) => Promise<{ stdout: string | Buffer }>;
export type ReadFileFn = (path: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
export type RealpathFn = (path: string) => Promise<string>;
export type ProcessLiveness = 'alive' | 'dead' | 'unknown';
export type LivenessFn = (pid: number) => Promise<ProcessLiveness>;

export type CapturedProcessIdentity = Readonly<{
  readonly pid: number;
  readonly startToken: string;
  readonly executable: string;
  readonly processInstanceId: string;
}>;

export type ProcessIdentityProbe = 'exact' | 'dead' | 'mismatch' | 'unknown';

export type ProcessIdentityDeps = Readonly<{
  readonly platform?: NodeJS.Platform;
  readonly execFile?: ExecFileFn;
  readonly darwinSysctl?: DarwinSysctlFn;
  readonly readFile?: ReadFileFn;
  readonly realpath?: RealpathFn;
  readonly liveness?: LivenessFn;
  /** Resolves the Windows PowerShell executable; injectable so units never touch the host. */
  readonly windowsPowerShell?: () => string;
}>;

export class ProcessIdentityMissingError extends Error {
  readonly name = 'ProcessIdentityMissingError';
  readonly code = 'process_identity_missing';
  constructor(pid: number) { super(`target process ${pid} is missing`); }
}

export class ProcessIdentityUnavailableError extends Error {
  readonly name = 'ProcessIdentityUnavailableError';
  readonly code = 'process_identity_unavailable';
  constructor(message: string, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }); }
}

type ProcessSample = Readonly<{
  readonly pid: number;
  readonly startToken: string;
  readonly executable: string;
  readonly argv: readonly string[];
}>;

const defaultExecFile = promisify(nodeExecFile) as unknown as ExecFileFn;
const defaultReadFile: ReadFileFn = async (path, encoding) => readFile(path, encoding ?? 'utf8');
const defaultRealpath: RealpathFn = async (path) => realpath(path);
const defaultLiveness: LivenessFn = async (pid) => {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return errorCode(error) === 'ESRCH' ? 'dead' : 'unknown'; }
};

function missing(pid: number): ProcessIdentityMissingError { return new ProcessIdentityMissingError(pid); }
function unavailable(message: string, cause?: unknown): ProcessIdentityUnavailableError { return new ProcessIdentityUnavailableError(message, cause); }
function errorCode(error: unknown): unknown { return (error as { readonly code?: unknown } | null | undefined)?.code; }

export function canonicalExecutable(value: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = (platform === 'win32' ? win32.normalize(value) : posix.normalize(value)).replaceAll('\\', '/');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseCommandLine(value: string): string[] {
  return value.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)?.map((part) =>
    part.length > 1 && ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'")))
      ? part.slice(1, -1) : part) ?? [];
}

function markerMatches(argv: readonly string[], processInstanceId: string): boolean {
  const marker = `${MARKER_PREFIX}${processInstanceId}`;
  return LOWERCASE_UUID.test(processInstanceId)
    && argv.filter((argument) => argument === marker).length === 1
    && argv.every((argument) => !argument.startsWith(MARKER_PREFIX) || argument === marker);
}

// /proc/PID/stat: "pid (comm) state ..." — comm may contain spaces/parens, so fields are
// counted after the last ')'. fields[0] is state (field 3), so starttime (field 22) is fields[19].
function parseLinuxStat(value: string): { pid: number; state: string; startToken: string } {
  const open = value.indexOf(' (');
  const end = value.lastIndexOf(')');
  const fields = end < 0 ? [] : value.slice(end + 2).trim().split(/\s+/);
  const pidText = open > 0 ? value.slice(0, open) : '';
  const pid = Number(pidText);
  const state = fields[0];
  const startToken = fields[19];
  if (!/^\d+$/.test(pidText) || !Number.isSafeInteger(pid) || end < open + 2 || value[end + 1] !== ' '
    || !state || !/^[A-Za-z]$/.test(state) || !startToken || !/^\d+$/.test(startToken)) {
    throw unavailable('process stat record was malformed');
  }
  return { pid, state, startToken };
}

async function linuxSnapshot(pid: number, deps: ProcessIdentityDeps): Promise<ProcessSample> {
  const read = deps.readFile ?? defaultReadFile;
  const resolve = deps.realpath ?? defaultRealpath;
  const readProc = async (name: string): Promise<string> => {
    try { return String(await read(`/proc/${pid}/${name}`, 'utf8')); }
    catch (error) {
      if (errorCode(error) === 'ENOENT') throw missing(pid);
      throw unavailable(`process record /proc/${pid}/${name} could not be read`, error);
    }
  };
  const stat = parseLinuxStat(await readProc('stat'));
  if (stat.pid !== pid) throw unavailable('process stat pid did not match requested pid');
  if (stat.state === 'Z') throw missing(pid);
  const argv = (await readProc('cmdline')).split('\0').filter((part) => part.length > 0);
  let executable: string;
  try { executable = await resolve(`/proc/${pid}/exe`); }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      // /proc/PID/exe can disappear while the process still exists (e.g. setuid binaries
      // hide it). Re-read and parse stat; only a same-instance zombie is exit evidence.
      let secondStatText: string;
      try { secondStatText = String(await read(`/proc/${pid}/stat`, 'utf8')); }
      catch (statError) {
        if (errorCode(statError) === 'ENOENT') throw missing(pid);
        throw unavailable(`process executable unresolved; firstState=${stat.state} firstStartToken=${stat.startToken} secondStat=read_failed:${String(errorCode(statError) ?? 'unknown')}`, statError);
      }
      let secondStat: ReturnType<typeof parseLinuxStat>;
      try { secondStat = parseLinuxStat(secondStatText); }
      catch (statError) {
        throw unavailable(`process executable unresolved; firstState=${stat.state} firstStartToken=${stat.startToken} secondStat=parse_failed`, statError);
      }
      if (secondStat.pid === pid && secondStat.state === 'Z' && secondStat.startToken === stat.startToken) throw missing(pid);
      throw unavailable(`process executable unresolved; firstState=${stat.state} firstStartToken=${stat.startToken} secondState=${secondStat.state} secondStartToken=${secondStat.startToken}`, error);
    }
    throw unavailable('process executable could not be resolved', error);
  }
  executable = executable.endsWith(' (deleted)') ? executable.slice(0, -' (deleted)'.length) : executable;
  return { pid, startToken: stat.startToken, executable, argv };
}

async function linuxSample(pid: number, deps: ProcessIdentityDeps): Promise<ProcessSample> {
  const first = await linuxSnapshot(pid, deps);
  const second = await linuxSnapshot(pid, deps);
  const consistent = first.startToken === second.startToken && first.executable === second.executable
    && first.argv.length === second.argv.length && first.argv.every((part, index) => part === second.argv[index]);
  if (!consistent) throw unavailable('process identity samples did not converge');
  return first;
}

/**
 * PowerShell 7 (pwsh) cold-starts far below Windows PowerShell 5.1; a replacement master
 * captures three processes in sequence, so the legacy shell's CIM cold start blows the
 * per-probe budget. Prefers pwsh when installed and falls back to powershell.exe.
 */
export function resolveWindowsPowerShell(
  programFiles: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string {
  if (programFiles !== undefined) {
    const pwsh = win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
    if (exists(pwsh)) return pwsh;
  }
  return 'powershell.exe';
}

const defaultWindowsPowerShell = (): string => resolveWindowsPowerShell(process.env.ProgramFiles);

let darwinSysctl: {
  readonly library: unknown;
  sysctlbyname(name: Pointer, output: Pointer, length: Pointer, input: null, inputLength: number): number;
} | undefined;

function defaultDarwinSysctl(name: string): Uint8Array {
  if (process.platform !== 'darwin' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
    throw unavailable('sysctlbyname requires a supported Darwin ABI');
  }
  if (darwinSysctl === undefined) {
    const library = dlopen('/usr/lib/libSystem.B.dylib', {
      sysctlbyname: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'u64'], returns: 'i32' },
    });
    darwinSysctl = { library, sysctlbyname: library.symbols.sysctlbyname };
  }
  const key = Buffer.from(`${name}\0`, 'utf8');
  const output = new Uint8Array(64);
  const size = new BigUint64Array([BigInt(output.byteLength)]);
  if (darwinSysctl.sysctlbyname(ptr(key), ptr(output), ptr(size), null, 0) !== 0) {
    throw unavailable(`sysctlbyname(${name}) failed`);
  }
  const actual = Number(size[0]);
  if (!Number.isSafeInteger(actual) || actual <= 0 || actual > output.byteLength) {
    throw unavailable(`sysctlbyname(${name}) returned invalid length`);
  }
  return output.subarray(0, actual);
}

/** Stable kernel boot identity shared by processes on the same host boot. */
export async function readKernelBootId(deps: ProcessIdentityDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'linux') {
    const read = deps.readFile ?? defaultReadFile;
    let value: string;
    try { value = String(await read('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); }
    catch (error) { throw unavailable('kernel boot identity could not be read', error); }
    if (!LOWERCASE_UUID.test(value)) throw unavailable('kernel boot identity was malformed');
    return `linux:${value}`;
  }
  if (platform === 'darwin') {
    let bytes: Uint8Array;
    try { bytes = (deps.darwinSysctl ?? defaultDarwinSysctl)('kern.boottime'); }
    catch (error) { throw unavailable('kernel boot identity could not be read', error); }
    // Darwin's 64-bit timeval uses an int64 seconds field and an int32 microseconds field.
    if (bytes.byteLength !== 16) throw unavailable('kernel boot identity was malformed');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sec = view.getBigInt64(0, true);
    const usec = view.getInt32(8, true);
    if (sec < 0n || usec < 0 || usec >= 1_000_000) throw unavailable('kernel boot identity was malformed');
    return `darwin:${sec}:${usec}`;
  }
  if (platform === 'win32') {
    const run = deps.execFile ?? defaultExecFile;
    const script = String.raw`$ErrorActionPreference='Stop'; $source=@'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)] public struct BungeeBootInfo { public Guid BootIdentifier; public int FirmwareType; public ulong BootFlags; }
public static class BungeeBootNative { [DllImport("ntdll.dll", EntryPoint="NtQuerySystemInformation")] public static extern int Query(int infoClass, out BungeeBootInfo info, int length, out int returnLength); }
'@; Add-Type -TypeDefinition $source -Language CSharp; $info=New-Object BungeeBootInfo; $length=0; $code=[BungeeBootNative]::Query(90,[ref]$info,32,[ref]$length); if($code -ne 0){exit 1}; [Console]::Out.Write($info.BootIdentifier.ToString('D').ToLowerInvariant())`;
    let output: string | Buffer;
    try {
      ({ stdout: output } = await run((deps.windowsPowerShell ?? defaultWindowsPowerShell)(),
        ['-NoProfile', '-NonInteractive', '-Command', script], EXEC_OPTIONS));
    } catch (error) { throw unavailable('kernel boot identity could not be read', error); }
    const value = output.toString().trim().toLowerCase();
    if (!LOWERCASE_UUID.test(value)) throw unavailable('kernel boot identity was malformed');
    return `win32:${value}`;
  }
  throw unavailable(`kernel boot identity is unsupported on ${platform}`);
}

/** Boot identity suitable for inferring process exit across host reboots. */
export async function readKernelBootSessionId(deps: ProcessIdentityDeps = {}): Promise<string> {
  if ((deps.platform ?? process.platform) !== 'darwin') return await readKernelBootId(deps);
  let bytes: Uint8Array;
  try {
    // Darwin updates kern.boottime when setting the wall clock.
    bytes = (deps.darwinSysctl ?? defaultDarwinSysctl)('kern.bootsessionuuid');
  } catch (error) { throw unavailable('kernel boot session identity could not be read', error); }
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const value = Buffer.from(bytes.subarray(0, end)).toString('utf8').trim().toLowerCase();
  if (!LOWERCASE_UUID.test(value) || value === '00000000-0000-0000-0000-000000000000') {
    throw unavailable('kernel boot session identity was malformed');
  }
  return `darwin:${value}`;
}

async function windowsSample(pid: number, deps: ProcessIdentityDeps): Promise<ProcessSample> {
  // A positive OS absence proof needs no PowerShell cold start. Live or uncertain
  // processes still require the complete identity query, including PID reuse checks.
  let dead = false;
  try { dead = (await (deps.liveness ?? defaultLiveness)(pid)) === 'dead'; }
  catch { /* An unavailable liveness check is not exit evidence. */ }
  if (dead) throw missing(pid);
  const run = deps.execFile ?? defaultExecFile;
  // ManagementObjectSearcher with a single-PID WQL WHERE clause: no CIM cmdlet machinery
  // and never a full-process scan; the missing process exits with WINDOWS_MISSING_EXIT.
  const script = `$ErrorActionPreference='Stop'; $s=[System.Management.ManagementObjectSearcher]::new('SELECT ProcessId,CreationDate,ExecutablePath,CommandLine FROM Win32_Process WHERE ProcessId=${pid}'); $p=$s.Get() | Select-Object -First 1; if($null -eq $p){exit ${WINDOWS_MISSING_EXIT}}; $p | Select-Object ProcessId,CreationDate,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
  let stdout: string | Buffer;
  try { ({ stdout } = await run((deps.windowsPowerShell ?? defaultWindowsPowerShell)(), ['-NoProfile', '-NonInteractive', '-Command', script], EXEC_OPTIONS)); }
  catch (error) {
    const code = errorCode(error);
    if (code === WINDOWS_MISSING_EXIT || code === String(WINDOWS_MISSING_EXIT)) throw missing(pid);
    throw unavailable('process query failed', error);
  }
  let record: unknown;
  try { record = JSON.parse(stdout.toString()); }
  catch { throw unavailable('process record was malformed'); }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw unavailable('process record was malformed');
  const { ProcessId, CreationDate, ExecutablePath, CommandLine } = record as Readonly<Record<string, unknown>>;
  if (typeof ProcessId !== 'number' || !Number.isSafeInteger(ProcessId)
    || typeof CreationDate !== 'string' || typeof ExecutablePath !== 'string' || typeof CommandLine !== 'string') {
    throw unavailable('process record was incomplete');
  }
  if (ProcessId !== pid) throw unavailable('process record did not match the requested pid');
  return { pid: ProcessId, startToken: CreationDate, executable: ExecutablePath, argv: parseCommandLine(CommandLine) };
}

// macOS hardened runners do not expose the binary argv API, so identity comes from
// /bin/ps for a single pid in the C locale — fixed-width lstart at line start is the
// start token, the command remainder restores marker argv by whitespace splitting (an
// argv element containing whitespace can therefore never match the marker: fail closed).
const DARWIN_PS_LINE = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
const DARWIN_PS = '/bin/ps';
const DARWIN_LSOF = '/usr/sbin/lsof';

/**
 * The main executable is the single lsof txt entry whose canonical basename equals the
 * kernel command name reported by `ps -o comm=` (comm may be a bare name or a full path).
 * Zero or multiple matches fail closed; dyld/dylib images fall out naturally because
 * their basenames differ, and no ordering is assumed.
 */
function matchMainExecutable(names: readonly string[], comm: string): string | null {
  if (comm.length === 0 || comm.includes('\n')) return null;
  const wanted = posix.basename(comm);
  const candidates = names.filter((path) => posix.basename(path) === wanted);
  return candidates.length === 1 ? candidates[0] : null;
}

async function darwinSample(pid: number, deps: ProcessIdentityDeps): Promise<ProcessSample> {
  const run = deps.execFile ?? defaultExecFile;
  // A failed query is only "dead" when liveness positively confirms it; otherwise unknown.
  const confirmDead = async (): Promise<boolean> => {
    try { return (await (deps.liveness ?? defaultLiveness)(pid)) === 'dead'; }
    catch { return false; }
  };
  let psStdout: string | Buffer;
  try {
    ({ stdout: psStdout } = await run(DARWIN_PS, ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], PS_OPTIONS));
  } catch (error) {
    if (await confirmDead()) throw missing(pid);
    throw unavailable('process query failed', error);
  }
  const line = psStdout.toString().trimEnd();
  const match = DARWIN_PS_LINE.exec(line);
  if (match === null) {
    if (line.length === 0 && await confirmDead()) throw missing(pid);
    throw unavailable('process start token was malformed');
  }
  // The kernel command name disambiguates the lsof txt list; both are single-pid, C-locale.
  let commStdout: string | Buffer;
  try {
    ({ stdout: commStdout } = await run(DARWIN_PS, ['-ww', '-p', String(pid), '-o', 'comm='], PS_OPTIONS));
  } catch (error) {
    if (await confirmDead()) throw missing(pid);
    throw unavailable('process query failed', error);
  }
  const comm = commStdout.toString().trim();
  let lsofStdout: string | Buffer;
  try {
    ({ stdout: lsofStdout } = await run(DARWIN_LSOF, ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], PS_OPTIONS));
  } catch (error) {
    if (await confirmDead()) throw missing(pid);
    throw unavailable('process query failed', error);
  }
  const names = lsofStdout.toString().split('\n')
    .filter((row) => row.startsWith('n') && row.length > 1)
    .map((row) => row.slice(1));
  const executable = matchMainExecutable(names, comm);
  if (executable === null) throw unavailable('main executable could not be identified');
  return {
    pid,
    startToken: match[1].replace(/\s+/g, ' '),
    executable,
    argv: match[2].trim().split(/\s+/).filter((part) => part.length > 0),
  };
}

async function sampleProcess(pid: number, deps: ProcessIdentityDeps): Promise<ProcessSample> {
  const platform = deps.platform ?? process.platform;
  const work = platform === 'linux' ? linuxSample(pid, deps)
    : platform === 'win32' ? windowsSample(pid, deps)
    : platform === 'darwin' ? darwinSample(pid, deps)
    : Promise.reject(unavailable('process identity sampling is unsupported on this platform'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unavailable('process identity sampling timed out')), PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

export async function captureProcessIdentity(pid: number, processInstanceId: string, deps: ProcessIdentityDeps = {}): Promise<CapturedProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !LOWERCASE_UUID.test(processInstanceId)) {
    throw new TypeError('invalid process identity request');
  }
  const sample = await sampleProcess(pid, deps);
  if (sample.pid !== pid || !markerMatches(sample.argv, processInstanceId)) {
    throw unavailable('captured process does not carry the requested identity marker');
  }
  return { pid: sample.pid, startToken: sample.startToken, executable: sample.executable, processInstanceId };
}

/** Read-only exit check for a signed descriptor left behind by a previous master. */
export async function probeProcessInstance(pid: number, processInstanceId: string, deps: ProcessIdentityDeps = {}): Promise<ProcessIdentityProbe> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !LOWERCASE_UUID.test(processInstanceId)) return 'unknown';
  try {
    const sample = await sampleProcess(pid, deps);
    return sample.pid === pid && markerMatches(sample.argv, processInstanceId) ? 'exact' : 'mismatch';
  } catch (error) {
    return error instanceof ProcessIdentityMissingError ? 'dead' : 'unknown';
  }
}

export async function probeProcessIdentity(expected: CapturedProcessIdentity, deps: ProcessIdentityDeps = {}): Promise<ProcessIdentityProbe> {
  if (!Number.isSafeInteger(expected.pid) || expected.pid <= 0 || !LOWERCASE_UUID.test(expected.processInstanceId)) return 'mismatch';
  const startedAt = performance.now();
  try {
    const actual = await sampleProcess(expected.pid, deps);
    const platform = deps.platform ?? process.platform;
    if (actual.pid !== expected.pid || actual.startToken !== expected.startToken
      || canonicalExecutable(actual.executable, platform) !== canonicalExecutable(expected.executable, platform)
      || !markerMatches(actual.argv, expected.processInstanceId)) return 'mismatch';
    return 'exact';
  } catch (error) {
    if (error instanceof ProcessIdentityMissingError) return 'dead';
    recordShutdownFailure('process_identity_probe', { pid: expected.pid, capturedIdentity: true, lastProbe: 'unknown', elapsedMs: shutdownElapsedMs(startedAt) }, error);
    return 'unknown';
  }
}
