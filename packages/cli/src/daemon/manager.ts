import fs from 'node:fs';
import { open } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { isIP } from 'node:net';
import {
  DAEMON_AUTHORIZATION_HEADER, DAEMON_BOOT_HEADER, DAEMON_INSTANCE_HEADER, DAEMON_PID_HEADER, DAEMON_SHUTDOWN_PATH,
  DAEMON_STATUS_PATH, DAEMON_UPDATES_PATH, type DaemonRuntimeStatus, type SystemUpdateStatus,
  encodeDaemonShutdownSecret, type DaemonMetadataArmed, type DaemonMetadataV1,
} from '@jeffusion/bungee-types';
import {
  DaemonFileError,
  createLaunchingDaemonMetadataFile,
  deleteDaemonMetadataAfterOwnerExit,
  deleteDaemonMetadataForLauncher,
  readDaemonMetadataFile,
  type DaemonFileOptions,
} from '@jeffusion/bungee-types/daemon-file';
import { ConfigPaths } from '../config/paths';
import { loadInstallEnvFile, mergeDaemonEnvironment } from '../config/env-file';
import { assertSupportedLocalPlatform } from '../config/platform';
import { readPluginSecretsKey, withPluginSecretsKey } from '../config/plugin-secrets-key';
import { BinaryManager } from '../binary/manager';
import { assertNoUpdate, requestUpdateStop, selectedVersion, UpdateStore } from '../../../core/src/updates/installation';
import { compareVersions, parseVersion } from '../../../core/src/updates/release';
import { createDaemonRuntime } from './runtime';
import {
  findExactDaemonProcessDetailed,
  probeDaemonProcess,
  type MarkerProbe,
  type MarkerProbeReason,
  type MarkerProbeResult,
  probeProcessAlive,
  type ProcessAliveProbe,
  type ProcessIdentity,
  type ProcessProbe,
  probeDaemonProcessUser,
  type ProcessUserProbe,
} from './process-identity';
import { forceStopDaemon } from './force-stop';

export type LaunchDescriptor = Readonly<{ executable: string; entrypoint: string | null }>;
export type DaemonStatus = Readonly<{
  running: boolean;
  pid?: number;
  state?: 'starting' | 'running' | 'stopping' | 'unknown';
  selectedVersion: string | null;
  runningVersion: string | null;
  managementUrl: string | null;
  proxyUrl: string | null;
  health: DaemonRuntimeStatus['health'] | null;
  configDir: string;
  logFile: string;
  errorLogFile: string;
}>;

export type StartOptions = {
  readonly workers?: string;
  readonly port?: string;
  /** Test/development-only direct Bun launch. It deliberately has no wrapper arguments. */
  readonly directLaunch?: LaunchDescriptor;
  readonly launchDescriptor?: LaunchDescriptor;
};

type SpawnedChild = {
  readonly pid?: number;
  readonly unref: () => void;
  readonly once?: (event: string, listener: (...args: any[]) => void) => void;
  readonly kill?: (signal?: NodeJS.Signals | number) => boolean;
};
export type DaemonSpawn = (executable: string, args: readonly string[], options: SpawnOptions) => SpawnedChild;
type ProcessControl = { readonly kill: (pid: number, signal: NodeJS.Signals | number) => void };
export type DaemonManagerDependencies = {
  readonly runtimeDirectory?: string;
  readonly dataDirectory?: string;
  readonly logsDirectory?: string;
  readonly configDirectory?: string;
  readonly logFile?: string;
  readonly errorLogFile?: string;
  readonly envFile?: string;
  readonly inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly readPluginSecretsKey?: (configDbPath: string) => Promise<string>;
  readonly directLaunch?: LaunchDescriptor;
  readonly launchDescriptor?: LaunchDescriptor;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly currentPid?: () => number;
  readonly probeProcess?: (pid: number, identity: ProcessIdentity, bootNonce: string) => Promise<ProcessProbe>;
  readonly probeCurrentUser?: (pid: number) => Promise<ProcessUserProbe>;
  readonly probePid?: (pid: number) => Promise<ProcessAliveProbe>;
  readonly findProcess?: (bootNonce: string) => Promise<MarkerProbe>;
  readonly findProcessDetailed?: (bootNonce: string) => Promise<MarkerProbeResult>;
  readonly httpRequest?: (url: string, init: RequestInit) => Promise<Response>;
  readonly forceStop?: (metadata: DaemonMetadataV1) => Promise<void>;
  readonly processPlatform?: NodeJS.Platform;
  readonly startupTimeoutMs?: number;
  readonly gracefulDeadlineMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly forceWaitMs?: number;
};

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

type ChildObservation = { readonly error: { readonly value: unknown } | null; readonly exited: boolean; readonly done: Promise<void> };
const MAX_SHUTDOWN_RESPONSE_BYTES = 512;
type OwnerGoneResult = Readonly<{
  status: 'gone' | 'present' | 'unknown';
  diagnostic: Readonly<{
    pid_probe: ProcessProbe;
    marker_probe: MarkerProbe | 'not_run';
    marker_reason: MarkerProbeReason | 'not_run';
    metadata: 'removed';
    attempt: number;
  }>;
}>;
type MetadataRemovalResult = 'removed' | 'not_removed';
const MAX_OWNER_GONE_DIAGNOSTIC_ATTEMPT = 999;

function ownerGoneDiagnosticText(diagnostic: OwnerGoneResult['diagnostic']): string {
  return `pid_probe=${diagnostic.pid_probe}, marker_probe=${diagnostic.marker_probe}, marker_reason=${diagnostic.marker_reason ?? 'null'}, metadata=removed, attempt=${diagnostic.attempt}`;
}
async function readShutdownResponse(response: Response, maximumBytes = MAX_SHUTDOWN_RESPONSE_BYTES): Promise<string> {
  if (response.body === null || response.body === undefined) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maximumBytes) throw new Error('control response is too large');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel('shutdown response too large');
        throw new Error('shutdown response is too large');
      }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function observeChild(child: SpawnedChild): ChildObservation {
  let error: { value: unknown } | null = null;
  let exited = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const settle = () => { exited = true; finish(); };
  child.once?.('error', (value: unknown) => { error = { value }; });
  child.once?.('exit', settle);
  child.once?.('close', settle);
  return { get error() { return error; }, get exited() { return exited; }, done };
}

