import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAssetName, getBinaryName } from '../../../../core/src/updates/names';
import { RELEASE_API } from '../../../../core/src/updates/release';
import { pluginSecretsKeyPath, readPluginSecretsKey } from '../../../src/config/plugin-secrets-key';
import { makeCanonicalTempDir } from '../../../../../tests/helpers/daemon-fixture';

const command = new URL('../../../src/commands/init.ts', import.meta.url).href;
const binaryManager = new URL('../../../src/binary/manager.ts', import.meta.url).href;
const version = '6.29.1';
const asset = getAssetName();
const assetUrl = `https://github.com/jeffusion/bungee/releases/download/v${version}/${asset}`;
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

function database(): string {
  const dir = makeCanonicalTempDir('bungee-cli-init');
  directories.push(dir);
  return join(dir, 'data', 'bungee.db');
}

async function initialize(db: string, parameter?: string, environment?: string) {
  const core = fileURLToPath(new URL('../../../../core/dist/main.js', import.meta.url));
  const source = `import {initCommand} from ${JSON.stringify(command)}; await initCommand({pluginSecretsKey:process.argv[1],directLaunch:{executable:process.execPath,entrypoint:${JSON.stringify(core)}}});`;
  const env: NodeJS.ProcessEnv = { ...process.env, BUNGEE_INSTALL_ROOT: dirname(dirname(db)), BUNGEE_CONFIG_DB_PATH: db, BUNGEE_ACCESS_DB_PATH: join(dirname(dirname(db)), 'logs', 'access.db'), BUNGEE_INCLUDE_SYSTEM_PLUGINS: 'false' };
  delete env.BUNGEE_PLUGIN_SECRETS_KEY;
  if (environment !== undefined) env.BUNGEE_PLUGIN_SECRETS_KEY = environment;
  const child = Bun.spawn([process.execPath, '-e', source, ...(parameter === undefined ? [] : [parameter])], { env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

test('init persists its generated key and remains idempotent without environment configuration', async () => {
  const db = database();
  const first = await initialize(db);
  expect(first.code, first.stderr).toBe(0);
  const key = await readPluginSecretsKey(db);
  expect(first.stdout + first.stderr).not.toContain(key);
  expect(await Bun.file(db).exists()).toBe(true);
  expect(await Bun.file(join(dirname(db), 'plugin-state.db')).exists()).toBe(true);
  const second = await initialize(db);
  expect(second.code, second.stderr).toBe(0);
  expect(await readPluginSecretsKey(db)).toBe(key);
});

test('init persists environment input and gives the explicit parameter precedence', async () => {
  const environment = randomBytes(32).toString('base64'), parameter = randomBytes(32).toString('base64');
  const envDb = database(), parameterDb = database();
  const fromEnv = await initialize(envDb, undefined, environment);
  expect(fromEnv.code, fromEnv.stderr).toBe(0);
  expect(await readPluginSecretsKey(envDb)).toBe(environment);
  const fromParameter = await initialize(parameterDb, parameter, environment);
  expect(fromParameter.code, fromParameter.stderr).toBe(0);
  expect(await readPluginSecretsKey(parameterDb)).toBe(parameter);
  expect(fromParameter.stdout + fromParameter.stderr).not.toContain(parameter);
  const conflict = await initialize(parameterDb, undefined, environment);
  expect(conflict.code).toBe(1);
  expect(conflict.stdout + conflict.stderr).not.toContain(environment);
  expect(await readPluginSecretsKey(parameterDb)).toBe(parameter);
});

async function releaseArchive(root: string): Promise<string> {
  const source = join(root, 'payload');
  await mkdir(join(source, 'plugins'), { recursive: true });
  await writeFile(join(source, getBinaryName()), `#!/bin/sh
set -eu
case "$1" in
  --version) echo '${version}' ;;
  --initialize-config)
    test -n "$BUNGEE_PLUGIN_SECRETS_KEY"
    touch "$2" "\${2%/*}/plugin-state.db" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const archive = join(root, 'release.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', source, getBinaryName(), 'plugins']);
  return archive;
}

async function runInitWithStub(db: string, options: { archive?: string; failDownload?: boolean; checkOnly?: boolean } = {}) {
  const root = dirname(dirname(db));
  const bytes = options.archive ? await readFile(options.archive) : null;
  const release = { tag_name: `v${version}`, draft: false, prerelease: false,
    published_at: '2026-10-26T00:00:00Z', html_url: `https://github.com/jeffusion/bungee/releases/tag/v${version}`,
    assets: [{ name: asset, state: 'uploaded', size: bytes?.length ?? 1,
      digest: `sha256:${bytes ? createHash('sha256').update(bytes).digest('hex') : '0'.repeat(64)}`, browser_download_url: assetUrl }] };
  const source = `
    import { initCommand } from ${JSON.stringify(command)};
    import { BinaryManager } from ${JSON.stringify(binaryManager)};
    const { archive, failDownload, checkOnly } = ${JSON.stringify(options)};
    const requests = [];
    const http = async input => {
      const url = String(input);
      requests.push(url);
      if ((archive || failDownload) && url === ${JSON.stringify(RELEASE_API)}) return Response.json(${JSON.stringify(release)});
      if (url === ${JSON.stringify(assetUrl)}) {
        if (failDownload) return new Response(null, { status: 503 });
        if (archive) return new Response(Bun.file(archive));
      }
      throw new Error('Unexpected request: ' + url);
    };
    globalThis.fetch = http;
    try {
      if (checkOnly) await BinaryManager.ensureBinary();
      else await initCommand({ http });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    } finally { console.log(JSON.stringify(requests)); }
  `;
  const child = Bun.spawn([process.execPath, '-e', source], {
    env: { BUNGEE_INSTALL_ROOT: root, HOME: root, PATH: process.env.PATH }, stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stderr, requests: JSON.parse(stdout.trimEnd().split('\n').at(-1)!) };
}

async function expectNoInitialization(db: string) {
  for (const path of [db, pluginSecretsKeyPath(db), join(dirname(db), 'plugin-state.db')]) {
    expect(await Bun.file(path).exists()).toBe(false);
  }
}

test('init installs the runtime once and reuses it without requesting a release', async () => {
  const db = database();
  const root = dirname(dirname(db));
  const archive = await releaseArchive(root);
  const first = await runInitWithStub(db, { archive });
  expect(first.code, first.stderr).toBe(0);
  expect(first.requests).toEqual([RELEASE_API, assetUrl]);
  expect((await readFile(join(root, 'version.txt'), 'utf8')).trim()).toBe(version);
  expect(await Bun.file(join(root, 'bin', version, getBinaryName())).exists()).toBe(true);
  expect(await Bun.file(db).exists()).toBe(true);
  expect(await Bun.file(join(dirname(db), 'plugin-state.db')).exists()).toBe(true);
  const key = await readPluginSecretsKey(db);

  const second = await runInitWithStub(db);
  expect(second.code, second.stderr).toBe(0);
  expect(second.requests).toEqual([]);
  expect(await readPluginSecretsKey(db)).toBe(key);
});

test('a failed runtime download leaves no selected version or initialized data', async () => {
  const db = database();
  const root = dirname(dirname(db));
  const result = await runInitWithStub(db, { failDownload: true });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('download_failed');
  expect(result.requests).toEqual([RELEASE_API, assetUrl]);
  expect(await Bun.file(join(root, 'version.txt')).exists()).toBe(false);
  expect(await Bun.file(join(root, 'update.lock')).exists()).toBe(false);
  await expectNoInitialization(db);
});

test('init rejects an incomplete selected runtime without downloading', async () => {
  const db = database();
  await writeFile(join(dirname(dirname(db)), 'version.txt'), `${version}\n`, { mode: 0o600 });
  const result = await runInitWithStub(db);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Run bungee upgrade --force to reinstall.');
  expect(result.requests).toEqual([]);
  await expectNoInitialization(db);
});

test('init does not treat a dangling version selection as an uninstalled runtime', async () => {
  const db = database();
  await symlink('missing-version', join(dirname(dirname(db)), 'version.txt'));
  const result = await runInitWithStub(db);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('version metadata is invalid or unreadable');
  expect(result.stderr).not.toContain('bungee upgrade --force');
  expect(result.requests).toEqual([]);
  await expectNoInitialization(db);
});

test('first-time init does not install while daemon metadata is present', async () => {
  const db = database();
  const root = dirname(dirname(db));
  await mkdir(join(root, 'run'));
  await writeFile(join(root, 'run', 'daemon.json'), '{}', { mode: 0o600 });
  const result = await runInitWithStub(db, { failDownload: true });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('update_busy');
  expect(result.requests).toEqual([RELEASE_API]);
  expect(await Bun.file(join(root, 'version.txt')).exists()).toBe(false);
  await expectNoInitialization(db);
});

test('checking for a runtime on an uninstalled root does not request a release', async () => {
  const result = await runInitWithStub(database(), { checkOnly: true });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Run bungee init first.');
  expect(result.requests).toEqual([]);
});
