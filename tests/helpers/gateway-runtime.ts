import {initializePluginStateFixture} from './plugin-state-fixture';
import { ConfigRepository } from '../../packages/core/src/config-storage';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DAEMON_PROCESS_IDENTITY_MARKER_PREFIX } from '@jeffusion/bungee-types';
import { DaemonManager } from '../../packages/cli/src/daemon/manager';
import { initializePluginSecretsKey } from '../../packages/cli/src/config/plugin-secrets-key';
import { captureProcessIdentity, probeProcessIdentity, type CapturedProcessIdentity } from '../../packages/core/src/master-runtime/process-identity';
import { discoverIngressIdentity } from '../../packages/core/src/ingress/supervision-http';
import { makeCanonicalTempDir } from './canonical-temp';
import {
  claimTestPortBlock,
  ensureTestPortBlockClosed,
  makeTestPortBlock,
  quarantineTestPortBlock,
  releaseTestPortBlock,
  type TestPortBlock,
} from './test-port-block-broker';

const CORE_ENTRY = resolve(import.meta.dir, '../../packages/core/dist/main.js');
const DIST_PLUGINS = resolve(import.meta.dir, '../../packages/core/dist/plugins');
const SETUP_TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

export type GatewayFixture = Readonly<{
  root: string;
  configDbPath: string;
  accessDbPath: string;
  pluginsPath: string;
  pluginSecretsKey: string;
}>;

export type PortLease = Readonly<{ base: number; block: TestPortBlock }>;
export type OwnedWorker = Readonly<{ pid: number; workerInstanceId: string; identity?: CapturedProcessIdentity }>;
export type OwnedMaster = {
  readonly child: ChildProcess;
  readonly output: string[];
  readonly workers: Map<string, OwnedWorker>;
  ingress?: OwnedWorker;
  readonly shutdown?: () => Promise<void>;
  readonly diagnostics?: () => Promise<string>;
  readonly shutdownEvidence?: () => Promise<unknown>;
  workerInventoryComplete: boolean;
};

const ingressByFixture = new WeakMap<GatewayFixture, OwnedWorker>();
export type StopOwnedMasterOptions = Readonly<{ graceTimeoutMs?: number; forceTimeoutMs?: number }>;
export type GatewayMasterStartupState = { attempted: boolean; master?: OwnedMaster; errors: unknown[] };

export class OwnedMasterShutdownError extends Error {
  constructor(message: string, readonly workersVerifiedExited: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OwnedMasterShutdownError';
  }
}

async function listenPort(port?: number): Promise<ReturnType<typeof Bun.serve>> {
  return Bun.serve({ hostname: '127.0.0.1', port: port ?? 0, fetch: () => new Response('reserved') });
}

export async function reservePortBlock(): Promise<PortLease> {
  for (;;) {
    const first = await listenPort();
    const base = first.port;
    let second: ReturnType<typeof Bun.serve> | undefined;
    let third: ReturnType<typeof Bun.serve> | undefined;
    let fourth: ReturnType<typeof Bun.serve> | undefined;
    if (base === undefined || base < 1 || base > 65_531) {
      await first.stop(true);
      continue;
    }
    const block = makeTestPortBlock(base);
    try {
      second = await listenPort(base + 1);
      third = await listenPort(base + 2);
      fourth = await listenPort(base + 3);
      if (!claimTestPortBlock(block)) throw new Error('test port block already claimed');
      await Promise.all([first.stop(true), second.stop(true), third.stop(true), fourth.stop(true)]);
      await ensureTestPortBlockClosed(block);
      return { base, block };
    } catch (error) {
      await Promise.allSettled([first.stop(true), second?.stop(true), third?.stop(true), fourth?.stop(true)]
        .filter((pending): pending is Promise<void> => pending !== undefined));
      quarantineTestPortBlock(block);
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
      throw error;
    }
  }
}

