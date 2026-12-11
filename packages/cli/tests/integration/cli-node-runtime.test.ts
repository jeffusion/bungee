import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installationRoot } from '../../../core/src/updates/installation';
import { getAssetName, getBinaryName } from '../../../core/src/updates/names';
import { RELEASE_API } from '../../../core/src/updates/release';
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

async function run(cwd: string, args: readonly string[], mode: 'direct' | 'umask' = 'direct', options: { preload?: string; systemPath?: boolean } = {}) {
  if (!node) throw new Error('The CLI integration requires Node.js on PATH');
  const env = { HOME: cwd, PATH: options.systemPath ? process.env.PATH ?? '' : cwd, BUNGEE_INSTALL_ROOT: join(cwd, 'install') };
  const command = mode === 'umask' ? ['/bin/sh', '-c', 'umask 0002; exec "$@"', 'sh', node, cli, ...args]
    : [node, ...(options.preload ? ['--import', options.preload] : []), cli, ...args];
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

test('the packed Node init installs a release and reuses it offline', async () => {
  const cwd = scratch();
  const version = '6.30.2';
  const asset = getAssetName();
  const assetUrl = `https://github.com/jeffusion/bungee/releases/download/v${version}/${asset}`;
  const source = join(cwd, 'payload');
  await mkdir(join(source, 'plugins'), { recursive: true });
  await writeFile(join(source, getBinaryName()), `#!/bin/sh\nset -eu\ncase "$1" in\n  --version) echo '${version}' ;;\n  --initialize-config)\n    test -n "$BUNGEE_PLUGIN_SECRETS_KEY"\n    touch "$2" "$(dirname "$2")/plugin-state.db" ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o700 });
  const archive = join(cwd, 'release.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', source, getBinaryName(), 'plugins']);
  const bytes = await readFile(archive);
  const release = { tag_name: `v${version}`, draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z',
    html_url: `https://github.com/jeffusion/bungee/releases/tag/v${version}`,
    assets: [{ name: asset, state: 'uploaded', size: bytes.length, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      browser_download_url: assetUrl }] };
  const preload = join(cwd, 'release-stub.mjs');
  await writeFile(preload, `import { readFileSync } from 'node:fs';
globalThis.fetch = async input => {
  const url = String(input);
  process.stderr.write('request ' + url + '\\n');
  if (url === ${JSON.stringify(RELEASE_API)}) return Response.json(${JSON.stringify(release)});
  if (url === ${JSON.stringify(assetUrl)}) return new Response(readFileSync(${JSON.stringify(archive)}));
  throw new Error('Unexpected request: ' + url);
};
`);
  const offline = join(cwd, 'offline.mjs');
  await writeFile(offline, `globalThis.fetch = async () => { throw new Error('unexpected-network-request'); };\n`);
  const first = await run(cwd, ['init'], 'direct', { preload, systemPath: true });
  expect(first.code, first.stderr).toBe(0);
  expect(first.stderr.split('\n').filter(line => line.startsWith('request ')))
    .toEqual([`request ${RELEASE_API}`, `request ${assetUrl}`]);
  const root = join(cwd, 'install');
  expect((await readFile(join(root, 'version.txt'), 'utf8')).trim()).toBe(version);
  await lstat(join(root, 'bin', version, getBinaryName()));
  const key = await readFile(join(root, 'data', 'plugin-secrets.key'), 'utf8');
  await lstat(join(root, 'data', 'bungee.db'));
  await lstat(join(root, 'data', 'plugin-state.db'));

  const second = await run(cwd, ['init'], 'direct', { preload: offline, systemPath: true });
  expect(second.code, second.stderr).toBe(0);
  expect(second.stdout + second.stderr).not.toContain('unexpected-network-request');
  expect(await readFile(join(root, 'data', 'plugin-secrets.key'), 'utf8')).toBe(key);
});

test('ui gives a manual URL when the system opener cannot launch', async () => {
  const cwd = scratch();
  for (const opener of ['open', 'xdg-open']) await writeFile(join(cwd, opener), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = await run(cwd, ['ui', '--port', '9190']);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain('Please open http://localhost:9190/ manually');
});
