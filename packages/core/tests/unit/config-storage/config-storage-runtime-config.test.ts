import { describe, expect, test } from 'bun:test';
import type { CommittedConfigurationSnapshot } from '@jeffusion/bungee-types';
import type { RepositorySnapshot } from '../../../src/config-storage';
import { compileRuntimeConfigSnapshot, RuntimeConfigCompileError } from '../../../src/config-storage/runtime-config';
import { parseNormalizeCompileAggregate } from '../../../src/config-storage/aggregate';

const ID = {
  service: '10000000-0000-4000-8000-000000000001',
  routeService: '20000000-0000-4000-8000-000000000001', routeDirect: '20000000-0000-4000-8000-000000000002',
  upstreamA: '30000000-0000-4000-8000-000000000001', upstreamB: '30000000-0000-4000-8000-000000000002',
  directUpstream: '30000000-0000-4000-8000-000000000003',
  globalBinding: '40000000-0000-4000-8000-000000000001', serviceBinding: '40000000-0000-4000-8000-000000000002',
  routeBinding: '40000000-0000-4000-8000-000000000003', upstreamBindingA: '40000000-0000-4000-8000-000000000004',
  upstreamBindingB: '40000000-0000-4000-8000-000000000005',
  inactiveBinding: '40000000-0000-4000-8000-000000000006',
} as const;

function snapshot(input: unknown, revision = 17): CommittedConfigurationSnapshot {
  const result = parseNormalizeCompileAggregate(input);
  if (!result.ok) throw new Error(`invalid test fixture: ${result.errors[0]?.path ?? 'unknown'}`);
  return { revision, content_hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    aggregate: result.value };
}

function fullSnapshot(): CommittedConfigurationSnapshot {
  return snapshot({
    logical_configuration: {
      log_level: 'warn',
      body_parser_limit: '3mb',
      auth: { enabled: true, tokens: ['secret'] },
      logging: { body: { enabled: true, max_size: 2048, retention_days: 9 } },
      plugins: [
        { id: ID.inactiveBinding, position: 9, name: 'inactive-plugin', enabled: true },
        { id: ID.globalBinding, position: 2, name: 'active-plugin', options: { scope: 'global' }, enabled: true },
      ],
      services: [{ id: '10000000-0000-4000-8000-000000000002', position: 1, name: 'auxiliary',
        endpoints: [{ id: '30000000-0000-4000-8000-000000000004', target: 'https://aux.example' }] }, {
        id: ID.service,
        position: 7,
        name: 'primary',
        health_check: { enabled: true, interval_ms: 1000, expected_status: [200, 204] },
        failover: { enabled: true, retry_on: [429, '5xx'], passive_health: { consecutive_failures: 2 } },
        load_balancing: { policy: 'consistent_hash', hash_policy: { header: 'x-key' } },
        plugins: [{ id: ID.serviceBinding, position: 3, name: 'active-plugin', options: { scope: 'service' }, enabled: false }],
        endpoints: [
          {
            id: ID.upstreamB,
            position: 8,
            target: 'https://same.example',
            weight: 20,
            priority: 2,
            is_disabled: true,
            description: 'secondary',
            condition: '{{ true }}',
            request: { headers: { add: { 'x-upstream': 'b' } },
            body: { default: { model: 'b' } },
            query: { remove: ['debug'] } },
            plugins: [{ id: ID.upstreamBindingB, position: 4, name: 'active-plugin', enabled: true }],
          },
          {
            id: ID.upstreamA,
            position: 1,
            target: 'https://same.example',
            weight: 80,
            priority: 1,
            is_disabled: false,
            provider: { plugin: 'endpoint-provider', provider: 'provider', profile: 'default', ref: 'resource-a' },
            plugins: [{ id: ID.upstreamBindingA, position: 5, name: 'active-plugin', options: { nested: { value: 1 } }, enabled: false }],
          },
        ],
      }],
      routes: [
        {
          id: ID.routeDirect,
          position: 6,
          path: '/direct',
          request: { headers: { replace: { host: 'direct' } },
          body: { add: { stream: true } },
          query: { default: { version: '2' } } },
          auth: { enabled: false, tokens: [] },
          timeouts: { request_ms: 900 },
          rate_limit: { enabled: true, requests_per_second: 4, burst: 8 },
          cors: { enabled: true, allowed_origins: ['https://client.example'] },
          response_rules: [{ enabled: true, path: '/cached', type: 'direct_response', status: 200 }],
          direct_response: { enabled: false, status: 200 },
          redirect: { enabled: false, url: 'https://redirect.example' },
          retry: { enabled: true, max_retries: 2, retry_on: [500] },
          plugins: [],
          endpoints: [{ id: ID.directUpstream, target: 'https://direct.example', plugins: [] }],
        },
        {
          id: ID.routeService,
          position: 2,
          path: '/service',
          service_references: [{ id: '50000000-0000-4000-8000-000000000007', position: 0, service_id: ID.service, weight: 100, priority: 1, is_disabled: false }],
          path_rewrite: { '^/service': '/v1' },
          plugins: [{ id: ID.routeBinding, position: 1, name: 'active-plugin', options: { scope: 'route' }, enabled: true }],
        },
      ],
    },
    plugin_activations: [{ plugin_name: 'installed-only' }, { plugin_name: 'active-plugin' }, { plugin_name: 'endpoint-provider' }],
  });
}

