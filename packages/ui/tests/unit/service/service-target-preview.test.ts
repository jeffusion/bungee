import { expect, test } from 'bun:test';
import type { EndpointProvider, EndpointProviderIndex } from '../../../src/api/endpoint-providers';
import { providerKey } from '../../../src/api/endpoint-providers';
import type { RuntimeUpstream, RuntimeUpstreamsResponse } from '../../../src/api/runtime';
import type { Service } from '../../../src/api/services';
import {
  buildServiceRouteShareMap,
  collectRouteInspectorTargets,
  collectServiceNodeCells,
  endpointDisplayLabel,
  endpointSearchValues,
  getRouteHealthBand,
  getRouteHealthBreakdown,
  getSharedRoutePeers,
  groupServiceNodesByPriority,
  hasMissingChildService,
  summarizeRouteHealthBands,
  summarizeServicePoolFleet,
  summarizeServiceTargets,
  summarizeUpstreamFleet,
} from '../../../src/utils/route-service-view-model';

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

test('breaks down enabled health separately from disabled endpoints and special route kinds', () => {
  expect(getRouteHealthBreakdown('service', {
    total: 3, healthy: 1, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 2, state: 'healthy',
  })).toEqual({
    enabledCount: 1,
    disabledCount: 2,
    allEnabledHealthy: true,
    segments: [{ tone: 'ok', count: 1 }, { tone: 'disabled', count: 2 }],
  });

  expect(getRouteHealthBreakdown('service', {
    total: 4, healthy: 1, halfOpen: 0, mixed: 0, unknown: 1, unhealthy: 2, disabled: 0, state: 'degraded',
  })).toEqual({
    enabledCount: 4,
    disabledCount: 0,
    allEnabledHealthy: false,
    segments: [{ tone: 'ok', count: 1 }, { tone: 'danger', count: 2 }, { tone: 'warn', count: 1 }],
  });

  expect(getRouteHealthBreakdown('direct_response', {
    total: 0, healthy: 0, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'neutral',
  }).segments).toEqual([]);
  expect(getRouteHealthBreakdown('missing_service', {
    total: 1, healthy: 0, halfOpen: 0, mixed: 0, unknown: 1, unhealthy: 0, disabled: 0, state: 'unknown',
  }).segments).toEqual([]);
});

test('indexes shared active service references without counting disabled references or self', () => {
  const routes = [
    { _uid: 'r1', path: '/zai/oai/', service_references: [ref('a', 'svc-company', 0), ref('dup', 'svc-company', 1)] },
    { _uid: 'r2', path: '/ds/oai/', service_references: [ref('b', 'svc-company', 0)] },
    { _uid: 'r3', path: '/off/', service_references: [ref('c', 'svc-company', 0, true)] },
    { _uid: 'r4', path: '/solo/', service_references: [ref('d', 'svc-openai', 0)] },
  ];
  const shareMap = buildServiceRouteShareMap(routes);
  expect(shareMap.get('svc-company')?.map(route => route.path)).toEqual(['/zai/oai/', '/ds/oai/']);
  expect(shareMap.get('svc-openai')?.map(route => route.path)).toEqual(['/solo/']);
  expect(getSharedRoutePeers(routes[0], shareMap).map(route => route.path)).toEqual(['/ds/oai/']);
  expect(getSharedRoutePeers(routes[2], shareMap)).toEqual([]);
  expect(getSharedRoutePeers(routes[3], shareMap)).toEqual([]);
});

