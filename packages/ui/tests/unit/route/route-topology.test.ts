import { expect, test } from 'bun:test';
import type { RuntimeUpstream, RuntimeUpstreamsResponse } from '../../../src/api/runtime';
import type { Route, Service, Upstream } from '../../../src/api/routes';
import type { RouteUpstreamAttemptStats } from '../../../src/types';
import { buildRouteTopology, getRelatedTopologyElements, getStrictActiveEdgeIds, orderTopologyColumns, topologyTargetLabel } from '../../../src/utils/route-topology';

const sharedUrl = 'https://shared.example';
const reference = (service_id: string, is_disabled = false) => ({ id: service_id, service_id, position: 0, is_disabled, weight: 1, priority: 1 });
const endpoint = (target = sharedUrl): Upstream => ({ _uid: 'target', target });
function observed(state_key: string, active_request_count: number, circuit_state: RuntimeUpstream['circuit_state'] = 'HEALTHY'): RuntimeUpstream {
  return { state_key, upstream_id: 'target', circuit_state, active_request_count, last_used_time: null,
    last_used_complete: false, last_failure_time: null, last_failure_complete: false, workers: [] };
}
function runtime(upstreams: RuntimeUpstream[]): RuntimeUpstreamsResponse {
  return { schema: 'bungee-runtime-upstreams-v1', generated_at: 0, admission: null, availability: 'complete', reason: null,
    workers: { observed: [], missing: [] }, upstreams };
}