describe('compileRuntimeConfigSnapshot', () => {
  test('accepts the committed snapshot contract and creates the minimal V4 config', () => {
    const input = snapshot({ logical_configuration: {}, plugin_activations: [] }, 1);
    const output = compileRuntimeConfigSnapshot(input);

    expect(output).toEqual({
      revision: 1,
      content_hash: input.content_hash,
      config: { config_version: 4, routes: [] },
    });
    expect(output.config.auth).toBeUndefined(); expect(output.config.plugins).toBeUndefined();
    expect(output.config.services).toBeUndefined();
  });

  test('remains structurally compatible with repository snapshots', () => {
    const committed = snapshot({ logical_configuration: {}, plugin_activations: [] }, 2);
    const repository: RepositorySnapshot = committed;

    const output = compileRuntimeConfigSnapshot(repository);

    expect(output).toEqual({
      revision: 2,
      content_hash: repository.content_hash,
      config: { config_version: 4, routes: [] },
    });
  });

  test('maps ordered services, routes, upstream identity, and every policy without persistence fields', () => {
    const output = compileRuntimeConfigSnapshot(fullSnapshot());
    const service = output.config.services?.find(({ name }) => name === 'primary');
    const serviceRoute = output.config.routes[0];
    const directRoute = output.config.routes[1];

    expect(service?.name).toBe('primary');
    expect(output.config.services?.map(({ name }) => name)).toEqual(['auxiliary', 'primary']);
    expect(output.config).toMatchObject({
      config_version: 4,
      log_level: 'warn',
      body_parser_limit: '3mb',
      auth: { enabled: true, tokens: ['secret'] },
      logging: { body: { enabled: true, max_size: 2048, retention_days: 9 } },
    });
    expect(service?.endpoints.map(({ id }) => id)).toEqual([ID.upstreamA, ID.upstreamB]);
    expect(service?.endpoints.map(({ target }) => target)).toEqual(['https://same.example', 'https://same.example']);
    expect(service?.endpoints[1]).toMatchObject({
      id: ID.upstreamB, weight: 20, priority: 2, is_disabled: true,
      description: 'secondary', condition: '{{ true }}',
      request: { headers: { add: { 'x-upstream': 'b' } }, body: { default: { model: 'b' } }, query: { remove: ['debug'] } },
    });
    expect(service).toMatchObject({
      health_check: { enabled: true, interval_ms: 1000, expected_status: [200, 204] },
      failover: { enabled: true, retry_on: [429, '5xx'], passive_health: { consecutive_failures: 2 } },
      load_balancing: { policy: 'consistent_hash', hash_policy: { header: 'x-key' } },
    });
    expect(serviceRoute).toMatchObject({ id: ID.routeService, path: '/service', service_references: [{ service_id: ID.service }], path_rewrite: { '^/service': '/v1' } });
    expect(directRoute).toMatchObject({
      id: ID.routeDirect, path: '/direct', endpoints: [{ id: ID.directUpstream, target: 'https://direct.example' }],
      request: { headers: { replace: { host: 'direct' } }, body: { add: { stream: true } },
      query: { default: { version: '2' } } }, auth: { enabled: false, tokens: [] },
      timeouts: { request_ms: 900 }, rate_limit: { enabled: true, requests_per_second: 4, burst: 8 },
      cors: { enabled: true, allowed_origins: ['https://client.example'] },
      response_rules: [{ enabled: true, path: '/cached', type: 'direct_response', status: 200 }],
      direct_response: { enabled: false, status: 200 }, redirect: { enabled: false, url: 'https://redirect.example' },
      retry: { enabled: true, max_retries: 2, retry_on: [500] },
    });
    expect(serviceRoute).toMatchObject({ service_references: [{ service_id: ID.service }] });
    expect(serviceRoute).not.toHaveProperty('position');
    expect(service).not.toHaveProperty('position');
    expect(output.config).not.toHaveProperty('plugin_activations');
    expect(service).toMatchObject({ id: ID.service });
  });

  test('filters bindings by activation while preserving scope order, enabled overrides, and owned options', () => {
    const input = fullSnapshot();
    const before = structuredClone(input);
    const output = compileRuntimeConfigSnapshot(input);
    const service = output.config.services?.find(({ name }) => name === 'primary');

    expect(input).toEqual(before);
    expect(structuredClone(output)).toEqual(output);
    expect(Object.getPrototypeOf(output.config)).toBe(Object.prototype);
    expect(output.config.plugins).toEqual([{ id: ID.globalBinding, name: 'active-plugin', options: { scope: 'global' }, enabled: true }]);
    expect(service?.plugins).toEqual([{ id: ID.serviceBinding, name: 'active-plugin', options: { scope: 'service' }, enabled: false }]);
    expect(output.config.routes[0]?.plugins).toEqual([{ id: ID.routeBinding, name: 'active-plugin', options: { scope: 'route' }, enabled: true }]);
    expect(service?.endpoints[0]?.plugins).toEqual([
      { id: ID.upstreamBindingA, name: 'active-plugin', options: { nested: { value: 1 } }, enabled: false },
    ]);
    expect(service?.endpoints[1]?.plugins).toEqual([{ id: ID.upstreamBindingB, name: 'active-plugin', enabled: true }]);
    expect((service?.endpoints[0] as unknown as { provider?: unknown } | undefined)?.provider).toEqual({
      plugin: 'endpoint-provider', provider: 'provider', profile: 'default', ref: 'resource-a',
    });
    expect(JSON.stringify(output.config)).not.toContain('inactive-plugin');
    expect(JSON.stringify(output.config)).not.toContain('installed-only');

    output.config.auth?.tokens.push('output-only');
    const outputOptions = output.config.plugins?.[0];
    if (typeof outputOptions !== 'string' && outputOptions?.options) outputOptions.options.scope = 'changed';
    expect(input.aggregate.logical_configuration.auth?.tokens).toEqual(['secret']);
    expect(input.aggregate.logical_configuration.plugins[0]?.options).toEqual({ scope: 'global' });

    input.aggregate.logical_configuration.auth?.tokens.push('input-only');
    const inputOptions = input.aggregate.logical_configuration.plugins[0]?.options;
    if (inputOptions) inputOptions.scope = 'input-changed';
    expect(output.config.auth?.tokens).toEqual(['secret', 'output-only']);
    expect(output.config.plugins).toEqual([{ id: ID.globalBinding, name: 'active-plugin', options: { scope: 'changed' }, enabled: true }]);
  });

  test('orders emitted bindings by canonical position independently of activation order', () => {
    const input = snapshot({
      logical_configuration: {
        plugins: [
          { id: ID.globalBinding, position: 9, name: 'active-plugin', enabled: true },
          { id: ID.inactiveBinding, position: 1, name: 'installed-only', enabled: false },
        ],
      },
      plugin_activations: [{ plugin_name: 'active-plugin' }, { plugin_name: 'installed-only' }],
    });

    expect(compileRuntimeConfigSnapshot(input).config.plugins).toEqual([
      { id: ID.inactiveBinding, name: 'installed-only', enabled: false },
      { id: ID.globalBinding, name: 'active-plugin', enabled: true },
    ]);
  });

  test('compiles a Route that owns both upstreams and service references', () => {
    const input = snapshot({
      logical_configuration: {
        services: [{
          id: ID.service, position: 0, name: 'primary',
          endpoints: [{ id: ID.upstreamA, target: 'https://service.example' }],
        }],
        routes: [{
          id: ID.routeDirect, position: 0, path: '/mixed',
          service_references: [{
            id: '50000000-0000-4000-8000-000000000008', position: 1,
            service_id: ID.service, weight: 100, priority: 1, is_disabled: false,
          }],
          endpoints: [{ id: ID.directUpstream, position: 0, target: 'https://direct.example' }],
        }],
      },
      plugin_activations: [],
    });
    const route = compileRuntimeConfigSnapshot(input).config.routes[0]!;

    expect(route.endpoints?.map(({ target }) => target)).toEqual(['https://direct.example']);
    expect(route.service_references?.map(({ service_id }) => service_id)).toEqual([ID.service]);
  });

  test('rejects inconsistent direct snapshots with typed errors', () => {
    const valid = fullSnapshot();
    const duplicateActivation: CommittedConfigurationSnapshot = {
      ...valid,
      aggregate: {
        ...valid.aggregate,
        plugin_activations: [...valid.aggregate.plugin_activations, { plugin_name: 'active-plugin' }],
      },
    };
    expect(() => compileRuntimeConfigSnapshot(duplicateActivation)).toThrow(RuntimeConfigCompileError);
    expect(() => compileRuntimeConfigSnapshot(duplicateActivation)).toThrow('duplicate plugin activation');

    const serviceRoute = valid.aggregate.logical_configuration.routes.find(({ path }) => path === '/service');
    if (!serviceRoute) throw new Error('missing service route fixture');
    const unknownService: CommittedConfigurationSnapshot = {
      ...valid,
      aggregate: {
        ...valid.aggregate,
        logical_configuration: {
          ...valid.aggregate.logical_configuration,
          routes: [{
            ...serviceRoute,
            service_references: [{ id: '50000000-0000-4000-8000-000000000009', position: 0, service_id: '90000000-0000-4000-8000-000000000009', weight: 100, priority: 1, is_disabled: false }],
          }],
        },
      },
    };
    expect(() => compileRuntimeConfigSnapshot(unknownService)).toThrow(RuntimeConfigCompileError);
    expect(() => compileRuntimeConfigSnapshot(unknownService)).toThrow('unknown service');
  });

  test('carries the redaction rule catalog and binding actions into the runtime configuration', () => {
    const ruleId = 'cb4eacc4-06c6-43e0-ad86-f445ee29d0cc';
    const redaction = { rules: [{ id: ruleId, name: 'Account', type: 'regex' as const, pattern: 'acct-[0-9]+' }], logRuleIds: [] };
    const actions = [{ ruleId, replacement: '[ACCOUNT]' }];
    // A configuration graph may not alias values, so each binding gets its own option copy.
    const binding = (id: string) => ({ id, name: 'request-body-redaction', options: { actions: structuredClone(actions) } });
    const output = compileRuntimeConfigSnapshot(snapshot({
      logical_configuration: {
        logging: { body: { enabled: true, max_size: 2048, retention_days: 9 }, redaction },
        services: [],
        plugins: [],
        routes: [{ id: ID.routeDirect, path: '/direct', plugins: [binding(ID.routeBinding)],
          endpoints: [{ id: ID.directUpstream, target: 'https://direct.example', plugins: [binding(ID.upstreamBindingA)] }] }],
      },
      plugin_activations: [{ plugin_name: 'request-body-redaction' }],
    }));

    // Workers read the catalog from the logging policy and resolve their own binding order and replacements from actions.
    expect(output.config.logging).toEqual({ body: { enabled: true, max_size: 2048, retention_days: 9 }, redaction });
    expect(output.config.routes[0]!.plugins).toEqual([{ ...binding(ID.routeBinding), enabled: true }]);
    expect(output.config.routes[0]!.endpoints?.[0]?.plugins).toEqual([{ ...binding(ID.upstreamBindingA), enabled: true }]);
  });
});
