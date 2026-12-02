import {initializeManagementAccount, prepareManagementInitialization} from '../helpers/management-initialization';
import {buildPluginManifestCatalog} from '../../packages/core/src/plugin-manifest-catalog';
import {initializePluginStateFixture} from '../helpers/plugin-state-fixture';
import { ConfigRepository } from '../../packages/core/src/config-storage';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile, cp } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import {
  DAEMON_AUTHORIZATION_HEADER, DAEMON_BOOT_HEADER, DAEMON_INSTANCE_HEADER, DAEMON_PID_HEADER,
  DAEMON_SHUTDOWN_PATH,
} from '@jeffusion/bungee-types';
import { readDaemonMetadataFile } from '../../packages/types/src/daemon-file';
import type { DaemonMetadataState } from '../../packages/types/src/daemon-control';
import { DaemonManager } from '../../packages/cli/src/daemon/manager';
import { initializePluginSecretsKey } from '../../packages/cli/src/config/plugin-secrets-key';
import { probeDaemonProcess } from '../../packages/cli/src/daemon/process-identity';
import { createMemoryWindowsAcl } from '../helpers/daemon-fixture';
import {
  deriveSupervisionProcessKey, deriveWorkerSupervisionSeed, deriveWorkerSupervisionCredential,
  parseWorkerDescriptor, signWorkerDescriptor, type WorkerDescriptor, type WorkerDescriptorBody,
} from '../../packages/core/src/supervision';
import { probeProcessInstance } from '../../packages/core/src/master-runtime/process-identity';
import { armProcessLifetimeGuard } from '../../packages/core/src/supervision/process-lifetime-guard';
import { IngressControllerClient } from '../../packages/core/src/ingress/supervision-http';
import { makeCanonicalTempDir } from '../helpers/canonical-temp';
import {
  FIXTURE_PUBLICATION_POLICY, FIXTURE_PUBLICATION_WAIT_MS, FIXTURE_STARTUP_WAIT_MS,
  waitForFixturePublication,
} from '../helpers/publication-fixture';
import {
  claimTestPortBlock, ensureTestPortBlockClosed, makeTestPortBlock, releaseTestPortBlock,
  quarantineTestPortBlock, testPortBlockOverlapsClaimed, type TestPortBlock,
} from '../helpers/test-port-block-broker';

const CORE_ENTRY = resolve(import.meta.dir, '../../packages/core/dist/main.js');
const childOutput = new WeakMap<ChildProcess, string[]>();

type Fixture = Readonly<{ root: string; dbPath: string; accessDbPath: string; configPath: string; pluginsPath: string; controlAuditPath: string; tlsCertPath: string }>;
type PortLease = Readonly<{ base: number; block: TestPortBlock }>;
type ChildExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;
type SpawnRecord = Readonly<{ child: ChildProcess; executable: string; args: readonly string[] }>;
type DaemonHarness = Readonly<{
  manager: DaemonManager;
  spawned: SpawnRecord[];
  metadataPath: string;
  runtime: string;
  logFiles: readonly string[];
  diagnoseExit(child: ChildProcess, role: 'A.second' | 'C.single', preStopExited: boolean): Promise<void>;
}>;

async function reservePortBlock(): Promise<PortLease> {
  for (;;) {
    const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reserved') });
    const base = first.port;
    let second: ReturnType<typeof Bun.serve> | undefined;
    let third: ReturnType<typeof Bun.serve> | undefined;
    let fourth: ReturnType<typeof Bun.serve> | undefined;
    if (base === undefined || base < 1 || base > 65_531) {
      await first.stop(true);
      continue;
    }
    const block = makeTestPortBlock(base);
    if (testPortBlockOverlapsClaimed(block)) {
      await first.stop(true);
      continue;
    }
    try {
      second = Bun.serve({ hostname: '127.0.0.1', port: base + 1, fetch: () => new Response('reserved') });
      third = Bun.serve({ hostname: '127.0.0.1', port: base + 2, fetch: () => new Response('reserved') });
      fourth = Bun.serve({ hostname: '127.0.0.1', port: base + 3, fetch: () => new Response('reserved') });
      if (!claimTestPortBlock(block)) throw new Error('port block is already reserved');
      await Promise.all([first.stop(true), second.stop(true), third.stop(true), fourth.stop(true)]);
      await ensureTestPortBlockClosed(block);
       return { base, block };
    } catch (error) {
      await Promise.allSettled([first.stop(true), second?.stop(true), third?.stop(true), fourth?.stop(true)].filter((value): value is Promise<void> => value !== undefined));
       quarantineTestPortBlock(block);
       if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
       throw error;
    }
  }
}

async function makeFixture(root: string, name: string, credentialPort: number): Promise<Fixture> {
  const fixtureRoot = join(root, name);
  const pluginsPath = join(fixtureRoot, 'data', 'plugins');
  const pluginPath = join(pluginsPath, 'canonical-plugin');
  const configPath = join(fixtureRoot, 'invalid-config.json');
  const dbPath = join(fixtureRoot, 'data', 'bungee.db');
  const accessDbPath = join(fixtureRoot, 'custom', 'access.db');
  const controlAuditPath = join(fixtureRoot, 'control-rpc.log');
  const tlsCertPath = join(root, 'tls', 'cert.pem');
  await mkdir(pluginPath, { recursive: true });
  await mkdir(join(fixtureRoot, 'data'), { recursive: true });
  await mkdir(join(fixtureRoot, 'custom'), { recursive: true });
  await writeFile(configPath, '{invalid json', 'utf8');
  const credentialContract = { id: 'canonical.credentials.v1', version: 1, methods: {
    getCredential: { kind: 'command', input: { type: 'object', properties: {} },
      output: { type: 'object', properties: { version: { type: 'number', integer: true, minimum: 1 },
        expiresAt: { type: 'number' }, headers: { type: 'record', values: { type: 'string' }, maxEntries: 16 } } },
      purposes: ['attempt'], timeoutMs: 15_000,
      command: { deduplication: 'none', resultRetentionMs: null, quotaBytes: 65_536, maxResultBytes: 65_536 } },
  } };
  await writeFile(join(pluginPath, 'manifest.json'), JSON.stringify({
    name: 'canonical-plugin', version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin', main: 'index.js',
    capabilities: ['hooks', 'api', 'controlPlane', 'dynamicRuntimeLoad'], uiExtensionMode: 'none', engines: { bungee: '^6.0.0' },
    builtin: false, control: { entry: 'control.js', rpc: [{ name: 'getCredential', access: 'bound-attempt' }] }, ingress: { entry: 'ingress.js' },
    services: { provides: [{ id: credentialContract.id, version: 1, process: 'control', kind: 'rpc' }],
      consumes: [{ plugin: 'canonical-plugin', id: credentialContract.id, version: 1, process: 'worker', kind: 'rpc' }] },
    contributes: { api: [
      { path: '/accounts', methods: ['GET'], handler: 'listAccounts', execution: 'control' },
      { path: '/accounts/draft', methods: ['POST'], handler: 'createDraft', execution: 'control' },
    ], upstreamSources: [{ id: 'canonical', label: 'Canonical', listAccounts: 'listAccounts', createDraft: 'createDraft', credentialPolicy: {
      allowedOrigins: [`https://127.0.0.1:${credentialPort}`], allowedRequests: [{ pathname: '/managed-proxy', methods: ['GET'] }], allowedHeaderNames: ['x-canonical-token'],
    } }] }, configSchema: [], metadata: { name: 'canonical-plugin', description: 'canonical', icon: 'test' },
  }));
  await writeFile(join(pluginPath, 'index.js'), `import { existsSync } from 'node:fs';
export default class CanonicalPlugin {
  static name = 'canonical-plugin'; static version = '1.0.0'; static controlRpcContract = ${JSON.stringify(credentialContract)};
  bodyRequirements() { return { request: 'none' }; }
  register() {
    if (existsSync(${JSON.stringify(join(fixtureRoot, 'reject-worker-start'))})) throw new Error('fixture rejects candidate worker');
  }
};`);
  await writeFile(join(pluginPath, 'control.js'), `import { appendFileSync } from 'node:fs';
 const contract = ${JSON.stringify(credentialContract)};
 export default { supportsOnlinePreparation: true, createControl(context) {
  const getCredential = async () => {
    appendFileSync(${JSON.stringify(controlAuditPath)}, 'rpc:' + process.pid + '\\n');
    return { version: 1, expiresAt: Date.now() + 60000, headers: { 'x-canonical-token': 'canonical' } };
  };
  return { api: [
  { path: '/accounts', methods: ['GET'], handler: 'listAccounts', invoke: async () => ({ accounts: [] }) },
  { path: '/accounts/draft', methods: ['POST'], handler: 'createDraft', invoke: async () => ({}) },
], rpc: [{ name: 'getCredential', handler: 'getCredential', invoke: getCredential }],
 policy: () => ({ version: 0, value: null }),
 start() { context.services.rpc.publish(contract, { getCredential }); }, dispose() {} }; } };
`);
  await writeFile(join(pluginPath, 'ingress.js'), `import { existsSync } from 'node:fs';
export function createIngress() {
  if (existsSync(${JSON.stringify(join(fixtureRoot, 'reject-ingress-prepare'))})) throw new Error('fixture rejects ingress preparation');
  return { bodyRequirements: () => ({ request: 'none' }), plan: () => ({}) };
}`);
  const repository = ConfigRepository.open(dbPath);
  repository.close();
  await initializePluginStateFixture(dbPath);
  return { root: fixtureRoot, dbPath, accessDbPath, configPath, pluginsPath, controlAuditPath, tlsCertPath };
}