function canonicalLaunchDescriptor(descriptor: LaunchDescriptor): LaunchDescriptor {
  if (!isAbsolute(descriptor.executable) || descriptor.executable.includes('\0')) {
    throw new Error('Daemon executable must be an absolute path');
  }
  let executable: string;
  try { executable = realpathSync.native(descriptor.executable); }
  catch (error) { throw new Error(`Daemon executable cannot be canonicalized: ${errorText(error)}`); }
  if (descriptor.entrypoint === null) return { executable, entrypoint: null };
  if (!/^bun(?:\.exe)?$/i.test(basename(executable))) throw new Error('Direct daemon executable must be Bun');
  if (!isAbsolute(descriptor.entrypoint) || descriptor.entrypoint.includes('\0')
    || !/\.(?:js|ts)$/i.test(descriptor.entrypoint)) {
    throw new Error('Direct daemon entrypoint must be an absolute .js or .ts file');
  }
  if (/^(?:run|watch|shell|exec|x|--watch|--hot|--smol)(?:$|[=:/\\])/i.test(descriptor.entrypoint)) {
    throw new Error('Daemon launch wrappers are not allowed');
  }
  try { return { executable, entrypoint: realpathSync.native(descriptor.entrypoint) }; }
  catch (error) { throw new Error(`Daemon entrypoint cannot be canonicalized: ${errorText(error)}`); }
}

export async function resolveCoreLaunchDescriptor(options: Pick<StartOptions, 'directLaunch' | 'launchDescriptor'> & { installIfMissing?: boolean; http?: typeof fetch } = {}): Promise<LaunchDescriptor> {
  const direct = options.directLaunch ?? options.launchDescriptor;
  if (direct !== undefined) return canonicalLaunchDescriptor(direct);
  const binaryPath = options.installIfMissing
    ? await BinaryManager.ensureInstalled({ http: options.http })
    : await BinaryManager.ensureBinary();
  try { return { executable: realpathSync.native(binaryPath), entrypoint: null }; }
  catch (error) { throw new Error(`Daemon executable cannot be canonicalized: ${errorText(error)}`); }
}

function listenerUrl(host: string, port: number): string {
  const address = isIP(host) === 6 ? `[${host}]` : host;
  return `http://${address}:${port}/`;
}

function parseRuntimeStatus(value: unknown): DaemonRuntimeStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid daemon status');
  const status = value as Record<string, unknown>;
  const port = (number: unknown): number => {
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || number > 65_535) throw new Error('Invalid daemon port');
    return number;
  };
  const host = (name: unknown, ipOnly: boolean): string => {
    if (typeof name === 'string' && (isIP(name) !== 0 || (!ipOnly && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?$/u.test(name)))) return name;
    throw new Error('Invalid daemon address');
  };
  if (typeof status.health !== 'object' || status.health === null || Array.isArray(status.health)) throw new Error('Invalid daemon health');
  const { live, management, data, degraded } = status.health as Record<string, unknown>;
  if (typeof live !== 'boolean' || typeof management !== 'boolean' || typeof data !== 'boolean' || typeof degraded !== 'boolean') {
    throw new Error('Invalid daemon health');
  }
  return {
    running_version: parseVersion(status.running_version),
    management_host: host(status.management_host, true), management_port: port(status.management_port),
    proxy_host: host(status.proxy_host, false), proxy_port: port(status.proxy_port),
    health: { live, management, data, degraded },
  };
}

function followLogs(path: string, lines: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const tail = spawn('tail', ['-f', '-n', String(lines), path], { stdio: 'inherit' });
    let interrupted = false;
    const stop = () => { interrupted = true; tail.kill('SIGTERM'); };
    const cleanup = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    tail.once('error', (error) => { cleanup(); reject(error); });
    tail.once('exit', (code, signal) => {
      cleanup();
      if (interrupted || code === 0) resolve();
      else reject(new Error(`tail failed (${code ?? signal})`));
    });
  });
}

export class DaemonManager {
  private configDir: string;
  private logFile: string;
  private errorLogFile: string;
  private readonly metadataFile: string;
  private readonly runtimeDirectory: string;
  private readonly processPlatform: NodeJS.Platform;
  private readonly dataDirectory: string;
  private readonly logsDirectory: string;
  private readonly envFile?: string;
  private readonly inheritedEnvironment: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly currentPid: () => number;
  private readonly probeProcess: (pid: number, identity: ProcessIdentity, bootNonce: string) => Promise<ProcessProbe>;
  private readonly probeCurrentUser: (pid: number) => Promise<ProcessUserProbe>;
  private readonly findProcess: (bootNonce: string) => Promise<MarkerProbe>;
  private readonly findProcessDetailed: (bootNonce: string) => Promise<MarkerProbeResult>;
  private readonly probePid: (pid: number) => Promise<ProcessAliveProbe>;
  private readonly injectedLaunch?: LaunchDescriptor;
  private readonly readSecretsKey: (configDbPath: string) => Promise<string>;
  private readonly httpRequest: (url: string, init: RequestInit) => Promise<Response>;
  private readonly forceStop: (metadata: DaemonMetadataV1) => Promise<void>;
  private readonly rpcTimeoutMs: number;
  private readonly forceWaitMs: number;
  private startTimeoutMs: number;
  private stopTimeoutMs = 30_000;