export async function releasePortBlock(lease: PortLease): Promise<void> {
  try {
    await ensureTestPortBlockClosed(lease.block);
  } catch (error) {
    quarantineTestPortBlock(lease.block);
    throw error;
  }
  if (!releaseTestPortBlock(lease.block)) throw new Error('test port lease was not active');
}

export function quarantinePortBlock(lease: PortLease): void {
  quarantineTestPortBlock(lease.block);
}

export type GatewayFixtureOptions = Readonly<{
  prefix: string;
  plugins: readonly string[];
  preparePlugins?: (pluginsPath: string) => Promise<void>;
}>;

export async function createGatewayFixture(options: GatewayFixtureOptions): Promise<GatewayFixture> {
  const root = makeCanonicalTempDir(options.prefix, { daemonSafe: true });
  try {
    const pluginsPath = join(root, 'data', 'plugins');
    await Promise.all([
      mkdir(pluginsPath, { recursive: true }),
      mkdir(join(root, 'data'), { recursive: true }),
      mkdir(join(root, 'logs'), { recursive: true }),
      mkdir(join(root, '.bungee', 'run'), { recursive: true }),
    ]);
    for (const name of options.plugins) {
      await cp(join(DIST_PLUGINS, name), join(pluginsPath, name), { recursive: true, errorOnExist: true });
    }
    await options.preparePlugins?.(pluginsPath);
    await writeFile(join(root, 'config.json'), '{invalid json', 'utf8');
    const repository = ConfigRepository.open(join(root, 'data', 'bungee.db'));
    repository.close();
    await initializePluginStateFixture(join(root, 'data', 'bungee.db'));
    return {
      root,
      configDbPath: join(root, 'data', 'bungee.db'),
      accessDbPath: join(root, 'logs', 'access.db'),
      pluginsPath,
      pluginSecretsKey: randomBytes(32).toString('base64'),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function spawnMaster(
  fixture: GatewayFixture,
  lease: PortLease,
  onSpawn?: (master: OwnedMaster) => void,
  logLevel: 'error' | 'debug' = 'error',
): Promise<OwnedMaster> {
  await initializePluginSecretsKey(fixture.configDbPath, fixture.pluginSecretsKey);
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'LANG', 'LC_ALL', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ComSpec', 'ProgramFiles']) {
    if (process.env[name] !== undefined) safeEnv[name] = process.env[name];
  }
  const runtimeDirectory = join(fixture.root, '.bungee', 'run');
  const dataDirectory = join(fixture.root, 'data');
  const logsDirectory = join(fixture.root, 'logs');
  const configDirectory = join(fixture.root, '.bungee');
  const logFile = join(configDirectory, 'bungee.log');
  const errorLogFile = join(configDirectory, 'bungee.error.log');
  const environment = {
      ...safeEnv,
      HOME: fixture.root,
      USERPROFILE: fixture.root,
      BUNGEE_CONFIG_DB_PATH: fixture.configDbPath,
      BUNGEE_ACCESS_DB_PATH: fixture.accessDbPath,
      BUNGEE_INCLUDE_SYSTEM_PLUGINS: 'false',
      BUNGEE_PLUGIN_SECRETS_KEY: fixture.pluginSecretsKey,
      BUNGEE_MANAGEMENT_HOST: '127.0.0.1',
      BUNGEE_MANAGEMENT_PORT: String(lease.base),
      BUNGEE_MASTER_CONTROL_PORT: String(lease.block.ports[3]),
      BUNGEE_INGRESS_SUPERVISION_PORT: String(lease.block.ports[2]),
      BUNGEE_FILE_LOG_DIR: logsDirectory,
      CONFIG_PATH: join(fixture.root, 'config.json'),
      HOST: '127.0.0.1',
      PORT: String(lease.block.ports[1]),
      WORKER_COUNT: '2',
      PLUGINS_DIR: fixture.pluginsPath,
      LOG_LEVEL: logLevel,
    };
  const owned: { child?: ChildProcess } = {};
  const output: string[] = [];
  let masterHandle: OwnedMaster | undefined;
  const manager = new DaemonManager((executable, args, options) => {
    owned.child = spawn(executable, [...args], options);
    owned.child.once('error', (error) => output.push(`master-spawn-error ${error.name}:${error.message}`));
    owned.child.once('exit', (code, signal) => output.push(`master-exit code=${String(code)} signal=${String(signal)}`));
    masterHandle = {
      child: owned.child,
      output,
      workers: new Map(),
      ingress: ingressByFixture.get(fixture),
      workerInventoryComplete: false,
      shutdown: () => manager.stop(),
      shutdownEvidence: async () => {
        try {
          const metadata = JSON.parse(await readFile(join(runtimeDirectory, 'daemon.json'), 'utf8'));
          return { state: metadata.state, pid: metadata.pid, boot_nonce: metadata.boot_nonce };
        } catch (error) { return { metadataError: errorMessage(error) }; }
      },
      diagnostics: async () => {
        const appLogs = await readdir(logsDirectory).catch(() => []);
        const paths = [logFile, errorLogFile, ...appLogs.filter((name) => /(?:error|stderr|stdout|\.log)/i.test(name)).map((name) => join(logsDirectory, name))];
        const chunks = await Promise.all(paths.map(async (path) => {
          try {
            const text = await readFile(path, 'utf8');
            return scrub(`${path.slice(fixture.root.length + 1)}:\n${text}`, fixture).slice(-8_192);
          } catch { return ''; }
        }));
        return chunks.filter(Boolean).join('\n').slice(-24_576);
      },
    };
    onSpawn?.(masterHandle);
    return owned.child;
  }, undefined, {
    runtimeDirectory, dataDirectory, logsDirectory, configDirectory,
    pidFile: join(configDirectory, 'bungee.pid'), logFile, errorLogFile,
    directLaunch: { executable: process.execPath, entrypoint: CORE_ENTRY },
    inheritedEnvironment: environment,
  });
  try { await manager.start({ workers: '2' }); }
  catch (error) {
    const diagnostics = await masterHandle?.diagnostics?.() ?? '';
    const summary = scrub(`${errorMessage(error)}; evidenceRoot=${fixture.root}; ${output.join(' ')}; diagnostics=${diagnostics}`, fixture);
    throw new Error(summary.slice(-24_576));
  }
  if (masterHandle === undefined) throw new Error('daemon manager did not spawn the master');
  return masterHandle;
}

export async function startTrackedGatewayMaster(
  state: GatewayMasterStartupState,
  fixture: GatewayFixture,
  lease: PortLease,
  launch: typeof spawnMaster = spawnMaster,
): Promise<OwnedMaster> {
  state.attempted = true;
  state.master = undefined;
  try {
    return await launch(fixture, lease, (owned) => { state.master = owned; });
  } catch (error) {
    state.errors.push(error);
    throw error;
  }
}

export function runtimeFailureSummary(body: { revision?: number; workers?: Array<{ pid?: number; worker_instance_id?: string; boot_nonce?: string; revision?: number }>; health?: unknown; publication?: unknown; error?: string }) {
  return { revision: body.revision, workers: body.workers?.map(worker => ({ pid: worker.pid,
    worker_instance_id: worker.worker_instance_id, boot_nonce: worker.boot_nonce, revision: worker.revision })),
    health: body.health, publication: body.publication, error: body.error };
}

async function readinessFailure(master: OwnedMaster, fixture: GatewayFixture, error: unknown, evidence: unknown): Promise<Error> {
  const diagnostics = await master.diagnostics?.() ?? master.output.join('');
  const summary = scrub(`${errorMessage(error)}; master exit=${master.child.exitCode ?? master.child.signalCode ?? 'running'}; diagnostics=${diagnostics}`, fixture);
  return new Error(`readiness=${scrub(JSON.stringify(evidence), fixture)}; ${summary.slice(-24_576)}`, { cause: error });
}

export async function waitForManagementHealth(master: OwnedMaster, port: number, fixture: GatewayFixture) {
  let stage = 'health';
  let lastHealth: unknown;
  let lastError: unknown;
  try {
    await waitUntil(async () => {
    if (master.child.exitCode !== null || master.child.signalCode !== null) {
      throw new Error('master exited before health');
    }
    try {
      stage = 'health fetch';
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
      stage = 'health JSON';
      const health = await response.json() as {live?: boolean; management?: boolean};
      lastHealth = { status: response.status, live: health.live, management: health.management };
      return response.status === 200 && health.live === true && health.management === true;
    } catch (error) { lastError = { stage, message: errorMessage(error) }; return false; }
    }, 'management health did not become ready', SETUP_TIMEOUT_MS);
    // Capture the exact ingress owner before worker inventory: a later worker failure
    // must not leave a recoverable ingress process untracked.
    stage = 'ingress identity';
    master.ingress = await captureOwnedIngress(master, port, fixture);
    return { health: lastHealth, lastError };
  } catch (error) {
    throw await readinessFailure(master, fixture, error, { stage, health: lastHealth, lastError,
      ingress: master.ingress, capturedWorkers: [...master.workers.values()] });
  }
}

export async function waitForHealth(master: OwnedMaster, port: number, fixture: GatewayFixture): Promise<void> {
  const { health: lastHealth, lastError: managementError } = await waitForManagementHealth(master, port, fixture);
  let stage = 'runtime fetch';
  let lastRuntime: unknown;
  let lastError: unknown = managementError;
  try {
    await waitUntil(async () => {
    if (master.child.exitCode !== null || master.child.signalCode !== null) {
      throw new Error('master exited before its worker inventory was captured');
    }
    try {
      stage = 'runtime fetch';
      const response = await fetch(`http://127.0.0.1:${port}/api/config/runtime`, {
        signal: AbortSignal.timeout(500),
      });
      stage = 'runtime JSON';
      const body = await response.json() as Parameters<typeof runtimeFailureSummary>[0];
      lastRuntime = { status: response.status, ...runtimeFailureSummary(body) };
      if (!response.ok) return false;
      stage = 'worker shape';
      if (body.workers?.length !== 2 || body.workers.some((worker) => !Number.isSafeInteger(worker.pid)
        || typeof worker.worker_instance_id !== 'string')) return false;
      stage = 'OS identity capture';
      await recordOwnedWorkers(master, body.workers.map((worker) => ({
        pid: worker.pid!, worker_instance_id: worker.worker_instance_id!,
      })));
      master.workerInventoryComplete = true;
      return true;
    } catch (error) { lastError = { stage, message: errorMessage(error) }; return false; }
    }, 'master did not expose two workers with process identities', SETUP_TIMEOUT_MS);
  } catch (error) {
    throw await readinessFailure(master, fixture, error, { stage, health: lastHealth, runtime: lastRuntime, lastError,
      ingress: master.ingress, capturedWorkers: [...master.workers.values()] });
  }
}

export async function recordOwnedWorkers(
  master: OwnedMaster,
  workers: readonly { readonly pid: number; readonly worker_instance_id: string }[],
): Promise<void> {
  for (const worker of workers) {
    if (!Number.isSafeInteger(worker.pid) || worker.pid <= 0 || !/^[0-9a-f-]{36}$/.test(worker.worker_instance_id)) {
      throw new Error('runtime returned an invalid worker PID or instance ID');
    }
    const identity = await captureProcessIdentity(worker.pid, worker.worker_instance_id);
    master.workers.set(worker.worker_instance_id, { pid: worker.pid, workerInstanceId: worker.worker_instance_id, identity });
  }
  if (master.workers.size < 2) throw new Error('owned worker inventory is incomplete');
  master.workerInventoryComplete = true;
}

async function captureOwnedIngress(
  master: OwnedMaster,
  managementPort: number,
  fixture: GatewayFixture,
): Promise<OwnedWorker> {
  // Port block layout: management, public, ingress supervision, master control.
  const identity = await discoverIngressIdentity(`http://127.0.0.1:${managementPort + 2}`, fetch, 5_000);
  const existing = master.ingress;
  if (existing !== undefined) {
    if (existing.identity === undefined) throw new Error('owned ingress identity is unavailable');
    const probe = await probeProcessIdentity(existing.identity);
    if (probe === 'unknown') throw new Error('owned ingress identity could not be inspected');
    if (existing.workerInstanceId === identity.process_instance_id && probe === 'exact') {
      ingressByFixture.set(fixture, existing);
      return existing;
    }
    if (probe === 'exact') {
      throw new Error('fixture has multiple exact-owned ingress processes; refusing ambiguous cleanup');
    }
  }
  const masterPid = master.child.pid;
  if (masterPid === undefined) throw new Error('master PID is unavailable for ingress ownership capture');
  // Inventory only the marked ingress so transient siblings cannot invalidate its ownership capture.
  const marker = `${DAEMON_PROCESS_IDENTITY_MARKER_PREFIX}${identity.process_instance_id}`;
  const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { timeout: 5_000 });
  const matches: number[] = [];
  for (const line of stdout.split('\n')) {
    const [pid, ppid, ...command] = line.trim().split(/\s+/);
    if (Number(ppid) === masterPid && command.includes(marker)) matches.push(Number(pid));
  }
  if (matches.length !== 1) throw new Error('expected exactly one marked ingress child of the master');
  const captured = await captureProcessIdentity(matches[0]!, identity.process_instance_id);
  if (await realpath(captured.executable) !== await realpath(process.execPath)) {
    throw new Error('marked ingress is not running the fixture executable');
  }
  const owned: OwnedWorker = {
    pid: captured.pid,
    workerInstanceId: identity.process_instance_id,
    identity: captured,
  };
  ingressByFixture.set(fixture, owned);
  return owned;
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = SETUP_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try { if (await predicate()) return; }
    catch (error) {
      lastError = error;
      if (error instanceof Error && error.message.startsWith('master exited')) throw error;
    }
    await Bun.sleep(15);
  }
  throw new Error(`${message}${lastError === undefined ? '' : `: ${String(lastError)}`}`);
}