async function createTlsUpstream(root: string, marker: () => string): Promise<ReturnType<typeof Bun.serve>> {
  const tlsRoot = join(root, 'tls');
  await mkdir(tlsRoot, { recursive: true });
  const keyPath = join(tlsRoot, 'key.pem');
  const certPath = join(tlsRoot, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  return Bun.serve({
    hostname: '127.0.0.1', port: 0,
    tls: { key: await readFile(keyPath, 'utf8'), cert: await readFile(certPath, 'utf8') },
    fetch: (request) => request.headers.get('x-canonical-token') === 'canonical'
      ? new Response(marker(), { status: 200 })
      : new Response('unauthorized', { status: 401 }),
  });
}

async function assertTlsRequiresTrust(url: string): Promise<void> {
  const environment = withoutTlsEnvironment();
  const child = spawn(process.execPath, ['-e', `fetch(process.argv.at(-1)).then(() => console.log('TLS_UNEXPECTED_SUCCESS')).catch((error) => console.log(error instanceof Error && /certificate|tls|self-signed|verify/i.test(error.message) ? 'TLS_UNTRUSTED' : 'TLS_OTHER_ERROR'), process.argv[1])`, url], {
    env: environment, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  await childExit(child);
  expect(output.trim()).toBe('TLS_UNTRUSTED');
}

function withoutTlsEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.NODE_EXTRA_CA_CERTS;
  delete environment.NODE_TLS_REJECT_UNAUTHORIZED;
  return environment;
}

function childExit(child: ChildProcess): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise((resolveExit) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null) => resolveExit({ code, signal });
    child.once('exit', finish);
    child.once('close', () => finish(child.exitCode, child.signalCode));
  });
}

async function stopChild(child: ChildProcess): Promise<ChildExit> {
  if (child.exitCode === null && child.signalCode === null) child.kill();
  return childExit(child);
}

type PollOptions = Readonly<{ timeoutMs?: number; signal?: AbortSignal }>;
// Finish inside the test's timeout: Bun does not cancel an async test body when it
// times out. Every polling request and sleep must share this cancellation signal.
async function waitUntil(predicate: (signal: AbortSignal) => Promise<boolean>, message: string, options: PollOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = options.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, options.signal]);
  try {
    for (;;) {
      signal.throwIfAborted();
      const ready = await predicate(signal);
      signal.throwIfAborted();
      if (ready) return;
      await sleep(50, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`${message} (${deadline.signal.aborted ? 'deadline exceeded' : 'cancelled'})`);
    throw error;
  } finally { clearTimeout(timer); }
}

async function waitForHealth(port: number, child: ChildProcess): Promise<void> {
  await waitUntil(async (signal) => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`core exited before health: ${child.exitCode ?? child.signalCode}\n${childOutput.get(child)?.join('') ?? ''}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(250)]) });
      const health = await response.json() as {live?: boolean; management?: boolean};
      return response.status === 200 && health.live === true && health.management === true;
    } catch { return false; }
  }, 'management health did not become ready');
}

async function closePorts(lease: PortLease): Promise<void> {
  // TCP probes are bounded and remain independent of later tests' fetch mocks.
  await ensureTestPortBlockClosed(lease.block);
}

async function cleanupUnownedCoreSetup(
  root: string,
  lease: PortLease | undefined,
  upstream: ReturnType<typeof Bun.serve> | undefined,
  managedUpstream?: ReturnType<typeof Bun.serve>,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  try { if (upstream !== undefined) await upstream.stop(true); } catch (error) { errors.push(error); }
  try { if (managedUpstream !== undefined) await managedUpstream.stop(true); } catch (error) { errors.push(error); }
  if (lease !== undefined) {
    try { await closePorts(lease); } catch (error) { quarantineTestPortBlock(lease.block); errors.push(error); }
    try {
      if (!releaseTestPortBlock(lease.block)) errors.push(new Error('canonical core setup port lease was not active'));
    } catch (error) { errors.push(error); }
  }
  try { await rm(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
  return errors;
}

async function createUnownedCoreSetup(
  root: string,
  reserve: () => Promise<PortLease> = reservePortBlock,
  marker: () => string = () => 'A',
): Promise<Readonly<{
  lease: PortLease;
  upstream: ReturnType<typeof Bun.serve>;
  managedUpstream: ReturnType<typeof Bun.serve>;
  fixture: Fixture;
  daemon: DaemonHarness;
}>> {
  let lease: PortLease | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let managedUpstream: ReturnType<typeof Bun.serve> | undefined;
  try {
    lease = await reserve();
    upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(marker()) });
    if (upstream.port === undefined) throw new Error('upstream did not bind');
    managedUpstream = await createTlsUpstream(root, marker);
    if (managedUpstream.port === undefined) throw new Error('managed upstream did not bind');
    const fixture = await makeFixture(root, 'core', managedUpstream.port);
    const daemon = await createDaemonHarness(fixture.root, lease, fixture, 1, {
      home: fixture.root, dataDirectory: join(fixture.root, 'data'), logsDirectory: join(fixture.root, 'custom'), pluginsPath: fixture.pluginsPath,
      tlsCertPath: fixture.tlsCertPath,
    });
    return { lease, upstream, managedUpstream, fixture, daemon };
  } catch (error) {
    const cleanupErrors = await cleanupUnownedCoreSetup(root, lease, upstream, managedUpstream);
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'canonical core setup failed');
    throw error;
  }
}

function coreEnvironment(fixture: Fixture, lease: PortLease, workers = 2, tlsCertPath?: string): NodeJS.ProcessEnv {
  const inherited = withoutTlsEnvironment();
  return {
    ...inherited,
    BUNGEE_CONFIG_DB_PATH: fixture.dbPath,
    BUNGEE_ACCESS_DB_PATH: fixture.accessDbPath,
    BUNGEE_INCLUDE_SYSTEM_PLUGINS: 'false',
    BUNGEE_PLUGIN_SECRETS_KEY: Buffer.alloc(32, 9).toString('base64'),
    CONFIG_PATH: fixture.configPath,
    DOTENV_CONFIG_QUIET: 'true',
    HOST: '127.0.0.1',
    LOG_LEVEL: 'error',
    PLUGINS_DIR: fixture.pluginsPath,
    PORT: String(lease.base + 1),
    WORKER_COUNT: String(workers),
    BUNGEE_MANAGEMENT_HOST: '127.0.0.1',
    BUNGEE_MANAGEMENT_PORT: String(lease.base),
    BUNGEE_MASTER_CONTROL_PORT: String(lease.block.ports[3]),
    ...(tlsCertPath === undefined ? {} : { NODE_EXTRA_CA_CERTS: tlsCertPath }),
    BUNGEE_INGRESS_SUPERVISION_PORT: String(lease.base + 2),
  };
}

function spawnCore(fixture: Fixture, lease: PortLease, workers = 2, overrides: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn(process.execPath, [CORE_ENTRY], {
    cwd: fixture.root,
    env: { ...coreEnvironment(fixture, lease, workers), ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
  childOutput.set(child, output);
  return child;
}

async function createDaemonHarness(root: string, lease: PortLease, fixture: Fixture | undefined, workers = 2, options: Readonly<{
  home?: string;
  dataDirectory?: string;
  logsDirectory?: string;
  pluginsPath?: string;
  managementPort?: number;
  tlsCertPath?: string;
  pluginSecretsKey?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
}> = {}): Promise<DaemonHarness> {
  const home = options.home ?? join(root, 'home');
  const dataDirectory = options.dataDirectory ?? join(home, 'data');
  const logsDirectory = options.logsDirectory ?? join(home, 'logs');
  const configDirectory = join(home, '.bungee');
  const runtime = join(configDirectory, 'run');
  const pluginsPath = options.pluginsPath ?? join(dataDirectory, 'plugins');
  await Promise.all([mkdir(dataDirectory, { recursive: true }), mkdir(logsDirectory, { recursive: true }), mkdir(runtime, { recursive: true }), mkdir(pluginsPath, { recursive: true })]);
  const metadataPath = join(runtime, 'daemon.json');
  const spawned: SpawnRecord[] = [];
  const logFiles = [join(configDirectory, 'bungee.log'), join(configDirectory, 'bungee.error.log')];
  const baseEnvironment = options.baseEnvironment ?? (fixture === undefined ? process.env : coreEnvironment(fixture, lease, workers, options.tlsCertPath));
  const configDbPath = baseEnvironment.BUNGEE_CONFIG_DB_PATH ? resolve(baseEnvironment.BUNGEE_CONFIG_DB_PATH) : join(dataDirectory, 'bungee.db');
  await initializePluginSecretsKey(configDbPath, options.pluginSecretsKey ?? Buffer.alloc(32, 9).toString('base64'));
  const windowsAcl = createMemoryWindowsAcl();
  const manager = new DaemonManager((executable, args, spawnOptions) => {
    const child = spawn(executable, [...args], spawnOptions);
    const output: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
    childOutput.set(child, output);
    spawned.push({ child, executable, args: [...args] });
    return child;
  }, undefined, {
    runtimeDirectory: runtime, dataDirectory, logsDirectory, configDirectory,
    pidFile: join(configDirectory, 'bungee.pid'), logFile: logFiles[0], errorLogFile: logFiles[1],
    windowsAcl,
    directLaunch: { executable: process.execPath, entrypoint: CORE_ENTRY },
    inheritedEnvironment: {
      ...baseEnvironment, HOME: home, USERPROFILE: home,
      BUNGEE_MANAGEMENT_PORT: String(options.managementPort ?? lease.base),
      BUNGEE_MASTER_CONTROL_PORT: String(lease.block.ports[3]),
      BUNGEE_INGRESS_SUPERVISION_PORT: String(lease.base + 2),
      BUNGEE_INCLUDE_SYSTEM_PLUGINS: 'false',
      BUNGEE_PLUGIN_SECRETS_KEY: options.pluginSecretsKey ?? Buffer.alloc(32, 9).toString('base64'),
      BUNGEE_FILE_LOG_DIR: logsDirectory, PLUGINS_DIR: pluginsPath, LOG_LEVEL: 'error',
    },
  });
  const diagnoseExit = async (child: ChildProcess, role: 'A.second' | 'C.single', preStopExited: boolean): Promise<void> => {
    console.log(JSON.stringify({
      role, preStopExited, childPid: child.pid, childExitCode: child.exitCode, childExitSignal: child.signalCode,
      output: (childOutput.get(child)?.join('') ?? '').slice(-2048),
    }));
  };
  return { manager, spawned, metadataPath, runtime, logFiles, diagnoseExit };
}

function aggregate(upstreamPort: number, path = '/proxy', managed = false, managedPort = upstreamPort): ConfigurationAggregate {
  const endpoint = {
    id: '20000000-0000-4000-8000-000000000001', position: 1, target: `http://127.0.0.1:${upstreamPort}`, weight: 100, priority: 1, is_disabled: false, plugins: [],
  };
  const managedEndpoint = {
    id: '20000000-0000-4000-8000-000000000002', position: 1, target: `https://127.0.0.1:${managedPort}/`, weight: 100, priority: 1, is_disabled: false,
    managedBy: { plugin: 'canonical-plugin', contributionId: 'canonical', bindingId: '40000000-0000-4000-8000-000000000001' },
    plugins: [{ id: '40000000-0000-4000-8000-000000000001', position: 1, name: 'canonical-plugin', enabled: true, options: {} }],
  };

  return {
    plugin_activations: managed ? [{ plugin_name: 'canonical-plugin' }] : [],
    logical_configuration: {
      publication: FIXTURE_PUBLICATION_POLICY,
      plugins: managed ? [{ id: '50000000-0000-4000-8000-000000000001', position: 1, name: 'canonical-plugin', enabled: true, options: {} }] : [],
      services: [{
        id: '10000000-0000-4000-8000-000000000001', position: 1, name: 'canonical-service', plugins: [], endpoints: [endpoint],
      }, ...(managed ? [{
        id: '10000000-0000-4000-8000-000000000002', position: 2, name: 'canonical-managed-service', plugins: [], endpoints: [managedEndpoint],
      }] : [])],
      routes: [{ id: '30000000-0000-4000-8000-000000000001', position: 1, path, service_references: [{ id: crypto.randomUUID(), position: 0, service_id: '10000000-0000-4000-8000-000000000001', weight: 100, priority: 1, is_disabled: false }], plugins: [] },
        ...(managed ? [{ id: '30000000-0000-4000-8000-000000000002', position: 2, path: '/managed-proxy', service_references: [{ id: crypto.randomUUID(), position: 0, service_id: '10000000-0000-4000-8000-000000000002', weight: 100, priority: 1, is_disabled: false }] as const, plugins: [] }] : [])],
    },
  };
}

