import { expect, test } from 'bun:test';
import type { ConfigurationAggregate, ConfigurationRoute, ConfigurationService, ConfigurationUpstream, LogicalConfiguration, Sha256Digest } from '@jeffusion/bungee-types';
import { classifyHotSwapEligibility, type HotSwapEligibilityContext } from '../../../src/config-publication/hot-swap-eligibility';

const catalogHash: Sha256Digest = `sha256:${'a'.repeat(64)}`;
const policyHash: Sha256Digest = `sha256:${'b'.repeat(64)}`;
const context: HotSwapEligibilityContext = {
  currentCatalogHash: catalogHash, candidateCatalogHash: catalogHash,
  currentDataPolicyHash: policyHash, candidateDataPolicyHash: policyHash,
};
const upstream: ConfigurationUpstream = {
  id: 'upstream', position: 0, target: 'http://127.0.0.1:9001', weight: 100, priority: 1, is_disabled: false, plugins: [],
};
const service: ConfigurationService = {
  id: 'service', position: 0, name: 'service', endpoints: [{ ...upstream, id: 'service-upstream' }], plugins: [],
};
const route: ConfigurationRoute = { id: 'route', position: 0, path: '/api', endpoints: [upstream], plugins: [] };
const binding = { id: 'binding', position: 0, name: 'example-plugin', enabled: true };
const provider = { plugin: binding.name, provider: 'contribution', profile: 'default', ref: 'resource' };
const auth = { enabled: true, tokens: ['fixture-token'] };
const activation = { plugin_name: binding.name };
const base = (fields: Partial<LogicalConfiguration> = {}): ConfigurationAggregate => ({
  plugin_activations: [], logical_configuration: { plugins: [], services: [service], routes: [route], ...fields },
});
const withRoute = (fields: Partial<ConfigurationRoute>) => base({ routes: [{ ...route, ...fields }] });
const withService = (fields: Partial<ConfigurationService>) => base({ services: [{ ...service, ...fields }] });
const withUpstream = (fields: Partial<ConfigurationUpstream>) => withRoute({ endpoints: [{ ...upstream, ...fields }] });
const compare = (current: ConfigurationAggregate, candidate: ConfigurationAggregate, evidence = context) =>
  classifyHotSwapEligibility({ revision: 1, content_hash: `sha256:${'c'.repeat(64)}`, aggregate: current },
    { revision: 2, content_hash: `sha256:${'d'.repeat(64)}`, aggregate: candidate }, evidence);

const upstreamChanges = [
  { target: 'http://127.0.0.1:9002' }, { weight: 20 }, { priority: 2 }, { is_disabled: true }, { position: 1 },
  { description: 'primary' }, { condition: 'true' }, { request: { headers: { add: { 'x-example': 'value' } } } },
  { response: { headers: { remove: ['x-example'] } } },
] satisfies readonly Partial<ConfigurationUpstream>[];

test('allows local proxy changes without changing topology', () => {
  for (const change of upstreamChanges) expect(compare(base(), withUpstream(change))).toEqual({ eligible: true });
  expect(compare(base(), withService({
    health_check: { enabled: true }, failover: { enabled: true }, load_balancing: { policy: 'round_robin' },
  }))).toEqual({ eligible: true });
  expect(compare(base(), withRoute({
    timeouts: { request_ms: 500 }, failover: { enabled: true }, load_balancing: { policy: 'least_requests' },
    path_rewrite: { '/api': '/' }, retry: { enabled: true }, request: { query: { remove: ['debug'] } },
    response: { headers: { remove: ['x-example'] } },
  }))).toEqual({ eligible: true });
});

test('requires exact catalog and independently verified data policy evidence', () => {
  for (const evidence of [{ candidateCatalogHash: policyHash }, { currentCatalogHash: 'sha256:bad' } as const]) {
    expect(compare(base(), base(), { ...context, ...evidence })).toEqual({ eligible: false, reason: 'catalog_hash_changed' });
  }
  for (const evidence of [{ currentDataPolicyHash: undefined }, { candidateDataPolicyHash: undefined },
    { candidateDataPolicyHash: 'sha256:bad' } as const]) {
    expect(compare(base(), base(), { ...context, ...evidence })).toEqual({ eligible: false, reason: 'data_policy_unverified' });
  }
  expect(compare(base(), base(), { currentCatalogHash: catalogHash, candidateCatalogHash: catalogHash }))
    .toEqual({ eligible: false, reason: 'data_policy_unverified' });
  expect(compare(base(), base(), { ...context, candidateDataPolicyHash: catalogHash }))
    .toEqual({ eligible: false, reason: 'data_policy_changed' });
});

