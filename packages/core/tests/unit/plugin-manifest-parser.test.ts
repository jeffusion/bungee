import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import corePackage from '../../package.json';
import { CORE_HOST_VERSION } from '../../src/plugin-artifact-contract';
import { parsePluginManifestText, PluginManifestCatalogError } from '../../src/plugin-manifest-catalog';
import { pluginBindingCapabilities } from '../../src/plugin-manifest-catalog/manifest-values';
import { validateEngineRange } from '../../src/plugin-manifest-catalog/manifest-semver';

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'strict-plugin', version: '1.0.0', builtin: true, schemaVersion: 3,
    artifactKind: 'runtime-plugin', main: 'server/index.ts',
    capabilities: ['hooks', 'dynamicRuntimeLoad'], uiExtensionMode: 'none',
    engines: { bungee: '^6.0.0' }, configSchema: [], ...overrides,
  };
}

function rejects(value: Record<string, unknown>, fragment: string): void {
  expect(() => parsePluginManifestText(JSON.stringify(value), 'manifest.json')).toThrow(fragment);
}

function credentialManifest(policy: Record<string, unknown>, allowedHeaderNames: string[] = ['x-api-key']): Record<string, unknown> {
  return manifest({
    capabilities: ['hooks', 'api', 'dynamicRuntimeLoad', 'controlPlane'],
    control: { entry: 'server/control.ts', rpc: [{ name: 'getCredential', access: 'bound-attempt' }] },
    contributes: {
      api: [{ path: '/provider/endpoints', methods: ['GET'], handler: 'listEndpoints', execution: 'control' }],
      endpointProviders: [{
        id: 'provider', label: 'Provider', listEndpoints: 'listEndpoints',
        profiles: { default: {
          origin: 'https://api.example.com',
          credentialPolicy: {
            allowedOrigins: ['https://api.example.com'],
            allowedHeaderNames,
            ...policy,
          },
        } },
      }],
    },
  });
}

/** Provider contribution with two profiles to prove that profile selection is part of the contract. */
function profilesManifest(): Record<string, unknown> {
  return manifest({
    capabilities: ['hooks', 'api', 'dynamicRuntimeLoad', 'controlPlane'],
    control: { entry: 'server/control.ts', rpc: [] },
    contributes: {
      api: [{ path: '/provider/endpoints', methods: ['GET'], handler: 'listEndpoints', execution: 'control' }],
      endpointProviders: [{
        id: 'provider', label: 'Provider', listEndpoints: 'listEndpoints',
        profiles: {
          codex: { origin: 'https://codex.example.com', credentialPolicy: {
            allowedOrigins: ['https://codex.example.com'], allowedHeaderNames: ['authorization'],
            allowedRequests: [{ pathname: '/backend-api/codex/responses', methods: ['POST'] }],
          } },
          siwc: { origin: 'https://siwc.example.com', credentialPolicy: {
            allowedOrigins: ['https://siwc.example.com'], allowedHeaderNames: ['authorization'],
            allowedRequests: [{ pathname: '/api/codex/responses', methods: ['POST'] }],
          } },
        },
      }],
    },
  });
}