function configurationHeaders(): Record<string, string> {
  return { 'content-type': 'application/json' };
}

async function publish(port: number, upstreamPort: number, mutationId: string, revision: number, path = '/proxy', managed = false, managedPort = upstreamPort): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/config`, {
    method: 'PUT', headers: configurationHeaders(),
    body: JSON.stringify({ expected_revision: revision, aggregate: aggregate(upstreamPort, path, managed, managedPort), mutation_id: mutationId }),
  });
}

const PUBLICATION_WAIT_MS = FIXTURE_PUBLICATION_WAIT_MS;

async function awaitConverged(port: number, mutationId: string, cancellation?: AbortSignal): Promise<void> {
  await waitUntil(async (signal) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/config/operations/${mutationId}`, { signal });
    const body = await response.json() as { operation?: { state?: string; error_code?: string } };
    if (body.operation?.state === 'failed' || body.operation?.state === 'degraded') throw new Error(`operation ${mutationId} did not converge: ${body.operation.error_code ?? 'unknown'}`);
    if (response.status !== 200) return false;
    return body.operation?.state === 'converged';
  }, 'configuration operation did not converge', { timeoutMs: PUBLICATION_WAIT_MS, signal: cancellation });
}

async function runtimeWorkers(port: number): Promise<readonly { readonly pid: number; readonly boot_nonce: string; readonly worker_instance_id: string }[]> {
  const response = await fetch(`http://127.0.0.1:${port}/api/config/runtime`);
  const body = await response.json() as { workers?: readonly { pid?: number; boot_nonce?: string; worker_instance_id?: string }[] };
  return (body.workers ?? []).map((worker) => {
    if (!Number.isSafeInteger(worker.pid) || typeof worker.boot_nonce !== 'string' || typeof worker.worker_instance_id !== 'string') {
      throw new Error(`runtime worker identity is incomplete: ${JSON.stringify(worker)}`);
    }
    return { pid: worker.pid!, boot_nonce: worker.boot_nonce, worker_instance_id: worker.worker_instance_id };
  });
}

async function awaitBPublication(port: number, mutationId: string, cancellation: AbortSignal): Promise<void> {
  // One budget covers both publication and automatic recovery, leaving time for
  // diagnostics and graceful stop within the test's outer timeout.
  const deadline = performance.now() + PUBLICATION_WAIT_MS;
  const options = (): PollOptions => ({ timeoutMs: Math.max(1, deadline - performance.now()), signal: cancellation });
  let operation: { state?: string; error_code?: string } = {};
  await waitUntil(async (signal) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/config/operations/${mutationId}`, { signal });
    const body = await response.json() as { operation?: { state?: string; error_code?: string } };
    operation = body.operation ?? {};
    if (operation.state === 'converged') return true;
    if (operation.state === 'failed') throw new Error('configuration operation failed');
    if (operation.state === 'degraded') {
      if (operation.error_code === 'old_worker_drain_failed') return true;
      if (operation.error_code !== 'control_readiness_failed') throw new Error(`configuration operation degraded: ${operation.error_code ?? 'unknown'}`);
      return true;
    }
    if (response.status !== 200 && response.status !== 202) return false;
    return false;
  }, 'configuration operation did not finish', options());
  if (operation.state === 'converged' || operation.error_code === 'old_worker_drain_failed') return;

  let recovery: { trigger?: string; target_revision?: number; state?: string; attempt_count?: number } = {};
  await waitUntil(async (signal) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/config/runtime`, { signal });
    const body = await response.json() as {
      publication?: { recovery?: { trigger?: string; target_revision?: number; state?: string; attempt_count?: number } | null };
    };
    recovery = body.publication?.recovery ?? {};
    if (recovery.trigger !== 'automatic' || recovery.target_revision !== 3) {
      throw new Error('automatic recovery identity is invalid');
    }
    if (recovery.state === 'stopped') throw new Error('automatic recovery stopped');
    return recovery.state === 'succeeded' && (recovery.attempt_count ?? 0) > 0;
  }, 'automatic configuration recovery did not succeed', options());
  expect(recovery.trigger).toBe('automatic');
  expect(recovery.target_revision).toBe(3);
  expect(recovery.state).toBe('succeeded');
  expect(recovery.attempt_count).toBeGreaterThan(0);
}

function durableRevision(dbPath: string): number {
  const database = new Database(dbPath, { readonly: true, strict: true });
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    return database.query<{ active_revision: number }, []>('SELECT active_revision FROM configuration_state WHERE id=1').get()?.active_revision ?? -1;
  }
  finally { database.close(true); }
}

function durableController(dbPath: string): { readonly instanceId: string; readonly epoch: number; readonly controllerId: string } | null {
  const database = new Database(dbPath, { readonly: true, strict: true });
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    const row = database.query<{ instance_id: string; controller_epoch: number; current_controller_id: string | null }, []>(
      'SELECT instance_id, controller_epoch, current_controller_id FROM supervision_state WHERE id=1',
    ).get();
    return row?.current_controller_id === null || row === null
      ? null : { instanceId: row.instance_id, epoch: row.controller_epoch, controllerId: row.current_controller_id };
  }
  finally { database.close(true); }
}

// Only the deliberate stale-authority rejection test may open a second client.
// Positive readiness/diagnostics must use management's trusted projection instead.
async function ingressClientForStaleAuthorityTest(lease: PortLease, dbPath: string, timeoutMs = 1_000): Promise<{ readonly client: IngressControllerClient; readonly authority: { controller_epoch: number; controller_id: string } }> {
  const state = durableController(dbPath);
  if (state === null) throw new Error('controller state is unavailable');
  const identity = await (await fetch(`http://127.0.0.1:${lease.base + 2}/__supervision/identity`, { signal: AbortSignal.timeout(timeoutMs) })).json() as {
    process_instance_id: string; boot_nonce: string;
  };
  const rootKey = new Uint8Array(Buffer.from(Buffer.alloc(32, 9).toString('base64'), 'base64'));
  const credential = deriveSupervisionProcessKey(rootKey, state.instanceId, 'ingress', identity.process_instance_id, identity.boot_nonce);
  return {
    client: new IngressControllerClient({ baseUrl: `http://127.0.0.1:${lease.base + 2}`, credential }),
    authority: { controller_epoch: state.epoch, controller_id: state.controllerId },
  };
}

const STARTUP_ADMISSION_DEADLINE_MS = 30_000;
const STARTUP_REQUEST_TIMEOUT_MS = 1_000;
function summarizeFixtureWorker(descriptor: WorkerDescriptor, probe: 'exact' | 'dead' | 'mismatch' | 'unknown', probeElapsedMs: number) {
  const message = descriptor.evidence.message;
  const draining = message?.status === 'worker-draining';
  const terminal = message?.status === 'worker-drained' || message?.status === 'worker-drain-failed';
  return {
    slot: descriptor.worker_slot, revision: descriptor.revision, phase: descriptor.phase,
    persistedEvidence: descriptor.evidence.kind,
    // Descriptor times are the last persisted sample, not a live countdown.
    persistedDrainRemainingMs: draining ? message.remaining_ms : null,
    persistedExitRemainingMs: terminal ? message.exit_remaining_ms : null,
    cleanupState: terminal ? message.cleanup_state : null,
    httpStopped: message?.status === 'worker-drain-failed' ? message.http_stopped : null,
    probe, probeElapsedMs,
  };
}