test('classifies every route into an orthogonal health band with exact count conservation', () => {
  expect(getRouteHealthBand('missing_service', { state: 'unknown' })).toBe('attention');
  expect(getRouteHealthBand('missing_service', { state: 'healthy' })).toBe('attention');
  expect(getRouteHealthBand('service', { state: 'unhealthy' })).toBe('attention');
  expect(getRouteHealthBand('custom_endpoints', { state: 'degraded' })).toBe('attention');
  expect(getRouteHealthBand('mixed', { state: 'mixed' })).toBe('attention');
  expect(getRouteHealthBand('service', { state: 'healthy' })).toBe('healthy');
  expect(getRouteHealthBand('direct_response', { state: 'neutral' })).toBe('standby');
  expect(getRouteHealthBand('service', { state: 'neutral' })).toBe('standby');
  expect(getRouteHealthBand('empty', { state: 'empty' })).toBe('standby');
  expect(getRouteHealthBand('custom_endpoints', { state: 'unknown' })).toBe('standby');

  const summary = summarizeRouteHealthBands([
    { targetKind: 'custom_endpoints', health: { state: 'healthy' } },   // /kimi/oai/ & /codex/
    { targetKind: 'service', health: { state: 'healthy' } },            // /zai/oai/
    { targetKind: 'custom_endpoints', health: { state: 'degraded' } },  // /claude/oai/
    { targetKind: 'custom_endpoints', health: { state: 'unhealthy' } }, // all fault
    { targetKind: 'missing_service', health: { state: 'unknown' } },    // /legacy-proxy/
    { targetKind: 'direct_response', health: { state: 'neutral' } },    // /healthz
    { targetKind: 'empty', health: { state: 'empty' } },                // unconfigured
    { targetKind: 'service', health: { state: 'unknown' } },            // runtime pending
  ]);

  expect(summary).toEqual({
    total: 8,
    attention: 3,
    healthy: 2,
    standby: 3,
    missing: 1,
    unhealthy: 1,
    degraded: 1,
  });
  expect(summary.attention + summary.healthy + summary.standby).toBe(summary.total);
  expect(summary.missing + summary.unhealthy + summary.degraded).toBe(summary.attention);
});

test('deduplicates shared physical upstream endpoints across routes and keeps disabled separate', () => {
  const sharedService: Service = {
    _uid: 'svc-company',
    name: 'company',
    endpoints: [
      { _uid: 'c1', target: 'https://company-1.example' },
      { _uid: 'c2', target: 'https://company-2.example', is_disabled: true },
    ],
  };
  const cyclicA: Service = { _uid: 'svc-a', name: 'a', service_references: [ref('ab', 'svc-b', 0)], endpoints: [] };
  const cyclicB: Service = { _uid: 'svc-b', name: 'b', service_references: [ref('ba', 'svc-a', 0)], endpoints: [{ _uid: 'b1', target: 'https://b.example' }] };

  const routes = [
    // Disabled reference on route 1, enabled reference on route 2 -> c1 still counts as enabled once.
    { _uid: 'r1', path: '/zai/oai/', service_references: [ref('r1-c', 'svc-company', 0, true)] },
    { _uid: 'r2', path: '/ds/oai/', service_references: [ref('r2-c', 'svc-company', 0, false)] },
    {
      _uid: 'r3',
      path: '/claude/oai/',
      endpoints: [
        { _uid: 'cl1', target: 'https://claude-1.example' },
        { _uid: 'cl2', target: 'https://claude-2.example' },
        { _uid: 'cl3', target: 'https://claude-3.example' },
      ],
    },
    { _uid: 'r4', path: '/loop/', service_references: [ref('r4-a', 'svc-a', 0)] },
    { _uid: 'r5', path: '/healthz', direct_response: { enabled: true, status: 200 } },
  ];

  const fleet = summarizeUpstreamFleet(
    routes,
    [sharedService, cyclicA, cyclicB],
    runtime(
      observation('svc-company', 'c1', 'HEALTHY'),
      observation('r3', 'cl1', 'HEALTHY'),
      observation('r3', 'cl2', 'UNHEALTHY'),
      observation('r3', 'cl3', 'HALF_OPEN'),
      // b1 omitted -> UNKNOWN
    ),
  );

  expect(fleet).toEqual({
    total: 6,
    enabled: 5,
    healthy: 2,
    unhealthy: 1,
    warning: 2,
    halfOpen: 1,
    mixed: 0,
    unknown: 1,
    disabled: 1,
    segments: [
      { tone: 'ok', value: 2 },
      { tone: 'danger', value: 1 },
      { tone: 'warn', value: 2 },
      { tone: 'neutral', value: 1 },
    ],
  });
  expect(fleet.healthy + fleet.unhealthy + fleet.warning + fleet.disabled).toBe(fleet.total);
});

