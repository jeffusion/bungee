import { expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadImmutableControlArtifact } from '../../../src/plugin-control/artifact-loader';
import type { ControlHostContext, PluginControl } from '../../../src/plugin-control/contracts';
import { parsePluginManifestText } from '../../../src/plugin-manifest-catalog';
import { PluginManifestCatalog } from '../../../src/plugin-manifest-catalog/catalog';
import { PluginStateClient } from '../../../src/plugin-state/client';
import { createAsyncMasterStats, migrateAccessDatabaseAsync } from '../../../src/master-runtime/observability-client';
import type { MasterStatsApi } from '../../../src/master-runtime/master-stats';
import type { TokenStatsMeteringStorage } from '../../../src/plugin.types.ts';

const builtRoot = resolve(import.meta.dir, '../../../dist/plugins');
const sourceRoot = resolve(import.meta.dir, '../../../../../plugins');
const builtinNames = [
  'agy-router', 'anthropic-request-sanitizer', 'anthropic-tool-name-transformer', 'chatgpt-oauth', 'codex-router',
  'deepseek-reasoning-fix', 'key-access', 'key-rate-limit', 'llm-protocol-adapter', 'llm-tps',
  'model-mapping', 'models-dev', 'request-body-redaction', 'request-logs', 'signature-repair',
  'token-budget', 'token-metering', 'token-stats', 'user-auth',
];
let catalogPromise: ReturnType<typeof PluginManifestCatalog.build> | undefined;
function builtCatalog() {
  return catalogPromise ??= PluginManifestCatalog.build({ scanDirectories: [builtRoot] });
}

test('distribution catalog preserves all built-in manifests and loads their controls', async () => {
  const catalog = await builtCatalog();
  expect(catalog.names()).toEqual(builtinNames);
  for (const record of catalog.records()) {
    const name = record.name;
    const source = parsePluginManifestText(await Bun.file(join(sourceRoot, name, 'manifest.json')).text());
    expect(record.manifest).toEqual({
      ...source,
      main: 'index.js',
      ...(source.control ? { control: { ...source.control, entry: 'control.js' } } : {}),
      ...(source.ingress ? { ingress: { ...source.ingress, entry: 'ingress.js' } } : {}),
    });
    expect(record.mainPath).toBe(await realpath(join(builtRoot, name, 'index.js')));
    if (record.controlPath) {
      expect(typeof (await loadImmutableControlArtifact(record)).createControl).toBe('function');
      const contents = await Bun.file(record.controlPath).text();
      expect(contents).not.toContain('aliasedRequire');
      expect(contents).not.toContain('winston-daily-rotate-file');
    }
  }
});

test('formal token statistics and budget bundles start against the real plugin-state Worker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bungee-built-control-start-'));
  let state: PluginStateClient | undefined;
  let observations: MasterStatsApi | undefined;
  const controls: PluginControl[] = [];
  const lifetime = new AbortController();
  try {
    const catalog = await builtCatalog();
    state = await PluginStateClient.open(join(directory, 'plugin-state.db'), { initialize: true });
    const accessDatabase = join(directory, 'access.db');
    await migrateAccessDatabaseAsync(accessDatabase);
    observations = await createAsyncMasterStats(accessDatabase);
    await observations.registerObservationAdapter!('token-stats', catalog.get('token-stats')!.controlPath!);
    for (const name of ['token-stats', 'token-budget']) {
      const artifact = await loadImmutableControlArtifact(catalog.get(name)!);
      const kv = state.storage.create(name);
      const storage = name === 'token-stats'
        ? Object.freeze({ ...kv, metering: observations.observationAdapter!('token-stats') as unknown as TokenStatsMeteringStorage })
        : kv;
      const context: ControlHostContext = {
        signal: lifetime.signal, storage,
        secretStore: state.secretStores.create(name),
        durableState: state.durableState(name),
      };
      const control = artifact.createControl(context);
      controls.push(control);
      await control.start();
      const path = name === 'token-stats' ? '/stats?range=1h' : '/keys/artifact-test-key';
      const api = control.api.find(api => api.path === (name === 'token-stats' ? '/stats' : '/keys/:keyId'))!;
      const response = await api.invoke({ ...context, request: new Request(`http://localhost${path}`), requestSignal: lifetime.signal });
      expect(response.status).toBe(200);
      const body = await response.json() as { active?: boolean; data?: unknown[] };
      if (name === 'token-budget') expect(body.active).toBe(true);
      else expect(body.data).toEqual([]);
    }
  } finally {
    for (const control of controls.reverse()) await control.dispose();
    lifetime.abort();
    await observations?.close();
    await state?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
