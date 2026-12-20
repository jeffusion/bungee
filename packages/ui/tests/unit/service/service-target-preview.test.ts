import { expect, test } from 'bun:test';
import type { EndpointProvider, EndpointProviderIndex } from '../../../src/api/endpoint-providers';
import { providerKey } from '../../../src/api/endpoint-providers';
import type { RuntimeUpstream, RuntimeUpstreamsResponse } from '../../../src/api/runtime';
import type { Service } from '../../../src/api/services';
import { endpointDisplayLabel, endpointSearchValues, summarizeServiceTargets } from '../../../src/utils/route-service-view-model';

const ref = (id: string, service_id: string, position: number, is_disabled = false) => ({ id, service_id, position, is_disabled, weight: 100, priority: 1 });
function observation(state_key: string, upstream_id: string, circuit_state: RuntimeUpstream['circuit_state']): RuntimeUpstream {
  return { state_key, upstream_id, circuit_state, active_request_count: null, last_used_time: null,
    last_used_complete: false, last_failure_time: null, last_failure_complete: false, workers: [] };
}
function runtime(...upstreams: RuntimeUpstream[]): RuntimeUpstreamsResponse {
  return { schema: 'bungee-runtime-upstreams-v1', generated_at: 0, admission: null, availability: 'complete',
    reason: null, workers: { observed: [], missing: [] }, upstreams };
}

test('groups display URLs without retaining credentials, queries or fragments, in target order', () => {
  const preview = summarizeServiceTargets({ endpoints: [
    { target: 'https://pool.example?token=example', priority: 3 },
    { target: 'https://separate.example', priority: 2 },
    { target: 'https://demo:example@pool.example/#fragment', priority: 1, _position: 4 },
    { target: 'https://first.example', priority: 1, _position: 1 },
  ] });
  expect(preview.items.map(item => item.key)).toEqual([
    'endpoint:https://first.example', 'endpoint:https://pool.example', 'endpoint:https://separate.example',
  ]);
  expect(preview.items[1]).toMatchObject({ target: 'https://pool.example', count: 2, state: 'unknown', unknown: 2 });
});

test('counts enabled observations and disabled instances separately', () => {
  const preview = summarizeServiceTargets({ _uid: 'pool', endpoints: [
    { target: 'https://mixed.example', _uid: 'healthy' },
    { target: 'https://mixed.example', _uid: 'failed' },
    { target: 'https://mixed.example', is_disabled: true },
    { target: 'https://disabled.example', is_disabled: true },
    { target: 'https://unhealthy.example', _uid: 'unhealthy' },
    { target: 'https://unhealthy.example', is_disabled: true },
  ] }, [], runtime(observation('pool', 'healthy', 'HEALTHY'), observation('pool', 'failed', 'UNHEALTHY'),
    observation('pool', 'unhealthy', 'UNHEALTHY')));
  expect(preview.items).toMatchObject([
    { state: 'degraded', count: 3, enabledCount: 2, disabledCount: 1, healthy: 1, unhealthy: 1 },
    { state: 'disabled', enabledCount: 0, disabledCount: 1, unknown: 0 },
    { state: 'unhealthy', enabledCount: 1, disabledCount: 1, unhealthy: 1 },
  ]);
});

test('keeps child references separate from endpoints and from other references', () => {
  const child: Service = { _uid: 'child', name: 'child', endpoints: [{ _uid: 'only', target: 'https://pool.example' }] };
  const preview = summarizeServiceTargets({ endpoints: [{ target: 'https://pool.example' }],
    service_references: [ref('valid', 'child', 1), ref('missing', 'absent', 2), ref('disabled', 'child', 3, true)],
  }, [child], runtime(observation('child', 'only', 'HEALTHY')), 4);
  expect(preview.items).toMatchObject([
    { kind: 'endpoint', count: 1 },
    { kind: 'service', state: 'healthy', name: 'child', aggregate: { healthy: 1 } },
    { kind: 'service', state: 'missing', serviceId: 'absent', aggregate: null },
    { kind: 'service', state: 'disabled', name: 'child', aggregate: null },
  ]);
});