function parseFixtureWorkerDescriptor(raw: unknown): WorkerDescriptor {
  const hint = raw as WorkerDescriptor;
  const seed = deriveWorkerSupervisionSeed(new Uint8Array(32).fill(9),
    hint.master_generation, hint.worker_instance_id, hint.worker_slot);
  return parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, hint.boot_nonce));
}

async function fixtureWorkerDiagnostics(fixture: Fixture) {
  // This function is called only with makeFixture's temporary database. Verify
  // descriptors with the fixture's synthetic key before probing their identities.
  const directory = resolve(fixture.dbPath, '..', 'runtime', 'workers');
  let names: string[];
  try { names = readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).sort(); }
  catch { return { status: 'unavailable', workers: [] }; }
  const workers = await Promise.all(names.slice(0, 4).map(async name => {
    try {
      const file = Bun.file(join(directory, name));
      if (file.size > 64 * 1024) return null;
      const raw = JSON.parse(await file.text());
      const descriptor = parseFixtureWorkerDescriptor(raw);
      const started = performance.now();
      let probe: 'exact' | 'dead' | 'mismatch' | 'unknown' = 'unknown';
      try { probe = await probeProcessInstance(descriptor.pid, descriptor.worker_instance_id); } catch { /* retain unknown */ }
      return summarizeFixtureWorker(descriptor, probe, Math.round(performance.now() - started));
    } catch { return null; }
  }));
  return { status: names.length > 4 || workers.some(worker => worker === null) ? 'incomplete' : 'complete',
    workers: workers.filter(worker => worker !== null) };
}

async function awaitInitialIngressAdmission(lease: PortLease, child: ChildProcess, options: {
  timeoutMs?: number;
  request?: (url: string, init: RequestInit) => Promise<Response>;
} = {}): Promise<void> {
  // The management projection is computed from fresh, signed active admission
  // plus exact tracked worker/target identities. A second controller client would
  // share the real master's status replay key and interfere with its observation.
  const exited = new AbortController();
  let exitError: Error | undefined;
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exitError = new Error(`core exited before initial ingress admission: ${code ?? signal}`);
    exited.abort(exitError);
  };
  child.once('exit', onExit);
  try {
    if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
    await waitUntil(async (signal) => {
      let runtime: {
        revision?: number; workers?: unknown[];
        publication?: { serving_complete?: boolean; serving_revision?: number | null; target_revision?: number; recovery?: { state?: string } | null };
      };
      try {
        const response = await (options.request ?? fetch)(`http://127.0.0.1:${lease.base}/api/config/runtime`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS)]),
        });
        if (response.status !== 200) { await response.body?.cancel(); return false; }
        runtime = await response.json();
      } catch { signal.throwIfAborted(); return false; }
      const publication = runtime.publication;
      const ready = runtime.revision === 1 && publication?.target_revision === 1
        && publication.serving_complete === true && publication.serving_revision === 1
        && Array.isArray(runtime.workers) && runtime.workers.length === 1;
      if (publication?.recovery?.state === 'stopped') throw new Error('initial startup recovery stopped before ingress admission');
      if (publication?.recovery?.state === 'succeeded' && !ready) throw new Error('initial startup recovery succeeded without matching ingress admission');
      return ready;
    }, 'initial ingress admission was not ready', { timeoutMs: options.timeoutMs ?? STARTUP_ADMISSION_DEADLINE_MS, signal: exited.signal });
  } catch (error) { throw exitError ?? error; }
  finally { child.removeListener('exit', onExit); }
}

async function cleanupDirect(children: readonly ChildProcess[], upstream: ReturnType<typeof Bun.serve> | undefined, root: string, lease: PortLease, managedUpstream?: ReturnType<typeof Bun.serve>): Promise<void> {
  const errors: unknown[] = [];
  for (const child of children) {
    try { await stopChild(child); } catch (error) { errors.push(error); }
  }
  try { if (upstream !== undefined) await upstream.stop(true); } catch (error) { errors.push(error); }
  try { if (managedUpstream !== undefined) await managedUpstream.stop(true); } catch (error) { errors.push(error); }
  try { await closePorts(lease); } catch (error) { errors.push(error); }
  try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (error) { errors.push(error); }
  try { releaseTestPortBlock(lease.block); } catch (error) { errors.push(error); }
  if (errors.length > 0) throw new AggregateError(errors, 'canonical test cleanup failed');
}

test('request-body-redaction transforms JSON before it reaches the upstream', async () => {
  const lease = await reservePortBlock();
  const root = makeCanonicalTempDir('bungee-body-redaction', { daemonSafe: true });
  const children: ChildProcess[] = [];
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  const received: { body: unknown; encoding: string | null }[] = [];
  try {
    upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        received.push({ body: await request.json(), encoding: request.headers.get('content-encoding') });
        return Response.json({ object: 'chat.completion' });
      },
    });
    const fixture = await makeFixture(root, 'redaction', upstream.port!);
    const plugin = 'request-body-redaction';
    await cp(resolve(import.meta.dir, `../../packages/core/dist/plugins/${plugin}`), join(fixture.pluginsPath, plugin), { recursive: true });
    const child = spawnCore(fixture, lease, 1, {
      HOME: fixture.root, USERPROFILE: fixture.root,
      DATA_DIR: join(fixture.root, 'data'),
      BUNGEE_FILE_LOG_DIR: join(fixture.root, 'logs'),
      BUNGEE_BODY_LOG_DIR: join(fixture.root, 'bodies'),
      BUNGEE_HEADER_LOG_DIR: join(fixture.root, 'headers'),
    });
    children.push(child);
    await waitForFixturePublication({
      base: `http://127.0.0.1:${lease.base}`, revision: 1,
      childExited: () => child.exitCode !== null || child.signalCode !== null,
    });
    const config = aggregate(upstream.port!, '/unbound');
    const unbound = config.logical_configuration.routes[0]!;
    const candidate: ConfigurationAggregate = {
      ...config,
      plugin_activations: [{ plugin_name: plugin }],
      logical_configuration: {
        ...config.logical_configuration,
        routes: [unbound, {
          ...unbound, id: randomUUID(), position: 2, path: '/redacted',
          service_references: unbound.service_references.map(reference => ({ ...reference, id: randomUUID() })),
          plugins: [{ id: randomUUID(), position: 1, name: plugin, enabled: true, options: { rules: [{ type: 'literal', pattern: 'case.sensitive' }] } }],
        }],
      },
    };
    const mutationId = randomUUID();
    await waitUntil(async (signal) => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`core exited before config update: ${child.exitCode ?? child.signalCode}`);
      const response = await fetch(`http://127.0.0.1:${lease.base}/api/config`, {
        method: 'PUT', headers: configurationHeaders(),
        body: JSON.stringify({ expected_revision: 1, aggregate: candidate, mutation_id: mutationId }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      if (response.status === 202) { await response.body?.cancel(); return true; }
      const bodyText = await response.text();
      if (response.status === 503 && bodyText.includes('control_recovering')) return false;
      throw new Error(`redaction configuration not accepted: ${response.status} ${bodyText}`);
    }, 'redaction configuration readiness timed out', { timeoutMs: 30_000 });
    await awaitConverged(lease.base, mutationId);

    const statsUrl = `http://127.0.0.1:${lease.base}/api/plugins/${plugin}/control/stats`;
    const readStats = async (signal: AbortSignal) => {
      const response = await fetch(statsUrl, { signal });
      const stats = await response.json();
      expect({ status: response.status, stats }).toMatchObject({ status: 200 });
      return stats;
    };
    expect(await readStats(AbortSignal.timeout(5_000))).toEqual({
      processedRequests: 0, redactedRequests: 0, replacements: 0, reportingIncomplete: false,
    });

    const post = (route: string, body: BodyInit, encoding?: string) => fetch(`http://127.0.0.1:${lease.base + 1}${route}/v1/chat/completions`, {
      method: 'POST', body, signal: AbortSignal.timeout(5_000),
      headers: { ...configurationHeaders(), ...(encoding ? { 'content-encoding': encoding } : {}) },
    });
    const body = '{"model":"local-test","messages":[{"role":"user","content":"secret case.sensitive"}]}';
    const redacted = await post('/redacted', Bun.gzipSync(body), 'gzip');
    expect(redacted.status).toBe(200);
    expect(await redacted.json()).toEqual({ object: 'chat.completion' });
    expect(received[0]).toEqual({ encoding: null, body: { model: 'local-test', messages: [{ role: 'user', content: 'secret [REDACTED]' }] } });

    const passthrough = await post('/unbound', body);
    expect(passthrough.status).toBe(200);
    await passthrough.text();
    expect(received[1]).toEqual({ body: JSON.parse(body), encoding: null });

    const expectedStats = {
      processedRequests: 1, redactedRequests: 1, replacements: 1, reportingIncomplete: false,
    };
    await waitUntil(async signal => (await readStats(signal)).processedRequests >= expectedStats.processedRequests,
      'redaction stats did not record completed run', { timeoutMs: 5_000 });
    expect(await readStats(AbortSignal.timeout(5_000))).toEqual(expectedStats);
  } finally {
    await cleanupDirect(children, upstream, root, lease);
  }
}, { timeout: FIXTURE_STARTUP_WAIT_MS + PUBLICATION_WAIT_MS + 30_000 });