describe('parsePluginManifestText', () => {
  test('global runtime scope is explicit and requires a runtime entry capability', () => {
    expect(parsePluginManifestText(JSON.stringify(manifest())).runtimeScope).toBeUndefined();
    expect(parsePluginManifestText(JSON.stringify(manifest({ runtimeScope: 'global' }))).runtimeScope).toBe('global');
    rejects(manifest({ runtimeScope: 'route' }), 'runtimeScope');
    rejects(manifest({ runtimeScope: 'global', capabilities: ['api', 'dynamicRuntimeLoad'] }), 'requires a runtime entry capability');
  });
  test('declares binding scopes separately from runtime placement', () => {
    const parse = (overrides?: Record<string, unknown>) => pluginBindingCapabilities(parsePluginManifestText(JSON.stringify(manifest(overrides))));
    expect(parse()).toEqual({ bindingScopes: ['route', 'service', 'upstream'], bindingConfigMode: 'inline' });
    expect(parse({ runtimeScope: 'global' })).toEqual({ bindingScopes: [], bindingConfigMode: 'inline' });
    expect(parse({ runtimeScope: 'global-and-scoped', bindingScopes: ['service'], bindingConfigMode: 'settings-page', contributes: { settings: '/configure' } }))
      .toEqual({ bindingScopes: ['service'], bindingConfigMode: 'settings-page' });
    expect(parse({ bindingConfigMode: 'settings-page', contributes: { navigation: [{ label: 'Configure', path: '/configure' }] } }).bindingConfigMode).toBe('settings-page');
    for (const bindingScopes of [[], ['route', 'route'], ['endpoint'], null]) rejects(manifest({ bindingScopes }), 'bindingScopes');
    rejects(manifest({ runtimeScope: 'global', bindingScopes: ['route'] }), 'bindingScopes');
    rejects(manifest({ bindingConfigMode: 'dialog' }), 'bindingConfigMode');
    rejects(manifest({ runtimeScope: 'global', bindingConfigMode: 'settings-page', contributes: { settings: '/configure' } }), 'bindingConfigMode');
    for (const contributes of [undefined, { settings: '/configure/:id' }, { navigation: [{ label: 'One', path: '/one' }, { label: 'Two', path: '/two' }] }]) {
      rejects(manifest({ bindingConfigMode: 'settings-page', contributes }), 'bindingConfigMode');
    }
  });

  test('configUpdate defaults to static and only stateless worker hooks may declare dynamic', () => {
    expect(parsePluginManifestText(JSON.stringify(manifest())).configUpdate).toBeUndefined();
    expect(parsePluginManifestText(JSON.stringify(manifest({ configUpdate: 'static' }))).configUpdate).toBe('static');
    expect(parsePluginManifestText(JSON.stringify(manifest({ configUpdate: 'dynamic' }))).configUpdate).toBe('dynamic');
    for (const value of ['hot', 'in-place', 1, null, true]) rejects(manifest({ configUpdate: value }), 'configUpdate');

    const dynamic = (overrides: Record<string, unknown>) => manifest({ configUpdate: 'dynamic', ...overrides });
    rejects(dynamic({ capabilities: ['api', 'dynamicRuntimeLoad'] }), 'dynamic configUpdate requires');
    rejects(dynamic({
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'requestLogging'],
      ingress: { entry: 'ingress/index.ts' }, runtimeScope: 'global',
    }), 'request logging');
    rejects(dynamic({ ingress: { entry: 'ingress/index.ts' } }), 'ingress');
    rejects(dynamic({
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'controlPlane'],
      control: { entry: 'server/control.ts', rpc: [] },
    }), 'control plane');
    rejects(dynamic({
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'controlPlane'],
      control: { entry: 'server/control.ts', rpc: [] }, management: { loginComponent: 'Login' },
    }), 'management');
    rejects(dynamic({ services: { provides: [{ id: 'counter', version: 1, process: 'worker' }] } }), 'service');
    rejects({ ...credentialManifest({ allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'] }] }), configUpdate: 'dynamic' }, 'endpoint provider');
  });

  test('derives the host version from the core package', () => {
    expect(CORE_HOST_VERSION).toBe(corePackage.version);
  });

  test('delegates valid range syntax to Bun semver', () => {
    const parsed = parsePluginManifestText(JSON.stringify(manifest({ engines: { bungee: '>= 4.2.0' } })));
    expect(parsed.engines.bungee).toBe('>= 4.2.0');
  });

  test('accepts a union of major ranges but rejects the next major', () => {
    const range = '^5.0.0 || ^6.0.0';
    for (const version of ['5.0.0', '5.9.99', '6.0.0']) {
      expect(() => validateEngineRange(range, 'engines.bungee', version)).not.toThrow();
    }
    expect(() => validateEngineRange(range, 'engines.bungee', '7.0.0')).toThrow('engine mismatch');
    expect(parsePluginManifestText(JSON.stringify(manifest({ engines: { bungee: range } }))).engines.bungee).toBe(range);
  });

  test('Token Stats declares and enforces 6.x-only compatibility', async () => {
    const text = await Bun.file(resolve(import.meta.dir, '../../../../plugins/token-stats/manifest.json')).text();
    const value = JSON.parse(text) as { engines: { bungee: string } };
    expect(value.engines.bungee).toBe('^6.0.0');
    for (const version of ['5.9.99', '7.0.0']) {
      expect(() => validateEngineRange(value.engines.bungee, 'engines.bungee', version)).toThrow('engine mismatch');
    }
    expect(() => parsePluginManifestText(text)).not.toThrow();
  });

  test('rejects invalid contract primitives and unknown nested fields', () => {
    for (const [overrides, fragment] of [
      [{ name: 'Bad Name' }, 'name'],
      [{ version: '1' }, 'version'],
      [{ schemaVersion: '2' }, 'schemaVersion'],
      [{ artifactKind: 'source-plugin' }, 'artifactKind'],
      [{ main: '../outside.ts' }, 'main'],
      [{ main: '/absolute.ts' }, 'main'],
      [{ main: 'C:\\absolute.ts' }, 'main'],
      [{ main: 'server/\u0000index.ts' }, 'main'],
      [{ capabilities: ['unknown'] }, 'capabilities'],
      [{ capabilities: ['hooks', 'hooks'] }, 'capabilities'],
      [{ uiExtensionMode: 'native-runtime' }, 'uiExtensionMode'],
      [{ version: '1.0.0-alpha.01' }, 'version'],
      [{ engines: { bungee: '^6.0.0', mystery: true } }, 'unknown field'],
      [{ engines: { bungee: '^5.0.0' } }, 'engine mismatch'],
      [{ engines: { bungee: 'latest' } }, 'engine'],
      [{ engines: { bungee: '^6.0.0', node: 'latest' } }, 'engine'],
      [{ engines: { bungee: '^6.0.0', node: '>999.0.0' } }, 'engine mismatch'],
      [{ uiExtensionMode: 'native-static', capabilities: ['hooks'] }, 'capability/ui mode mismatch'],
      [{ uiExtensionMode: 'none', capabilities: ['hooks', 'nativeWidgetsStatic'] }, 'capability/ui mode mismatch'],
      [{ uiExtensionMode: 'sandbox-iframe', capabilities: ['hooks'] }, 'capability/ui mode mismatch'],
      [{ metadata: { name: 'Name', mystery: true } }, 'unknown field'],
      [{ metadata: { contributes: {} } }, 'unknown field'],
      [{ ui: { components: [{ name: 'Widget', entry: 'ui/widget.svelte', mystery: true }] } }, 'unknown field'],
      [{ ui: { components: [{ name: 'constructor', entry: 'ui/widget.svelte' }] }, capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'], uiExtensionMode: 'native-static' }, 'identifier'],
      [{ contributes: { api: [{ path: 'stats', methods: ['GET'], handler: 'getStats' }] }, capabilities: ['hooks', 'dynamicRuntimeLoad', 'api'] }, 'path'],
      [{ contributes: { api: [{ path: '/stats', methods: ['PATCH'], handler: 'getStats' }] }, capabilities: ['hooks', 'dynamicRuntimeLoad', 'api'] }, 'methods'],
      [{ contributes: { api: [{ path: '/stats', methods: ['GET'], handler: '__proto__' }] }, capabilities: ['hooks', 'dynamicRuntimeLoad', 'api'] }, 'identifier'],
      [{ permissions: ['shell'] }, 'permission'],
      [{ capabilities: ['hooks'] }, 'dynamicRuntimeLoad'],
      [{ capabilities: ['dynamicRuntimeLoad'] }, 'runtime capability'],
    ] satisfies readonly [Record<string, unknown>, string][]) rejects(manifest(overrides), fragment);
  });

  test('rejects inherited Object names and ECMAScript reserved words for generated identifiers', () => {
    for (const handler of [
      'toString', 'valueOf', 'hasOwnProperty', '__defineGetter__',
      '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
      'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
      'constructor', 'prototype', '__proto__',
    ]) {
      rejects(manifest({
        capabilities: ['hooks', 'dynamicRuntimeLoad', 'api'],
        contributes: { api: [{ path: '/stats', methods: ['GET'], handler }] },
      }), 'identifier');
    }
    rejects(manifest({
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'],
      uiExtensionMode: 'native-static',
      ui: { components: [{ name: 'valueOf', entry: 'ui/widget.svelte' }] },
    }), 'identifier');
    rejects(manifest({ contributes: { commands: [{ command: 'hasOwnProperty', title: 'Bad' }] } }), 'identifier');
    for (const handler of ['arguments', 'await', 'class', 'eval', 'export', 'import', 'yield']) {
      rejects(manifest({
        capabilities: ['hooks', 'dynamicRuntimeLoad', 'api'],
        contributes: { api: [{ path: '/stats', methods: ['GET'], handler }] },
      }), 'identifier');
    }
    rejects(manifest({
      capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'],
      uiExtensionMode: 'native-static',
      ui: { components: [{ name: 'class', entry: 'ui/widget.svelte' }] },
    }), 'identifier');
    rejects(manifest({ contributes: { commands: [{ command: 'import', title: 'Bad' }] } }), 'identifier');
  });

  test('rejects non-portable executable and UI path segments', () => {
    for (const entry of [
      "ui/x';process.exit();x.svelte",
      'ui/x`process.svelte',
      'ui/x\nprocess.svelte',
      'ui/x;process.svelte',
      'ui\\widget.svelte',
    ]) {
      rejects(manifest({
        capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'],
        uiExtensionMode: 'native-static', ui: { components: [{ name: 'Widget', entry }] },
      }), 'path segment');
    }
  });

  test('rejects unsafe JSON text and prototype-polluting keys', () => {
    expect(() => parsePluginManifestText('{"name":"bad\\ud800"}', 'manifest.json')).toThrow(PluginManifestCatalogError);
    expect(() => parsePluginManifestText(JSON.stringify(manifest()).replace('"configSchema":[]', '"configSchema":[],"__proto__":{}')))
      .toThrow('forbidden');
  });

  test('rejects duplicate decoded keys and bounded-resource abuse before JSON.parse', () => {
    expect(() => parsePluginManifestText('{"name":"a","na\\u006de":"b"}', 'manifest.json')).toThrow('duplicate');
    expect(() => parsePluginManifestText('{"outer":{"x":1,"x":2}}', 'manifest.json')).toThrow('duplicate');
    expect(() => parsePluginManifestText(`{"name":"${'x'.repeat(70_000)}"}`, 'manifest.json')).toThrow('string');
    expect(() => parsePluginManifestText(`{"padding":"${'x'.repeat(262_144)}"}`, 'manifest.json')).toThrow('size');
    expect(() => parsePluginManifestText(`${'['.repeat(40)}0${']'.repeat(40)}`, 'manifest.json')).toThrow('depth');
    expect(() => parsePluginManifestText(`[${Array.from({ length: 9_000 }, () => '0').join(',')}]`, 'manifest.json')).toThrow('node');
  });

  test('validates recursive fields, options, defaults, and validation rules', () => {
    const invalidFields: readonly [Record<string, unknown>, string][] = [
      [{ name: '__proto__', type: 'string', label: 'Bad' }, 'field name'],
      [{ name: 'x', type: 'unknown', label: 'Bad' }, 'type'],
      [{ name: 'x', type: 'string', label: 'Bad', options: [] }, 'options'],
      [{ name: 'x', type: 'select', label: 'Bad', options: [] }, 'options'],
      [{ name: 'x', type: 'select', label: 'Bad', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'a' }] }, 'unique'],
      [{ name: 'x', type: 'number', label: 'Bad', default: '1' }, 'default'],
      [{ name: 'x', type: 'number', label: 'Bad', default: 1, validation: { min: 2 } }, 'default'],
      [{ name: 'x', type: 'string', label: 'Bad', validation: { pattern: '^z' } }, 'unknown field'],
      [{ name: 'x', type: 'multiselect', label: 'Bad', default: ['a', 'a'], options: [{ label: 'A', value: 'a' }] }, 'default'],
      [{ name: 'x', type: 'model_mapping', label: 'Bad', default: [{ source: 'a' }] }, 'default'],
      [{ name: 'x', type: 'json', label: 'Bad', default: '{broken' }, 'default'],
      [{ name: 'x', type: 'json', label: 'Bad', default: '{"a":1,"a":2}' }, 'default'],
      [{ name: 'x', type: 'string', label: 'Bad', validation: { min: 2, max: 1 } }, 'min'],
      [{ name: 'x', type: 'boolean', label: 'Bad', validation: { pattern: '^x' } }, 'pattern'],
      [{ name: 'x', type: 'number', label: 'Bad', validation: { min: 1.5 } }, 'safe integer'],
      [{ name: 'x', type: 'object', label: 'Bad' }, 'properties'],
      [{ name: 'x', type: 'array', label: 'Bad' }, 'items'],
      [{ name: 'x', type: 'boolean', label: 'Bad', properties: [] }, 'properties'],
      [{ name: 'x', type: 'select', label: 'Bad', options: [{ label: 'A', value: 'a-b' }], fieldTransform: { type: 'split', separator: '-', fields: ['constructor'] } }, 'field name'],
      [{ name: 'x', type: 'string', label: 'Bad', fieldTransform: { type: 'concat', fields: ['a'] } }, 'unsupported fieldTransform'],
      [{ name: 'x', type: 'string', label: 'Bad', fieldTransform: { type: 'split', separator: '-', fields: ['from', 'to'] } }, 'select'],
      [{ name: 'x', type: 'textarea', label: 'Bad', fieldTransform: { type: 'split', separator: '-', fields: ['from', 'to'] } }, 'select'],
      [{ name: 'x', type: 'string', label: 'Bad', catalogPlugin: 'model-mapping' }, 'model_mapping'],
      [{ name: 'x', type: 'object', label: 'Bad', properties: [
        { name: 'same', type: 'string', label: 'A' }, { name: 'same', type: 'string', label: 'B' },
      ] }, 'duplicate'],
    ];
    for (const [field, fragment] of invalidFields) {
      rejects(manifest({ configSchema: [field] }), fragment);
    }
  });

  test('accepts validation.trimmed and rejects unknown validation keys', () => {
    const parsed = parsePluginManifestText(JSON.stringify(manifest({
      configSchema: [{ name: 'accountRef', type: 'string', label: 'Account', validation: { trimmed: true } }],
    })));
    expect(parsed.configSchema[0]?.validation).toEqual({ trimmed: true });
    rejects(manifest({
      configSchema: [{ name: 'accountRef', type: 'string', label: 'Account', validation: { trimmed: true, unknown: true } }],
    }), 'unknown field');
  });

  test('validates showIf references, transform targets, cycles, and nesting depth', () => {
    rejects(manifest({ configSchema: [{ name: 'x', type: 'string', label: 'X', showIf: { field: 'missing', value: true } }] }), 'showIf');
    rejects(manifest({ configSchema: [
      { name: 'a', type: 'string', label: 'A', showIf: { field: 'b', value: 'b' } },
      { name: 'b', type: 'string', label: 'B', showIf: { field: 'a', value: 'a' } },
    ] }), 'cycle');
    rejects(manifest({ configSchema: [{ name: 'x', type: 'boolean', label: 'X', fieldTransform: {
      type: 'split', separator: '-', fields: ['from', 'to'],
    } }] }), 'fieldTransform');
    rejects(manifest({ configSchema: [{ name: 'mapping', type: 'model_mapping', label: 'Mapping',
      catalogPlugin: 'model-mapping', sourceCatalogProviderField: 'missing' }] }), 'unknown provider field');
    rejects(manifest({ configSchema: [
      { name: 'enabled', type: 'boolean', label: 'Enabled' },
      { name: 'mode', type: 'string', label: 'Mode', showIf: { field: 'enabled', value: 'true' } },
    ] }), 'showIf value');
    rejects(manifest({ configSchema: [
      { name: 'enabled', type: 'boolean', label: 'Enabled' },
      { name: 'mapping', type: 'model_mapping', label: 'Mapping',
        sourceCatalogProviderField: 'enabled', targetCatalogProviderField: 'enabled' },
    ] }), 'string-compatible');

    let condition: Record<string, unknown> = { field: 'x', value: true };
    for (let index = 0; index < 40; index += 1) condition = { all: [condition] };
    rejects(manifest({ configSchema: [{ name: 'x', type: 'boolean', label: 'X', showIf: condition }] }), 'depth');

    let nested: Record<string, unknown> = { name: 'leaf', type: 'string', label: 'Leaf' };
    for (let index = 0; index < 30; index += 1) {
      nested = { name: `level_${index}`, type: 'object', label: 'Level', properties: [nested] };
    }
    rejects(manifest({ configSchema: [nested] }), 'depth');
    rejects(manifest({ configSchema: [{
      name: 'rows', type: 'array', label: 'Rows', items: {
        name: 'row', type: 'object', label: 'Row', properties: [
          { name: 'value', type: 'string', label: 'Value', showIf: { field: 'missing', value: true } },
        ],
      },
    }] }), 'unknown showIf');
    rejects(manifest({ configSchema: [{
      name: 'rows', type: 'array', label: 'Rows', items: {
        name: 'row', type: 'object', label: 'Row', properties: [
          { name: 'mapping', type: 'model_mapping', label: 'Mapping', sourceCatalogProviderField: 'missing' },
        ],
      },
    }] }), 'unknown provider');
  });

  test('rejects JSON numbers that decode outside the finite domain', () => {
    const content = JSON.stringify(manifest()).replace('"configSchema":[]',
      '"configSchema":[{"name":"x","type":"number","label":"X","default":1e999}]');
    expect(() => parsePluginManifestText(content, 'manifest.json')).toThrow('non-JSON');
  });

  test('accepts recursive valid schemas and transform target references', () => {
    const parsed = parsePluginManifestText(JSON.stringify(manifest({ configSchema: [
      { name: 'direction', type: 'select', label: 'Direction', options: [
        { label: 'A-B', value: 'a-b' },
      ], fieldTransform: { type: 'split', separator: '-', fields: ['from', 'to'] } },
      { name: 'mode', type: 'select', label: 'Mode', default: 'x', options: [{ label: 'X', value: 'x' }],
        showIf: { all: [{ field: 'from', value: 'a' }, { field: 'to', value: 'b' }] } },
      { name: 'mapping', type: 'model_mapping', label: 'Mapping', catalogPlugin: 'model-mapping',
        sourceCatalogProviderField: 'from', targetCatalogProviderField: 'to' },
      { name: 'nested', type: 'object', label: 'Nested', properties: [
        { name: 'items', type: 'array', label: 'Items', items: { name: 'item', type: 'number', label: 'Item', validation: { min: 0 } } },
      ], default: { items: [1, 2] } },
    ] })));
    expect(parsed.configSchema).toHaveLength(4);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  test('validates control entries, control APIs, and credential policies', () => {
    const parsed = parsePluginManifestText(JSON.stringify(manifest({
      capabilities: ['hooks', 'api', 'dynamicRuntimeLoad', 'controlPlane'],
      control: { entry: 'server/control.ts', rpc: [
        { name: 'getCredential', access: 'bound-attempt' },
        { name: 'rejectAccess', access: 'bound-attempt' },
      ] },
      contributes: {
        api: [{ path: '/provider/endpoints', methods: ['GET'], handler: 'listEndpoints', execution: 'control' }],
        endpointProviders: [{
          id: 'provider', label: 'Provider', listEndpoints: 'listEndpoints',
          profiles: { default: {
            origin: 'https://api.example.com',
            credentialPolicy: {
              allowedOrigins: ['https://api.example.com'],
              allowedRequests: [{ pathname: '/v1/accounts', methods: ['GET'] }],
              allowedHeaderNames: ['x-api-key'],
            },
          } },
        }],
      },
    })));
    expect(parsed.control?.rpc[0]?.access).toBe('bound-attempt');
    expect(parsed.contributes?.api?.[0]?.execution).toBe('control');
    expect(parsed.contributes?.endpointProviders?.[0]?.profiles.default?.credentialPolicy.allowedOrigins)
      .toEqual(['https://api.example.com']);
    rejects(manifest({
      capabilities: ['hooks', 'api', 'dynamicRuntimeLoad'],
      contributes: { api: [{ path: '/x', methods: ['GET'], handler: 'x', execution: 'control' }] },
    }), 'controlPlane');
    rejects(manifest({
      capabilities: ['hooks', 'dynamicRuntimeLoad'],
      control: { entry: 'server/control.ts', rpc: [] },
    }), 'mismatch');
  });

  test('keeps credential header allowlists strict while permitting credential headers', () => {
    const parsed = parsePluginManifestText(JSON.stringify(credentialManifest(
      { allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'] }] },
      ['Authorization', 'Chatgpt-Account-Id'],
    )));
    expect(parsed.contributes?.endpointProviders?.[0]?.profiles.default?.credentialPolicy.allowedHeaderNames)
      .toEqual(['Authorization', 'Chatgpt-Account-Id']);
    for (const header of [
      'Host', 'Content-Length', 'Accept-Encoding', 'Keep-Alive', 'Proxy-Authenticate',
      'Proxy-Authorization', 'TE', 'Trailer', 'Transfer-Encoding', 'Upgrade',
      'Cookie', 'Set-Cookie', 'X-Forwarded-For', 'Sec-Fetch-Site',
    ]) {
      rejects(credentialManifest(
        { allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'] }] },
        [header],
      ), 'forbidden');
    }
  });

  test('resolves provider listing only through a declared GET control API', () => {
    const base = {
      capabilities: ['hooks', 'api', 'dynamicRuntimeLoad', 'controlPlane'],
      control: { entry: 'server/control.ts', rpc: [
        { name: 'getCredential', access: 'bound-attempt' },
        { name: 'rejectAccess', access: 'bound-attempt' },
      ] },
      contributes: {
        api: [{ path: '/provider/endpoints', methods: ['GET'], handler: 'listEndpoints', execution: 'control' }],
        endpointProviders: [{
          id: 'provider', label: 'Provider', listEndpoints: 'listEndpoints',
          profiles: { default: {
            origin: 'https://api.example.com',
            credentialPolicy: {
              allowedOrigins: ['https://api.example.com'],
              allowedRequests: [{ pathname: '/v1/accounts', methods: ['GET'] }],
              allowedHeaderNames: ['x-api-key'],
            },
          } },
        }],
      },
    };
    expect(parsePluginManifestText(JSON.stringify(manifest(base))).contributes?.endpointProviders).toHaveLength(1);
    const missingExecution = structuredClone(base) as Record<string, any>;
    delete missingExecution.contributes.api[0].execution;
    rejects(manifest(missingExecution), 'execution');
    const missingControl = structuredClone(base) as Record<string, any>;
    delete missingControl.control;
    rejects(manifest(missingControl), 'control');
    const missingControlCapability = structuredClone(base) as Record<string, any>;
    missingControlCapability.capabilities = missingControlCapability.capabilities.filter((capability: string) => capability !== 'controlPlane');
    rejects(manifest(missingControlCapability), 'control');
    for (const [label, api, fragment] of [
      ['execution', { path: '/provider/endpoints', methods: ['GET'], handler: 'listEndpoints', execution: 'worker' }, 'execution'],
      ['method', { path: '/provider/endpoints', methods: ['POST'], handler: 'listEndpoints', execution: 'control' }, 'GET'],
    ] as const) {
      const source = structuredClone(base) as Record<string, any>;
      source.contributes.api = [api];
      rejects(manifest(source), fragment);
    }
    const unknown = structuredClone(base) as Record<string, any>;
    unknown.contributes.endpointProviders[0].listEndpoints = 'notDeclared';
    rejects(manifest(unknown), 'unknown control API handler');
  });

  test('binds each profile origin to its own credential policy and validates managePath against declared pages', () => {
    const parsed = parsePluginManifestText(JSON.stringify(profilesManifest()));
    const providers = parsed.contributes!.endpointProviders!;
    expect(providers).toHaveLength(1);
    expect(providers[0]!.managePath).toBeUndefined();
    const profiles = providers[0]!.profiles;
    expect(Object.keys(profiles).sort()).toEqual(['codex', 'siwc']);
    expect(profiles.codex!.origin).toBe('https://codex.example.com');
    expect(profiles.codex!.credentialPolicy.allowedOrigins).toEqual(['https://codex.example.com']);
    expect(profiles.siwc!.credentialPolicy.allowedOrigins).toEqual(['https://siwc.example.com']);
    expect(Object.isFrozen(profiles)).toBe(true);

    const manage = profilesManifest() as Record<string, any>;
    manage.contributes.endpointProviders[0].managePath = '/accounts';
    manage.contributes.navigation = [{ label: 'Accounts', path: '/accounts' }];
    expect(parsePluginManifestText(JSON.stringify(manifest(manage))).contributes?.endpointProviders?.[0]?.managePath).toBe('/accounts');
    // managePath must point at a page the plugin actually declares.
    const undeclared = profilesManifest() as Record<string, any>;
    undeclared.contributes.endpointProviders[0].managePath = '/nowhere';
    rejects(manifest(undeclared), 'must reference a declared navigation or settings page');
    // A policy that omits its own profile origin cannot authorize requests to it.
    const foreignOrigin = profilesManifest() as Record<string, any>;
    foreignOrigin.contributes.endpointProviders[0].profiles.siwc.credentialPolicy.allowedOrigins = ['https://codex.example.com'];
    rejects(manifest(foreignOrigin), 'allowedOrigins');
  });

  test('round-trips a closed-world outbound header profile', () => {
    const outboundHeaders = {
      passthrough: ['User-Agent', 'Originator'],
      set: { Accept: 'application/json', 'Content-Type': 'application/json' },
    };
    const parsed = parsePluginManifestText(JSON.stringify(credentialManifest({
      allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'], outboundHeaders }],
    })));
    expect(parsed.contributes?.endpointProviders?.[0]?.profiles.default?.credentialPolicy.allowedRequests).toEqual([{
      pathname: '/v1/chat', methods: ['POST'], outboundHeaders,
    }]);
    expect(Object.isFrozen(parsed.contributes?.endpointProviders?.[0]?.profiles.default?.credentialPolicy.allowedRequests[0]?.outboundHeaders)).toBe(true);
  });

  test('rejects malformed or conflicting outbound header profiles', () => {
    const valid = { passthrough: ['User-Agent'], set: { Accept: 'application/json' } };
    const cases: readonly [Record<string, unknown>, string][] = [
      [{ outboundHeaders: { ...valid, mystery: true } }, 'unknown field'],
      [{ outboundHeaders: { passthrough: ['User-Agent', 'user-agent'], set: {} } }, 'unique'],
      [{ outboundHeaders: { passthrough: ['User-Agent'], set: { 'user-agent': 'x' } } }, 'conflicts'],
      [{ outboundHeaders: { passthrough: ['Authorization'], set: {} } }, 'forbidden'],
      [{ outboundHeaders: { passthrough: ['x-forwarded-for'], set: {} } }, 'forbidden'],
      [{ outboundHeaders: { passthrough: ['sec-fetch-site'], set: {} } }, 'forbidden'],
      [{ outboundHeaders: { passthrough: ['X-Api-Key'], set: {} } }, 'forbidden'],
      [{ outboundHeaders: { passthrough: ['x-api-key'], set: {} } }, 'forbidden'],
      [{ outboundHeaders: { passthrough: [], set: { Accept: ' value' } } }, 'fixed header value'],
      [{ outboundHeaders: { passthrough: [], set: { Accept: 'a\r\nb' } } }, 'fixed header value'],
      [{ outboundHeaders: { passthrough: [], set: { Accept: 'a\u0000b' } } }, 'fixed header value'],
      [{ outboundHeaders: { passthrough: [], set: { Accept: 'x'.repeat(8193) } } }, 'too large'],
      [{ outboundHeaders: { passthrough: [], set: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`X-${i}`, 'x'])) } }, 'too many'],
      [{ outboundHeaders: { passthrough: Array.from({ length: 33 }, (_, i) => `X-${i}`), set: {} } }, 'too many'],
      [{ outboundHeaders: { passthrough: [], set: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`X-${i}`, 'x'.repeat(8192)])) } }, 'too large'],
    ];
    for (const [profile, fragment] of cases) {
      rejects(credentialManifest({ allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'], ...profile }] }), fragment);
    }
    rejects(credentialManifest({
      allowedRequests: [
        { pathname: '/v1/chat', methods: ['POST'] },
        { pathname: '/v1/chat', methods: ['POST'] },
      ],
    }), 'pathname and method');
    rejects(credentialManifest({
      allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'], outboundHeaders: valid }],
    }, ['x-api-key', 'X-API-KEY']), 'unique');
    rejects(credentialManifest({
      allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'], outboundHeaders: valid }],
    }, ['User-Agent']), 'conflicts');
  });
});

test('native page references and KPI presentation stay within the declared static component contract', () => {
  const value = manifest({
    capabilities: ['hooks', 'dynamicRuntimeLoad', 'nativeWidgetsStatic'], uiExtensionMode: 'native-static',
    ui: { components: [{ name: 'StaticPage', entry: 'ui/page.svelte' }] },
    contributes: {
      nativeWidgets: [{ id: 'overview', title: 'Overview', size: 'medium', component: 'StaticPage', presentation: 'kpi' }],
      navigation: [{ label: 'Stats', path: '/statistics', component: 'StaticPage' }],
    },
  });
  expect(parsePluginManifestText(JSON.stringify(value)).contributes?.navigation?.[0].component).toBe('StaticPage');
  const invalid = (patch: Record<string, unknown>) => ({ ...value, contributes: { ...(value.contributes as object), ...patch } });
  rejects(invalid({ navigation: [{ label: 'Stats', path: '/statistics', component: 'OtherPage' }] }), 'unknown native component');
  rejects(invalid({ navigation: [{ label: 'Stats', path: '/statistics', component: 'StaticPage' }, { label: 'Again', path: '/statistics', component: 'StaticPage' }] }), 'unique');
  rejects(invalid({ nativeWidgets: [{ id: 'overview', title: 'Overview', size: 'medium', component: 'StaticPage', presentation: 'unknown' }] }), 'presentation');
});


test('unpublished optional dependencies and binding provider contracts are explicitly rejected', () => {
  rejects(manifest({ optionalDependencies: {} }), 'optionalDependencies');
  rejects(manifest({ services: { consumes: [{ plugin: 'provider', id: 'counter', version: 1, process: 'worker', optional: false }] } }), 'optional');
  rejects(manifest({ services: { provides: [{ id: 'counter', version: 1, process: 'worker', scope: 'binding' }] } }), 'global');
  rejects(manifest({ services: { consumes: [{ plugin: 'provider', id: 'counter', version: 1, process: 'worker', scope: 'binding' }] } }), 'global');
  for (const kind of ['local', 'rpc', 'events', 'snapshot', 'stream']) {
    expect(parsePluginManifestText(JSON.stringify(manifest({ services: { provides: [{ id: 'counter', version: 1, process: 'worker', kind, scope: 'global' }] } }))).services!.provides![0].kind).toBe(kind as never);
  }
});
