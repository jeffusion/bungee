import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { ScopedPluginRegistry } from '../../../src/scoped-plugin-registry';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PluginRegistry } from '../../../src/plugin-registry';
import { PluginRuntimeOrchestrator } from '../../../src/plugin-runtime-orchestrator';
import {
  CORE_HOST_VERSION,
  PLUGIN_MANIFEST_ENGINE_MISMATCH_ERROR,
  PLUGIN_MANIFEST_MISSING_ARTIFACT_ERROR,
  PLUGIN_MANIFEST_SCHEMA_MISMATCH_ERROR,
  PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR,
  SUPPORTED_PLUGIN_CAPABILITIES,
  PluginManifestValidationError,
  loadPluginArtifactManifest,
} from '../../../src/plugin-artifact-contract';
import { parsePluginManifestText } from '../../../src/plugin-manifest-catalog';

const tempRoots: string[] = [];

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'bungee-plugin-manifest-vnext-'));
  tempRoots.push(root);
  return root;
}

function writePluginModule(targetPath: string, pluginName: string): void {
  writeFileSync(
    targetPath,
    `export default class ManifestContractPlugin {
  static version = '1.0.0';

  static async createHandler(config) {
    return {
      pluginName: ${JSON.stringify(pluginName)},
      config,
      bodyRequirements() { return Object.freeze({ request: 'none' }); },
      register() {},
    };
  }
}
`
  );
}