test.each(['publication', 'startup'] as const)('cold startup serves after an admitted %s worker left unreleased cleanup', async (origin) => {
  const root = makeCanonicalTempDir('bungee-canonical-failed-cleanup', { daemonSafe: true });
  const { lease, upstream, managedUpstream, fixture, daemon } = await createUnownedCoreSetup(root, reservePortBlock, () => 'recovered');
  const identity = { master_generation: randomUUID(), worker_instance_id: randomUUID(), worker_slot: 1 };
  const workersDirectory = join(fixture.root, 'data', 'runtime', 'workers');
  const publication = { mutation_id: randomUUID(), attempt_no: 1, drain_recovery_generation: 0 };
  const descriptorPath = join(workersDirectory, `${identity.worker_instance_id}.json`);
  const rootKey = new Uint8Array(32).fill(9);
  const additionalLaunches: { identity: typeof identity; admitted: boolean; descriptorPath: string; descriptor: string }[] = [];
  const bootNonce = randomUUID();
  const credential = deriveWorkerSupervisionCredential(deriveWorkerSupervisionSeed(rootKey,
    identity.master_generation, identity.worker_instance_id, identity.worker_slot), bootNonce);
  try {
    const guard = armProcessLifetimeGuard({ directory: join(workersDirectory, 'guards'), processInstanceId: identity.worker_instance_id });
    try {
      const repository = ConfigRepository.open(fixture.dbPath);
      try {
        const id = publication.mutation_id;
        const catalog = repository.getSnapshot().content_hash;
        repository.commit({ mutation_id: id, expected_revision: 1, kind: 'config', created_at: 1,
          target_worker_slots: origin === 'startup' ? [] : [1], aggregate: aggregate(upstream.port!, '/proxy') });
        repository.claimPublicationTarget(catalog, 2);
        repository.beginPublication(id, 3);
        if (origin === 'publication') {
          repository.beginWorkerAttempt(id, 1, 0, 'initial', 4);
          repository.registerWorkerLaunch(identity, guard.facts, { mutation_id: id, worker_slot: 1, attempt_no: 1 }, 4);
          repository.recordWorkerResult(id, 1, { kind: 'converged', attempt_no: 1, applied_revision: 2 }, 5);
        } else {
          repository.registerWorkerLaunch(identity, guard.facts, null, 4);
        }
        repository.markDraining(id, 6);
        repository.recordWorkerLaunchAdmitted(identity.worker_instance_id, 6);
        repository.finalizePublication(id, { outcome: 'converged', old_workers_exited: true }, 7);
        if (origin === 'publication') repository.recordWorkerLaunchExit(identity.worker_instance_id, { kind: 'exited', cleanup: 'unknown' }, 8);
        expect(repository.getWorkerLaunch(identity.worker_instance_id)).toMatchObject({
          admitted: true, exited: origin === 'publication', cleanup_released: false, capacity_reclaimed: false,
          ...(origin === 'startup' ? { allocation: null } : {}),
        });
        const target = { revision: 2, content_hash: repository.getSnapshot().content_hash, plugin_catalog_hash: catalog };
        const worker = { ...identity, ...target, boot_nonce: bootNonce, pid: process.pid, private_port: lease.base + 1 };
        await writeFile(descriptorPath, JSON.stringify(signWorkerDescriptor({
          schema: 'bungee-worker-descriptor-v1', role: 'worker', ...worker, lifetime_guard: { ...guard.facts, held: true },
          control_port: lease.base + 2, master_control_port: lease.base + 3, phase: origin === 'startup' ? 'serving' : 'stopped', frozen: true, started_at: 1,
          evidence: { kind: 'ready', message: { ...worker, status: 'config-ready', publication: origin === 'startup' ? null : publication,
            plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [] } },
          ...(origin === 'publication' ? { cleanup: { ...target, cleanup_state: 'failed' as const, publication: { ...publication } } } : {}),
        }, credential.process_key)));
        if (origin === 'startup') for (const [index, admitted] of [true, false, false].entries()) {
          const extraIdentity = { master_generation: randomUUID(), worker_instance_id: randomUUID(), worker_slot: index % 2 };
          const extraGuard = armProcessLifetimeGuard({ directory: join(workersDirectory, 'guards'), processInstanceId: extraIdentity.worker_instance_id });
          try {
            repository.registerWorkerLaunch(extraIdentity, extraGuard.facts, null, 4);
            if (admitted) repository.recordWorkerLaunchAdmitted(extraIdentity.worker_instance_id, 6);
            const extraBoot = randomUUID();
            const extraCredential = deriveWorkerSupervisionCredential(deriveWorkerSupervisionSeed(rootKey,
              extraIdentity.master_generation, extraIdentity.worker_instance_id, extraIdentity.worker_slot), extraBoot);
            const extraWorker = { ...worker, ...extraIdentity, boot_nonce: extraBoot };
            const descriptor = JSON.stringify(signWorkerDescriptor({
              schema: 'bungee-worker-descriptor-v1', role: 'worker', ...extraWorker, lifetime_guard: { ...extraGuard.facts, held: true },
              control_port: lease.base + 2, master_control_port: lease.base + 3, phase: admitted ? 'serving' : 'stopped', frozen: true, started_at: 1,
              evidence: { kind: 'ready', message: { ...extraWorker, status: 'config-ready', publication: null,
                plugin_runtime_generation: 1, required_plugins: [], serving_plugins: [] } },
              ...(!admitted ? { cleanup: { ...target, cleanup_state: 'success' as const, publication: null } } : {}),
            }, extraCredential.process_key));
            const extraPath = join(workersDirectory, `${extraIdentity.worker_instance_id}.json`);
            await writeFile(extraPath, descriptor);
            expect(parseWorkerDescriptor(JSON.parse(descriptor), extraCredential)).toMatchObject({
              phase: admitted ? 'serving' : 'stopped', frozen: true,
              ...(!admitted ? { cleanup: { cleanup_state: 'success', publication: null } } : {}),
            });
            expect(repository.getWorkerLaunch(extraIdentity.worker_instance_id)).toMatchObject({
              allocation: null, admitted, exited: false, cleanup_released: false, capacity_reclaimed: false,
            });
            additionalLaunches.push({ identity: extraIdentity, admitted, descriptorPath: extraPath, descriptor });
          } finally { extraGuard.closeAfterChildExit(); }
        }
        // Recreate the schema prefix that originally wrote this launch.
        const db = repository.getDatabase();
        db.run('DROP TRIGGER configuration_worker_launch_intents_no_update');
        db.run('DROP INDEX configuration_operations_single_owner');
        db.run('DROP INDEX configuration_recoveries_active_target_revision');
        for (const table of ['configuration_operations', 'configuration_recoveries', 'configuration_worker_launch_intents']) {
          db.run(`ALTER TABLE ${table} DROP COLUMN runtime_epoch`);
        }
        db.run(`CREATE TRIGGER configuration_worker_launch_intents_no_update
          BEFORE UPDATE ON configuration_worker_launch_intents
          BEGIN SELECT RAISE(ABORT,'worker launch intent is immutable'); END`);
        db.run(`CREATE UNIQUE INDEX configuration_operations_single_owner
          ON configuration_operations((state IN ('committed','publishing','draining')))
          WHERE state IN ('committed','publishing','draining')`);
        db.run(`CREATE UNIQUE INDEX configuration_recoveries_active_target_revision
          ON configuration_recoveries(target_revision) WHERE state IN ('scheduled','running')`);
        db.run('DROP TABLE runtime_cutovers');
        db.run('DROP TABLE configuration_worker_launch_capacity_reclaims');
        db.run('DELETE FROM schema_migrations WHERE version>=10');
      } finally { repository.close(); }
    } finally { guard.closeAfterChildExit(); }
    const historicalDescriptor = await readFile(descriptorPath, 'utf8');
    expect(parseWorkerDescriptor(JSON.parse(historicalDescriptor), credential)).toMatchObject({
      phase: origin === 'startup' ? 'serving' : 'stopped', frozen: true,
    });

    await daemon.manager.start({ workers: '2', port: String(lease.base + 1) });
    await waitUntil(async (signal) => {
      const health = await fetch(`http://127.0.0.1:${lease.base}/health/data`, { signal });
      return health.status === 200;
    }, 'data health did not recover from a historical cleanup failure');
    const workers = await runtimeWorkers(lease.base);
    expect(workers).toHaveLength(2);
    const historicalIds = new Set([identity.worker_instance_id, ...additionalLaunches.map(launch => launch.identity.worker_instance_id)]);
    expect(historicalIds.size).toBe(origin === 'startup' ? 4 : 1);
    expect(workers.every(worker => !historicalIds.has(worker.worker_instance_id))).toBeTrue();
    expect(await Promise.all(workers.map(worker => probeProcessInstance(worker.pid, worker.worker_instance_id)))).toEqual(['exact', 'exact']);
    const response = await fetch(`http://127.0.0.1:${lease.base + 1}/proxy`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('recovered');
    const nextMutation = randomUUID();
    expect((await publish(lease.base, upstream.port!, nextMutation, 2, '/after-recovery')).status).toBe(202);
    await awaitConverged(lease.base, nextMutation);
    expect(await (await fetch(`http://127.0.0.1:${lease.base + 1}/after-recovery`)).text()).toBe('recovered');
    const database = new Database(fixture.dbPath, { readonly: true, strict: true });
    try {
      expect(database.query('SELECT kind FROM configuration_worker_launch_facts WHERE worker_instance_id=? ORDER BY kind').all(identity.worker_instance_id))
        .toEqual([{ kind: 'admitted' }, { kind: 'exited' }]);
      expect(database.query('SELECT worker_instance_id FROM configuration_worker_launch_capacity_reclaims ORDER BY worker_instance_id').all())
        .toEqual([identity, ...additionalLaunches.filter(launch => launch.admitted).map(launch => launch.identity)]
          .map(identity => ({ worker_instance_id: identity.worker_instance_id })).sort((a, b) => a.worker_instance_id.localeCompare(b.worker_instance_id)));
    } finally { database.close(); }
    const repository = ConfigRepository.open(fixture.dbPath);
    try {
      expect(repository.getWorkerLaunch(identity.worker_instance_id)).toMatchObject({
        admitted: true, exited: true, cleanup_released: false, capacity_reclaimed: true,
      });
      for (const launch of additionalLaunches) {
        expect(repository.getWorkerLaunch(launch.identity.worker_instance_id)).toMatchObject({
          allocation: null, admitted: launch.admitted, exited: true,
          cleanup_released: !launch.admitted, capacity_reclaimed: launch.admitted,
        });
        expect(await readFile(launch.descriptorPath, 'utf8')).toBe(launch.descriptor);
      }
    } finally { repository.close(); }
    expect(await readFile(descriptorPath, 'utf8')).toBe(historicalDescriptor);
    const stopped = parseWorkerDescriptor(JSON.parse(await readFile(descriptorPath, 'utf8')), credential);
    expect(stopped.cleanup?.cleanup_state).toBe(origin === 'startup' ? undefined : 'failed');
    if (stopped.lifetime_guard === undefined) throw new Error('historical guard is missing from fixture');
    await daemon.manager.stop();
    await closePorts(lease);
    // The original lock cannot be proved again, as with a change of host boot identity.
    await rm(stopped.lifetime_guard.path);
    await daemon.manager.start({ workers: '2', port: String(lease.base + 1) });
    await waitUntil(async (signal) => (await fetch(`http://127.0.0.1:${lease.base}/health/data`, { signal })).status === 200,
      'data health did not recover from the durable reclaim without the original guard');
    expect(await (await fetch(`http://127.0.0.1:${lease.base + 1}/after-recovery`)).text()).toBe('recovered');
    expect(await readFile(descriptorPath, 'utf8')).toBe(historicalDescriptor);
    const restartedRepository = ConfigRepository.open(fixture.dbPath);
    try {
      for (const launch of [{ identity, admitted: true }, ...additionalLaunches]) {
        expect(restartedRepository.getWorkerLaunch(launch.identity.worker_instance_id)).toMatchObject({
          admitted: launch.admitted, exited: true, cleanup_released: !launch.admitted, capacity_reclaimed: launch.admitted,
        });
      }
    } finally { restartedRepository.close(); }
    for (const launch of additionalLaunches) expect(await readFile(launch.descriptorPath, 'utf8')).toBe(launch.descriptor);
  } finally {
    try { await daemon.manager.stop(); }
    finally { await cleanupDirect([], upstream, root, lease, managedUpstream); }
  }
}, { timeout: 2 * FIXTURE_STARTUP_WAIT_MS + PUBLICATION_WAIT_MS + 30_000 });

test.each(['claim-blocked', 'workers-unavailable'] as const)('authenticated management remains usable with all workers unavailable during %s', async mode => {
  const root = makeCanonicalTempDir('bungee-canonical-control-independent', {daemonSafe:true});
  const {lease,upstream,managedUpstream,fixture,daemon} = await createUnownedCoreSetup(root);
  let debtGuard: ReturnType<typeof armProcessLifetimeGuard> | undefined;
  let failure: unknown;
  let stoppedWorkers: readonly {pid:number;worker_instance_id:string}[]=[];
  try {
    await cp(resolve(import.meta.dir,'../../packages/core/dist/plugins/user-auth'),join(fixture.pluginsPath,'user-auth'),{recursive:true});
    const statePath=join(fixture.pluginsPath,'canonical-state');
    await mkdir(statePath);
    await writeFile(join(statePath,'manifest.json'),JSON.stringify({name:'canonical-state',version:'1.0.0',schemaVersion:3,artifactKind:'runtime-plugin',main:'index.js',
      control:{entry:'control.js',rpc:[]},capabilities:['api','controlPlane','dynamicRuntimeLoad'],uiExtensionMode:'none',engines:{bungee:'^6.0.0'},configSchema:[],
      services:{provides:[{id:'canonical.state.v1',version:1,process:'control'}]}}));
    await writeFile(join(statePath,'index.js'),"export default class CanonicalState {bodyRequirements(){return {request:'none'};}register(){}};");
    await writeFile(join(statePath,'control.js'),`export function createControl(context){return {api:[],rpc:[],start(){context.services.publish('canonical.state.v1',1,{ready:()=>true});},dispose(){}};}`);
    const pluginPath=join(fixture.pluginsPath,'canonical-plugin');
    const manifest=JSON.parse(await readFile(join(pluginPath,'manifest.json'),'utf8'));
    manifest.dependencies={'canonical-state':'^1.0.0'};
    manifest.contributes.api[0].capability='config.read';
    manifest.services.consumes.push({plugin:'canonical-state',id:'canonical.state.v1',version:1,process:'control'});
    await writeFile(join(pluginPath,'manifest.json'),JSON.stringify(manifest));
    const source=await readFile(join(pluginPath,'control.js'),'utf8');
    await writeFile(join(pluginPath,'control.js'),source.replace('invoke: async () => ({ accounts: [] })', 'invoke: async () => Response.json({ accounts: [] })').replace('start() { context.services.rpc.publish',"start() { if(!context.services.consume('canonical-state','canonical.state.v1',1).ready())throw new Error('state unavailable'); context.services.rpc.publish"));
    await prepareManagementInitialization(fixture.dbPath,fixture.pluginsPath);
    const catalog=await buildPluginManifestCatalog({scanDirectories:[fixture.pluginsPath]});
    const repository=ConfigRepository.open(fixture.dbPath,{compileOptions:catalog.toCompileOptions()});
    try {
      const value=aggregate(upstream.port!,'/proxy',true,managedUpstream.port!);
      value.plugin_activations=[...value.plugin_activations,{plugin_name:'canonical-state'},{plugin_name:'user-auth'}];
      expect(repository.commit({mutation_id:randomUUID(),expected_revision:repository.getSnapshot().revision,kind:'config',created_at:Date.now(),target_worker_slots:[0,1],aggregate:value}).kind).toBe('committed');
    } finally {repository.close();}
    if(mode==='claim-blocked'){
      const identity={master_generation:randomUUID(),worker_instance_id:randomUUID(),worker_slot:0};
      debtGuard=armProcessLifetimeGuard({directory:join(fixture.root,'data/runtime/workers/guards'),processInstanceId:identity.worker_instance_id});
      const repository=ConfigRepository.open(fixture.dbPath);
      try {repository.registerWorkerLaunch(identity,debtGuard.facts,null,Date.now());} finally {repository.close();}
    }
    await daemon.manager.start({workers:'2',port:String(lease.base+1)});
    const base=`http://127.0.0.1:${lease.base}`;
    expect((await fetch(base+'/api/config')).status).toBe(401);
    const password='canonical-local-password-2026';
    await initializeManagementAccount(base,'canonical-admin',password);
    const signed=await fetch(base+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'canonical-admin',password,transport:'bearer'})});
    expect(signed.status).toBe(200);
    const credentials=await signed.json();
    expect(typeof credentials.token).toBe('string');
    const headers={authorization:'Bearer '+credentials.token,'content-type':'application/json'};
    if(mode==='workers-unavailable'){
      await waitUntil(async signal=>{
        const runtime=await (await fetch(base+'/api/config/runtime',{headers,signal})).json();
        return runtime.publication.serving_complete===true && (runtime.publication.operation?.state==='converged'
          || (runtime.publication.operation?.state==='degraded' && runtime.publication.operation.error_code==='old_worker_drain_failed' && runtime.publication.cleanup.state==='released'));
      },'initial publication did not finish before worker termination');
      expect((await fetch(base+'/health/data')).status).toBe(200);
      const serving=await (await fetch(base+'/api/config/runtime',{headers})).json();
      expect(serving.workers).toHaveLength(2);
      stoppedWorkers=serving.workers;
      for(const worker of serving.workers){expect(await probeProcessInstance(worker.pid,worker.worker_instance_id)).toBe('exact');process.kill(worker.pid,'SIGKILL');}
      await waitUntil(async()=> (await Promise.all(serving.workers.map((worker:any)=>probeProcessInstance(worker.pid,worker.worker_instance_id)))).every(value=>value==='dead'),'serving workers did not exit');
    }
    await waitUntil(async signal=>{
      const response=await fetch(base+'/api/config/runtime',{headers,signal});
      if(!response.ok)return false;
      const runtime=await response.json();
      return runtime.publication.serving_complete===false && runtime.publication.serving_revision===null;
    },'runtime still reports a serving revision');
    expect((await fetch(base+'/health/management')).status).toBe(200);
    expect((await fetch(base+'/health/data')).status).toBe(503);
    expect((await fetch(base+'/api/config')).status).toBe(401);
    const currentResponse=await fetch(base+'/api/config',{headers});expect(currentResponse.status).toBe(200);
    const current=await currentResponse.json();
    expect((await fetch(base+'/api/config/validate',{method:'POST',headers,body:JSON.stringify({aggregate:current.config})})).status).toBe(200);
    const exported=await fetch(base+'/api/config/export',{headers});expect(exported.status).toBe(200);expect((await exported.json()).source_revision).toBe(current.revision);
    expect((await fetch(base+'/api/logs',{headers})).status).toBe(200);
    const accounts=await fetch(base+'/api/plugins/canonical-plugin/control/accounts',{headers});expect(accounts.status).toBe(200);expect(await accounts.json()).toEqual({accounts:[]});
    const nextAggregate={...current.config,logical_configuration:{...current.config.logical_configuration,routes:current.config.logical_configuration.routes.map((route:any,index:number)=>index===0?{...route,path:'/saved-without-workers'}:route)}};
    const saved=await fetch(base+'/api/config',{method:'PUT',headers,body:JSON.stringify({expected_revision:current.revision,mutation_id:randomUUID(),aggregate:nextAggregate})});
    expect(saved.status).toBe(503);
    expect(await saved.json()).toMatchObject({error:'control_recovering'});
    expect((await (await fetch(base+'/api/config',{headers})).json()).revision).toBe(current.revision);
    expect(durableRevision(fixture.dbPath)).toBe(current.revision);
    expect((await fetch(base+'/api/plugins/canonical-plugin/control/accounts',{headers})).status).toBe(200);
    expect((await fetch(base+'/health/management')).status).toBe(200);
    expect((await fetch(base+'/health/data')).status).toBe(503);
    const finalRuntime=await (await fetch(base+'/api/config/runtime',{headers})).json();
    expect(finalRuntime.publication.serving_complete).toBe(false);expect(finalRuntime.publication.serving_revision).toBeNull();
    expect(await Promise.all(stoppedWorkers.map(worker=>probeProcessInstance(worker.pid,worker.worker_instance_id)))).toEqual(stoppedWorkers.map(()=>'dead'));
    expect(finalRuntime.health.dependencies.filter((dependency:any)=>dependency.component!=='ingress').every((dependency:any)=>dependency.state==='ready')).toBe(true);
    expect(finalRuntime.health.component_recovery.every((component:any)=>component.state==='healthy')).toBe(true);
  } catch(error) {
    failure=error;
  } finally {
    const errors:unknown[]=failure?[failure]:[];
    try {debtGuard?.closeAfterChildExit();}catch(error){errors.push(error);}
    try {await daemon.manager.stop();}catch(error){errors.push(error);}
    try {await cleanupDirect(daemon.spawned.map(record=>record.child),upstream,root,lease,managedUpstream);}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors, 'control independence acceptance failed');
  }
}, {timeout:FIXTURE_STARTUP_WAIT_MS+PUBLICATION_WAIT_MS+30_000});