test('links nested shared services without merging across owners or duplicating reachable load', () => {
  const routes: Route[] = [
    { path: '/a', service_references: [reference('pool'), reference('leaf')] },
    { path: '/b', service_references: [reference('pool')] },
  ];
  const services: Service[] = [
    { _uid: 'pool', name: 'pool', endpoints: [endpoint()], service_references: [reference('leaf')] },
    { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
  ];
  const model = buildRouteTopology({ routes, services, runtime: runtime([observed('pool', 3), observed('leaf', 2, 'HALF_OPEN')]) });
  expect(model.summary).toMatchObject({ sharedServiceCount: 2, endpointCount: 2 });
  expect(model.routes.map(route => route.reachableActiveRequests)).toEqual([5, 5]);
  expect(model.endpoints.map(item => [item.ownerUid, item.activeRequests, item.circuitState])).toEqual([['pool', 3, 'HEALTHY'], ['leaf', 2, 'HALF_OPEN']]);
  expect(model.services.find(item => item.id === 'service:leaf')).toMatchObject({ consumerCount: 2, depth: 1 });
  const related = getRelatedTopologyElements(model, 'service:pool');
  expect(related.nodeIds).toEqual(new Set(['route:/a', 'route:/b', 'service:pool', 'service:leaf', ...model.endpoints.map(item => item.id)]));
  expect(related.edgeIds.has(model.edges.find(edge => edge.fromId === 'route:/a' && edge.toId === 'service:leaf')!.id)).toBe(false);
  const incomplete = buildRouteTopology({ routes, services, runtime: runtime([observed('pool', 3)]) });
  expect(incomplete.routes[0]).toMatchObject({ reachableActiveRequests: null, reachableActiveStatus: 'unavailable' });
});

test('keeps local responses neutral, distinguishes missing services and excludes disabled paths from the graph', () => {
  const routes: Route[] = [
    { path: '/local', redirect: { enabled: true, url: '/next' } },
    { path: '/broken', service_references: [reference('missing'), reference('off', true)] },
    { path: '/empty' },
    { path: '/off', service_references: [reference('off', true)], endpoints: [{ ...endpoint(), is_disabled: true }] },
  ];
  const services: Service[] = [{ _uid: 'off', name: 'off', endpoints: [endpoint()] }];
  const model = buildRouteTopology({ routes, services, runtime: runtime([observed('off', 4)]) });
  expect(model.routes[0]).toMatchObject({ kind: 'direct_response', health: 'neutral', hasIssue: false, reachableActiveStatus: 'none' });
  expect(model.routes[1]).toMatchObject({ kind: 'missing_service', hasIssue: true, reachableActiveStatus: 'none', reachableActiveRequests: null });
  expect(model.routes[2]?.kind).toEqual('empty');
  expect(model.services.find(item => item.id === 'service:missing')).toMatchObject({ kind: 'missing', editHref: undefined });
  expect(model.routes[3]).toMatchObject({ kind: 'upstream', health: 'neutral', hasIssue: false, reachableActiveStatus: 'none' });
  expect(model.endpoints).toHaveLength(0);
  expect(model.services.map(service => service.id)).toEqual(['service:missing']);
  expect(model.edges.map(edge => [edge.fromId, edge.toId])).toEqual([['route:/broken', 'service:missing']]);
  expect(model.summary).toMatchObject({ endpointCount: 0, serviceCount: 0, missingServiceCount: 1 });
});

test('marks cyclic references without recursively expanding the same service', () => {
  const model = buildRouteTopology({ routes: [{ path: '/', service_references: [reference('a')] }], services: [
    { _uid: 'a', name: 'a', endpoints: [], service_references: [reference('b')] },
    { _uid: 'b', name: 'b', endpoints: [], service_references: [reference('a')] },
  ] });
  expect(model.summary.cycleCount).toBe(1);
  expect(model.edges.filter(edge => edge.isCycle)).toMatchObject([{ fromId: 'service:b', toId: 'service:a' }]);
  expect(model.routes[0]?.hasIssue).toBe(true);
  expect(getRelatedTopologyElements(model, 'service:a').nodeIds.size).toBe(3);
});

test('compares logged URLs to current targets without assigning traffic to configuration edges', () => {
  const routes: Route[] = [{ path: '/a', endpoints: [{ ...endpoint(`${sharedUrl}/v1?token=fixture`), _uid: 'direct' }], service_references: [reference('pool')] }];
  const services: Service[] = [{ _uid: 'pool', name: 'pool', endpoints: [endpoint(`${sharedUrl}/#fragment`), { ...endpoint(), _uid: 'another' }, { ...endpoint(`${sharedUrl}/off`), _uid: 'off', is_disabled: true }] }];
  const row = (upstream: string, routePath = '/a'): RouteUpstreamAttemptStats => ({ routePath, upstream, totalAttempts: 3, successAttempts: 2,
    failedAttempts: 1, cancelledAttempts: 0, pendingAttempts: 0, successRate: 200 / 3, failureRate: 100 / 3 });
  expect(buildRouteTopology({ routes, services, routeUpstreams: null }).summary.historyAvailability).toBe('unavailable');
  const model = buildRouteTopology({ routes, services, routeUpstreams: { limit: 5, truncated: true, unattributedAttempts: 7,
    rows: [row(sharedUrl), row(`${sharedUrl}/v1`), row(`${sharedUrl}/v2`), row(`${sharedUrl}/off`), row(sharedUrl, '/deleted')] } });
  expect(model.summary).toMatchObject({ historyAvailability: 'truncated', unmatchedTargetRecords: 2, unmappedRouteAttempts: 3, unattributedAttempts: 7 });
  expect(model.routes[0]?.recordedSummary).toMatchObject({ totalAttempts: 12, failedAttempts: 4, truncated: true });
  expect(model.routes[0]?.recordedTargets.map(record => [record.matchStatus, record.matchedEndpointIds.length])).toEqual([
    ['shared_target', 2], ['unique_target', 1], ['unmatched_target', 0], ['unmatched_target', 0],
  ]);
  const pools = model.endpoints.filter(item => item.ownerUid === 'pool');
  expect(pools).toHaveLength(1);
  expect(pools[0].instances).toHaveLength(2);
  expect(pools[0].matchedRouteRecords.map(record => record.matchStatus)).toEqual(['shared_target']);
  expect(model.edges.filter(edge => edge.kind === 'service_endpoint')).toHaveLength(1);
  for (const edge of model.edges) expect(Object.keys(edge).sort()).toEqual(['fromId', 'id', 'isCycle', 'kind', 'missingTarget', 'priority', 'toId', 'weight']);
  expect(topologyTargetLabel('https://person:fixture@example.test/v1?token=fixture')).toBe('https://example.test/v1');
});

test('traces observed endpoints through unique enabled references, but not through a partial graph', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/direct', _uid: 'direct', endpoints: [endpoint()] },
      { path: '/zero', _uid: 'zero', endpoints: [endpoint()] },
      { path: '/unknown', _uid: 'unknown', endpoints: [endpoint()] },
      { path: '/disabled', _uid: 'disabled', endpoints: [{ ...endpoint(), is_disabled: true }] },
      { path: '/chain', service_references: [reference('parent')] },
      { path: '/disabled-ref', service_references: [reference('leaf', true)] },
    ],
    services: [
      { _uid: 'parent', name: 'parent', service_references: [reference('leaf')] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
    ],
    runtime: runtime([observed('direct', 2), observed('zero', 0), observed('disabled', 1), observed('leaf', 3)]),
  });
  expect(model.endpoints.map(item => item.ownerUid)).toEqual(['direct', 'zero', 'unknown', 'leaf']);
  expect(model.edges.some(edge => edge.fromId === 'route:/disabled-ref')).toBe(false);
  expect(getStrictActiveEdgeIds(model)).toEqual(new Set([
    'endpoint:["route","direct","https://shared.example"]', 'endpoint:["service","leaf","https://shared.example"]',
    '["route:/chain","parent"]', '["service:parent","leaf"]',
  ]));
  expect(getStrictActiveEdgeIds(model, false)).toEqual(new Set([
    'endpoint:["route","direct","https://shared.example"]', 'endpoint:["service","leaf","https://shared.example"]',
  ]));
});