export async function stopOwnedMaster(master: OwnedMaster, options: StopOwnedMasterOptions = {}): Promise<void> {
  let masterFailure: unknown;
  try {
    await stopOwnedMasterProcess(master, options);
  } catch (error) {
    const evidence = await shutdownFailureEvidence(master);
    if (error instanceof Error) {
      error.message = `shutdown=${JSON.stringify(evidence)}; ${error.message}`;
      masterFailure = error;
    } else masterFailure = new Error(`shutdown=${JSON.stringify(evidence)}; ${errorMessage(error)}`, { cause: error });
  }
  let ingressFailure: unknown;
  try {
    await stopOwnedIngress(master, options);
  } catch (error) {
    ingressFailure = new Error(`shutdown=${JSON.stringify(await shutdownFailureEvidence(master))}; ${errorMessage(error)}`, { cause: error });
  }
  if (masterFailure === undefined) {
    if (ingressFailure !== undefined) {
      throw new OwnedMasterShutdownError(`owned ingress cleanup failed: ${errorMessage(ingressFailure)}`, false, { cause: ingressFailure });
    }
    return;
  }
  if (ingressFailure !== undefined) {
    throw new OwnedMasterShutdownError(
      `${errorMessage(masterFailure)}; owned ingress cleanup also failed: ${errorMessage(ingressFailure)}`,
      false,
      { cause: masterFailure },
    );
  }
  throw masterFailure;
}

