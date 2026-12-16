import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { Database } from 'bun:sqlite';
import type { ConfigurationAggregate } from '@jeffusion/bungee-types';

const usage = `bun tests/manual/docker-interrupted-publication.ts --image <local-image> [--binary <musl-bungee>]

Uses the local Docker socket and a disposable container without networking or published ports.
The image must use the production tini entrypoint. --binary selects an already-built release binary.`;
const management = 'http://127.0.0.1:8089';
const proxy = 'http://127.0.0.1:8088';
const database = '/usr/app/data/bungee.db';
const oldPort = 18080;
const targetPort = 18081;
const oldBody = 'prior revision';
const targetBody = 'target revision';
const streamMarker = 'accepted by prior revision\n';

type Worker = { pid: number; worker_instance_id: string; revision: number; content_hash: string };
type Runtime = {
  revision: number;
  content_hash: string;
  workers: Worker[];
  publication: {
    serving_complete: boolean;
    serving_revision: number;
    target_revision: number;
    serving_worker_count: number;
    target_worker_count: number;
    blocking_reason: string | null;
    cold_start: { status: string; reason_code: string | null; revision: number; runtime_epoch: number; worker_count: number } | null;
  };
};
type Operation = { mutation_id: string; committed_revision: number; state: string };
type Checkpoint = { epoch: number; revision: number; hash: string; previousWorker: string; targetWorker: string; bootId: string };

function configuration(port: number, websocketLimit: number): ConfigurationAggregate {
  const service = { id: randomUUID(), position: 1, name: 'acceptance-upstream', plugins: [], endpoints: [{
    id: randomUUID(), position: 1, target: `http://127.0.0.1:${port}`, weight: 100, priority: 1, is_disabled: false, plugins: [],
  }] };
  return {
    plugin_activations: [],
    logical_configuration: {
      plugins: [],
      websocket_max_message_bytes: websocketLimit,
      publication: { drain_start_timeout_ms: 5_000, drain_timeout_ms: 40_000, worker_exit_timeout_ms: 10_000 },
      services: [service],
      routes: ['/probe', '/stream'].map((path, position) => ({ id: randomUUID(), position, path, plugins: [],
        service_references: [{ id: randomUUID(), position: 1, service_id: service.id, weight: 100, priority: 1, is_disabled: false }] })),
    },
  };
}

function upstream(port: number, body: string) {
  return Bun.serve({ hostname: '127.0.0.1', port, fetch(request, server) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/probe') return new Response(body);
    if (request.method === 'GET' && port === oldPort && path === '/stream') {
      server.timeout(request, 0);
      // Leave the accepted response open until the container dies.
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(streamMarker)); } }));
    }
    return new Response('unexpected fixture request', { status: 404 });
  } });
}

function request(base: string, path: string, options: RequestInit = {}) {
  return fetch(base + path, { signal: AbortSignal.timeout(2_000), ...options });
}

async function waitFor<T>(description: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 45_000;
  let lastError: unknown;
  while (performance.now() < deadline) {
    try {
      const result = await check();
      if (result !== undefined) return result;
    } catch (error) { lastError = error; }
    await Bun.sleep(100);
  }
  throw new Error(`${description} did not become ready`, { cause: lastError });
}

async function runtime(): Promise<Runtime> {
  const response = await request(management, '/api/config/runtime');
  assert.equal(response.status, 200, 'runtime endpoint was unavailable');
  return await response.json() as Runtime;
}

async function operation(id: string): Promise<Operation> {
  const response = await request(management, `/api/config/operations/${id}`);
  assert.ok(response.status === 200 || response.status === 202, `operation HTTP ${response.status}`);
  return (await response.json() as { operation: Operation }).operation;
}

async function save(revision: number, aggregate: ConfigurationAggregate): Promise<string> {
  const mutation_id = randomUUID();
  const body = JSON.stringify({ expected_revision: revision, mutation_id, aggregate });
  const deadline = performance.now() + 15_000;
  for (;;) {
    const response = await request(management, '/api/config', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(15_000),
    });
    const result = await response.text();
    if (response.status === 202) return mutation_id;
    // Serving can become ready before the management mutation gate opens.
    if (response.status === 503 && performance.now() < deadline) {
      const reason = JSON.parse(result) as { error?: string; reason?: string };
      if (reason.error === 'control_recovering' && reason.reason === 'runtime_not_ready') {
        await Bun.sleep(100);
        continue;
      }
    }
    throw new Error(`configuration save returned ${response.status}: ${result}`);
  }
}

