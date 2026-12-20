import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_PUBLICATION_POLICY,
  MAX_PUBLICATION_TIMEOUT_MS,
  resolvePublicationPolicy,
  validatePublicationPolicy,
} from '@jeffusion/bungee-types';
import { type ConfigurationCompileOptions } from '../../../src/config-storage/plugin-schema';
import { parseNormalizeCompile } from '../../../src/config-storage/compiler';
import {
  assertCompatibleScopedPluginBindings, findInvalidScopedPluginBindings, formatInvalidScopedPluginBindings,
} from '../../../src/config-storage/plugin-binding-preflight';
import { createRuntimeEligibleConfig } from '../../../src/plugin-runtime-config';
import { PluginDependencyGraph } from '../../../src/plugin-dependencies';
import type { AppConfig } from '@jeffusion/bungee-types';

declare global {
  var __configCompilerProbe: number;
}

const IDS = {
  service: '10000000-0000-4000-8000-000000000001',
  route: '20000000-0000-4000-8000-000000000001',
  upstream: '30000000-0000-4000-8000-000000000001',
  binding: 'abcdefab-cdef-4abc-8def-abcdefabcdef',
} as const;

const PLUGINS: ConfigurationCompileOptions = {
  pluginSchemas: new Map([
    ['audit', [{ name: 'level', type: 'select', label: 'Level', required: true, options: [
      { label: 'Info', value: 'info' },
      { label: 'Debug', value: 'debug' },
    ] }]],
    ['endpoint-plugin', []],
  ]),
};

function errorSummary(
  input: unknown,
  options?: ConfigurationCompileOptions,
): Array<{ code: string; path: string }> {
  const result = parseNormalizeCompile(input, options);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors.map(({ code, path }) => ({ code, path }));
}

describe('scoped plugin binding preflight', () => {
  test('locates incompatible bindings without leaking credentials or mutating the config', () => {
    const redaction = { id: IDS.binding, position: 0, name: 'request-body-redaction', enabled: false };
    const input = {
      services: [{
        id: IDS.service, name: 'billing\nops', plugins: [redaction],
        endpoints: [{
          id: IDS.upstream, target: 'https://fixture-user:fixture-password@example.test/v1?token=fixture-query#fixture-hash',
          plugins: [{ ...redaction, id: '50000000-0000-4000-8000-000000000003', name: 'agy-router', enabled: true, options: { token: 'fixture-option' } }],
        }],
      }],
      routes: [{ id: IDS.route, path: '/api', direct_response: { enabled: true, status: 200 },
        plugins: [
          { ...redaction, id: '50000000-0000-4000-8000-000000000001', name: 'chatgpt-oauth', enabled: true },
          { ...redaction, id: '50000000-0000-4000-8000-000000000002', position: 1, name: 'global-provider' },
        ] }],
    };
    const compiled = parseNormalizeCompile(input);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.errors));
    const config = compiled.value;
    const original = structuredClone(config);
    const options = {
      globalPlugins: new Set(['global-provider']),
      pluginBindingScopes: new Map<string, readonly ('route' | 'upstream')[]>([
        ['request-body-redaction', ['route']], ['chatgpt-oauth', ['upstream']], ['agy-router', ['route']],
      ]),
    };
    const issues = findInvalidScopedPluginBindings(config, options);
    expect(issues.map(({ path, reason }) => [path, reason])).toEqual([
      ['services[0].plugins[0]', 'disallowed_scope'],
      ['services[0].endpoints[0].plugins[0]', 'disallowed_scope'],
      ['routes[0].plugins[0]', 'disallowed_scope'],
      ['routes[0].plugins[1]', 'global_plugin'],
    ]);
    const message = formatInvalidScopedPluginBindings(issues);
    expect(message).toContain('service "billing\\nops"');
    expect(message).toContain('plugin "request-body-redaction" (disabled) cannot be bound to service scope (allowed: route)');
    expect(message).toContain('endpoint "https://example.test/v1"');
    expect(message).toContain('plugin "agy-router" (enabled) cannot be bound to upstream scope (allowed: route)');
    expect(message).toContain('plugin "chatgpt-oauth" (enabled) cannot be bound to route scope (allowed: upstream)');
    expect(message).toContain('global provider plugin; allowed: global');
    expect(message).toContain('Disabling a binding is not enough');
    expect(message).not.toContain('fixture-');
    expect(() => assertCompatibleScopedPluginBindings(config, options)).toThrow(message);
    expect(config).toEqual(original);
    expect(findInvalidScopedPluginBindings(config)).toEqual([]);
    expect(() => assertCompatibleScopedPluginBindings({
      services: [], routes: [{ ...config.routes[0]!, plugins: [redaction] }],
    }, options)).not.toThrow();
  });
});