  constructor(
    private readonly spawnDaemon: DaemonSpawn = spawn,
    private readonly processControl: ProcessControl = { kill: (pid, signal) => process.kill(pid, signal) },
    dependencies: DaemonManagerDependencies = {},
  ) {
    this.processPlatform = dependencies.processPlatform ?? process.platform;
    assertSupportedLocalPlatform(this.processPlatform);
    this.configDir = dependencies.configDirectory ?? ConfigPaths.CONFIG_DIR;
    this.logFile = dependencies.logFile ?? ConfigPaths.LOG_FILE;
    this.errorLogFile = dependencies.errorLogFile ?? ConfigPaths.ERROR_LOG_FILE;
    this.runtimeDirectory = dependencies.runtimeDirectory ?? ConfigPaths.RUNTIME_DIR;
    this.dataDirectory = dependencies.dataDirectory ?? ConfigPaths.DATA_DIR;
    this.logsDirectory = dependencies.logsDirectory ?? ConfigPaths.LOGS_DIR;
    this.envFile = dependencies.envFile ?? (dependencies.inheritedEnvironment === undefined ? join(this.configDir, '.env') : undefined);
    this.inheritedEnvironment = dependencies.inheritedEnvironment ?? process.env;
    this.readSecretsKey = dependencies.readPluginSecretsKey ?? readPluginSecretsKey;
    this.metadataFile = join(this.runtimeDirectory, 'daemon.json');
    this.now = dependencies.now ?? (() => performance.now());
    this.sleep = dependencies.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.currentPid = dependencies.currentPid ?? (() => process.pid);
    const baseProbe = dependencies.probeProcess ?? ((pid, identity, bootNonce) => probeDaemonProcess(pid, identity, bootNonce, { platform: this.processPlatform }));
    this.probeCurrentUser = dependencies.probeCurrentUser
      ?? (dependencies.probeProcess === undefined ? (pid) => probeDaemonProcessUser(pid, { platform: this.processPlatform }) : async () => 'same');
    this.probeProcess = async (pid, identity, bootNonce) => {
      const probe = await baseProbe(pid, identity, bootNonce);
      if (probe !== 'exact') return probe;
      return await this.probeCurrentUser(pid) === 'same' ? 'exact' : 'unknown';
    };
    this.findProcessDetailed = dependencies.findProcessDetailed
      ?? (dependencies.findProcess === undefined
        ? (bootNonce) => findExactDaemonProcessDetailed(bootNonce, { platform: this.processPlatform })
        : async (bootNonce) => ({ status: await dependencies.findProcess!(bootNonce), reason: null }));
    this.findProcess = dependencies.findProcess ?? (async (bootNonce) => (await this.findProcessDetailed(bootNonce)).status);
    this.probePid = dependencies.probePid ?? (dependencies.probeProcess === undefined
      ? ((pid) => probeProcessAlive(pid, { platform: this.processPlatform }))
      : async (pid) => {
        try { this.processControl.kill(pid, 0); return 'alive'; }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          return code === 'ESRCH' ? 'dead' : code === 'EPERM' ? 'alive' : 'unknown';
        }
      });
    this.injectedLaunch = dependencies.directLaunch ?? dependencies.launchDescriptor;
    this.httpRequest = dependencies.httpRequest ?? ((url, init) => fetch(url, init));
    this.startTimeoutMs = dependencies.startupTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.startTimeoutMs) || this.startTimeoutMs <= 0) throw new Error('daemon startup timing is invalid');
    this.rpcTimeoutMs = dependencies.rpcTimeoutMs ?? 3_000;
    this.forceWaitMs = dependencies.forceWaitMs ?? 1_500;
    this.forceStop = dependencies.forceStop ?? ((metadata) => forceStopDaemon(metadata, {
      platform: this.processPlatform, probeProcess: this.probeProcess,
      kill: (pid, signal) => this.processControl.kill(pid, signal),
      now: this.now, sleep: this.sleep, forceWaitMs: this.forceWaitMs,
    }));
    if (!Number.isSafeInteger(this.rpcTimeoutMs) || this.rpcTimeoutMs <= 0
      || !Number.isSafeInteger(this.forceWaitMs) || this.forceWaitMs <= 0) throw new Error('daemon stop timing is invalid');
    if (dependencies.gracefulDeadlineMs !== undefined) this.stopTimeoutMs = dependencies.gracefulDeadlineMs;

    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.dataDirectory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.logsDirectory, { recursive: true, mode: 0o700 });
  }

  private fileOptions(): DaemonFileOptions {
    return { runtimeDirectory: this.runtimeDirectory };
  }

  async isRunning(): Promise<boolean> {
    return (await this.getPid()) !== null;
  }

  async getPid(): Promise<number | null> {
    try {
      const metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions());
      if (metadata.state === 'launching') return null;
      const probe = await this.probeProcess(metadata.pid, {
        executable: metadata.executable, entrypoint: metadata.entrypoint,
      }, metadata.boot_nonce);
      return probe === 'exact' ? metadata.pid : null;
    } catch { return null; }
  }

  private async pidAliveStatus(pid: number): Promise<ProcessAliveProbe> {
    return this.probePid(pid);
  }

  private async inspectExisting(): Promise<void> {
    let metadata: DaemonMetadataV1;
    try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
    catch (error) {
      if (!isMissing(error)) {
        // Invalid and permission-denied metadata are intentionally indistinguishable to start.
        throw new Error(`Cannot safely inspect daemon metadata: ${errorText(error)}`);
      }
      return;
    }

    if (metadata.state === 'launching') {
      const launcher = await this.pidAliveStatus(metadata.launcher_pid);
      if (launcher === 'alive') throw new Error('Bungee start is already in progress');
      if (launcher === 'unknown') throw new Error('Cannot safely inspect the existing daemon launcher');
      const marker = await this.findProcess(metadata.boot_nonce);
      if (marker === 'found' || marker === 'unknown') throw new Error('A daemon launch is owned by another process');
      await deleteDaemonMetadataAfterOwnerExit(this.metadataFile, {
        bootNonce: metadata.boot_nonce, state: 'launching', shutdownSecret: metadata.shutdown_secret,
      }, this.fileOptions());
      return;
    }

    const probe = await this.probeProcess(metadata.pid, {
      executable: metadata.executable, entrypoint: metadata.entrypoint,
    }, metadata.boot_nonce);
    if (probe === 'exact') throw new Error('Bungee is already running or starting');
    if (probe === 'unknown') throw new Error('Cannot safely inspect the existing Bungee process');
    await deleteDaemonMetadataAfterOwnerExit(this.metadataFile, {
      bootNonce: metadata.boot_nonce, state: metadata.state, shutdownSecret: metadata.shutdown_secret,
    }, this.fileOptions());
  }

  private async launchDescriptor(options: StartOptions): Promise<LaunchDescriptor> {
    return resolveCoreLaunchDescriptor({...options,launchDescriptor:options.launchDescriptor ?? this.injectedLaunch});
  }

  private async cleanupAfterChildExit(state: DaemonMetadataV1, childDead = false): Promise<void> {
    if (state.state === 'launching') {
      await deleteDaemonMetadataForLauncher(this.metadataFile, {
        bootNonce: state.boot_nonce, shutdownSecret: state.shutdown_secret,
      }, this.fileOptions()).catch(() => undefined);
      return;
    }
    const probe = childDead ? 'dead' : await this.probeProcess(state.pid, { executable: state.executable, entrypoint: state.entrypoint }, state.boot_nonce);
    if (probe === 'dead') {
      await deleteDaemonMetadataAfterOwnerExit(this.metadataFile, {
        bootNonce: state.boot_nonce, state: state.state, shutdownSecret: state.shutdown_secret,
      }, this.fileOptions());
    }
  }

  private async childIsGone(child: SpawnedChild, observation: ChildObservation): Promise<boolean> {
    if (observation.exited) return true;
    if (child.kill === undefined) return false;
    try { return child.kill(0) === false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }

  private async cleanupObservedChild(observation: ChildObservation): Promise<void> {
    let metadata: DaemonMetadataV1;
    try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
    catch { return; }
    if (observation.exited) await this.cleanupAfterChildExit(metadata, true);
  }

  private async terminateAfterDetachFailure(child: SpawnedChild, observation: ChildObservation): Promise<boolean> {
    if (child.kill === undefined) return false;
    try { child.kill('SIGTERM'); } catch { return false; }
    try {
      await Promise.race([observation.done, new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        timer.unref?.();
      })]);
    } catch { return false; }
    if (!observation.exited) return false;
    await this.cleanupObservedChild(observation);
    return true;
  }

  private async pollStartup(child: SpawnedChild, observation: ChildObservation, descriptor: LaunchDescriptor, bootNonce: string): Promise<Extract<DaemonMetadataV1, { state: 'armed' }>> {
    const deadline = this.now() + this.startTimeoutMs;
    while (this.now() < deadline) {
      if (observation.error !== null) {
        if (await this.childIsGone(child, observation)) {
          await this.cleanupObservedChild({ ...observation, exited: true });
          throw new Error('Daemon child failed before startup');
        }
        throw new Error('Daemon child reported an error; metadata retained');
      }
      let metadata: DaemonMetadataV1;
      try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
      catch (error) {
        if (error instanceof DaemonFileError && error.code === 'race') { await this.sleep(25); continue; }
        throw new Error(`Daemon startup metadata is unavailable: ${errorText(error)}`);
      }
      if (metadata.boot_nonce !== bootNonce) throw new Error('Daemon startup boot nonce was replaced');
      if (metadata.state === 'launching') {
        const probe = await this.probeProcess(child.pid!, descriptor, bootNonce);
        if (probe === 'dead' || observation.exited) { await this.cleanupAfterChildExit(metadata, observation.exited); throw new Error('Daemon child exited before takeover'); }
        if (probe === 'mismatch') throw new Error('Daemon child launch identity does not match');
      } else if (metadata.state === 'starting') {
        if (metadata.pid !== child.pid) throw new Error('Daemon startup PID does not match the spawned child');
        const probe = await this.probeProcess(metadata.pid, descriptor, bootNonce);
        if (probe === 'dead' || observation.exited) {
          await this.cleanupAfterChildExit(metadata, observation.exited);
          throw new Error('Daemon child exited during startup');
        }
        if (probe === 'mismatch') throw new Error('Daemon child launch identity does not match');
        if (probe === 'unknown') throw new Error('Daemon child identity could not be proven');
      } else if (metadata.state === 'armed') {
        if (metadata.pid !== child.pid) throw new Error('Daemon armed PID does not match the spawned child');
        const probe = await this.probeProcess(metadata.pid, descriptor, bootNonce);
        if (probe === 'dead' || observation.exited) { await this.cleanupAfterChildExit(metadata, observation.exited); throw new Error('Daemon child exited after arming'); }
        if (probe !== 'exact') throw new Error('Daemon armed process identity could not be proven');
        return metadata;
      } else {
        throw new Error(`Daemon metadata entered illegal state: ${metadata.state}`);
      }
      await this.sleep(25);
    }
    throw new Error(`Daemon did not become armed within ${this.startTimeoutMs / 1000} seconds; metadata retained`);
  }

  async start(options: StartOptions = {}): Promise<void> {
    assertNoUpdate(this.configDir);
    await this.inspectExisting();
    const runtime = createDaemonRuntime({
      dataDirectory: this.dataDirectory, logsDirectory: this.logsDirectory, workers: options.workers,
      port: options.port, inheritedEnvironment: this.envFile === undefined ? this.inheritedEnvironment
        : mergeDaemonEnvironment(loadInstallEnvFile(this.envFile), this.inheritedEnvironment),
    });
    const key = await this.readSecretsKey(runtime.env.BUNGEE_CONFIG_DB_PATH!);
    const descriptor = await this.launchDescriptor(options);
    const bootNonce = randomUUID().toLowerCase();
    const shutdownSecret = encodeDaemonShutdownSecret(randomBytes(32));
    const launching: DaemonMetadataV1 = {
      schema: 'bungee-daemon-metadata-v1', state: 'launching', launcher_pid: this.currentPid(), boot_nonce: bootNonce,
      executable: descriptor.executable, shutdown_secret: shutdownSecret, entrypoint: descriptor.entrypoint,
      pid: null, instance_id: null, management_host: null, management_port: null,
    };
    assertNoUpdate(this.configDir);
    try {
      await createLaunchingDaemonMetadataFile(this.metadataFile, launching, this.fileOptions());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        // The loser must inspect the winner's record; it never repairs or replaces it.
        await readDaemonMetadataFile(this.metadataFile, this.fileOptions());
        throw new Error('Bungee start lost ownership to a concurrent launcher');
      }
      throw error;
    }

    const env = {
      ...withPluginSecretsKey(runtime.env, key),
      ...((options.directLaunch ?? options.launchDescriptor ?? this.injectedLaunch) === undefined ? { BUNGEE_INSTALL_ROOT: this.configDir } : {}),
      BUNGEE_ROLE: 'master',
      BUNGEE_DAEMON_METADATA_PATH: this.metadataFile,
      BUNGEE_DAEMON_BOOT_NONCE: bootNonce,
      BUNGEE_DAEMON_SHUTDOWN_SECRET: shutdownSecret,
    };
    let logFd: number | undefined;
    let errorLogFd: number | undefined;
    let child: SpawnedChild;
    try {
      logFd = fs.openSync(this.logFile, 'a');
      errorLogFd = fs.openSync(this.errorLogFile, 'a');
      const args = descriptor.entrypoint === null
        ? [`--bungee-daemon-boot=${bootNonce}`, `--bungee-process-identity=${bootNonce}`]
        : [descriptor.entrypoint, `--bungee-daemon-boot=${bootNonce}`, `--bungee-process-identity=${bootNonce}`];
      child = this.spawnDaemon(descriptor.executable, args, {
        detached: true, stdio: ['ignore', logFd, errorLogFd], env, cwd: runtime.cwd,
      });
    } catch (error) {
      if (logFd !== undefined) try { fs.closeSync(logFd); } catch { /* best effort */ }
      if (errorLogFd !== undefined) try { fs.closeSync(errorLogFd); } catch { /* best effort */ }
      await deleteDaemonMetadataForLauncher(this.metadataFile, { bootNonce, shutdownSecret }, this.fileOptions()).catch(() => undefined);
      throw new Error(`Failed to spawn daemon: ${errorText(error)}`);
    }
    const observation = observeChild(child);
    try { if (logFd !== undefined) fs.closeSync(logFd); } catch { /* already closed */ }
    try { if (errorLogFd !== undefined) fs.closeSync(errorLogFd); } catch { /* already closed */ }
    if (child.pid === undefined) {
      await deleteDaemonMetadataForLauncher(this.metadataFile, { bootNonce, shutdownSecret }, this.fileOptions()).catch(() => undefined);
      throw new Error('Daemon process did not return a PID');
    }
    try {
      child.unref();
    } catch (error) {
      await this.terminateAfterDetachFailure(child, observation);
      throw new Error(`Failed to detach daemon: ${errorText(error)}`);
    }
    await this.pollStartup(child, observation, descriptor, bootNonce);
    console.log('✅ Bungee daemon started successfully');
    console.log(`📋 PID: ${child.pid}`);
    console.log(`💾 Data: ${this.dataDirectory}`);
    console.log(`📝 Logs: ${this.logFile}`);
  }

  private async removeDeadMetadata(metadata: DaemonMetadataV1): Promise<MetadataRemovalResult> {
    const deleted = await deleteDaemonMetadataAfterOwnerExit(this.metadataFile, {
      bootNonce: metadata.boot_nonce, state: metadata.state, shutdownSecret: metadata.shutdown_secret,
    }, this.fileOptions());
    if (!deleted) return 'not_removed';
    return 'removed';
  }

  private async ownerGoneAfterMetadataRemoval(metadata: DaemonMetadataV1, attempt = 1): Promise<OwnerGoneResult> {
    const boundedAttempt = Math.min(attempt, MAX_OWNER_GONE_DIAGNOSTIC_ATTEMPT);
    const pidProbe = metadata.pid === null ? 'dead' : await this.probeProcess(metadata.pid, {
      executable: metadata.executable, entrypoint: metadata.entrypoint,
    }, metadata.boot_nonce);
    if (pidProbe === 'exact') {
      return { status: 'present', diagnostic: { pid_probe: pidProbe, marker_probe: 'not_run', marker_reason: 'not_run', metadata: 'removed', attempt: boundedAttempt } };
    }
    if (pidProbe === 'unknown') {
      return { status: 'unknown', diagnostic: { pid_probe: pidProbe, marker_probe: 'not_run', marker_reason: 'not_run', metadata: 'removed', attempt: boundedAttempt } };
    }
    const marker = await this.findProcessDetailed(metadata.boot_nonce);
    if (marker.status === 'unknown') {
      return { status: 'unknown', diagnostic: { pid_probe: pidProbe, marker_probe: marker.status, marker_reason: marker.reason, metadata: 'removed', attempt: boundedAttempt } };
    }
    if (marker.status === 'found') {
      return { status: 'present', diagnostic: { pid_probe: pidProbe, marker_probe: marker.status, marker_reason: marker.reason, metadata: 'removed', attempt: boundedAttempt } };
    }
    return { status: 'gone', diagnostic: { pid_probe: pidProbe, marker_probe: marker.status, marker_reason: marker.reason, metadata: 'removed', attempt: boundedAttempt } };
  }

  private async waitForOwnerGoneAfterMetadataRemoval(metadata: DaemonMetadataV1, deadline: number): Promise<OwnerGoneResult> {
    let attempt = 1;
    let owner = await this.ownerGoneAfterMetadataRemoval(metadata, attempt++);
    while (owner.status !== 'gone' && this.now() < deadline) {
      await this.sleep(Math.min(50, Math.max(1, deadline - this.now())));
      owner = await this.ownerGoneAfterMetadataRemoval(metadata, attempt++);
    }
    return owner;
  }

  private ownerGoneFailure(owner: OwnerGoneResult): Error {
    const reason = owner.status === 'unknown'
      ? 'Cannot safely inspect the daemon after metadata removal'
      : 'Daemon metadata was removed before the old process exit was proven';
    return new Error(`${reason} (${ownerGoneDiagnosticText(owner.diagnostic)})`);
  }

  private async resolveFailedMetadataRemoval(metadata: DaemonMetadataV1, deadline: number): Promise<void> {
    try {
      const current = await readDaemonMetadataFile(this.metadataFile, this.fileOptions());
      if (current.boot_nonce !== metadata.boot_nonce) throw new Error('Daemon metadata boot was replaced while stopping');
      throw new Error('Cannot safely inspect daemon metadata after guarded delete');
    } catch (error) {
      if (!isMissing(error)) throw error;
      const owner = await this.waitForOwnerGoneAfterMetadataRemoval(metadata, deadline);
      if (owner.status === 'gone') return;
      throw this.ownerGoneFailure(owner);
    }
  }

  private async requestShutdown(metadata: Extract<DaemonMetadataV1, { state: 'armed' | 'stopping' }>, timeoutMs = this.rpcTimeoutMs): Promise<boolean> {
    if (metadata.management_host !== '127.0.0.1' || isIP(metadata.management_host) === 0 || !Number.isSafeInteger(metadata.management_port)
      || metadata.management_port < 1 || metadata.management_port > 65_535) throw new Error('Daemon master control endpoint is invalid');
    const host = metadata.management_host;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = this.httpRequest(`http://${host}:${metadata.management_port}${DAEMON_SHUTDOWN_PATH}`, {
      method: 'POST', body: null, signal: controller.signal,
      headers: {
        [DAEMON_AUTHORIZATION_HEADER]: `Bearer ${metadata.shutdown_secret}`,
        'content-length': '0',
        [DAEMON_BOOT_HEADER]: metadata.boot_nonce,
        [DAEMON_INSTANCE_HEADER]: metadata.instance_id,
        [DAEMON_PID_HEADER]: String(metadata.pid),
      },
    }).then(async (response) => ({ status: response.status, body: await readShutdownResponse(response) }));
    try {
      const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); });
      const result = await Promise.race([request, timeout]);
      if (result === null || result.status !== 202) return false;
      return result.body === JSON.stringify({ status: 'accepted', boot_nonce: metadata.boot_nonce, instance_id: metadata.instance_id, pid: metadata.pid });
    } catch { return false; }
    finally { if (timer !== undefined) clearTimeout(timer); controller.abort(); }
  }

  private async waitAfterForce(metadata: DaemonMetadataV1): Promise<void> {
    if (metadata.pid === null) throw new Error('Daemon PID is unavailable while stopping');
    const pid = metadata.pid;
    const deadline = this.now() + this.forceWaitMs;
    while (this.now() < deadline) {
      const probe = await this.probeProcess(pid, { executable: metadata.executable, entrypoint: metadata.entrypoint }, metadata.boot_nonce);
      if (probe === 'unknown') throw new Error('Daemon identity became unknown while stopping');
      if (probe !== 'exact') {
        if (await this.removeDeadMetadata(metadata) === 'not_removed') {
          await this.resolveFailedMetadataRemoval(metadata, deadline);
          return;
        }
        const owner = await this.waitForOwnerGoneAfterMetadataRemoval(metadata, deadline);
        if (owner.status === 'gone') return;
        throw this.ownerGoneFailure(owner);
      }
      await this.sleep(25);
    }
    throw new Error('Forced daemon stop did not prove process exit');
  }

  async stop(): Promise<void> {
    requestUpdateStop(this.configDir);
    const deadline = this.now() + this.stopTimeoutMs;
    let bootNonce: string | undefined;
    let lastOwner: DaemonMetadataV1 | undefined;
    let shutdownAccepted = false;
    let retryDelay = 100;
    let lastState: DaemonMetadataV1['state'] | undefined;
    let metadataRemovalAttempt = 0;
    const wait = async () => {
      const remaining = deadline - this.now();
      if (remaining <= 0) return;
      await this.sleep(Math.min(retryDelay, remaining));
      retryDelay = retryDelay === 100 ? 250 : 500;
    };
    while (this.now() < deadline) {
      let metadata: DaemonMetadataV1;
      try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
      catch (error) {
        if (isMissing(error)) {
          if (lastOwner !== undefined) {
            const owner = await this.ownerGoneAfterMetadataRemoval(lastOwner, ++metadataRemovalAttempt);
            if (owner.status === 'gone') { console.log('✅ Bungee daemon stopped successfully'); return; }
            await wait(); continue;
          }
          console.log('✅ Bungee daemon is already stopped');
          return;
        }
        if (error instanceof DaemonFileError && error.code === 'race') { await wait(); continue; }
        throw new Error(`Cannot safely inspect daemon metadata: ${errorText(error)}`);
      }
      bootNonce ??= metadata.boot_nonce;
      if (metadata.boot_nonce !== bootNonce) throw new Error('Daemon metadata boot was replaced while stopping');
      if (metadata.state !== lastState) { lastState = metadata.state; retryDelay = 100; }
      lastOwner = metadata;
      if (metadata.state === 'launching') {
        const launcher = await this.pidAliveStatus(metadata.launcher_pid);
        if (launcher === 'alive') { await wait(); continue; }
        if (launcher === 'unknown') throw new Error('Cannot safely inspect the daemon launcher');
        const marker = await this.findProcess(metadata.boot_nonce);
        if (marker === 'none') {
          if (await this.removeDeadMetadata(metadata) === 'not_removed') { await wait(); continue; }
          const owner = await this.ownerGoneAfterMetadataRemoval(metadata, ++metadataRemovalAttempt);
          if (owner.status === 'gone') { console.log('✅ Bungee daemon was not running'); return; }
        }
        await wait(); continue;
      }
      const probe = await this.probeProcess(metadata.pid, { executable: metadata.executable, entrypoint: metadata.entrypoint }, metadata.boot_nonce);
      if (probe === 'unknown') {
        if (!shutdownAccepted) throw new Error('Cannot safely inspect the daemon process');
        await wait();
        continue;
      }
      if (probe !== 'exact') {
        if (await this.removeDeadMetadata(metadata) === 'not_removed') { await wait(); continue; }
        const owner = await this.ownerGoneAfterMetadataRemoval(metadata, ++metadataRemovalAttempt);
        if (owner.status === 'gone') { console.log('✅ Bungee daemon was not running'); return; }
        await wait(); continue;
      }
      if (metadata.state === 'starting') { await wait(); continue; }
      if (!shutdownAccepted) {
        shutdownAccepted = await this.requestShutdown(metadata, Math.min(this.rpcTimeoutMs, Math.max(1, deadline - this.now())));
        if (shutdownAccepted) retryDelay = 100;
      }
      await wait();
    }

    let metadata: DaemonMetadataV1;
    try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
    catch (error) {
      if (isMissing(error)) {
        if (lastOwner !== undefined) {
          const owner = await this.ownerGoneAfterMetadataRemoval(lastOwner, ++metadataRemovalAttempt);
          if (owner.status === 'gone') { console.log('✅ Bungee daemon stopped successfully'); return; }
          throw this.ownerGoneFailure(owner);
        }
        throw new Error('Daemon metadata was removed before the old process exit was proven');
      }
      throw new Error(`Cannot safely inspect daemon metadata: ${errorText(error)}`);
    }
    if (bootNonce !== undefined && metadata.boot_nonce !== bootNonce) throw new Error('Daemon metadata boot was replaced before force stop');
    bootNonce ??= metadata.boot_nonce;
    if (metadata.state === 'launching') throw new Error('Daemon is still launching; force stop is unavailable');
    const probe = await this.probeProcess(metadata.pid, { executable: metadata.executable, entrypoint: metadata.entrypoint }, metadata.boot_nonce);
    if (probe === 'unknown') throw new Error('Cannot safely force stop an unknown daemon process');
    if (probe !== 'exact') {
      const removalDeadline = this.now() + this.forceWaitMs;
      if (await this.removeDeadMetadata(metadata) === 'not_removed') {
        await this.resolveFailedMetadataRemoval(metadata, removalDeadline);
        return;
      }
      const owner = await this.waitForOwnerGoneAfterMetadataRemoval(metadata, removalDeadline);
      if (owner.status === 'gone') return;
      throw this.ownerGoneFailure(owner);
    }
    await this.forceStop(metadata);
    await this.waitAfterForce(metadata);
  }

  async restart(options: StartOptions = {}): Promise<void> {
    console.log('🔄 Restarting Bungee daemon...');
    await this.stop();
    await this.start(options);
  }

  async upgrade(options: { force?: boolean } = {}): Promise<void> {
    let metadata: DaemonMetadataV1;
    try { metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions()); }
    catch (error) {
      if (!isMissing(error)) throw error;
      await this.inspectExisting();
      await BinaryManager.upgrade(options);
      return;
    }
    if (metadata.state !== 'armed') throw new Error('Daemon is not ready for an upgrade');
    if (await this.probeProcess(metadata.pid, { executable: metadata.executable, entrypoint: metadata.entrypoint }, metadata.boot_nonce) !== 'exact') {
      throw new Error('Cannot safely identify the running daemon');
    }
    const control = async (owner: DaemonMetadataV1, method: string, suffix = '', body?: unknown): Promise<SystemUpdateStatus> => {
      if (owner.state !== 'armed') throw new Error('Daemon is not ready');
      return this.withControlTimeout(20_000, async (signal) => {
        const response = await this.httpRequest(`http://127.0.0.1:${owner.management_port}${DAEMON_UPDATES_PATH}${suffix}`, {
          method, headers: {
            [DAEMON_AUTHORIZATION_HEADER]: `Bearer ${owner.shutdown_secret}`,
            [DAEMON_BOOT_HEADER]: owner.boot_nonce, [DAEMON_INSTANCE_HEADER]: owner.instance_id,
            [DAEMON_PID_HEADER]: String(owner.pid), 'content-type': 'application/json',
          }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: 'error',
        });
        const result = JSON.parse(await readShutdownResponse(response, 16_384));
        if (!response.ok) throw new Error(result.error ?? `Update control HTTP ${response.status}`);
        if (typeof result.running_version !== 'string' || !('operation' in result)) throw new Error('Invalid update status');
        return result;
      });
    };
    const status = await control(metadata, 'POST', '/check', {});
    if (status.check_error || !status.latest) throw new Error(status.check_error ?? 'release_check_failed');
    if (compareVersions(status.latest.version, status.running_version) < 0
      || (status.latest.version === status.running_version && !options.force)) {
      console.log(`Bungee ${status.running_version} is already up to date.`); return;
    }
    const id = randomUUID();
    console.log(`Upgrading Bungee ${status.running_version} → ${status.latest.version}; the running instance will restart.`);
    try {
      await control(metadata, 'POST', '', { operation_id: id, current_version: status.running_version,
        target_version: status.latest.version, force: options.force });
    } catch (error) {
      // A lost acknowledgement is not permission to submit another upgrade.
      const result = await control(metadata, 'GET').catch(() => null);
      if (result && result.operation?.id !== id) throw error;
    }
    const deadline = this.now() + 600_000;
    while (this.now() < deadline) {
      try {
        const recorded = new UpdateStore(this.configDir).read(id);
        if (recorded?.phase === 'failed' || recorded?.phase === 'cancelled') throw Object.assign(new Error(recorded.error ?? recorded.phase), { terminal: true });
        metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions());
        const result = await control(metadata, 'GET');
        const operation = result.operation;
        if (operation?.id === id) {
          if (operation.phase === 'succeeded') {
            if (result.running_version !== status.latest.version) throw new Error('Running version did not match the upgrade');
            console.log(`Bungee ${result.running_version} is ready.`); return;
          }
          if (operation.phase === 'failed' || operation.phase === 'cancelled') throw Object.assign(new Error(operation.error ?? operation.phase), { terminal: true });
        }
      } catch (error) { if ((error as {terminal?:boolean}).terminal) throw error; }
      await this.sleep(250);
    }
    throw new Error('Upgrade result is unknown; inspect the instance before another upgrade');
  }

  private async withControlTimeout<T>(milliseconds: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Daemon control request timed out')), milliseconds);
    });
    try { return await Promise.race([operation(controller.signal), timeout]); }
    finally { clearTimeout(timer); controller.abort(); }
  }

  private async getRuntimeStatus(metadata: DaemonMetadataArmed): Promise<DaemonRuntimeStatus | null> {
    try {
      return await this.withControlTimeout(2_000, async (signal) => {
        const response = await this.httpRequest(`http://127.0.0.1:${metadata.management_port}${DAEMON_STATUS_PATH}`, {
          method: 'GET', redirect: 'error', signal, headers: {
            [DAEMON_AUTHORIZATION_HEADER]: `Bearer ${metadata.shutdown_secret}`,
            [DAEMON_BOOT_HEADER]: metadata.boot_nonce,
            [DAEMON_INSTANCE_HEADER]: metadata.instance_id,
            [DAEMON_PID_HEADER]: String(metadata.pid),
          },
        });
        if (response.status !== 200) { await response.body?.cancel(); return null; }
        return parseRuntimeStatus(JSON.parse(await readShutdownResponse(response)));
      });
    } catch { return null; }
  }

  async getStatus(): Promise<DaemonStatus> {
    let selected: string | null = null;
    try { selected = selectedVersion(this.configDir); } catch { /* unavailable, not process evidence */ }
    const paths = { configDir: this.configDir, logFile: this.logFile, errorLogFile: this.errorLogFile };
    const unavailable = { ...paths, selectedVersion: selected, runningVersion: null, managementUrl: null, proxyUrl: null, health: null };
    try {
      const metadata = await readDaemonMetadataFile(this.metadataFile, this.fileOptions());
      if (metadata.state === 'launching') return { ...unavailable, running: false, state: 'starting' };
      const probe = await this.probeProcess(metadata.pid, {
        executable: metadata.executable, entrypoint: metadata.entrypoint,
      }, metadata.boot_nonce);
      if (probe === 'unknown') return { ...unavailable, running: false, state: 'unknown' };
      if (probe !== 'exact') return { ...unavailable, running: false, state: metadata.state === 'stopping' ? 'stopping' : 'unknown' };
      if (metadata.state !== 'armed') return { ...unavailable, running: true, pid: metadata.pid, state: metadata.state };
      const details = await this.getRuntimeStatus(metadata);
      return {
        ...unavailable, running: true, pid: metadata.pid, state: 'running',
        ...(details === null ? {} : {
          runningVersion: details.running_version,
          managementUrl: listenerUrl(details.management_host, details.management_port),
          proxyUrl: listenerUrl(details.proxy_host, details.proxy_port),
          health: details.health,
        }),
      };
    } catch (error) {
      return { ...unavailable, running: false, ...(isMissing(error) ? {} : { state: 'unknown' }) };
    }
  }

  async getLogs(lines = 50, follow = false, options: { error?: boolean } = {}): Promise<void> {
    if (!Number.isSafeInteger(lines) || lines < 1) throw new Error('Log line count must be a positive safe integer');
    const target = options.error ? this.errorLogFile : this.logFile;
    if (follow) {
      if (!fs.existsSync(target)) { console.log('No logs found. Make sure Bungee is running or has been started.'); return; }
      await followLogs(target, lines);
      return;
    }
    const file = await open(target, 'r').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (file === null) { console.log('No logs found. Make sure Bungee is running or has been started.'); return; }
    try {
      const { size } = await file.stat();
      const chunks: Buffer[] = [];
      let offset = size;
      let remaining = lines;
      const floor = Math.max(0, size - 2 * 1024 * 1024);
      while (offset > floor) {
        const length = Math.min(64 * 1024, offset - floor);
        const chunk = Buffer.allocUnsafe(length);
        offset -= length;
        for (let read = 0; read < length;) {
          const { bytesRead } = await file.read(chunk, read, length - read, offset + read);
          if (bytesRead === 0) throw new Error('Log file changed while reading');
          read += bytesRead;
        }
        for (let i = length - 1; i >= 0; i--) {
          if (chunk[i] === 0x0a && offset + i !== size - 1 && --remaining === 0) {
            chunks.push(chunk.subarray(i + 1));
            process.stdout.write(Buffer.concat(chunks.reverse()));
            return;
          }
        }
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks.reverse());
      let start = 0;
      if (floor > 0) {
        console.error('Log output truncated at 2 MiB');
        while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
      }
      process.stdout.write(bytes.subarray(start));
    } finally { await file.close(); }
  }
}
