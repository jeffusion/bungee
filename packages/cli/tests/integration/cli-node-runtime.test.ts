import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installationRoot } from '../../../core/src/updates/installation';
import { makeCanonicalTempDir } from '../../../../tests/helpers/canonical-temp';

const node = Bun.which('node');
const cli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

function scratch() {
  const cwd = makeCanonicalTempDir('bungee-node-cli');
  dirs.push(cwd);
  return cwd;
}

async function run(cwd: string, args: readonly string[], mode: 'direct' | 'umask' = 'direct') {
  if (!node) throw new Error('The CLI integration requires Node.js on PATH');
  const env = { HOME: cwd, PATH: cwd, BUNGEE_INSTALL_ROOT: join(cwd, 'install') };
  const command = mode === 'umask' ? ['/bin/sh', '-c', 'umask 0002; exec "$@"', 'sh', node, cli, ...args] : [node, cli, ...args];
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test('the packed Node entry exports a real file and imports it with revision and operation ID', async () => {
  const cwd = scratch();
  const envelope = { routes: [], services: [] };
  const requests: string[] = [];
  let mutation: unknown;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = `${request.method} ${new URL(request.url).pathname}`;
    requests.push(path);
    if (path === 'GET /api/config/export') return Response.json(envelope);
    if (path === 'GET /api/config') return Response.json({ revision: 7 });
    if (path === 'POST /api/config/import') {
      const input = await request.json();
      mutation = input;
      if (input.expected_revision !== 7 || typeof input.mutation_id !== 'string') return new Response(null, { status: 422 });
      return Response.json({ operation_id: input.mutation_id, revision: 8 });
    }
    return new Response(null, { status: 404 });
  } });
  try {
    const file = join(cwd, 'snapshot.json');
    const args = ['--host', '127.0.0.1', '--port', String(server.port), '--file', file];
    const saved = await run(cwd, ['config', 'export', ...args]);
    expect(saved.code, saved.stderr).toBe(0);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(envelope);
    const imported = await run(cwd, ['config', 'import', ...args]);
    expect(imported.code, imported.stderr).toBe(0);
    expect(imported.stdout).toContain('Config saved');
    expect(mutation).toEqual({ expected_revision: 7, mutation_id: expect.stringMatching(/^[a-f0-9-]{36}$/u), envelope });
    expect(requests).toEqual(['GET /api/config/export', 'GET /api/config', 'POST /api/config/import']);
    await expect(lstat(join(cwd, 'install'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { server.stop(true); }
});

test('status creates a private root under a group-writable umask; start requires an installed runtime', async () => {
  const cwd = scratch();
  const status = await run(cwd, ['status'], 'umask');
  expect(status.code, status.stderr).toBe(0);
  const root = join(cwd, 'install');
  const keyFile = join(root, 'data', 'plugin-secrets.key');
  expect((await lstat(root)).mode & 0o777).toBe(0o700);
  expect(installationRoot(root)).toBe(root);
  await expect(lstat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' });

  await writeFile(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
  const start = await run(cwd, ['start']);
  expect(start.code).toBe(1);
  expect(start.stderr).toContain('Bungee runtime is not installed. Run bungee init first.');
  await expect(lstat(join(root, 'version.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('the packed Node init rejects a missing selected binary without creating a key', async () => {
  const cwd = scratch();
  const root = join(cwd, 'install');
  await mkdir(root, { mode: 0o700 });
  await writeFile(join(root, 'version.txt'), '6.29.0\n', { mode: 0o600 });
  const init = await run(cwd, ['init']);
  expect(init.code).toBe(1);
  expect(init.stderr).toContain('Run bungee upgrade --force to reinstall.');
  await expect(lstat(join(root, 'data', 'plugin-secrets.key'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('ui gives a manual URL when the system opener cannot launch', async () => {
  const cwd = scratch();
  for (const opener of ['open', 'xdg-open']) await writeFile(join(cwd, opener), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = await run(cwd, ['ui', '--port', '9190']);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain('Please open http://localhost:9190/ manually');
});