test('counts overflow groups separately from hidden target instances', () => {
  const service = { endpoints: [
    'https://a.example', 'https://a.example', 'https://b.example', 'https://c.example',
    'https://d.example', 'https://d.example', 'https://e.example',
  ].map(target => ({ target })) };
  expect(summarizeServiceTargets(service)).toMatchObject({ totalGroups: 5, overflowGroups: 2, totalTargets: 7, overflowTargets: 3 });
  expect(summarizeServiceTargets(service, [], null, 0)).toMatchObject({ items: [], overflowGroups: 5, overflowTargets: 7 });
});

const chatgpt = {
  plugin: { name: 'chatgpt-oauth', enabled: true },
  contribution: { id: 'chatgpt-account', label: 'ui.providerLabel', listEndpoints: 'listProviderEndpoints',
    profiles: { codex: { origin: 'https://chatgpt.com' }, siwc: { origin: 'https://api.openai.com' } } },
} as unknown as EndpointProvider;
function providerIndex(...items: readonly { ref: string; label: string; profile: string; badge?: string; subtitle?: string }[]): EndpointProviderIndex {
  return new Map(items.map(item => [providerKey('chatgpt-oauth', 'chatgpt-account', item.ref), { provider: chatgpt,
    item: { ...item, available: true } }]));
}
const managed = (id: string, ref: string, extra: Partial<Service['endpoints'][number]> = {}) => ({
  _uid: id, target: 'https://chatgpt.com', priority: 1,
  provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref }, ...extra,
});

test('groups provider endpoints by resource instead of the shared profile origin and falls back to the ref', () => {
  const index = providerIndex({ ref: 'acct-free', label: 'Free account', badge: 'Codex', subtitle: 'free@example.test' },
    { ref: 'acct-paid', label: 'Paid account', badge: 'Codex' });
  const service: Service = { _uid: 'pool', endpoints: [
    managed('free', 'acct-free'), { ...managed('paid', 'acct-paid'), is_disabled: true },
    managed('gone', 'acct-removed'), { _uid: 'plain', target: 'https://chatgpt.com', priority: 1 },
  ] };
  const preview = summarizeServiceTargets(service, [], null, 3, index);
  expect(preview).toMatchObject({ totalGroups: 4, totalTargets: 4, overflowGroups: 1 });
  expect(preview.items).toMatchObject([
    { kind: 'endpoint', key: 'endpoint:chatgpt-oauth/Free account', target: 'Free account', count: 1, enabledCount: 1, unknown: 1,
      provider: { plugin: 'chatgpt-oauth', source: 'ui.providerLabel', label: 'Free account', badge: 'Codex', unresolved: false } },
    { kind: 'endpoint', key: 'endpoint:chatgpt-oauth/Paid account', target: 'Paid account', count: 1, enabledCount: 0, disabledCount: 1, state: 'disabled',
      provider: { label: 'Paid account', unresolved: false } },
    { kind: 'endpoint', key: 'endpoint:chatgpt-oauth/acct-removed', target: 'acct-removed', count: 1,
      provider: { source: 'chatgpt-account', label: 'acct-removed', unresolved: true } },
  ]);
});

test('labels and search values identify provider resources and never expose the target URL', () => {
  const index = providerIndex({ ref: 'acct-free', label: 'Free account', badge: 'Codex', subtitle: 'free@example.test' });
  expect(endpointDisplayLabel(managed('free', 'acct-free'), index)).toBe('Free account');
  expect(endpointDisplayLabel(managed('gone', 'acct-removed'), index)).toBe('acct-removed');
  expect(endpointDisplayLabel({ _uid: 'plain', target: 'https://user:pw@pool.example/path' }, index)).toBe('https://pool.example/path');
  expect(endpointSearchValues(managed('free', 'acct-free'), index))
    .toEqual(['Free account', 'free@example.test', 'Codex', 'acct-free', 'chatgpt-oauth']);
  expect(endpointSearchValues(managed('gone', 'acct-removed'), index)).toEqual(['acct-removed', 'chatgpt-oauth']);
  expect(endpointSearchValues({ _uid: 'plain', target: 'https://pool.example', description: 'primary pool' }, index))
    .toEqual(['https://pool.example', 'primary pool']);
});