test('requires an explicit dynamic update policy for every activated plugin', () => {
  const current = { ...base({ plugins: [binding] }), plugin_activations: [activation] };
  const candidate = { ...withUpstream({ weight: 20 }), plugin_activations: [activation] };
  candidate.logical_configuration = { ...candidate.logical_configuration, plugins: [binding] };
  expect(compare(base(), current)).toEqual({ eligible: false, reason: 'plugin_activations_changed' });
  const policies = (declared: Record<string, 'static' | 'dynamic'>) => ({ ...context, pluginUpdatePolicies: new Map(Object.entries(declared)) });
  for (const evidence of [context, policies({}), policies({ 'different-plugin': 'dynamic' }), policies({ [binding.name]: 'static' })]) {
    expect(compare(current, candidate, evidence)).toEqual({ eligible: false, reason: 'active_plugin_requires_cold_swap' });
  }
  expect(compare(current, candidate, policies({ [binding.name]: 'dynamic' }))).toEqual({ eligible: true });
});

test('takes the strictest policy across all activated plugins', () => {
  const other = { id: 'other-binding', position: 1, name: 'other-plugin', enabled: true };
  const activations = [activation, { plugin_name: other.name }];
  const withBoth = (fields: Partial<LogicalConfiguration> = {}) => ({
    ...base({ plugins: [binding, other], ...fields }), plugin_activations: activations,
  });
  const candidate = { ...withBoth({ routes: [{ ...route, timeouts: { request_ms: 500 } }] }) };
  const policies = (declared: Record<string, 'static' | 'dynamic'>) => ({ ...context, pluginUpdatePolicies: new Map(Object.entries(declared)) });
  expect(compare(withBoth(), candidate, policies({ [binding.name]: 'dynamic', [other.name]: 'dynamic' })))
    .toEqual({ eligible: true });
  expect(compare(withBoth(), candidate, policies({ [binding.name]: 'dynamic', [other.name]: 'static' })))
    .toEqual({ eligible: false, reason: 'active_plugin_requires_cold_swap' });
  expect(compare(withBoth(), candidate, policies({ [binding.name]: 'dynamic' })))
    .toEqual({ eligible: false, reason: 'active_plugin_requires_cold_swap' });
});

test('a dynamic plugin still cannot change its own activation, binding or options', () => {
  const policies = { ...context, pluginUpdatePolicies: new Map([[binding.name, 'dynamic' as const]]) };
  const current = { ...base({ plugins: [binding] }), plugin_activations: [activation] };
  const activationRemoved = { ...base({ plugins: [binding] }) };
  expect(compare(current, activationRemoved, policies)).toEqual({ eligible: false, reason: 'plugin_activations_changed' });
  const optionsChanged = {
    ...base({ plugins: [{ ...binding, options: { mode: 'changed' } }] }), plugin_activations: [activation],
  };
  expect(compare(current, optionsChanged, policies)).toEqual({ eligible: false, reason: 'plugin_binding_or_scope_changed' });
  const disabled = { ...base({ plugins: [{ ...binding, enabled: false }] }), plugin_activations: [activation] };
  expect(compare(current, disabled, policies)).toEqual({ eligible: false, reason: 'plugin_binding_or_scope_changed' });
});

test('keeps global request, logging, publication and transport settings on the cold path', () => {
  const changes = [
    { publication: { drain_start_timeout_ms: 1_000, drain_timeout_ms: 2_000, worker_exit_timeout_ms: 1_000 } },
    { logging: { body: { enabled: true, max_size: 4096, retention_days: 1 } } },
    { auth }, { websocket_max_connections: 12 }, { websocket_max_message_bytes: 4096 },
    { log_level: 'warn' }, { body_parser_limit: '1mb' },
  ] satisfies readonly Partial<LogicalConfiguration>[];
  for (const change of changes) expect(compare(base(), base(change))).toEqual({ eligible: false, reason: 'global_config_changed' });
});