async function shutdownFailureEvidence(master: OwnedMaster) {
  const held = [...master.workers.values(), ...(master.ingress ? [master.ingress] : [])];
  return { exitCode: master.child.exitCode, signalCode: master.child.signalCode,
    daemon: await master.shutdownEvidence?.().catch(error => ({ error: errorMessage(error) })),
    workerInventoryComplete: master.workerInventoryComplete,
    processes: await Promise.all(held.map(async worker => ({ ...worker,
      probe: worker.identity ? await probeProcessIdentity(worker.identity).catch(error => `error: ${errorMessage(error)}`) : 'unavailable' }))) };
}

async function stopOwnedMasterProcess(master: OwnedMaster, options: StopOwnedMasterOptions = {}): Promise<void> {
  const child = master.child;
  const graceTimeoutMs = options.graceTimeoutMs ?? 15_000;
  const forceTimeoutMs = options.forceTimeoutMs ?? 5_000;
  let forcedAfterTimeout = false;
  if (child.exitCode === null && child.signalCode === null) {
    if (master.shutdown === undefined) throw new OwnedMasterShutdownError('owned master has no authenticated shutdown action; evidence must be retained', false);
    await master.shutdown();
  }
  try {
    await waitUntil(async () => child.exitCode !== null || child.signalCode !== null,
      'master did not exit after SIGTERM', graceTimeoutMs);
  } catch {
    forcedAfterTimeout = true;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    try {
      await waitUntil(async () => child.exitCode !== null || child.signalCode !== null,
        'owned master did not exit after SIGKILL', forceTimeoutMs);
    } catch (error) {
      throw new OwnedMasterShutdownError('owned master remained alive after bounded SIGKILL; temporary evidence must be retained', false, { cause: error });
    }
  }

  let workersVerifiedExited = false;
  try {
    await waitForOwnedWorkersExited(master, graceTimeoutMs);
    workersVerifiedExited = true;
  } catch (error) {
    throw new OwnedMasterShutdownError(
      `owned workers could not be confirmed exited or identity-mismatched; temporary evidence must be retained: ${errorMessage(error)}`,
      false,
      { cause: error },
    );
  }

  if (forcedAfterTimeout) {
    throw new OwnedMasterShutdownError(
      `master exceeded graceful shutdown deadline and required SIGKILL (exitCode=${child.exitCode}, signalCode=${child.signalCode}); workersVerifiedExited=${workersVerifiedExited}`,
      workersVerifiedExited,
    );
  }
  if (child.exitCode !== 0 || child.signalCode !== null) {
    throw new OwnedMasterShutdownError(
      `master graceful shutdown failed (exitCode=${child.exitCode}, signalCode=${child.signalCode}); workersVerifiedExited=${workersVerifiedExited}; diagnostics=${await master.diagnostics?.() ?? master.output.join('')}`,
      workersVerifiedExited,
    );
  }
}