describe.serial('A core lifecycle', () => {
  let state: { root: string; lease: PortLease; fixture: Fixture; upstream: ReturnType<typeof Bun.serve>; managedUpstream: ReturnType<typeof Bun.serve>; daemon: DaemonHarness; polling: AbortController; first?: ChildProcess; second?: ChildProcess; competitor?: ChildProcess; firstController?: { readonly instanceId: string; readonly epoch: number; readonly controllerId: string }; marker: string } | undefined;
  afterAll(async () => {
    if (state === undefined) return;
    const failedState = state;
    state = undefined;
    failedState.polling.abort();
    const errors: unknown[] = [];
    try { await failedState.daemon.manager.stop(); } catch (error) { errors.push(error); }
    try { await cleanupDirect([failedState.competitor].filter((child): child is ChildProcess => child !== undefined), failedState.upstream, failedState.root, failedState.lease, failedState.managedUpstream); } catch (error) { errors.push(error); }
    if (errors.length > 0) throw new AggregateError(errors, 'canonical core cleanup failed');
  }, { timeout: 90_000 });
  test('starts the canonical master, separates ports, and publishes A', async () => {
    const root = makeCanonicalTempDir('bungee-canonical-core', { daemonSafe: true });
    const { lease, upstream, managedUpstream, fixture, daemon } = await createUnownedCoreSetup(root, reservePortBlock, () => state?.marker ?? 'A');
    if (upstream.port === undefined || managedUpstream.port === undefined) throw new Error('core fixture setup did not complete');
    state = { root, lease, fixture, upstream, managedUpstream, daemon, polling: new AbortController(), marker: 'A' };
    await daemon.manager.start({ workers: '1', port: String(lease.base + 1) });
    const first = daemon.spawned[0]?.child;
    if (first === undefined) throw new Error('core daemon child was not captured');
    state.first = first;
    await waitForHealth(lease.base, first);
    await assertTlsRequiresTrust(`https://127.0.0.1:${managedUpstream.port}/`);
    expect((await fetch(`http://127.0.0.1:${lease.base}/v1/data`)).status).toBe(404);
    await awaitInitialIngressAdmission(lease, first);
    const publicHealth = await fetch(`http://127.0.0.1:${lease.base + 1}/health`, { signal: AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS) });
    expect(publicHealth.status).toBe(404);
    const anonymous = await fetch(`http://127.0.0.1:${lease.base}/api/config`);
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({revision: 1});
    expect(await (await fetch(`http://127.0.0.1:${lease.base}/api/auth/mode`)).json()).toMatchObject({mode: 'anonymous'});
    const initialMutation = randomUUID();
    const initialResponse = await publish(lease.base, upstream.port, initialMutation, 1, '/proxy', true, managedUpstream.port);
    if (initialResponse.status !== 202) throw new Error(`managed aggregate rejected: ${initialResponse.status} ${await initialResponse.text()}`);
    expect(await initialResponse.json()).toMatchObject({
      revision: 2, operation: { mutation_id: initialMutation, prepare_started: true },
      workers: [{ state: 'converged', applied_revision: 2, attempt_no: 1 }],
    });
    await awaitConverged(lease.base, initialMutation, state.polling.signal);
    expect(durableRevision(fixture.dbPath)).toBe(2);
    state.firstController = durableController(fixture.dbPath) ?? undefined;
    expect(state.firstController).not.toBeUndefined();
    expect(await (await fetch(`http://127.0.0.1:${lease.base + 1}/proxy`)).text()).toBe('A');
    const initialManaged = await fetch(`http://127.0.0.1:${lease.base + 1}/managed-proxy`);
    expect(initialManaged.status).toBe(200);
    expect(await initialManaged.text()).toBe('A');
    expect(await readFile(fixture.controlAuditPath, 'utf8').catch(() => '')).toContain(`rpc:${first.pid}`);
    const oldWorkers = await runtimeWorkers(lease.base);
    for (const marker of ['reject-worker-start', 'reject-ingress-prepare']) {
      const rejectionMarker = join(fixture.root, marker);
      await writeFile(rejectionMarker, '');
      try {
        const rejected = randomUUID();
        const response = await publish(lease.base, upstream.port, rejected, 2, '/failed-candidate', true, managedUpstream.port);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: 'control_readiness_failed' });
        expect((await fetch(`http://127.0.0.1:${lease.base}/api/config/operations/${rejected}`)).status).toBe(404);
        expect(durableRevision(fixture.dbPath)).toBe(2);
        expect(await runtimeWorkers(lease.base)).toEqual(oldWorkers);
        expect(await (await fetch(`http://127.0.0.1:${lease.base + 1}/proxy`)).text()).toBe('A');
        expect((await fetch(`http://127.0.0.1:${lease.base + 1}/failed-candidate`)).status).toBe(404);
      } finally { await rm(rejectionMarker); }
    }
  }, { timeout: FIXTURE_STARTUP_WAIT_MS + PUBLICATION_WAIT_MS + 30_000 });
  test('keeps A alive after SIGKILL, rejects the concurrent owner, and rejects stale mutation', async () => {
    if (state === undefined || state.firstController === undefined) throw new Error('core setup did not complete');
    const first = state.first;
    if (first === undefined) throw new Error('first daemon child was not captured');
    const oldWorkers = await runtimeWorkers(state.lease.base);
    expect(oldWorkers.length).toBe(1);
    await writeFile(state.fixture.controlAuditPath, '', 'utf8');
    // Age the serving worker beyond C before a younger master takes over.
    // Process-relative hrtime deadlines used to reject its subsequent drain.
    await Bun.sleep(6_000);
    first.kill('SIGKILL');
    const firstExit = await childExit(first);
    expect(firstExit.code !== null || firstExit.signal !== null).toBeTrue();
    // The orphan ingress still holds the serving instance lock after master death.
    const {recoverOffline} = await import('../../packages/core/src/master-runtime/offline-recovery');
    await expect(recoverOffline(state.fixture.dbPath,{kind:'identity',plugin:'user-auth',payload:{}})).rejects.toThrow('held');
    await state.daemon.manager.start({ workers: '1', port: String(state.lease.base + 1) });
    state.second = state.daemon.spawned[1]?.child;
    if (state.second === undefined) throw new Error('takeover daemon child was not captured');
    await waitForHealth(state.lease.base, state.second);
    const takeoverState = state;
    await waitUntil(async () => durableController(takeoverState.fixture.dbPath)?.controllerId !== takeoverState.firstController?.controllerId,
      'second master did not durably claim controller ownership', { signal: state.polling.signal });
    const newWorkers = await runtimeWorkers(state.lease.base);
    expect(newWorkers.map(({ pid, boot_nonce, worker_instance_id }) => `${pid}:${boot_nonce}:${worker_instance_id}`).sort())
      .toEqual(oldWorkers.map(({ pid, boot_nonce, worker_instance_id }) => `${pid}:${boot_nonce}:${worker_instance_id}`).sort());
    expect(await (await fetch(`http://127.0.0.1:${state.lease.base + 1}/proxy`)).text()).toBe('A');
    const adoptedManaged = await fetch(`http://127.0.0.1:${state.lease.base + 1}/managed-proxy`);
    expect(adoptedManaged.status).toBe(200);
    expect(await adoptedManaged.text()).toBe('A');
    expect(await readFile(state.fixture.controlAuditPath, 'utf8').catch(() => '')).toContain(`rpc:${state.second?.pid}`);
    state.competitor = spawnCore(state.fixture, state.lease, 1);
    const competitor=state.competitor;
    await waitUntil(async()=>childOutput.get(competitor)?.join('').includes('instance lock is held')===true,
      'concurrent owner was not rejected',{signal:state.polling.signal});
    // Lock rejection precedes the async stopped bootstrap that installs signal handlers.
    await waitUntil(async()=>childOutput.get(competitor)?.join('').includes('Stopped master requires local offline recovery')===true,
      'rejected owner did not enter the stopped fallback',{signal:state.polling.signal});
    expect(competitor.exitCode).toBeNull();
    expect(durableController(state.fixture.dbPath)?.controllerId).not.toBe(state.firstController.controllerId);
    competitor.kill('SIGTERM');
    expect((await childExit(competitor)).code).toBe(0);
    expect((await publish(state.lease.base, state.upstream.port!, randomUUID(), 1)).status).toBe(409);
    expect(durableRevision(state.fixture.dbPath)).toBe(2);
    const staleIngress = await ingressClientForStaleAuthorityTest(state.lease, state.fixture.dbPath);
    await expect(staleIngress.client.status({ controller_epoch: state.firstController.epoch, controller_id: state.firstController.controllerId }, 50)).rejects.toMatchObject({ code: 'stale_controller' });
  }, { timeout: 90_000 });
  test('publishes B and closes management, public, and supervision ports', async () => {
    if (state === undefined || state.firstController === undefined || state.second === undefined) throw new Error('core setup did not complete');
    state.marker = 'B';
    const switched = randomUUID();
    expect((await publish(state.lease.base, state.upstream.port!, switched, 2, '/proxy', true, state.managedUpstream.port)).status).toBe(202);
    await awaitBPublication(state.lease.base, switched, state.polling.signal);
    expect(durableRevision(state.fixture.dbPath)).toBe(3);
    const workerDiagnostics = await fixtureWorkerDiagnostics(state.fixture);
    expect(workerDiagnostics.status).toBe('complete');
    expect(workerDiagnostics.workers.some(worker => worker.revision === 3 && worker.phase === 'serving' && worker.probe === 'exact')).toBeTrue();
    expect(await (await fetch(`http://127.0.0.1:${state.lease.base + 1}/proxy`)).text()).toBe('B');
    const preStopExited = state.second.exitCode !== null || state.second.signalCode !== null;
    try { await state.daemon.manager.stop(); }
    catch (error) { await state.daemon.diagnoseExit(state.second, 'A.second', preStopExited); throw error; }
    const secondExit = await childExit(state.second);
    if (secondExit.code !== 0 || secondExit.signal !== null) await state.daemon.diagnoseExit(state.second, 'A.second', preStopExited);
    expect(secondExit).toEqual({ code: 0, signal: null });
    await cleanupDirect([state.competitor].filter((child): child is ChildProcess => child !== undefined), state.upstream, state.root, state.lease, state.managedUpstream);
    state = undefined;
  }, { timeout: PUBLICATION_WAIT_MS + 45_000 });
});