function servingWorker(value: Runtime, revision: number): Worker {
  const { publication, workers } = value;
  assert.equal(value.revision, revision);
  assert.equal(publication.serving_complete, true, `serving blocked: ${publication.blocking_reason ?? 'pending'}`);
  assert.equal(publication.serving_revision, revision);
  assert.equal(publication.target_revision, revision);
  assert.equal(workers.length, 1);
  const [worker] = workers;
  assert.equal(worker.revision, revision);
  assert.equal(worker.content_hash, value.content_hash);
  assert.match(worker.worker_instance_id, /^[0-9a-f-]{36}$/);
  return worker;
}

async function probe(expected: string) {
  const response = await request(proxy, '/probe');
  assert.equal(response.status, 200, 'proxy probe failed');
  assert.equal(await response.text(), expected);
}

async function assertTini() {
  assert.equal(process.execPath, '/acceptance', 'internal mode is restricted to the test container');
  assert.equal((await readFile('/proc/1/comm', 'utf8')).trim(), 'tini');
}

async function bootId() {
  const value = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  assert.match(value, /^[0-9a-f-]{36}$/);
  return value;
}

async function beforeKill() {
  await assertTini();
  const boot = await bootId();
  const old = upstream(oldPort, oldBody);
  const target = upstream(targetPort, targetBody);
  const abort = new AbortController();
  try {
    const starting = await waitFor('initial publication', async () => {
      const value = await runtime();
      servingWorker(value, value.revision);
      return value;
    });
    const baseline = await save(starting.revision, configuration(oldPort, 16 * 1024 * 1024));
    const revision = starting.revision + 1;
    const previous = await waitFor('baseline convergence', async () => {
      if ((await operation(baseline)).state !== 'converged') return undefined;
      return servingWorker(await runtime(), revision);
    });
    await probe(oldBody);
    const stream = await request(proxy, '/stream', { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(90_000)]) });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), streamMarker);
    let streamClosed = false;
    void reader.closed.finally(() => { streamClosed = true; }).catch(() => undefined);

    // Change a global limit to require physical replacement of the serving worker.
    const mutation = await save(revision, configuration(targetPort, 8 * 1024 * 1024));
    const targetRevision = revision + 1;
    const worker = await waitFor('replacement admission', async () => servingWorker(await runtime(), targetRevision));
    assert.notEqual(worker.worker_instance_id, previous.worker_instance_id);
    await probe(targetBody);
    // The public API reports the recovery epoch after boot. Read the baseline from fixture storage.
    const db = new Database(database, { readonly: true });
    const row = db.query<{ epoch: number }, []>('SELECT max(runtime_epoch) AS epoch FROM runtime_cutovers').get();
    db.close();
    assert.ok(row !== null && Number.isSafeInteger(row.epoch), 'baseline runtime epoch unavailable');
    const draining = await operation(mutation);
    assert.equal(draining.mutation_id, mutation);
    assert.equal(draining.committed_revision, targetRevision);
    assert.equal(draining.state, 'draining');
    assert.equal(streamClosed, false, 'prior request ended before the drain checkpoint');
    process.kill(previous.pid, 0);
    const checkpoint: Checkpoint = { epoch: row.epoch, revision: targetRevision, hash: worker.content_hash,
      previousWorker: previous.worker_instance_id, targetWorker: worker.worker_instance_id, bootId: boot };
    console.log(JSON.stringify(checkpoint));
    // Keep the old request alive while the host performs docker kill.
    await Bun.sleep(30_000);
    throw new Error('the container was not killed after reporting the drain checkpoint');
  } finally {
    abort.abort();
    old.stop(true);
    target.stop(true);
  }
}