test('stops live flow at shared, parallel and cyclic service references', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/a', service_references: [reference('shared'), reference('parallel'), { ...reference('parallel'), id: 'parallel-2' }, reference('cycle')] },
      { path: '/b', service_references: [reference('shared')] },
    ],
    services: [
      { _uid: 'shared', name: 'shared', service_references: [reference('leaf')] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
      { _uid: 'parallel', name: 'parallel', endpoints: [endpoint()] },
      { _uid: 'cycle', name: 'cycle', endpoints: [endpoint()], service_references: [reference('cycle')] },
    ],
    runtime: runtime([observed('leaf', 1), observed('parallel', 1), observed('cycle', 1)]),
  });
  expect(getStrictActiveEdgeIds(model)).toEqual(new Set([
    'endpoint:["service","leaf","https://shared.example"]', '["service:shared","leaf"]',
    'endpoint:["service","parallel","https://shared.example"]', 'endpoint:["service","cycle","https://shared.example"]',
  ]));
});

test('summarizes endpoint instances without mistaking observed activity for a complete group total', () => {
  const routes: Route[] = [{ path: '/pool', service_references: [reference('pool')] }];
  const services: Service[] = [{ _uid: 'pool', name: 'pool', endpoints: [
    { ...endpoint(`${sharedUrl}/?key=fixture`), weight: 2 },
    { ...endpoint(), _uid: 'second', priority: 3 },
  ] }];
  const healthy = observed('pool', 3);
  const second = { ...observed('pool', 2), upstream_id: 'second' };
  const complete = buildRouteTopology({ routes, services, runtime: runtime([healthy, second]) });
  expect(complete.endpoints).toHaveLength(1);
  expect(complete.endpoints[0]).toMatchObject({ health: 'healthy', healthyCount: 2, activeStatus: 'complete', activeRequests: 5,
    instances: [{ weight: 2, activeRequests: 3 }, { priority: 3, activeRequests: 2 }] });
  expect(complete.routes[0].reachableActiveRequests).toBe(5);
  const degraded = buildRouteTopology({ routes, services, runtime: runtime([healthy, { ...second, circuit_state: 'UNHEALTHY' }]) });
  expect(degraded.endpoints[0]).toMatchObject({ health: 'degraded', unhealthyCount: 1 });
  expect(degraded.summary).toMatchObject({ endpointCount: 2, unhealthyEndpointCount: 1 });
  const incomplete = buildRouteTopology({ routes, services, runtime: runtime([healthy]) });
  expect(incomplete.endpoints[0]).toMatchObject({ unknownCount: 1, activeStatus: 'unavailable', activeRequests: null, hasActiveRequests: true });
  expect(incomplete.routes[0]).toMatchObject({ reachableActiveStatus: 'unavailable', reachableActiveRequests: null });
  expect(getStrictActiveEdgeIds(incomplete)).toEqual(new Set(['["route:/pool","pool"]', incomplete.endpoints[0].id]));
});

test('groups service routes and aligns their endpoint columns before direct targets', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/direct', endpoints: [endpoint()] }, { path: '/a', service_references: [reference('a')] },
      { path: '/b', service_references: [reference('b')] }, { path: '/a2', service_references: [reference('a')] }, { path: '/empty' },
    ],
    services: [
      { _uid: 'a', name: 'a', endpoints: [endpoint()], service_references: [reference('leaf')] },
      { _uid: 'b', name: 'b', endpoints: [endpoint()] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
    ],
  });
  const ordered = orderTopologyColumns(model.routes, model.services, model.endpoints, model.edges);
  expect(ordered.routes.map(route => route.path)).toEqual(['/a', '/a2', '/b', '/direct', '/empty']);
  expect(ordered.services.map(service => service.name)).toEqual(['a', 'leaf', 'b']);
  expect(ordered.endpoints.map(item => item.ownerLabel)).toEqual(['a', 'leaf', 'b', '/direct']);
  const direct = buildRouteTopology({ routes: [{ path: '/empty' }, { path: '/direct', endpoints: [endpoint()] }], services: [] });
  expect(orderTopologyColumns(direct.routes, direct.services, direct.endpoints, direct.edges).routes.map(route => route.path)).toEqual(['/direct', '/empty']);
});