type WorkerProcessIdentity = 'gone' | 'different' | 'same' | 'unknown';

async function inspectWorkerIdentity(worker: OwnedWorker): Promise<WorkerProcessIdentity> {
  if (worker.identity === undefined) return 'unknown';
  const result = await probeProcessIdentity(worker.identity);
  return result === 'dead' ? 'gone' : result === 'mismatch' ? 'different' : result === 'exact' ? 'same' : 'unknown';
}

async function stopOwnedIngress(master: OwnedMaster, options: StopOwnedMasterOptions): Promise<void> {
  const ingress = master.ingress;
  if (ingress === undefined) return;
  const initial = await inspectWorkerIdentity(ingress);
  if (initial === 'gone' || initial === 'different') return;
  if (initial === 'unknown') {
    throw new OwnedMasterShutdownError('owned ingress identity could not be inspected; temporary evidence must be retained', false);
  }
  try {
    process.kill(ingress.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw new OwnedMasterShutdownError(`owned ingress SIGTERM failed: ${errorMessage(error)}`, false, { cause: error });
  }
  const deadline = Date.now() + (options.graceTimeoutMs ?? 15_000);
  let pollMs = 10;
  for (;;) {
    const state = await inspectWorkerIdentity(ingress);
    if (state === 'gone' || state === 'different') return;
    if (state === 'unknown') {
      throw new OwnedMasterShutdownError('owned ingress identity could not be inspected after SIGTERM', false);
    }
    if (Date.now() >= deadline) {
      throw new OwnedMasterShutdownError(
        `owned ingress process identity still matches after SIGTERM: ${ingress.pid}/${ingress.workerInstanceId}`,
        false,
      );
    }
    await Bun.sleep(pollMs);
    pollMs = Math.min(50, pollMs * 2);
  }
}

async function waitForOwnedWorkersExited(master: OwnedMaster, timeoutMs: number): Promise<void> {
  if (!master.workerInventoryComplete || master.workers.size < 2) {
    throw new Error('worker inventory was never authoritatively captured');
  }
  const deadline = Date.now() + timeoutMs;
  let pollMs = 10;
  for (;;) {
    const states = await Promise.all([...master.workers.values()].map(async (worker) => ({
      worker,
      state: await inspectWorkerIdentity(worker),
    })));
    const unknown = states.filter(({ state }) => state === 'unknown');
    if (unknown.length) throw new Error(`cannot inspect owned worker PID(s): ${unknown.map(({ worker }) => worker.pid).join(',')}`);
    if (states.every(({ state }) => state === 'gone' || state === 'different')) return;
    if (Date.now() >= deadline) {
      const remaining = states.filter(({ state }) => state === 'same').map(({ worker }) => `${worker.pid}/${worker.workerInstanceId}`);
      throw new Error(`owned worker process identity still matches after shutdown: ${remaining.join(',')}`);
    }
    await Bun.sleep(pollMs);
    pollMs = Math.min(50, pollMs * 2);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function cleanupGatewayFixture(
  fixture: GatewayFixture,
  proof: Readonly<{ startupAttempted: boolean; master?: OwnedMaster; shutdownVerified: boolean; portsVerifiedClosed: boolean }> = {
    startupAttempted: false, shutdownVerified: true, portsVerifiedClosed: true,
  },
): Promise<boolean> {
  const masterVerified = proof.shutdownVerified && proof.master !== undefined
    && proof.master.child.exitCode === 0 && proof.master.child.signalCode === null
    && proof.master.workerInventoryComplete && proof.master.workers.size >= 2;
  if (proof.startupAttempted && (!masterVerified || !proof.portsVerifiedClosed)) return false;
  await rm(fixture.root, { recursive: true, force: true });
  return true;
}

export function scrub(value: string, fixture: GatewayFixture): string {
  return value.split(fixture.pluginSecretsKey).join('[REDACTED_PLUGIN_KEY]');
}

export function safeGatewayError(error: unknown, fixture: GatewayFixture, maxLength = 8_192): string {
  return scrub(errorMessage(error), fixture).slice(0, maxLength);
}

export async function requestJson(url: string, init: RequestInit, fixture: GatewayFixture): Promise<{
  response: Response; body: unknown; text: string;
}> {
  const startedAt = performance.now();
  const signal = init.signal ?? AbortSignal.timeout(5_000);
  let stage = 'response headers';
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, signal });
    stage = `response body (status=${response.status})`;
    text = await response.text();
  } catch (error) {
    // Exclude query strings, headers and bodies: these may contain credentials.
    throw new Error(`gateway HTTP ${init.method ?? 'GET'} ${new URL(url).pathname} failed during ${stage}; elapsedMs=${Math.round(performance.now() - startedAt)}; aborted=${signal.aborted}; ${safeGatewayError(error, fixture)}`);
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!response.ok && new URL(url).pathname === '/api/config') {
    throw new Error(`config API ${response.status}: ${scrub(text, fixture)}`);
  }
  return { response, body, text };
}