async function afterRestart(checkpoint: Checkpoint) {
  await assertTini();
  assert.equal(await bootId(), checkpoint.bootId, 'the container must restart in the same host boot');
  const target = upstream(targetPort, targetBody);
  try {
    const recovered = await waitFor('cold-start recovery', async () => {
      const value = await runtime();
      const cold = value.publication.cold_start;
      assert.equal(cold?.status, 'recovered', `cold startup: ${cold?.status ?? 'absent'} / ${cold?.reason_code ?? 'none'}`);
      assert.equal(cold?.revision, checkpoint.revision);
      assert.equal(cold?.runtime_epoch, checkpoint.epoch + 1);
      const worker = servingWorker(value, checkpoint.revision);
      assert.equal(value.publication.target_worker_count, 1);
      assert.equal(value.publication.serving_worker_count, 1);
      assert.equal(value.content_hash, checkpoint.hash);
      assert.notEqual(worker.worker_instance_id, checkpoint.previousWorker);
      assert.notEqual(worker.worker_instance_id, checkpoint.targetWorker);
      for (const path of ['/health/management', '/health/data']) {
        const response = await request(management, path);
        await response.body?.cancel();
        assert.equal(response.status, 200, path);
      }
      await probe(targetBody);
      return cold;
    });
    console.log(`Recovered revision ${recovered.revision} with one new serving worker; runtime epoch ${checkpoint.epoch} -> ${recovered.runtime_epoch}; management, data and target proxy returned HTTP 200.`);
  } finally { target.stop(true); }
}