test('prioritizes missing, fault, warning, active healthy, idle healthy, and disabled targets for inspector bay', () => {
  const obsWithActive = (
    state_key: string,
    upstream_id: string,
    circuit_state: RuntimeUpstream['circuit_state'],
    active_request_count: number,
  ): RuntimeUpstream => ({
    ...observation(state_key, upstream_id, circuit_state),
    active_request_count,
  });

  const svc: Service = {
    _uid: 'svc-pool',
    name: 'pool',
    endpoints: [
      { _uid: 's-idle', target: 'https://idle.example', priority: 1, weight: 100 },
      { _uid: 's-busy', target: 'https://busy.example', priority: 2, weight: 50 },
    ],
  };

  const route = {
    _uid: 'r-inspect',
    path: '/mix/',
    endpoints: [
      { _uid: 'e-dis', target: 'https://disabled.example', is_disabled: true, priority: 1 },
      { _uid: 'e-ok', target: 'https://ok.example', priority: 1 },
      { _uid: 'e-fault', target: 'https://fault.example', priority: 2 },
      { _uid: 'e-warn', target: 'https://warn.example', priority: 3 },
    ],
    service_references: [
      ref('ref-ok', 'svc-pool', 0),
      ref('ref-missing', 'deleted-svc', 1),
    ],
  };

  const nodes = collectRouteInspectorTargets(
    route,
    [svc],
    runtime(
      obsWithActive('r-inspect', 'e-ok', 'HEALTHY', 1),
      obsWithActive('r-inspect', 'e-fault', 'UNHEALTHY', 0),
      obsWithActive('r-inspect', 'e-warn', 'HALF_OPEN', 0),
      obsWithActive('svc-pool', 's-idle', 'HEALTHY', 0),
      obsWithActive('svc-pool', 's-busy', 'HEALTHY', 4),
    ),
  );

  expect(nodes.map(node => [node.state, node.label, node.viaService ?? null, node.activeRequests])).toEqual([
    ['missing', 'deleted-svc', null, null],
    ['unhealthy', 'https://fault.example', null, 0],
    ['halfOpen', 'https://warn.example', null, 0],
    ['healthy', 'https://busy.example', 'pool', 4],
    ['healthy', 'https://ok.example', null, 1],
    ['healthy', 'https://idle.example', 'pool', 0],
    ['disabled', 'https://disabled.example', null, null],
  ]);
});

test('collectServiceNodeCells orders by priority/position, separates disabled from faults, and protects provider URLs', () => {
  const obsWithActive = (
    state_key: string,
    upstream_id: string,
    circuit_state: RuntimeUpstream['circuit_state'],
    active_request_count: number,
    last_used_time: number | null = null,
  ): RuntimeUpstream => ({
    ...observation(state_key, upstream_id, circuit_state),
    active_request_count,
    last_used_time,
    last_used_complete: last_used_time !== null,
  });

  const childBackup: Service = {
    _uid: 'svc-backup',
    name: 'azure-backup',
    endpoints: [
      { _uid: 'b1', target: 'https://backup-1.example' },
      { _uid: 'b2', target: 'https://backup-2.example' },
    ],
  };

  const index = providerIndex({
    ref: 'acct-pro',
    label: 'Pro Account',
    profile: 'codex',
    badge: 'Codex',
  });

  const service: Service = {
    _uid: 'svc-core',
    name: 'openai-core-cluster',
    endpoints: [
      { _uid: 'ep-p2-dis', target: 'https://dis.example', priority: 2, _position: 2, is_disabled: true, weight: 50 },
      { _uid: 'ep-p1-fault', target: 'https://user:secret@fault.example/v1?token=xyz#h', priority: 1, _position: 2, weight: 100 },
      { ...managed('ep-p1-pvd', 'acct-pro', { priority: 1, _position: 0, weight: 80 }) },
      { _uid: 'ep-p1-half', target: 'https://half.example', priority: 1, _position: 1, weight: 100 },
    ],
    service_references: [
      { id: 'ref-backup', service_id: 'svc-backup', priority: 2, position: 0, weight: 100, is_disabled: false },
      { id: 'ref-missing', service_id: 'svc-deleted-999', priority: 3, position: 0, weight: 100, is_disabled: false },
      { id: 'ref-disabled-missing', service_id: 'svc-disabled-gone', priority: 3, position: 1, weight: 100, is_disabled: true },
    ],
  };

  const cells = collectServiceNodeCells(
    service,
    [service, childBackup],
    runtime(
      obsWithActive('svc-core', 'ep-p1-pvd', 'HEALTHY', 3, 1700000000000),
      obsWithActive('svc-core', 'ep-p1-half', 'HALF_OPEN', 1),
      obsWithActive('svc-core', 'ep-p1-fault', 'UNHEALTHY', 0),
      obsWithActive('svc-backup', 'b1', 'HEALTHY', 0),
      obsWithActive('svc-backup', 'b2', 'HEALTHY', 0),
    ),
    index,
  );

  expect(cells.map(cell => [cell.priority, cell.kind, cell.state, cell.label, cell.activeRequests])).toEqual([
    [1, 'endpoint', 'healthy', 'Pro Account', 3],
    [1, 'endpoint', 'halfOpen', 'half.example', 1],
    [1, 'endpoint', 'unhealthy', 'fault.example/v1', 0],
    [2, 'service', 'healthy', 'azure-backup', null],
    [2, 'endpoint', 'disabled', 'dis.example', null],
    [3, 'service', 'missing', 'svc-deleted-999', null],
    [3, 'service', 'disabled', 'svc-disabled-gone', null],
  ]);

  // Provider privacy: never expose raw target URL on provider cells; strip credentials/query on plain endpoints.
  expect(cells[0].rawTarget).toBeUndefined();
  expect(cells[0].provider).toMatchObject({ plugin: 'chatgpt-oauth', label: 'Pro Account', badge: 'Codex', unresolved: false });
  expect(cells[2].rawTarget).toBe('https://fault.example/v1');
  expect(cells[3].childSummary).toMatchObject({ total: 2, healthy: 2, state: 'healthy' });

  const groups = groupServiceNodesByPriority(cells);
  expect(groups.map(group => [group.priority, group.cells.length])).toEqual([
    [1, 3],
    [2, 2],
    [3, 2],
  ]);
});