function createPluginArtifact(
  root: string,
  pluginName: string,
  manifest: Record<string, unknown>,
): string {
  const pluginDir = join(root, pluginName);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  if (typeof manifest.main === 'string') {
    const entryPath = join(pluginDir, manifest.main);
    mkdirSync(dirname(entryPath), { recursive: true });
    writePluginModule(entryPath, pluginName);
  }

  const control = manifest.control as { entry?: unknown } | undefined;
  if (typeof control?.entry === 'string') {
    const controlPath = join(pluginDir, control.entry);
    mkdirSync(dirname(controlPath), { recursive: true });
    writeFileSync(controlPath, 'export default { createControl() { return { api: [], rpc: [], start() {}, dispose() {} }; } };\n');
  }

  return pluginDir;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('plugin manifest vNext contract', () => {
  for (const activated of [false, true]) {
    test(`global manifest ${activated ? 'serves without any bindings' : 'does not run when inactive'}`, async () => {
      const root = createTempRoot();
      const name = 'automatic-global-plugin';
      createPluginArtifact(join(root, 'plugins'), name, {
        name, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
        main: 'server/index.ts', runtimeScope: 'global', capabilities: ['hooks', 'dynamicRuntimeLoad'],
        uiExtensionMode: 'none', engines: { bungee: `^${CORE_HOST_VERSION}` },
      });
      const orchestrator = new PluginRuntimeOrchestrator(root, activated ? [name] : []);
      try {
        const result = await orchestrator.applyConfig({ routes: [{ path: '/any', endpoints: [{ target: 'http://example.test' }] }] });
        const status = result.status.plugins.find((plugin) => plugin.pluginName === name);
        expect(status?.state.runtime.servingScopes).toEqual(activated ? [{ type: 'global' }] : []);
        expect(orchestrator.getScopedRegistry()?.getGlobalInstances()).toHaveLength(activated ? 1 : 0);
      } finally { await orchestrator.destroy(); }
    });
  }

  test('global activation replaces legacy scoped bindings with exactly one global instance', async () => {
    const root = createTempRoot();
    const name = 'automatic-global-plugin';
    const dir = createPluginArtifact(join(root, 'plugins'), name, {
      name, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
      main: 'server/index.ts', runtimeScope: 'global', capabilities: ['hooks', 'dynamicRuntimeLoad'],
      uiExtensionMode: 'none', engines: { bungee: `^${CORE_HOST_VERSION}` },
    });
    const binding = { name, path: join(dir, 'server/index.ts') };
    const orchestrator = new PluginRuntimeOrchestrator(root, [name]);
    try {
      const result = await orchestrator.applyConfig({
        plugins: [{ ...binding, enabled: false }],
        services: [{ id:'svc', name: 'svc', plugins: [binding], endpoints: [{ target: 'http://example.test', plugins: [binding] }] }],
        routes: [{ path: '/any', service_references:[{id:'ref-'+('svc'),service_id:'svc',position:0,weight:100,priority:1,is_disabled:false}], plugins: [binding] }],
      });
      const status = result.status.plugins.find((plugin) => plugin.pluginName === name);
      expect(status?.state.runtime.servingScopes).toEqual([{ type: 'global' }]);
      expect(result.runtime.success).toBe(1);
    } finally { await orchestrator.destroy(); }
  });

  test('an activated global plugin cannot silently fail initialization', async () => {
    const root = createTempRoot();
    const name = 'failing-global-plugin';
    const dir = createPluginArtifact(join(root, 'plugins'), name, {
      name, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
      main: 'server/index.ts', runtimeScope: 'global', capabilities: ['hooks', 'dynamicRuntimeLoad'],
      uiExtensionMode: 'none', engines: { bungee: `^${CORE_HOST_VERSION}` },
    });
    writeFileSync(join(dir, 'server/index.ts'), `export default class {
      static name = '${name}'; static version = '1.0.0';
      static async createHandler() { throw new Error('fixture init failure'); }
    }`);
    const orchestrator = new PluginRuntimeOrchestrator(root, [name]);
    const initialize = ScopedPluginRegistry.prototype.initializeFromConfig;
    const registry = spyOn(ScopedPluginRegistry.prototype, 'initializeFromConfig').mockImplementation(function (this: ScopedPluginRegistry, ...args) {
      this.setRetryOptions({ retryDelayMs: 0 });
      return initialize.apply(this, args);
    });
    try {
      await expect(orchestrator.applyConfig({ routes: [] })).rejects.toThrow('Activated global plugins failed to start');
    } finally {
      registry.mockRestore();
      await orchestrator.destroy();
    }
  });

  test('artifact validation rejects invalid runtime scopes and global API-only plugins', async () => {
    const root = createTempRoot();
    for (const [name, runtimeScope, capabilities] of [
      ['invalid-global-scope', 'route', ['hooks', 'dynamicRuntimeLoad']],
      ['global-without-hooks', 'global', ['api', 'dynamicRuntimeLoad']],
    ] as const) {
      const dir = createPluginArtifact(root, name, {
        name, version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin',
        main: 'server/index.ts', runtimeScope, capabilities,
        uiExtensionMode: 'none', engines: { bungee: `^${CORE_HOST_VERSION}` },
      });
      await expect(loadPluginArtifactManifest(dir)).rejects.toThrow('runtimeScope');
    }
  });

  test('artifact validation rejects invalid or overreaching configuration update policies', async () => {
    const root = createTempRoot();
    const base = {
      version: '1.0.0', schemaVersion: 3, artifactKind: 'runtime-plugin', main: 'server/index.ts',
      uiExtensionMode: 'none', engines: { bungee: `^${CORE_HOST_VERSION}` },
    };
    const cases = [
      { name: 'invalid-config-update', manifest: { capabilities: ['hooks', 'dynamicRuntimeLoad'], configUpdate: 'hot' }, fragment: 'configUpdate' },
      { name: 'dynamic-hookless', manifest: { capabilities: ['api', 'dynamicRuntimeLoad'], configUpdate: 'dynamic' }, fragment: 'requires the hooks capability' },
      { name: 'dynamic-with-ingress', manifest: {
        capabilities: ['hooks', 'dynamicRuntimeLoad'], configUpdate: 'dynamic', ingress: { entry: 'server/index.ts' },
      }, fragment: 'ingress plugins' },
      { name: 'dynamic-with-services', manifest: {
        capabilities: ['hooks', 'dynamicRuntimeLoad'], configUpdate: 'dynamic',
        services: { provides: [{ id: 'counter', version: 1, process: 'worker' }] },
      }, fragment: 'service plugins' },
    ] as const;
    for (const { name, manifest, fragment } of cases) {
      const dir = createPluginArtifact(root, name, { name, ...base, ...manifest });
      const error = await loadPluginArtifactManifest(dir).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PluginManifestValidationError);
      expect((error as PluginManifestValidationError).message).toContain(fragment);
      expect((error as PluginManifestValidationError).message).toStartWith('artifact validation error:');
      expect((error as PluginManifestValidationError).details.validationFailureCode).toBe('invalid-manifest');
    }
    const accepted = createPluginArtifact(root, 'dynamic-stateless-hook', {
      name: 'dynamic-stateless-hook', ...base, capabilities: ['hooks', 'dynamicRuntimeLoad'], configUpdate: 'dynamic',
    });
    expect((await loadPluginArtifactManifest(accepted)).configUpdate).toBe('dynamic');
  });

  test('accepts a builtin native settings component and preserves its settings route', () => {
    const parsed = parsePluginManifestText(JSON.stringify({
      name: 'native-settings',
      version: '1.0.0',
      builtin: true,
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'server/index.ts',
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'],
      uiExtensionMode: 'native-static',
      engines: { bungee: `^${CORE_HOST_VERSION}` },
      ui: { components: [{ name: 'NativeSettings', entry: 'ui/NativeSettings.svelte' }] },
      contributes: { settings: '/settings', nativeSettingsComponent: 'NativeSettings' },
    }));

    expect(parsed.contributes?.settings).toBe('/settings');
    expect(parsed.contributes?.nativeSettingsComponent).toBe('NativeSettings');
  });

  test('strictly rejects invalid native settings ownership and contract fields', () => {
    const base = {
      name: 'native-settings',
      version: '1.0.0',
      builtin: true,
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'server/index.ts',
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'],
      uiExtensionMode: 'native-static',
      engines: { bungee: `^${CORE_HOST_VERSION}` },
      ui: { components: [{ name: 'NativeSettings', entry: 'ui/NativeSettings.svelte' }] },
      contributes: { settings: '/settings', nativeSettingsComponent: 'NativeSettings' },
    };
    const rejects = (overrides: Record<string, unknown>, fragment: string) => {
      expect(() => parsePluginManifestText(JSON.stringify({ ...base, ...overrides }))).toThrow(fragment);
    };

    rejects({ builtin: false }, 'requires builtin manifest');
    rejects({ uiExtensionMode: 'sandbox-iframe', capabilities: ['hooks', 'dynamicRuntimeLoad', 'sandboxUiExtension'] }, 'requires uiExtensionMode');
    rejects({ capabilities: ['hooks', 'dynamicRuntimeLoad'] }, 'capability/ui mode mismatch');
    rejects({ contributes: { settings: '/settings', nativeSettingsComponent: 'MissingSettings' } }, 'unknown component');
    rejects({ contributes: { nativeSettingsComponent: 'NativeSettings' } }, 'requires contributes.settings');
    rejects({ contributes: { settings: '/settings', nativeSettingsComponent: '__proto__' } }, 'identifier');
    rejects({ contributes: { settings: '/settings', nativeSettingsComponent: 'NativeSettings', nativePages: [] } }, 'unknown field');
  });

  test('accepts valid vNext manifest with explicit schema, capabilities, artifact and engine contract', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-vnext-ok', {
      name: 'manifest-vnext-ok',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks', 'api', 'nativeWidgetsStatic', 'sandboxUiExtension', 'dynamicRuntimeLoad', 'controlPlane'],
      uiExtensionMode: 'sandbox-iframe',
      control: { entry: 'server/control.ts', rpc: [] },
      engines: {
        bungee: `^${CORE_HOST_VERSION}`,
      },
      contributes: {
        api: [{ path: '/summary', methods: ['GET'], handler: 'getSummary', execution: 'control' }],
      },
    });

    const loaded = await loadPluginArtifactManifest(pluginDir);

    expect(loaded.schemaVersion).toBe(3);
    expect(loaded.artifactKind).toBe('runtime-plugin');
    expect(loaded.capabilities).toEqual(['hooks', 'api', 'nativeWidgetsStatic', 'sandboxUiExtension', 'dynamicRuntimeLoad', 'controlPlane']);
    expect(loaded.uiExtensionMode).toBe('sandbox-iframe');
    expect(loaded.engines.bungee).toBe(`^${CORE_HOST_VERSION}`);
    expect(loaded.manifestContract).toBe('vnext');
  });

  test('deterministically rejects unsupported capabilities instead of silently falling back', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-vnext-unsupported-capability', {
      name: 'manifest-vnext-unsupported-capability',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks', 'nativeRuntimeInjection'],
      uiExtensionMode: 'none',
      engines: {
        bungee: `^${CORE_HOST_VERSION}`,
      },
    });

    await Promise.resolve(expect(loadPluginArtifactManifest(pluginDir)).rejects.toThrow(
      `${PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR}: nativeRuntimeInjection`
    ));

    const registry = new PluginRegistry(root);
    const loadedPlugins = await registry.scanAndLoadPlugins(root, true);

    expect(loadedPlugins).toEqual([]);
    expect(registry.getPluginManifest('manifest-vnext-unsupported-capability')).toBeUndefined();
  });

  test('rejects vNext manifest when engines.bungee does not match host version', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-vnext-engine-mismatch', {
      name: 'manifest-vnext-engine-mismatch',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks'],
      uiExtensionMode: 'none',
      engines: {
        bungee: '<3.0.0',
      },
    });

    await Promise.resolve(expect(loadPluginArtifactManifest(pluginDir)).rejects.toThrow(PLUGIN_MANIFEST_ENGINE_MISMATCH_ERROR));

    const registry = new PluginRegistry(root);
    const loadedPlugins = await registry.scanAndLoadPlugins(root, true);

    expect(loadedPlugins).toEqual([]);
    expect(registry.getPluginManifest('manifest-vnext-engine-mismatch')).toBeUndefined();
  });

  test('rejects vNext manifest when schemaVersion does not match supported host schema', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-vnext-schema-mismatch', {
      name: 'manifest-vnext-schema-mismatch',
      version: '1.0.0',
      schemaVersion: 999,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks'],
      uiExtensionMode: 'none',
      engines: {
        bungee: `^${CORE_HOST_VERSION}`,
      },
    });

    await Promise.resolve(expect(loadPluginArtifactManifest(pluginDir)).rejects.toThrow(PLUGIN_MANIFEST_SCHEMA_MISMATCH_ERROR));

    const registry = new PluginRegistry(root);
    const loadedPlugins = await registry.scanAndLoadPlugins(root, true);
    const snapshot = registry.getPluginStateSnapshot('manifest-vnext-schema-mismatch');

    expect(loadedPlugins).toEqual([]);
    expect(snapshot?.validation).toBe('quarantined');
    expect(snapshot?.contract?.schemaVersion).toBe(999);
    expect(snapshot?.contract?.validationFailureCode).toBe('schema-mismatch');
  });

  test('rejects manifest without the explicit v2 contract', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-missing-v2-contract', {
      name: 'manifest-missing-v2-contract',
      version: '1.0.0',
      main: 'dist/index.js',
      contributes: {
        api: [{ path: '/summary', methods: ['GET'], handler: 'getSummary', execution: 'control' }],
      },
    });

    await Promise.resolve(expect(loadPluginArtifactManifest(pluginDir)).rejects.toThrow('manifest field "schemaVersion"'));

    const registry = new PluginRegistry(root);
    const loadedPlugins = await registry.scanAndLoadPlugins(root, true);

    expect(loadedPlugins).toEqual([]);
    expect(registry.getPluginManifest('manifest-missing-v2-contract')).toBeUndefined();
  });

  test('wires manifest validation failures into orchestrator status and keeps them non-serving', async () => {
    const root = createTempRoot();
    const supportedCapabilityDir = createPluginArtifact(root, 'manifest-vnext-serve-ok', {
      name: 'manifest-vnext-serve-ok',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks', 'dynamicRuntimeLoad'],
      uiExtensionMode: 'none',
      engines: { bungee: `^${CORE_HOST_VERSION}` },
    });
    const unsupportedCapabilityDir = createPluginArtifact(root, 'manifest-vnext-status-unsupported-capability', {
      name: 'manifest-vnext-status-unsupported-capability',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks', 'nativeRuntimeInjection'],
      uiExtensionMode: 'none',
      engines: { bungee: `^${CORE_HOST_VERSION}` },
    });
    const missingArtifactDir = createPluginArtifact(root, 'manifest-vnext-status-missing-artifact', {
      name: 'manifest-vnext-status-missing-artifact',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'dist/index.js',
      capabilities: ['hooks'],
      uiExtensionMode: 'none',
      engines: { bungee: `^${CORE_HOST_VERSION}` },
    });
    rmSync(join(missingArtifactDir, 'dist'), { recursive: true, force: true });

    const rejected = new PluginRuntimeOrchestrator(root, [
      'manifest-vnext-serve-ok',
      'manifest-vnext-status-unsupported-capability',
      'manifest-vnext-status-missing-artifact',
    ]);
    try {
      await expect(rejected.applyConfig({ plugins: [
        { name: 'manifest-vnext-serve-ok', path: join(supportedCapabilityDir, 'dist/index.js'), enabled: true },
        { name: 'manifest-vnext-status-unsupported-capability', path: join(unsupportedCapabilityDir, 'dist/index.js'), enabled: true },
        { name: 'manifest-vnext-status-missing-artifact', path: join(missingArtifactDir, 'dist/index.js'), enabled: true },
      ], routes: [] })).rejects.toThrow('plugin is not present in the dependency catalog');
      expect(rejected.getScopedRegistry()).toBeNull();
    } finally { await rejected.destroy(); }
    const orchestrator = new PluginRuntimeOrchestrator(root, ['manifest-vnext-serve-ok']);

    try {
      const result = await orchestrator.applyConfig({
        plugins: [
          { name: 'manifest-vnext-serve-ok', path: join(supportedCapabilityDir, 'dist/index.js'), enabled: true },
          { name: 'manifest-vnext-status-unsupported-capability', path: join(unsupportedCapabilityDir, 'dist/index.js'), enabled: true },
          { name: 'manifest-vnext-status-missing-artifact', path: join(missingArtifactDir, 'dist/index.js'), enabled: true },
        ],
        routes: [],
      });

      const serving = result.status.plugins.find((plugin) => plugin.pluginName === 'manifest-vnext-serve-ok');
      const unsupportedCapability = result.status.plugins.find((plugin) => plugin.pluginName === 'manifest-vnext-status-unsupported-capability');
      const missingArtifact = result.status.plugins.find((plugin) => plugin.pluginName === 'manifest-vnext-status-missing-artifact');
      const leakedClassName = result.status.plugins.find((plugin) => plugin.pluginName === 'ManifestContractPlugin');

      expect(serving?.state.lifecycle).toBe('serving');
      expect(result.runtime.success).toBe(1);
      expect(result.runtime.failed).toBe(0);
      expect(result.diff.added).not.toContain('ManifestContractPlugin');
      expect(leakedClassName).toBeUndefined();

      expect(unsupportedCapability?.state.lifecycle).toBe('quarantined');
      expect(unsupportedCapability?.state.states.scopedServing).toBe('non-serving');
      expect(unsupportedCapability?.sources.runtime).toBe(false);
      expect(unsupportedCapability?.state.contract?.schemaVersion).toBe(3);
      expect(unsupportedCapability?.state.contract?.capabilities).toEqual(['hooks', 'nativeRuntimeInjection']);
      expect(unsupportedCapability?.state.contract?.validationFailureCode).toBe('unsupported-capability');
      expect(unsupportedCapability?.state.failures.validation).toEqual({
        stage: 'validation',
        classification: 'quarantined',
        code: 'unsupported-capability',
        reason: expect.stringContaining(PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR),
      });
      expect(unsupportedCapability?.state.reasons.validation).toContain(PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR);

      expect(missingArtifact?.state.lifecycle).toBe('degraded');
      expect(missingArtifact?.state.states.scopedServing).toBe('non-serving');
      expect(missingArtifact?.sources.runtime).toBe(false);
      expect(missingArtifact?.state.contract?.schemaVersion).toBe(3);
      expect(missingArtifact?.state.contract?.main).toBe('dist/index.js');
      expect(missingArtifact?.state.contract?.validationFailureCode).toBe('missing-artifact');
      expect(missingArtifact?.state.failures.validation).toEqual({
        stage: 'validation',
        classification: 'degraded',
        code: 'missing-artifact',
        reason: expect.stringContaining(PLUGIN_MANIFEST_MISSING_ARTIFACT_ERROR),
      });
      expect(missingArtifact?.state.reasons.validation).toContain(PLUGIN_MANIFEST_MISSING_ARTIFACT_ERROR);
    } finally {
      await orchestrator.destroy();
    }
  });

  test('serves a source entry when its manifest has the complete v2 contract', async () => {
    const root = createTempRoot();
    const pluginDir = createPluginArtifact(root, 'manifest-vnext-source-entry', {
      name: 'manifest-vnext-source-entry',
      version: '1.0.0',
      schemaVersion: 3,
      artifactKind: 'runtime-plugin',
      main: 'server/index.ts',
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'api', 'controlPlane'],
      uiExtensionMode: 'none',
      control: { entry: 'server/control.ts', rpc: [] },
      engines: { bungee: `^${CORE_HOST_VERSION}` },
      contributes: {
        api: [{ path: '/summary', methods: ['GET'], handler: 'getSummary', execution: 'control' }],
      },
    });

    const orchestrator = new PluginRuntimeOrchestrator(root, ['manifest-vnext-source-entry']);

    try {
      const result = await orchestrator.applyConfig({
        plugins: [{ name: 'manifest-vnext-source-entry', path: join(pluginDir, 'server/index.ts'), enabled: true }],
        routes: [],
      });
      const plugin = result.status.plugins.find((entry) => entry.pluginName === 'manifest-vnext-source-entry');
      const leakedClassName = result.status.plugins.find((entry) => entry.pluginName === 'ManifestContractPlugin');

      expect(plugin?.state.lifecycle).toBe('serving');
      expect(result.runtime.success).toBe(1);
      expect(result.diff.added).not.toContain('ManifestContractPlugin');
      expect(leakedClassName).toBeUndefined();
      expect(plugin?.state.contract?.manifestContract).toBe('vnext');
      expect(plugin?.state.contract?.capabilities).toEqual(['hooks', 'dynamicRuntimeLoad', 'api', 'controlPlane']);
    } finally {
      await orchestrator.destroy();
    }
  });
});