describe.serial('B daemon', () => {
  let state: { root: string; lease: PortLease; manager: DaemonManager; spawned: SpawnRecord[]; metadataPath: string; runtime: string; logFiles: readonly string[]; errors: string[] } | undefined;
  beforeAll(async () => {
    const root = makeCanonicalTempDir('bungee-canonical-daemon', { daemonSafe: true });
    const lease = await reservePortBlock();
    const home = join(root, 'home'); const data = join(home, 'data'); const logs = join(home, 'logs'); const runtime = join(home, '.bungee', 'run');
    const plugins = join(data, 'plugins'); const plugin = join(plugins, 'canonical-plugin');
    await Promise.all([mkdir(plugin, { recursive: true }), mkdir(logs, { recursive: true }), mkdir(runtime, { recursive: true })]);
    await Promise.all([writeFile(join(plugin, 'manifest.json'), JSON.stringify({ name: 'canonical-plugin', version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin', main: 'index.js', capabilities: ['hooks', 'dynamicRuntimeLoad'], uiExtensionMode: 'none', engines: { bungee: '^6.0.0' }, builtin: false, contributes: {}, configSchema: [], metadata: { name: 'canonical-plugin', description: 'canonical', icon: 'test' } })), writeFile(join(plugin, 'index.js'), "export default class CanonicalPlugin { static version = '1.0.0'; bodyRequirements() { return { request: 'none' }; } register() {} };")]);
    ConfigRepository.open(join(data, 'bungee.db')).close();
    await initializePluginStateFixture(join(data, 'bungee.db'));
    const daemon = await createDaemonHarness(root, lease, undefined, 1, {
      home, dataDirectory: data, logsDirectory: logs, pluginsPath: plugins, managementPort: lease.base + 1,
      pluginSecretsKey: Buffer.alloc(32, 7).toString('base64'),
      baseEnvironment: {
        ...withoutTlsEnvironment(), HOME: home, USERPROFILE: home,
        BUNGEE_MANAGEMENT_PORT: String(lease.base + 1), BUNGEE_INGRESS_SUPERVISION_PORT: String(lease.base + 2),
        BUNGEE_INCLUDE_SYSTEM_PLUGINS: 'false', BUNGEE_PLUGIN_SECRETS_KEY: Buffer.alloc(32, 7).toString('base64'),
        BUNGEE_FILE_LOG_DIR: logs, PLUGINS_DIR: plugins, LOG_LEVEL: 'error',
      },
    });
    state = { root, lease, ...daemon, errors: [] };
  }, { timeout: 90_000 });
  afterAll(async () => {
    if (state === undefined) return;
    const failedState = state;
    state = undefined;
    const errors: unknown[] = [];
    try { await failedState.manager.stop(); } catch (error) { failedState.errors.push(String(error)); errors.push(error); }
    try { await cleanupDirect([], undefined, failedState.root, failedState.lease); } catch (error) { failedState.errors.push(String(error)); errors.push(error); }
    if (errors.length > 0) throw new AggregateError(errors, 'canonical daemon cleanup failed');
  }, { timeout: 90_000 });
  test('starts and rejects missing or wrong shutdown credentials', async () => {
    if (state === undefined) throw new Error('daemon setup did not complete');
    await state.manager.start({ workers: '1', port: String(state.lease.base) });
    const metadata = await readDaemonMetadataFile(state.metadataPath, { runtimeDirectory: state.runtime });
    if (metadata.state !== 'armed' || metadata.pid === null || metadata.management_port === null || metadata.instance_id === null) throw new Error('daemon did not arm');
    expect(metadata.management_host).toBe('127.0.0.1');
    expect(metadata.management_port).toBe(state.lease.block.ports[3]);
    const firstChild = state.spawned[0]?.child;
    if (firstChild === undefined || firstChild.pid === undefined) throw new Error('daemon child was not captured');
    expect(metadata.pid).toBe(firstChild.pid);
    expect(metadata.shutdown_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await probeDaemonProcess(metadata.pid, { executable: metadata.executable, entrypoint: metadata.entrypoint }, metadata.boot_nonce)).toBe('exact');
    expect((await state.manager.getStatus()).running).toBeTrue();
    const endpoint = `http://${metadata.management_host}:${metadata.management_port}${DAEMON_SHUTDOWN_PATH}`;
    const common = { [DAEMON_BOOT_HEADER]: metadata.boot_nonce, [DAEMON_INSTANCE_HEADER]: metadata.instance_id, [DAEMON_PID_HEADER]: String(metadata.pid) };
    expect((await fetch(endpoint, { method: 'POST', headers: common })).status).not.toBe(202);
    expect((await fetch(endpoint, { method: 'POST', headers: { ...common, [DAEMON_AUTHORIZATION_HEADER]: 'Bearer wrong-secret' } })).status).not.toBe(202);
  }, { timeout: 90_000 });
  test('changes boot identity on restart and stops durably', async () => {
    if (state === undefined) throw new Error('daemon setup did not complete');
    const first = await readDaemonMetadataFile(state.metadataPath, { runtimeDirectory: state.runtime });
    const firstChild = state.spawned[0]?.child;
    if (firstChild === undefined) throw new Error('daemon child was not captured');
    await state.manager.restart({ workers: '1', port: String(state.lease.base) });
    const firstExit = await childExit(firstChild);
    expect(firstExit).toEqual({ code: 0, signal: null });
    const second = await readDaemonMetadataFile(state.metadataPath, { runtimeDirectory: state.runtime });
    if (second.state !== 'armed' || second.pid === null) throw new Error('restarted daemon did not arm');
    expect(second.boot_nonce).not.toBe(first.boot_nonce);
    expect(await probeDaemonProcess(second.pid, { executable: second.executable, entrypoint: second.entrypoint }, second.boot_nonce)).toBe('exact');
    if (first.pid === null) throw new Error('first daemon PID disappeared');
    expect(await probeDaemonProcess(first.pid, { executable: first.executable, entrypoint: first.entrypoint }, first.boot_nonce)).not.toBe('exact');
    const secondChild = state.spawned[1]?.child;
    if (secondChild === undefined || secondChild.pid === undefined) throw new Error('restarted daemon child was not captured');
    expect(second.pid).toBe(secondChild.pid);
    await state.manager.stop();
    expect(await childExit(secondChild)).toEqual({ code: 0, signal: null });
    expect(await Bun.file(state.metadataPath).exists()).toBeFalse();
    expect((await state.manager.getStatus()).running).toBeFalse();
    await closePorts(state.lease);
    const argv = state.spawned.flatMap(({ executable, args }) => [executable, ...args]).join('\n');
    const logs = (await Promise.all(state.logFiles.map(async (file) => await readFile(file, 'utf8').catch(() => '')))).join('\n');
    const evidence = `${argv}\n${logs}\n${state.errors.join('\n')}`;
    expect(evidence).not.toContain(first.shutdown_secret);
    expect(evidence).not.toContain(second.shutdown_secret);
    state = undefined;
  }, { timeout: 90_000 });
});