test('hasMissingChildService detects active broken references while ignoring disabled references', () => {
  const existing: Service = { _uid: 'svc-ok', name: 'ok', endpoints: [] };
  expect(hasMissingChildService({ service_references: [ref('r1', 'svc-ok', 0)] }, [existing])).toBe(false);
  expect(hasMissingChildService({ service_references: [ref('r1', 'svc-gone', 0, true)] }, [existing])).toBe(false);
  expect(hasMissingChildService({ service_references: [ref('r1', 'svc-gone', 0, false)] }, [existing])).toBe(true);
  expect(hasMissingChildService({ endpoints: [] }, [existing])).toBe(false);
});

test('summarizeServicePoolFleet deduplicates direct physical endpoints and isolates disabled items', () => {
  const services: Service[] = [
    {
      _uid: 'svc-a',
      name: 'pool-a',
      endpoints: [
        { _uid: 'a1', target: 'https://a1.example' },
        { _uid: 'a1', target: 'https://a1.example', is_disabled: true }, // duplicate uid; enabled wins
        { _uid: 'a2', target: 'https://a2.example' },
        { _uid: 'a3', target: 'https://a3.example', is_disabled: true },
      ],
      service_references: [ref('a-to-b', 'svc-b', 0)],
    },
    {
      _uid: 'svc-b',
      name: 'pool-b',
      endpoints: [
        { _uid: 'b1', target: 'https://b1.example' },
        { _uid: 'b2', target: 'https://b2.example' },
      ],
    },
  ];

  const fleet = summarizeServicePoolFleet(
    services,
    runtime(
      observation('svc-a', 'a1', 'HEALTHY'),
      observation('svc-a', 'a2', 'UNHEALTHY'),
      observation('svc-b', 'b1', 'HALF_OPEN'),
      // b2 omitted -> UNKNOWN
    ),
  );

  expect(fleet).toEqual({
    total: 5,
    enabled: 4,
    healthy: 1,
    unhealthy: 1,
    warning: 2,
    halfOpen: 1,
    mixed: 0,
    unknown: 1,
    disabled: 1,
    segments: [
      { tone: 'ok', value: 1 },
      { tone: 'danger', value: 1 },
      { tone: 'warn', value: 2 },
      { tone: 'neutral', value: 1 },
    ],
  });
  expect(fleet.healthy + fleet.unhealthy + fleet.warning + fleet.disabled).toBe(fleet.total);
});
