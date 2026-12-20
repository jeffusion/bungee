import { describe, expect, test } from 'bun:test';
import * as path from 'path';
import { pluginBindingCapabilities } from '../../../src/plugin-manifest-catalog/manifest-values';
import { loadPluginArtifactManifest } from '../../../src/plugin-artifact-contract';

const BUILTIN_PLUGINS_DIR = path.resolve(import.meta.dir, '../../../../../plugins');

const BUILTIN_PLUGIN_NAMES = [
  'agy-router', 'chatgpt-oauth', 'codex-router',
  'key-access', 'key-rate-limit', 'llm-protocol-adapter', 'llm-tps', 'model-mapping', 'models-dev',
  'request-body-redaction', 'request-logs', 'token-budget', 'token-metering', 'token-stats', 'user-auth',
];

const SCOPED_BINDINGS: Record<string, ReturnType<typeof pluginBindingCapabilities>> = {
  'agy-router': { bindingScopes: ['route'], bindingConfigMode: 'settings-page' },
  'request-body-redaction': { bindingScopes: ['route', 'service'], bindingConfigMode: 'settings-page', bodyRedaction: true },
  'codex-router': { bindingScopes: ['route'], bindingConfigMode: 'inline' },
  // Endpoint provider plugins are never bound; their resources attach through `endpoint.provider`.
  'chatgpt-oauth': { bindingScopes: [], bindingConfigMode: 'inline' },
  'llm-protocol-adapter': { bindingScopes: ['route', 'service', 'upstream'], bindingConfigMode: 'inline' },
  'model-mapping': { bindingScopes: ['route', 'service', 'upstream'], bindingConfigMode: 'inline' },
};

describe('builtin plugin manifests', () => {
  test.each(BUILTIN_PLUGIN_NAMES)('loads %s as a vnext manifest', async (pluginName) => {
    const manifest = await loadPluginArtifactManifest(path.join(BUILTIN_PLUGINS_DIR, pluginName));

    expect(manifest.manifestContract).toBe('vnext');
    expect(manifest.schemaVersion).toBe(3);
    expect(manifest.artifactKind).toBe('runtime-plugin');
    expect(manifest.main).toBe('server/index.ts');
    expect(manifest.engines.bungee).toBe('^6.0.0');
    expect(manifest.configUpdate ?? 'static').toBe('static');
    expect(manifest.metadata?.name).toBeDefined();
    expect(manifest.translations?.en).toBeDefined();
    expect(manifest.translations?.['zh-CN']).toBeDefined();
    if (SCOPED_BINDINGS[pluginName]) expect(pluginBindingCapabilities(manifest)).toEqual(SCOPED_BINDINGS[pluginName]);
  });
});