async function host(args: string[]) {
  const { values } = parseArgs({ args, options: {
    image: { type: 'string' }, binary: { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) { console.log(usage); return; }
  assert.ok(values.image, usage);

  const abort = new AbortController();
  const onInterrupt = () => abort.abort();
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);
  const root = await mkdtemp(join(tmpdir(), 'bungee-docker-publication-'));
  const cidfile = join(root, 'cid');
  const pluginKey = randomBytes(32).toString('base64');
  const dockerEnv = { PATH: process.env.PATH, HOME: process.env.HOME,
    BUNGEE_PLUGIN_SECRETS_KEY: pluginKey };
  const spawnDocker = (args: string[], signal: AbortSignal) => Bun.spawn(['docker', '--host', 'unix:///var/run/docker.sock', ...args], {
    env: dockerEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal,
  });
  async function docker(args: string[], timeout = 15_000, cleanup = false) {
    const deadline = AbortSignal.timeout(timeout);
    const child = spawnDocker(args, cleanup ? deadline : AbortSignal.any([abort.signal, deadline]));
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    assert.equal(code, 0, `docker ${args[0]} failed: ${stderr.trim().replaceAll(pluginKey, '[redacted]')}`);
    return stdout.trim();
  }
  const bind = (source: string, target: string) => ['--mount', `type=bind,src=${source},dst=${target},readonly`];
  const helper = (container: string, ...args: string[]) => ['exec', container, '/acceptance', ...args];

  try {
    const image = await docker(['image', 'inspect', '--format', '{{.Id}} {{json .Config.Entrypoint}}', '--', values.image]);
    const match = /^(sha256:[0-9a-f]{64}) \["\/sbin\/tini","--"\]$/.exec(image);
    assert.ok(match, 'local image must use the production tini entrypoint');
    const plugins = join(root, 'plugins');
    const plugin = join(plugins, 'acceptance');
    await mkdir(plugin, { recursive: true });
    // The catalog requires a plugin even when the published configuration activates none.
    await writeFile(join(plugin, 'manifest.json'), JSON.stringify({ name: 'acceptance', version: '1.0.0', schemaVersion: 3,
      artifactKind: 'runtime-plugin', main: 'index.js', capabilities: ['hooks', 'dynamicRuntimeLoad'],
      runtimeScope: 'global', uiExtensionMode: 'none', engines: { bungee: '^6.0.0' }, configSchema: [],
    }));
    await writeFile(join(plugin, 'index.js'), 'export default class Acceptance { register() {} }\n');
    // The production image has no Bun executable. Only mount the standalone test client.
    const runner = join(root, 'acceptance');
    const target = process.arch === 'arm64' ? 'bun-linux-arm64-musl' : 'bun-linux-x64-musl-baseline';
    const build = Bun.spawn([process.execPath, 'build', '--compile', '--no-compile-autoload-dotenv',
      '--target', target, import.meta.path, '--outfile', runner], { stdout: 'inherit', stderr: 'inherit', signal: abort.signal });
    assert.equal(await build.exited, 0, 'could not compile the container test client');
    const mounts = [...bind(runner, '/acceptance'), ...bind(plugins, '/acceptance-plugins')];
    if (values.binary !== undefined) {
      const binary = await realpath(values.binary);
      await access(binary, constants.X_OK);
      assert.match(basename(binary), /^bungee-linux(?:-arm64)?-musl$/);
      const version = (await Bun.file(new URL('../../package.json', import.meta.url)).json()).version as string;
      const install = join(root, 'release');
      const release = join(install, 'bin', version);
      await mkdir(join(release, 'plugins'), { recursive: true });
      await copyFile(binary, join(release, basename(binary)));
      await writeFile(join(install, 'version.txt'), `${version}\n`);
      mounts.push(...bind(install, '/usr/app/runtime'));
    }
    const name = `bungee-publication-${randomUUID()}`;
    const launch = `if [ ! -f ${database} ]; then ./docker-entrypoint.sh --initialize-config ${database}; fi
exec ./docker-entrypoint.sh`;
    const id = await docker(['create', '--pull=never', '--network', 'none', '--restart', 'no', '--no-healthcheck',
      '--name', name, '--cidfile', cidfile, ...mounts, '--volume', '/usr/app/data', '--volume', '/usr/app/logs',
      '--env', 'BUNGEE_PLUGIN_SECRETS_KEY', '--env', 'BUNGEE_INCLUDE_SYSTEM_PLUGINS=false', '--env', 'WORKER_COUNT=1',
      '--env', 'PLUGINS_DIR=/acceptance-plugins',
      '--env', 'BUNGEE_MANAGEMENT_HOST=127.0.0.1', '--env', 'HOST=127.0.0.1', '--env', 'LOG_LEVEL=error',
      match[1], '/bin/sh', '-ec', launch]);
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(id, (await readFile(cidfile, 'utf8')).trim());
    await docker(['start', id]);
    const running = spawnDocker(helper(id, '--before-kill'),
      AbortSignal.any([abort.signal, AbortSignal.timeout(125_000)]));
    const stderr = new Response(running.stderr).text();
    const reader = running.stdout.getReader();
    try {
      const decoder = new TextDecoder();
      let receipt = '';
      while (!receipt.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`drain checkpoint was not reached: ${await stderr}`);
        receipt += decoder.decode(chunk.value, { stream: true });
      }
      const checkpoint: Checkpoint = JSON.parse(receipt.trim());
      console.log(`Observed replacement draining at revision ${checkpoint.revision} with the prior worker still alive.`);
      await docker(['kill', '--signal', 'SIGKILL', id]);
      assert.equal(await docker(['inspect', '--format', '{{.State.Status}} {{.State.Pid}} {{.State.ExitCode}}', id]), 'exited 0 137');
      await running.exited;
      console.log('Container exited with status 137 after SIGKILL. Restarting the same container.');
      await docker(['start', id]);
      console.log(await docker(helper(id, '--after-restart', JSON.stringify(checkpoint)), 55_000));
    } catch (error) {
      const diagnostics = await docker(['logs', '--tail', '20', id], 5_000, true).catch(() => 'container logs unavailable');
      throw new Error(`${String(error)}\nContainer stdout:\n${diagnostics.replaceAll(pluginKey, '[redacted]')}`);
    } finally { await reader.cancel(); }
  } finally {
    try {
      const id = (await Bun.file(cidfile).exists()) ? (await readFile(cidfile, 'utf8')).trim() : '';
      if (id !== '') {
        assert.match(id, /^[0-9a-f]{64}$/);
        await docker(['rm', '--force', '--volumes', id], 20_000, true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
    }
  }
}

const args = process.argv.slice(2);
if (args[0] === '--before-kill') await beforeKill();
else if (args[0] === '--after-restart') await afterRestart(JSON.parse(args[1]));
else await host(args);