describe('parseNormalizeCompile', () => {
  test('validates direct binding scope and retains an inactive route placeholder', () => {
    const name = 'dedicated-settings';
    const endpointPlugin = { id: '50000000-0000-4000-8000-000000000001', position: 0, name: 'endpoint-plugin', enabled: true };
    const pending = { id: IDS.binding, position: 0, name, enabled: false };
    const route = { id: IDS.route, path: '/test', direct_response: { enabled: true, status: 200 }, plugins: [pending] };
    const endpoint = { id: IDS.upstream, target: 'https://example.com', plugins: [endpointPlugin] };
    const service = { id: IDS.service, name: 'primary', endpoints: [endpoint] };
    const catalog: ConfigurationCompileOptions = {
      pluginSchemas: new Map([...PLUGINS.pluginSchemas, [name, [{ name: 'rules', type: 'json', label: 'Rules' }]]]),
      pluginBindingScopes: new Map([[name, ['route']], ['endpoint-plugin', ['upstream']]]),
    };
    const compiled = parseNormalizeCompile({ routes: [route], services: [service] }, catalog);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.value.routes[0]?.plugins).toEqual([pending]);
    const runtime = createRuntimeEligibleConfig({ routes: compiled.value.routes } as AppConfig, {
      getPluginStateSnapshot: () => undefined,
      getAllPluginManifests: () => new Map([[name, { name, version: '1.0.0' }]]),
    }, new Set([name]));
    expect(runtime.routes?.[0]?.plugins).toEqual([]);
    expect(errorSummary({ routes: [{ ...route, plugins: [endpointPlugin] }] }, catalog))
      .toContainEqual({ code: 'invalid_value', path: 'routes[0].plugins[0].name' });
    expect(errorSummary({ services: [{ ...service, plugins: [pending] }] }, catalog))
      .toContainEqual({ code: 'invalid_value', path: 'services[0].plugins[0].name' });
    expect(errorSummary({ services: [{ ...service, endpoints: [{ ...endpoint, plugins: [pending] }] }] }, catalog))
      .toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].plugins[0].name' });
    expect(errorSummary({ routes: [{ ...route, plugins: [{ ...pending, name: 'audit' }] }] }, catalog))
      .toContainEqual({ code: 'invalid_plugin_option', path: 'routes[0].plugins[0].options.level' });
  });

  test('rejects model protocol fields on routes and services', () => {
    const service = { id: IDS.service, name: 'primary', endpoints: [{ id: IDS.upstream, target: 'https://example.com' }] };
    const route = { id: IDS.route, path: '/v1', service_references: [{ id: '50000000-0000-4000-8000-000000000001', position: 0, service_id: IDS.service, weight: 100, priority: 1, is_disabled: false }] };
    expect(errorSummary({ services: [{ ...service, llm_protocol: 'responses' }], routes: [route] }))
      .toContainEqual({ code: 'unknown_field', path: 'services[0].llm_protocol' });
    expect(errorSummary({ services: [service], routes: [{ ...route, llm_protocol: 'responses' }] }))
      .toContainEqual({ code: 'unknown_field', path: 'routes[0].llm_protocol' });
  });

  test('accepts exact global scalar domains and rejects aliases or malformed limits', () => {
    // Given / When / Then
    for (const logLevel of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
      expect(parseNormalizeCompile({ log_level: logLevel }).ok).toBe(true);
    }
    for (const bodyParserLimit of ['1b', '2kb', '50mb', '1gb']) {
      expect(parseNormalizeCompile({ body_parser_limit: bodyParserLimit }).ok).toBe(true);
    }
    for (const logLevel of ['INFO', ' info', 'info ']) {
      expect(errorSummary({ log_level: logLevel })).toContainEqual({ code: 'invalid_value', path: 'log_level' });
    }
    for (const bodyParserLimit of [
      '', '0b', '01kb', '1KB', ' 1kb', '1kb ', '1.5mb', 'kb', `${Number.MAX_SAFE_INTEGER + 1}b`,
    ]) {
      expect(errorSummary({ body_parser_limit: bodyParserLimit })).toContainEqual({
        code: 'invalid_value', path: 'body_parser_limit',
      });
    }
  });

  test('compiles a legal empty configuration', () => {
    expect(parseNormalizeCompile({})).toEqual({
      ok: true,
      value: { services: [], routes: [], plugins: [] },
    });
  });

  test('validates complete publication policy without imposing timeout ordering', () => {
    const policy = {
      drain_start_timeout_ms: 300_000,
      drain_timeout_ms: 5_000,
      worker_exit_timeout_ms: 600_000,
    };
    const result = parseNormalizeCompile({ publication: policy });
    expect(result).toEqual({ ok: true, value: { publication: policy, services: [], routes: [], plugins: [] } });
    expect(resolvePublicationPolicy()).toBe(DEFAULT_PUBLICATION_POLICY);
    expect(resolvePublicationPolicy(policy)).toBe(policy);
    expect(Object.isFrozen(DEFAULT_PUBLICATION_POLICY)).toBe(true);
    expect(MAX_PUBLICATION_TIMEOUT_MS).toBe(2_147_483_000);

    const invalid: unknown[] = [
      null,
      [],
      { ...policy, drain_start_timeout_ms: '5000' },
      { ...policy, drain_start_timeout_ms: 0 },
      { ...policy, drain_start_timeout_ms: -1 },
      { ...policy, drain_start_timeout_ms: 1.5 },
      { ...policy, drain_start_timeout_ms: 1_500 },
      { ...policy, drain_start_timeout_ms: MAX_PUBLICATION_TIMEOUT_MS + 1_000 },
      { ...policy, extra: true },
      { drain_start_timeout_ms: 5_000, drain_timeout_ms: 5_000 },
    ];
    for (const value of invalid) {
      expect(validatePublicationPolicy(value).length).toBeGreaterThan(0);
      expect(parseNormalizeCompile({ publication: value }).ok).toBe(false);
      expect(() => resolvePublicationPolicy(value as typeof policy)).toThrow(TypeError);
    }
    expect(validatePublicationPolicy({ ...policy, drain_start_timeout_ms: Number.MAX_SAFE_INTEGER }).length)
      .toBeGreaterThan(0);
  });

  test('normalizes defaults and positions deterministically while preserving explicit positions', () => {
    const result = parseNormalizeCompile({
      services: [{
        id: IDS.service,
        position: 7,
        name: 'primary',
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          plugins: [{ id: IDS.binding, name: 'audit', options: { level: 'info' } }],
        }],
      }],
      routes: [{ id: IDS.route, path: '/v1', service_references: [{ id: '50000000-0000-4000-8000-000000000002', position: 0, service_id: IDS.service, weight: 100, priority: 1, is_disabled: false }] }],
    }, PLUGINS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.services[0]?.position).toBe(7);
    expect(result.value.services[0]?.endpoints[0]).toMatchObject({
      position: 0,
      weight: 100,
      priority: 1,
      is_disabled: false,
    });
    expect(result.value.services[0]?.endpoints[0]?.plugins[0]).toMatchObject({
      position: 0,
      enabled: true,
    });
    expect(result.value.routes[0]?.position).toBe(0);
  });

  test('preserves provider refs and validates them against the declared profile catalog', () => {
    const origin = 'https://api.endpoint-plugin.test';
    const catalog: ConfigurationCompileOptions = {
      ...PLUGINS,
      endpointProviders: new Map([['endpoint-plugin', new Map([['provider', new Map([['default', origin]])]])]]),
    };
    const provider = { plugin: 'endpoint-plugin', provider: 'provider', profile: 'default', ref: 'resource-1' };
    const endpoint = { id: IDS.upstream, target: origin, provider, plugins: [] };
    const result = parseNormalizeCompile({ services: [{ id: IDS.service, name: 'primary', endpoints: [endpoint] }] }, catalog);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.services[0]?.endpoints[0]?.provider).toEqual(provider);
    // Provider endpoints need no plugin binding; the provider instance is created by the host per endpoint.
    expect(result.value.services[0]?.endpoints[0]?.plugins).toEqual([]);

    // Without the catalog, the ref shape is still validated but the profile cannot be confirmed.
    expect(errorSummary({ services: [{ id: IDS.service, name: 'primary', endpoints: [
      { ...endpoint, provider: { ...provider, provider: 'Not A Slug' } },
    ] }] }, PLUGINS)).toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].provider.provider' });
    expect(errorSummary({ services: [{ id: IDS.service, name: 'primary', endpoints: [
      { ...endpoint, provider: { ...provider, ref: ' padded ' } },
    ] }] }, PLUGINS)).toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].provider.ref' });

    // With the catalog, an undeclared profile and a mismatched origin are both rejected.
    expect(errorSummary({ services: [{ id: IDS.service, name: 'primary', endpoints: [
      { ...endpoint, provider: { ...provider, profile: 'other' } },
    ] }] }, catalog)).toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].provider' });
    expect(errorSummary({ services: [{ id: IDS.service, name: 'primary', endpoints: [
      { ...endpoint, target: 'https://other.example.test' },
    ] }] }, catalog)).toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].target' });

    // The provider plugin owns the endpoint; binding it again as middleware would
    // collide with the host-created provider instance in the same upstream scope.
    expect(errorSummary({ services: [{ id: IDS.service, name: 'primary', endpoints: [
      { ...endpoint, plugins: [{ id: IDS.binding, name: 'endpoint-plugin' }] },
    ] }] }, catalog)).toContainEqual({ code: 'invalid_value', path: 'services[0].endpoints[0].plugins' });
  });

  test('enforces trimmed plugin options without changing other string fields', () => {
    const plugins: ConfigurationCompileOptions = {
      pluginSchemas: new Map([
        ['trimmed-plugin', [{ name: 'accountRef', type: 'string', label: 'Account', required: true, validation: { trimmed: true } }]],
        ['plain-plugin', [{ name: 'value', type: 'string', label: 'Value', required: true }]],
      ]),
    };
    const binding = { id: IDS.binding, name: 'trimmed-plugin', options: { accountRef: ' account-1' } };
    expect(errorSummary({ plugins: [binding] }, plugins)).toContainEqual({ code: 'invalid_plugin_option', path: 'plugins[0].options.accountRef' });
    expect(parseNormalizeCompile({ plugins: [{ ...binding, options: { accountRef: 'account-1' } }] }, plugins).ok).toBe(true);
    expect(parseNormalizeCompile({ plugins: [{ id: IDS.binding, name: 'plain-plugin', options: { value: ' value ' } }] }, plugins).ok).toBe(true);
  });

  test('rejects missing, malformed, and uppercase IDs with stable paths', () => {
    expect(errorSummary({
      services: [{ name: 'missing', endpoints: [] }],
      routes: [{ id: 'not-a-uuid', path: '/bad' }],
      plugins: [{ id: IDS.binding.toUpperCase(), name: 'audit' }],
    }, PLUGINS)).toEqual([
      { code: 'invalid_uuid', path: 'plugins[0].id' },
      { code: 'invalid_plugin_option', path: 'plugins[0].options.level' },
      { code: 'required', path: 'services[0].id' },
      { code: 'empty_service', path: 'services[0].endpoints' },
      { code: 'invalid_uuid', path: 'routes[0].id' },
      { code: 'missing_route_target', path: 'routes[0]' },
    ]);
  });

  test('returns all duplicate identity, name, and path errors', () => {
    expect(errorSummary({
      services: [
        { id: IDS.service, name: 'same', endpoints: [] },
        { id: IDS.service, name: 'same', endpoints: [] },
      ],
      routes: [
        { id: IDS.route, path: '/same' },
        { id: IDS.route, path: '/same' },
      ],
    })).toEqual([
      { code: 'empty_service', path: 'services[0].endpoints' },
      { code: 'duplicate_id', path: 'services[1].id' },
      { code: 'duplicate_name', path: 'services[1].name' },
      { code: 'empty_service', path: 'services[1].endpoints' },
      { code: 'missing_route_target', path: 'routes[0]' },
      { code: 'duplicate_id', path: 'routes[1].id' },
      { code: 'duplicate_path', path: 'routes[1].path' },
      { code: 'missing_route_target', path: 'routes[1]' },
    ]);
  });

  test('rejects broken service references and accepts mixed upstream and reference targets', () => {
    const unknownService = '10000000-0000-4000-8000-000000000099';
    expect(errorSummary({
      routes: [
        { id: IDS.route, path: '/missing', service_references: [{ id: '50000000-0000-4000-8000-000000000003', position: 0, service_id: unknownService, weight: 100, priority: 1, is_disabled: false }] },
      ],
      services: [{ id: IDS.service, name: 'primary', endpoints: [] }],
    }, PLUGINS)).toEqual([
      { code: 'empty_service', path: 'services[0].endpoints' },
      { code: 'unknown_service', path: 'routes[0].service_references[0].service_id' },
    ]);

    const mixed = parseNormalizeCompile({
      services: [{ id: IDS.service, name: 'primary', endpoints: [{ id: IDS.upstream, target: 'https://example.com' }] }],
      routes: [{
        id: IDS.route,
        path: '/mixed',
        service_references: [{ id: '50000000-0000-4000-8000-000000000004', service_id: IDS.service }],
        endpoints: [{ id: '30000000-0000-4000-8000-000000000002', target: 'https://route.example' }],
      }],
    }, PLUGINS);
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.value.routes[0]?.service_references?.[0]?.service_id).toBe(IDS.service);
      expect(mixed.value.routes[0]?.endpoints?.[0]?.target).toBe('https://route.example');
    }
  });

  test('rejects legacy route service names and explicit upstream owner fields', () => {
    expect(errorSummary({
      routes: [{
        id: IDS.route,
        path: '/legacy',
        service: 'primary',
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          route_id: IDS.route,
        }],
      }],
    }, PLUGINS)).toEqual([
      { code: 'unknown_field', path: 'routes[0].service' },
      { code: 'conflicting_owner', path: 'routes[0].endpoints[0].route_id' },
    ]);
  });

  test('rejects plugin paths and string shorthand at every scope', () => {
    expect(errorSummary({
      plugins: ['global-short'],
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          plugins: [{ id: IDS.binding, name: 'endpoint-plugin', path: './plugin.ts' }],
        }],
        plugins: ['service-short'],
      }],
      routes: [{ id: IDS.route, path: '/v1', plugins: ['route-short'] }],
    }, PLUGINS)).toEqual([
      { code: 'invalid_type', path: 'plugins[0]' },
      { code: 'plugin_path_forbidden', path: 'services[0].endpoints[0].plugins[0].path' },
      { code: 'invalid_type', path: 'services[0].plugins[0]' },
      { code: 'missing_route_target', path: 'routes[0]' },
      { code: 'invalid_type', path: 'routes[0].plugins[0]' },
    ]);
  });

  test('reports non-JSON values in copied policies and plugin options instead of dropping them', () => {
    expect(errorSummary({
      auth: { enabled: false, extra: undefined },
      services: [{
        id: IDS.service,
        name: 'primary',
        health_check: { enabled: false, headers: { bad: 1n } },
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          headers: { add: { bad: Symbol('bad') } },
          plugins: [{ id: IDS.binding, name: 'audit', options: { level: () => 'info' } }],
        }],
      }],
      routes: [{
        id: IDS.route,
        path: '/v1',
        service_references: [{ id: '50000000-0000-4000-8000-000000000005', position: 0, service_id: IDS.service, weight: 100, priority: 1, is_disabled: false }],
        body: { add: { bad: Number.NaN } },
      }],
    }, PLUGINS)).toEqual([
      { code: 'non_json_value', path: 'auth.extra' },
      { code: 'non_json_value', path: 'services[0].health_check.headers.bad' },
      { code: 'non_json_value', path: 'services[0].endpoints[0].headers.add.bad' },
      { code: 'non_json_value', path: 'services[0].endpoints[0].plugins[0].options.level' },
      { code: 'non_json_value', path: 'routes[0].body.add.bad' },
    ]);
  });

  test('validates endpoint, service, route, path, auth, and positive numeric contracts', () => {
    expect(errorSummary({
      auth: { enabled: true, tokens: ['', 42] },
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [],
        health_check: { enabled: true, interval_ms: 0, timeout_ms: -1 },
        failover: { enabled: true, recovery: { backoff_base_ms: 0, probe_timeout_ms: -1 } },
      }],
      routes: [{
        id: IDS.route,
        path: 'missing-slash',
        endpoints: [{
          id: IDS.upstream,
          target: 'ftp://example.com',
          weight: 0,
          priority: 0,
        }],
        auth: 'enabled',
        timeouts: { request_ms: 0 },
      }, {
        id: '20000000-0000-4000-8000-000000000002',
        path: '/empty',
        direct_response: { enabled: false, status: 200 },
        redirect: { enabled: false, url: '/next' },
        response_rules: [{ enabled: false, path: '/', type: 'direct_response' }],
      }],
    })).toEqual([
      { code: 'invalid_auth', path: 'auth.tokens[0]' },
      { code: 'invalid_auth', path: 'auth.tokens[1]' },
      { code: 'empty_service', path: 'services[0].endpoints' },
      { code: 'invalid_positive_number', path: 'services[0].health_check.interval_ms' },
      { code: 'invalid_positive_number', path: 'services[0].health_check.timeout_ms' },
      { code: 'invalid_positive_number', path: 'services[0].failover.recovery.backoff_base_ms' },
      { code: 'invalid_positive_number', path: 'services[0].failover.recovery.probe_timeout_ms' },
      { code: 'invalid_path', path: 'routes[0].path' },
      { code: 'invalid_type', path: 'routes[0].auth' },
      { code: 'invalid_positive_number', path: 'routes[0].timeouts.request_ms' },
      { code: 'invalid_url', path: 'routes[0].endpoints[0].target' },
      { code: 'invalid_positive_number', path: 'routes[0].endpoints[0].weight' },
      { code: 'invalid_positive_number', path: 'routes[0].endpoints[0].priority' },
      { code: 'missing_route_target', path: 'routes[1]' },
    ]);
  });

  test('accepts every legal direct route bypass', () => {
    const routes = [
      { direct_response: { enabled: true, status: 200 } },
      { redirect: { enabled: true, url: 'https://example.com' } },
      { response_rules: [{ enabled: true, path: '/', type: 'direct_response', status: 200 }] },
    ].map((policy, index) => ({
      id: `20000000-0000-4000-8000-00000000000${index + 1}`,
      path: `/route-${index}`,
      ...policy,
    }));
    expect(parseNormalizeCompile({ routes }).ok).toBe(true);
  });

  test('validates load balancing and parses expression syntax without executing it', () => {
    globalThis.__configCompilerProbe = 0;
    expect(errorSummary({
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          condition: '{{ body.model === }}',
        }],
        load_balancing: {
          policy: 'consistent_hash',
          hash_policy: { expression: '{{ globalThis.__configCompilerProbe = 1 }}' },
        },
      }, {
        id: '10000000-0000-4000-8000-000000000002',
        name: 'bad-policy',
        endpoints: [{
          id: '30000000-0000-4000-8000-000000000002',
          target: 'https://example.com',
        }],
        load_balancing: { policy: 'random' },
      }],
      routes: [{
        id: IDS.route,
        path: '/rate',
        service_references: [{ id: '50000000-0000-4000-8000-000000000006', position: 0, service_id: IDS.service, weight: 100, priority: 1, is_disabled: false }],
        rate_limit: { enabled: true, key_expression: '{{ headers[ }}' },
      }],
    })).toEqual([
      { code: 'invalid_expression', path: 'services[0].load_balancing.hash_policy.expression' },
      { code: 'invalid_expression', path: 'services[0].endpoints[0].condition' },
      { code: 'invalid_load_balancing', path: 'services[1].load_balancing.policy' },
      { code: 'invalid_expression', path: 'routes[0].rate_limit.key_expression' },
    ]);
    expect(globalThis.__configCompilerProbe).toBe(0);
  });

  test('requires consistent hash input and validates plugin catalog schemas', () => {
    expect(errorSummary({
      plugins: [
        { id: IDS.binding, name: '' },
        { id: 'abcdefab-cdef-4abc-8def-abcdefabcdea', name: 'missing' },
        {
          id: 'abcdefab-cdef-4abc-8def-abcdefabcdeb',
          name: 'audit',
          options: { level: 'verbose', extra: true },
        },
      ],
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{ id: IDS.upstream, target: 'https://example.com' }],
        load_balancing: { policy: 'consistent_hash', hash_policy: { header: '' } },
      }],
    }, PLUGINS)).toEqual([
      { code: 'invalid_value', path: 'plugins[0].name' },
      { code: 'unknown_plugin', path: 'plugins[0].name' },
      { code: 'unknown_plugin', path: 'plugins[1].name' },
      { code: 'invalid_plugin_option', path: 'plugins[2].options.level' },
      { code: 'unknown_field', path: 'plugins[2].options.extra' },
      { code: 'invalid_load_balancing', path: 'services[0].load_balancing.hash_policy' },
    ]);
  });

  test('rejects binding names outside the activation grammar even when catalogued', () => {
    // Given / When
    const result = parseNormalizeCompile({
      plugins: [{ id: IDS.binding, name: 'Bad Name' }],
    }, { pluginSchemas: new Map([['Bad Name', []]]) });

    // Then
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map(({ code, path }) => ({ code: String(code), path }))).toContainEqual({
        code: 'invalid_value', path: 'plugins[0].name',
      });
    }
  });

  test('uses available plugin names for logical bindings when supplied', () => {
    expect(errorSummary({
      plugins: [{ id: IDS.binding, name: 'schema-only' }],
    }, {
      pluginSchemas: new Map([['schema-only', []], ['installed-empty', []]]),
      availablePlugins: new Set(['installed-empty']),
    })).toEqual([{ code: 'unknown_plugin', path: 'plugins[0].name' }]);

    expect(parseNormalizeCompile({
      plugins: [{ id: IDS.binding, name: 'installed-empty' }],
    }, {
      pluginSchemas: new Map([['installed-empty', []]]),
      availablePlugins: new Set(['installed-empty']),
    }).ok).toBe(true);
  });

  test('rejects unknown fields on known v2 structures', () => {
    expect(errorSummary({
      mystery: true,
      routes: [{
        id: IDS.route,
        path: '/direct',
        direct_response: { enabled: true, status: 200 },
        mystery: true,
      }],
    })).toEqual([
      { code: 'unknown_field', path: 'mystery' },
      { code: 'unknown_field', path: 'routes[0].mystery' },
    ]);
  });

  test('rejects explicit undefined and malformed known nested policy fields', () => {
    expect(errorSummary({
      auth: { enabled: false, tokens: [42], mystery: true },
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{ id: IDS.upstream, target: 'https://example.com' }],
        health_check: { enabled: 'yes', mystery: true },
        failover: { enabled: 'yes', recovery: 'soon' },
        load_balancing: 'round_robin',
      }],
      routes: [{
        id: IDS.route,
        path: '/direct',
        direct_response: { enabled: true, status: 200, mystery: true },
        retry: { enabled: true, max_retries: 'three' },
      }],
    })).toEqual([
      { code: 'unknown_field', path: 'auth.mystery' },
      { code: 'invalid_auth', path: 'auth.tokens[0]' },
      { code: 'unknown_field', path: 'services[0].health_check.mystery' },
      { code: 'invalid_type', path: 'services[0].health_check.enabled' },
      { code: 'invalid_type', path: 'services[0].failover.enabled' },
      { code: 'invalid_type', path: 'services[0].failover.recovery' },
      { code: 'invalid_type', path: 'services[0].load_balancing' },
      { code: 'unknown_field', path: 'routes[0].direct_response.mystery' },
      { code: 'invalid_type', path: 'routes[0].retry.max_retries' },
    ]);
  });

  test('uses a syntax parser for expressions and validates JSON plugin fields', () => {
    const catalog: ConfigurationCompileOptions = {
      pluginSchemas: new Map([
        ['json-plugin', [{ name: 'payload', type: 'json', label: 'Payload', required: true }]],
      ]),
    };
    expect(errorSummary({
      plugins: [{
        id: IDS.binding,
        name: 'json-plugin',
        options: { payload: '{broken' },
      }],
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{
          id: IDS.upstream,
          target: 'https://example.com',
          condition: '{{ body..model === "gpt" }}',
        }],
        load_balancing: {
          policy: 'consistent_hash',
          hash_policy: { expression: '{{ headers["x-id"] ? headers["x-id"] : }}' },
        },
      }],
    }, catalog)).toEqual([
      { code: 'invalid_plugin_option', path: 'plugins[0].options.payload' },
      { code: 'invalid_expression', path: 'services[0].load_balancing.hash_policy.expression' },
      { code: 'invalid_expression', path: 'services[0].endpoints[0].condition' },
    ]);
  });

  test('does not mutate or reuse mutable input objects', () => {
    const input = {
      services: [{
        id: IDS.service,
        name: 'primary',
        endpoints: [{ id: IDS.upstream, target: 'https://example.com' }],
      }],
      routes: [] as unknown[],
    };
    const before = structuredClone(input);
    const result = parseNormalizeCompile(input);

    expect(input).toEqual(before);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).not.toBe(input);
    expect(result.value.services).not.toBe(input.services);
    expect(result.value.services[0]).not.toBe(input.services[0]);
  });

  test('validates the redaction rule catalog and binding actions of bodyRedaction plugins', () => {
    const rule = { id: 'cb4eacc4-06c6-43e0-ad86-f445ee29d0cc', name: 'Account', type: 'literal' as const, pattern: 'acct-' };
    const regexRule = { id: 'db5fedd5-17d7-44f1-be97-0566ff3ae1dd', name: 'Account number', type: 'regex' as const, pattern: '(acct-)[0-9]+' };
    const catalog = { rules: [rule, regexRule], logRuleIds: [] };
    // The manifest owns the option type; the core only checks what an action means.
    const actionField = [{ name: 'actions', type: 'json' as const, label: 'Redaction actions' }];
    const options: ConfigurationCompileOptions = {
      pluginSchemas: new Map([['request-body-redaction', actionField], ['plain', actionField]]),
      pluginDependencies: new PluginDependencyGraph([
        { name: 'request-body-redaction', version: '1.0.0', capabilities: ['bodyRedaction'] },
        { name: 'plain', version: '1.0.0' },
      ]),
    };
    const bindingId = (n: number) => `abcdefab-0000-4000-8000-${String(n).padStart(12, '0')}`;
    /** One binding per owner scope. A configuration graph may not alias values, so each binding gets its own option copy. */
    const bindings = (name: string, pluginOptions?: unknown, enabled = true) => {
      const binding = (n: number) => ({ id: bindingId(n), name, enabled,
        ...(pluginOptions === undefined ? {} : { options: structuredClone(pluginOptions) }) });
      return {
        plugins: [binding(1)],
        services: [{ id: IDS.service, name: 'primary',
          endpoints: [{ id: IDS.upstream, target: 'https://example.com', plugins: [binding(2)] }],
          plugins: [binding(3)] }],
        routes: [{ id: IDS.route, path: '/v1', plugins: [binding(4)],
          endpoints: [{ id: '30000000-0000-4000-8000-000000000002', target: 'https://route.example.com', plugins: [binding(5)] }] }],
      };
    };
    const actionPaths = ['plugins[0]', 'services[0].plugins[0]', 'services[0].endpoints[0].plugins[0]', 'routes[0].plugins[0]', 'routes[0].endpoints[0].plugins[0]']
      .map(path => ({ code: 'invalid_plugin_option', path: `${path}.options.actions` }));
    const withCatalog = (input: Record<string, unknown>) => errorSummary({ logging: { redaction: catalog }, ...input }, options);

    // The catalog is a global policy, so every parse rejects an invalid one.
    for (const redaction of [
      { rules: [{ ...rule, name: '' }], logRuleIds: [] },
      { rules: [{ ...rule, replacement: '[ACCOUNT]' }], logRuleIds: [] },
      { rules: [rule], logRuleIds: ['abcdefab-cdef-4abc-8def-abcdefabcdef'] },
      { rules: [rule] },
    ]) {
      expect(errorSummary({ logging: { redaction } })).toEqual([{ code: 'invalid_value', path: 'logging.redaction' }]);
    }
    expect(errorSummary({ logging: { redaction: catalog, mystery: true } })).toEqual([{ code: 'unknown_field', path: 'logging.mystery' }]);
    expect(parseNormalizeCompile({ logging: { redaction: catalog } })).toEqual({ ok: true, value: { logging: { redaction: catalog }, services: [], routes: [], plugins: [] } });

    // Every enabled binding of a capability plugin must carry actions that compose against the catalog, in order.
    expect(parseNormalizeCompile({ logging: { redaction: catalog },
      ...bindings('request-body-redaction', { actions: [
        { ruleId: rule.id },
        { ruleId: regexRule.id, replacement: '$1[REDACTED]' },
        { ruleId: rule.id, replacement: '' },
      ] }) }, options).ok).toBe(true);
    expect(parseNormalizeCompile(bindings('plain', { actions: [{ ruleId: 'unrelated' }] }), options).ok).toBe(true);
    for (const pluginOptions of [
      undefined,
      {},
      { actions: [] },
      { actions: [{ ruleId: rule.id }, { ruleId: 'abcdefab-cdef-4abc-8def-abcdefabcdef' }] },
      { actions: [{ ruleId: 42 }] },
      { actions: [{ ruleId: regexRule.id, replacement: '$2' }] },
      { actions: [{ ruleId: rule.id, replacement: 42 }] },
    ]) {
      expect(withCatalog(bindings('request-body-redaction', pluginOptions))).toEqual(actionPaths);
    }
    expect(errorSummary(bindings('request-body-redaction', { actions: [{ ruleId: rule.id }] }), options)).toEqual(actionPaths);
    // The unreleased ruleIds option is not a reference format.
    expect(errorSummary(bindings('request-body-redaction', { ruleIds: [rule.id] }), options)).toEqual([
      ...['plugins[0]', 'services[0].endpoints[0].plugins[0]', 'services[0].plugins[0]', 'routes[0].plugins[0]', 'routes[0].endpoints[0].plugins[0]']
        .map(path => ({ code: 'unknown_field', path: `${path}.options.ruleIds` })),
      ...actionPaths,
    ]);
    const missing = parseNormalizeCompile(bindings('request-body-redaction'), options);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errors).toHaveLength(5);
      expect(missing.errors[0]).toEqual({ code: 'invalid_plugin_option', path: 'plugins[0].options.actions', message: 'Required plugin option is missing' });
    }

    // A disabled binding without actions is attached but pending setup; one that keeps actions is still checked.
    expect(parseNormalizeCompile(bindings('request-body-redaction', undefined, false), options).ok).toBe(true);
    expect(parseNormalizeCompile({ logging: { redaction: catalog },
      ...bindings('request-body-redaction', { actions: [{ ruleId: rule.id }] }, false) }, options).ok).toBe(true);
    expect(withCatalog(bindings('request-body-redaction', { actions: [{ ruleId: 'abcdefab-cdef-4abc-8def-abcdefabcdef' }] }, false))).toEqual(actionPaths);
  });
});