test('rejects binding changes and changes to an endpoint that owns a plugin scope', () => {
  for (const candidate of [base({ plugins: [binding] }), withRoute({ plugins: [binding] }),
    withService({ plugins: [binding] }), withUpstream({ plugins: [binding] })]) {
    expect(compare(base(), candidate)).toEqual({ eligible: false, reason: 'plugin_binding_or_scope_changed' });
  }
  const current = withUpstream({ plugins: [binding] });
  for (const changes of [{ is_disabled: true }, { target: 'http://127.0.0.1:9002' }]) {
    expect(compare(current, withUpstream({ plugins: [binding], ...changes })))
      .toEqual({ eligible: false, reason: 'plugin_binding_or_scope_changed' });
  }
});

test('requires the entire provider-bound upstream to stay unchanged', () => {
  const current = withUpstream({ provider, plugins: [binding] });
  for (const changes of [
    { is_disabled: true }, { target: 'http://127.0.0.1:9002' }, { weight: 20 }, { provider: undefined },
    { provider: { ...provider, ref: 'other' } },
  ]) {
    expect(compare(current, withUpstream({ plugins: [binding], provider, ...changes })))
      .toEqual({ eligible: false, reason: 'managed_upstream_changed' });
  }
  expect(compare(withUpstream({ plugins: [binding] }), current)).toEqual({ eligible: false, reason: 'managed_upstream_changed' });
});

test('keeps authorization and transport-sensitive route policies on the cold path', () => {
  expect(compare(base(), withRoute({ auth }))).toEqual({ eligible: false, reason: 'route_auth_changed' });
  const changes = [
    { websocket: { enabled: true } }, { rate_limit: { enabled: true } }, { cors: { enabled: true } },
    { response_rules: [{ enabled: true, path: '/api/status', type: 'direct_response', status: 200 }] },
    { direct_response: { enabled: true, status: 200 } }, { redirect: { enabled: true, url: 'https://example.test' } },
  ] satisfies readonly Partial<ConfigurationRoute>[];
  for (const change of changes) {
    expect(compare(base(), withRoute(change))).toEqual({ eligible: false, reason: 'route_policy_requires_cold_swap' });
  }
});

test('rejects changes to topology and route matching precedence', () => {
  const reference = { id: 'ref', position: 1, service_id: service.id, weight: 100, priority: 1, is_disabled: false };
  const protectedRoute = { ...route, id: 'admin', path: '/api/admin', auth,
    endpoints: [{ ...upstream, id: 'admin-upstream' }] };
  const overlapping = base({ routes: [protectedRoute, { ...route, position: 1 }] });
  const reordered = base({ routes: [route, { ...protectedRoute, position: 1 }] });
  const noEndpoints = { id: route.id, position: route.position, path: route.path, plugins: [], service_references: [reference] as const };
  for (const candidate of [base({ routes: [] }), overlapping, base({ services: [] }),
    base({ services: [service, { ...service, id: 'another-service', position: 1, endpoints: [] }] }),
    withRoute({ path: '/moved' }), withRoute({ endpoints: [] }), withRoute({ endpoints: [upstream, { ...upstream, id: 'another' }] }),
    withRoute({ service_references: [reference] }), base({ routes: [route, route] })]) {
    expect(compare(base(), candidate)).toEqual({ eligible: false, reason: 'topology_changed' });
  }
  expect(compare(overlapping, reordered)).toEqual({ eligible: false, reason: 'topology_changed' });
  expect(compare(base({ routes: [noEndpoints] }), base({ routes: [{ ...noEndpoints, endpoints: [upstream] }] })))
    .toEqual({ eligible: false, reason: 'topology_changed' });
});

test('rejects unknown keys even if present and equal in both aggregates', () => {
  const unknown = { unexpected: true };
  for (const aggregate of [{ ...base(), ...unknown }, base(unknown as Partial<LogicalConfiguration>),
    base({ services: [{ ...service, ...unknown }] }), base({ routes: [{ ...route, ...unknown }] }),
    withRoute({ endpoints: [{ ...upstream, ...unknown }] })]) {
    expect(compare(aggregate, aggregate)).toEqual({ eligible: false, reason: 'unknown_field_present' });
  }
});
