import { expect, test } from 'bun:test';
import type { PluginSchema } from '../../../src/api/plugins';
import type { RuntimeUpstream, RuntimeUpstreamsResponse } from '../../../src/api/runtime';
import type { Route, Service, Upstream } from '../../../src/api/routes';
import type { RouteUpstreamAttemptStats } from '../../../src/types';
import { buildRouteTopology, createTopologyFlowDisplay, extractGatewayDispatchTargets, filterActiveTopology, getRelatedTopologyElements, layoutSchematicTopology, orderTopologyColumns, projectTopologyTargets, recentTopologyClients, topologyTargetLabel, type TopologyEdge } from '../../../src/utils/route-topology';
import { layoutCompactTopology } from '../../../src/utils/topology-routing';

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
  expect(filterActiveTopology(model).nodeIds.has(pools[0].id)).toBe(true);
  for (const edge of model.edges) expect(Object.keys(edge).sort()).toEqual(['fromId', 'id', 'isCycle', 'kind', 'missingTarget', 'priority', 'toId', 'weight']);
  expect(topologyTargetLabel('https://person:fixture@example.test/v1?token=fixture')).toBe('https://example.test/v1');
});

test('projects shared destinations without sharing owner activity or duplicating a logged attempt', () => {
  const model = buildRouteTopology({
    routes: [{ _uid: 'entry', path: '/entry', endpoints: [endpoint(`${sharedUrl}/`)], service_references: [reference('pool')] }],
    services: [{ _uid: 'pool', name: 'pool', endpoints: [
      endpoint('https://shared.example:443'), { ...endpoint(`${sharedUrl}/v1`), _uid: 'path' },
      { ...endpoint('http://shared.example'), _uid: 'http' }, { ...endpoint(`${sharedUrl}:8443`), _uid: 'port' },
    ] }],
    runtime: {
      ...runtime([observed('entry', 2), observed('pool', 0, 'UNHEALTHY')]), generated_at: 10000,
      active_edges: [{ from_id: 'route:entry', to_id: 'endpoint:["route","entry","https://shared.example"]',
        edge_kind: 'route_endpoint', plugin_name: '', active_request_count: 2, last_activity_at: 9999 }],
    },
    routeUpstreams: { limit: 10, truncated: false, unattributedAttempts: 0, rows: [{
      routePath: '/entry', upstream: sharedUrl, totalAttempts: 1, successAttempts: 1, failedAttempts: 0,
      pendingAttempts: 0, cancelledAttempts: 0, successRate: 100, failureRate: 0,
    }] },
  });
  const view = projectTopologyTargets(model, model.edges);
  expect(view.endpoints.map(ep => ep.displayTarget).sort()).toEqual([
    'http://shared.example', 'https://shared.example', 'shared.example/v1', 'shared.example:8443',
  ]);
  const shared = view.endpoints.find(ep => ep.target === sharedUrl)!;
  expect(shared.owners.map(ep => ep.ownerLabel)).toEqual(['/entry', 'pool']);
  expect(shared).toMatchObject({ health: 'degraded', activeRequests: 2, unhealthyCount: 1 });
  expect(shared.matchedRouteRecords).toHaveLength(1);
  const inputs = view.edges.filter(edge => edge.toId === shared.id);
  expect(inputs).toHaveLength(2);
  expect(inputs.filter(edge => edge.recent).map(edge => edge.fromId)).toEqual(['route:entry']);
  const live = projectTopologyTargets(model, model.edges.filter(edge => edge.recent));
  expect(live.endpoints).toHaveLength(1);
  expect(live.endpoints[0]).toMatchObject({ id: shared.id, displayTarget: 'shared.example', health: 'healthy', activeRequests: 2 });
  expect(live.endpoints[0].instances).toHaveLength(1);
  const sorted = orderTopologyColumns(view.routes, view.services, view.endpoints, view.edges);
  const layout = layoutSchematicTopology([], sorted.routes, sorted.services, sorted.endpoints, view.edges);
  const paths = layout.edgePaths.filter(path => path.edge.toId === shared.id);
  expect(new Set(paths.map(path => path.endY)).size).toBe(2);
  const pool = layout.boxes.get('service:pool')!;
  const bypass = paths.find(path => path.edge.kind === 'route_endpoint')!;
  const points = [...bypass.path.matchAll(/[ML] ([\d.]+) ([\d.]+)/g)].map(([, x, y]) => ({ x: Number(x), y: Number(y) }));
  expect(points.some((p, i) => p.x < pool.x && points[i + 1]?.x > pool.x + pool.w
    && (p.y < pool.y || p.y > pool.y + pool.h))).toBe(true);
  expect(model.endpoints).toHaveLength(5);
});

test('never infers forwarding from upstream counts, even along a unique enabled path', () => {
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
      { _uid: 'parent', name: 'parent', endpoints: [], service_references: [reference('leaf')] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
    ],
    runtime: runtime([observed('direct', 2), observed('zero', 0), observed('disabled', 1), observed('leaf', 3)]),
  });
  expect(model.endpoints.map(item => item.ownerUid)).toEqual(['direct', 'zero', 'unknown', 'leaf']);
  expect(model.edges.some(edge => edge.fromId === 'route:/disabled-ref')).toBe(false);
  expect(model.edges.some(edge => edge.recent)).toBe(false);
});

test('stops live flow at shared, parallel and cyclic service references', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/a', service_references: [reference('shared'), reference('parallel'), { ...reference('parallel'), id: 'parallel-2' }, reference('cycle')] },
      { path: '/b', service_references: [reference('shared')] },
    ],
    services: [
      { _uid: 'shared', name: 'shared', endpoints: [], service_references: [reference('leaf')] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
      { _uid: 'parallel', name: 'parallel', endpoints: [endpoint()] },
      { _uid: 'cycle', name: 'cycle', endpoints: [endpoint()], service_references: [reference('cycle')] },
    ],
    runtime: runtime([observed('leaf', 1), observed('parallel', 1), observed('cycle', 1)]),
  });
  expect(model.edges.some(edge => edge.recent)).toBe(false);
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
  expect(incomplete.endpoints[0]).toMatchObject({ unknownCount: 1, activeStatus: 'unavailable', activeRequests: null });
  expect(incomplete.endpoints[0].instances[0].activeRequests).toBe(3);
  expect(incomplete.routes[0]).toMatchObject({ reachableActiveStatus: 'unavailable', reachableActiveRequests: null });
  expect(incomplete.edges.some(edge => edge.recent)).toBe(false);
});

test('orders columns by a fixed natural rule independent of input order and traffic', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/direct', endpoints: [endpoint()] }, { path: '/a10', service_references: [reference('a')] },
      { path: '/a2', service_references: [reference('a')] }, { path: '/b', service_references: [reference('b')] }, { path: '/empty' },
    ],
    services: [
      { _uid: 'b', name: 'b', endpoints: [endpoint()] },
      { _uid: 'a', name: 'a', endpoints: [endpoint()], service_references: [reference('leaf')] },
      { _uid: 'leaf', name: 'leaf', endpoints: [endpoint()] },
    ],
  });
  const ordered = orderTopologyColumns(model.routes, model.services, model.endpoints, model.edges);
  // Natural order compares numeric runs numerically (/a2 before /a10) and is stable across inputs;
  // a route id without a leading slash (missing dispatch target) sorts after the slashed paths.
  expect(ordered.routes.map(route => route.path)).toEqual(['/a2', '/a10', '/b', '/direct', '/empty']);
  expect(ordered.services.map(service => service.name)).toEqual(['a', 'b', 'leaf']);
  expect(ordered.endpoints.map(item => item.displayTarget)).toEqual(
    [...ordered.endpoints.map(item => item.displayTarget)].sort((a, b) => a.localeCompare(b)),
  );
  const shuffled = orderTopologyColumns(
    [...model.routes].reverse(), [...model.services].reverse(), [...model.endpoints].reverse(), model.edges,
  );
  expect(shuffled.routes.map(route => route.path)).toEqual(ordered.routes.map(route => route.path));
  expect(shuffled.services.map(service => service.name)).toEqual(ordered.services.map(service => service.name));
  expect(shuffled.endpoints.map(item => item.id)).toEqual(ordered.endpoints.map(item => item.id));
  const direct = buildRouteTopology({ routes: [{ path: '/empty' }, { path: '/direct', endpoints: [endpoint()] }], services: [] });
  expect(orderTopologyColumns(direct.routes, direct.services, direct.endpoints, direct.edges).routes.map(route => route.path)).toEqual(['/direct', '/empty']);
});

const routerSchemas: Record<string, PluginSchema> = {
  'agy-router': {
    name: 'agy-router',
    configSchema: [{
      name: 'models',
      type: 'array',
      items: { name: 'binding', type: 'object', properties: [{ name: 'target', type: 'gateway_target' }] },
    }],
  },
  'codex-router': {
    name: 'codex-router',
    configSchema: [
      { name: 'models', type: 'array', items: { name: 'binding', type: 'object', properties: [{ name: 'target', type: 'gateway_target' }] } },
      { name: 'collaborationRelay', type: 'object', properties: [{ name: 'target', type: 'gateway_target' }] },
    ],
  },
};

test('extracts and aggregates plugin gateway_target paths, aligns cross-route history, and pulls filtered target routes', () => {
  const entryRoute: Route = {
    _uid: 'r-agy',
    path: '/agy',
    endpoints: [{ ...endpoint('https://native.example'), _uid: 'native' }],
    plugins: [
      {
        name: 'agy-router',
        enabled: true,
        options: {
          models: [
            { target: { type: 'route', id: 'r-openai', protocol: 'responses' } },
            { target: { type: 'route', id: 'r-openai', protocol: 'chat_completions' } },
            { target: { type: 'service', id: 'svc-shared', protocol: 'gemini_generate_content' } },
          ],
        },
      },
      {
        name: 'codex-router',
        enabled: false,
        options: { collaborationRelay: { target: { type: 'route', id: 'r-disabled', protocol: 'responses' } } },
      },
      {
        name: 'unenabled-globally',
        enabled: true,
        options: { target: { type: 'route', id: 'r-openai', protocol: 'responses' } },
      },
    ],
  };
  const targetRoute: Route = {
    _uid: 'r-openai',
    path: '/openai',
    service_references: [reference('svc-openai')],
  };
  const services: Service[] = [
    { _uid: 'svc-openai', name: 'openai-pool', endpoints: [{ ...endpoint('https://api.openai.com/v1'), _uid: 'oai' }] },
    { _uid: 'svc-shared', name: 'shared-pool', endpoints: [{ ...endpoint('https://gemini.example/v1'), _uid: 'gem' }] },
  ];
  expect(extractGatewayDispatchTargets(entryRoute.plugins, routerSchemas)).toEqual([
    { pluginName: 'agy-router', targetType: 'route', targetId: 'r-openai', protocol: 'responses' },
    { pluginName: 'agy-router', targetType: 'route', targetId: 'r-openai', protocol: 'chat_completions' },
    { pluginName: 'agy-router', targetType: 'service', targetId: 'svc-shared', protocol: 'gemini_generate_content' },
  ]);

  const model = buildRouteTopology({
    routes: [entryRoute],
    allRoutes: [entryRoute, targetRoute],
    services,
    pluginSchemas: routerSchemas,
    runtime: runtime([
      { ...observed('r-agy', 0, 'HEALTHY'), upstream_id: 'native' },
      { ...observed('svc-openai', 2, 'HEALTHY'), upstream_id: 'oai' },
      { ...observed('svc-shared', 1, 'UNHEALTHY'), upstream_id: 'gem' },
    ]),
    routeUpstreams: {
      limit: 50,
      truncated: false,
      unattributedAttempts: 0,
      rows: [{
        routePath: '/agy', upstream: 'https://api.openai.com/v1',
        totalAttempts: 10, successAttempts: 9, failedAttempts: 1, cancelledAttempts: 0, pendingAttempts: 0,
        successRate: 90, failureRate: 10,
      }],
    },
  });

  expect(model.summary).toMatchObject({ routeCount: 2, serviceCount: 2, pluginDispatchCount: 2, missingRouteCount: 0, unmatchedTargetRecords: 0 });
  const agyNode = model.routes.find(route => route.path === '/agy')!;
  const openaiNode = model.routes.find(route => route.path === '/openai')!;
  expect(agyNode).toMatchObject({ kind: 'upstream', health: 'healthy', hasIssue: true, hasDispatchIssue: true });
  expect(openaiNode).toMatchObject({ isDispatchContext: true, health: 'healthy', hasIssue: false });
  expect(agyNode.recordedTargets[0]).toMatchObject({ matchStatus: 'unique_target', matchedEndpointIds: ['endpoint:["service","svc-openai","oai"]'] });

  const routeDispatchEdge = model.edges.find(edge => edge.kind === 'route_route')!;
  expect(routeDispatchEdge).toMatchObject({
    fromId: 'route:r-agy',
    toId: 'route:r-openai',
    missingTarget: false,
    isCycle: false,
    dispatch: { pluginName: 'agy-router', bindingCount: 2, protocols: ['chat_completions', 'responses'] },
  });
  // Route-to-route targets stay at service depth 1 for their downstream services.
  expect(model.services.find(service => service.id === 'service:svc-openai')?.depth).toBe(1);
});

test('handles dispatch-only routes, missing dispatch targets, mixed cycles, strict active attribution, and route adjacency', () => {
  const routes: Route[] = [
    {
      _uid: 'r-codex',
      path: '/codex',
      plugins: [{
        name: 'codex-router',
        enabled: true,
        options: {
          models: [
            { target: { type: 'route', id: 'r-target', protocol: 'responses' } },
            { target: { type: 'service', id: 'svc-sole', protocol: 'chat_completions' } },
            { target: { type: 'service', id: 'svc-both', protocol: 'chat_completions' } },
          ],
          collaborationRelay: { target: { type: 'route', id: 'r-missing', protocol: 'responses' } },
        },
      }],
    },
    { _uid: 'r-middle', path: '/middle', service_references: [reference('svc-both')] },
    {
      _uid: 'r-target',
      path: '/target',
      endpoints: [{ ...endpoint('https://target.example'), _uid: 't1' }],
      plugins: [{
        name: 'codex-router',
        enabled: true,
        options: { models: [{ target: { type: 'route', id: 'r-codex', protocol: 'responses' } }] },
      }],
    },
  ];
  const services: Service[] = [
    { _uid: 'svc-sole', name: 'sole', endpoints: [{ ...endpoint('https://sole.example'), _uid: 's1' }] },
    { _uid: 'svc-both', name: 'both', endpoints: [{ ...endpoint('https://both.example'), _uid: 'b1' }] },
  ];
  const model = buildRouteTopology({
    routes,
    services,
    pluginSchemas: routerSchemas,
    runtime: runtime([
      { ...observed('r-target', 3, 'HEALTHY'), upstream_id: 't1' },
      { ...observed('svc-sole', 2, 'HEALTHY'), upstream_id: 's1' },
      { ...observed('svc-both', 4, 'HEALTHY'), upstream_id: 'b1' },
    ]),
  });

  expect(model.summary).toMatchObject({ missingRouteCount: 1, cycleCount: 1, pluginDispatchCount: 5 });
  expect(model.routes.find(route => route.path === '/codex')).toMatchObject({ kind: 'upstream', health: 'degraded', hasIssue: true, hasDispatchIssue: true });
  expect(model.routes.find(route => route.kind === 'missing_route')).toMatchObject({ path: 'r-missing', editHref: undefined, hasIssue: true });

  expect(model.edges.some(edge => edge.recent)).toBe(false);

  const ordered = orderTopologyColumns(model.routes, model.services, model.endpoints, model.edges);
  const paths = ordered.routes.map(route => route.path);
  expect(paths).toEqual(['/codex', '/middle', '/target', 'r-missing']);
});

test('binds per-edge RED stats, combines worker active_edges without guessing, and lays out multi-rank DAG without overlap', () => {
  const routes: Route[] = [
    {
      _uid: 'r-agy',
      path: '/agy',
      endpoints: [{ ...endpoint('https://agy-native.example/v1'), _uid: 'ep-agy' }],
      plugins: [{
        name: 'agy-router',
        enabled: true,
        options: {
          models: [
            { target: { type: 'route', id: 'r-openai', protocol: 'responses' } },
            { target: { type: 'service', id: 'svc-shared', protocol: 'anthropic_messages' } },
          ],
        },
      }],
    },
    {
      _uid: 'r-codex',
      path: '/codex',
      plugins: [{
        name: 'codex-router',
        enabled: true,
        options: {
          models: [{ target: { type: 'service', id: 'svc-shared', protocol: 'anthropic_messages' } }],
        },
      }],
    },
    { _uid: 'r-openai', path: '/openai', service_references: [reference('svc-oai')] },
    { _uid: 'r-health', path: '/healthz', direct_response: { enabled: true, status: 200, body: 'ok' } },
  ];
  const services: Service[] = [
    { _uid: 'svc-oai', name: 'openai-pool', endpoints: [{ ...endpoint('https://api.openai.com/v1'), _uid: 'ep-oai' }] },
    { _uid: 'svc-shared', name: 'shared-pool', service_references: [reference('svc-leaf')], endpoints: [{ ...endpoint('https://shared.example/v1'), _uid: 'ep-shared' }] },
    { _uid: 'svc-leaf', name: 'leaf-pool', endpoints: [{ ...endpoint('https://leaf.example/v1'), _uid: 'ep-leaf' }] },
  ];
  const liveRuntime: RuntimeUpstreamsResponse = {
    ...runtime([
      { ...observed('svc-oai', 2, 'HEALTHY'), upstream_id: 'ep-oai' },
      { ...observed('svc-shared', 1, 'HEALTHY'), upstream_id: 'ep-shared' },
    ]),
    active_edges: [
      { from_id: 'route:r-agy', to_id: 'route:r-openai', edge_kind: 'route_route', plugin_name: 'agy-router', active_request_count: 2, last_activity_at: 9999 },
      { from_id: 'route:r-agy', to_id: 'service:svc-shared', edge_kind: 'route_service', plugin_name: 'agy-router', active_request_count: 1, last_activity_at: 10002 },
      { from_id: 'route:r-codex', to_id: 'service:svc-shared', edge_kind: 'route_service', plugin_name: 'other', active_request_count: 0, last_activity_at: 10000 },
    ],
    generated_at: 10000,
  };
  const model = buildRouteTopology({
    routes,
    services,
    pluginSchemas: routerSchemas,
    runtime: liveRuntime,
    topologyEdges: {
      limit: 1000,
      truncated: false,
      rows: [
        {
          fromId: 'route:r-agy',
          toId: 'route:r-openai',
          edgeKind: 'route_route',
          pluginName: 'agy-router',
          totalCount: 42,
          successCount: 40,
          failedCount: 2,
          cancelledCount: 0,
          avgDurationMs: 185,
          failureRate: 4.76,
          lastSeenAt: 1_700_000_000_000,
        },
      ],
    },
  });

  const agyToOpenai = model.edges.find(edge => edge.fromId === 'route:r-agy' && edge.toId === 'route:r-openai')!;
  expect(agyToOpenai.stats).toMatchObject({ totalCount: 42, failedCount: 2, avgDurationMs: 185 });

  // Observed active_edges light up the exact cross-route & shared-service edges without guessing /codex -> svc-shared.
  const observedActive = new Set(model.edges.filter(edge => edge.recent).map(edge => edge.id));
  expect(model.services.find(service => service.id === 'service:svc-shared')?.activeRequests).toBe(1);
  expect(model.services.find(service => service.id === 'service:svc-leaf')?.activeRequests).toBe(0);
  expect(observedActive.has(agyToOpenai.id)).toBe(true);
  expect(observedActive.has(JSON.stringify(['dispatch', 'route:r-agy', 'agy-router', 'service:svc-shared']))).toBe(true);
  expect(observedActive.has(JSON.stringify(['dispatch', 'route:r-codex', 'codex-router', 'service:svc-shared']))).toBe(false);
});

test('balances shared and direct targets without overlapping bus segments', () => {
  const model = buildRouteTopology({
    routes: [
      { path: '/c', service_references: [reference('pool')] },
      { _uid: 'a', path: '/a', endpoints: [endpoint('https://direct.example')], plugins: [
        { name: 'agy-router', enabled: true, options: { models: [{ target: { type: 'route', id: 'b' } }] } },
      ] },
      { _uid: 'b', path: '/b', service_references: [reference('company')] },
      { path: '/d', service_references: [reference('company')] },
      { path: '/e', endpoints: [endpoint()] },
    ],
    services: [
      { _uid: 'pool', name: 'pool', endpoints: [endpoint()] },
      { _uid: 'company', name: 'company', endpoints: [endpoint('https://company.example')] },
    ],
    pluginSchemas: routerSchemas,
  });
  const view = projectTopologyTargets(model, model.edges);
  const ordered = orderTopologyColumns(view.routes, view.services, view.endpoints, view.edges);
  expect(ordered.routes.map(route => route.path)).toEqual(['/a', '/b', '/c', '/d', '/e']);
  const { boxes, edgePaths } = layoutSchematicTopology([], ordered.routes, ordered.services, ordered.endpoints, view.edges);
  const targets = ordered.endpoints.map(e => boxes.get(e.id)!);
  expect(targets).toHaveLength(3);
  expect(Math.min(...targets.map(t => t.y))).toBeGreaterThanOrEqual(boxes.get('route:a')!.y);
  expect(Math.max(...targets.map(t => t.y))).toBeLessThanOrEqual(boxes.get('route:/e')!.y);
  const segments: { axis: string; start: number; end: number }[] = [];
  for (const { path } of edgePaths) {
    const points = [...path.matchAll(/[ML] ([\d.]+) ([\d.]+)|H ([\d.]+)/g)];
    let x = Number(points[0][1]), y = Number(points[0][2]);
    for (const [, px, py, h] of points.slice(1)) {
      const nextX = Number(px ?? h), nextY = py === undefined ? y : Number(py);
      const axis = x === nextX ? `x:${x}` : `y:${y}`;
      const [start, end] = (x === nextX ? [y, nextY] : [x, nextX]).sort((a, b) => a - b);
      expect(segments.some(s => s.axis === axis && s.start < end && start < s.end)).toBe(false);
      segments.push({ axis, start, end });
      x = nextX; y = nextY;
    }
  }
});

test('expires forwarded traffic independently of connections, requests and polling', () => {
  const snapshot: RuntimeUpstreamsResponse = {
    ...runtime([{ ...observed('entry', 0), active_connections: 3 }]), generated_at: 10000,
    active_edges: [
      { from_id: 'client:10.0.0.1', to_id: 'route:entry', edge_kind: 'client_route', plugin_name: '',
        active_request_count: 0, last_activity_at: 9000 },
      { from_id: 'route:entry', to_id: 'endpoint:["route","entry","https://shared.example"]', edge_kind: 'route_endpoint',
        plugin_name: '', active_request_count: 0, last_activity_at: 9000, tx_bytes: 22, rx_bytes: 9 },
      { from_id: 'route:waiting', to_id: 'service:pool', edge_kind: 'route_service', plugin_name: '', active_request_count: 1 },
    ],
  };
  const at = (elapsedMs: number) => buildRouteTopology({
    routes: [{ _uid: 'entry', path: '/entry', endpoints: [endpoint()] },
      { _uid: 'waiting', path: '/waiting', service_references: [reference('pool')] }],
    services: [{ _uid: 'pool', name: 'pool', endpoints: [] }], runtime: snapshot, elapsedMs,
  });
  const recent = at(4999);
  expect(recent.nextExpiryMs).toBe(5000);
  expect(recent.edges.filter(edge => edge.recent).map(edge => edge.kind)).toEqual(['route_endpoint', 'client_route']);
  expect(recent.endpoints[0].activeRequests).toBe(0);
  expect(recent.routes[0].recentIngress).toBe(true);
  expect(recent.routes[0].directIngressActive).toBe(0);
  expect(filterActiveTopology(recent).nodeIds.has('route:entry')).toBe(true);
  const expired = at(5000);
  expect(expired.edges.some(edge => edge.recent)).toBe(false);
  expect(expired.routes[0].recentIngress).toBeFalsy();
  expect(filterActiveTopology(expired).nodeIds).toEqual(new Set(['route:waiting', 'service:pool']));
});

test('holds flow for 30 seconds from transfer without renewing repeated observations or retaining request counts', () => {
  const display = createTopologyFlowDisplay();
  const edge = { from_id: 'client:10.0.0.1', to_id: 'route:entry', edge_kind: 'client_route' as const,
    plugin_name: '', active_request_count: 1, last_activity_at: 10000 };
  const poll = (now: number, active_edges: RuntimeUpstreamsResponse['active_edges']) =>
    display({ ...runtime([]), receivedAt: now, generated_at: 10000 + now, active_edges });
  const view = (snapshot: ReturnType<typeof poll>, elapsedMs: number) => buildRouteTopology({
    routes: [{ _uid: 'entry', path: '/entry', endpoints: [endpoint()] }], services: [], runtime: snapshot, elapsedMs,
  });
  expect(view(poll(0, [edge]), 6000).routes[0].recentIngress).toBe(true);
  const repeated = poll(5100, [edge]);
  expect(view(repeated, 24_899).routes[0].recentIngress).toBe(true);
  expect(view(repeated, 24_900).routes[0].recentIngress).toBeFalsy();
  const late = poll(15100, [{ ...edge, last_activity_at: 20000 }]);
  expect(view(late, 5099).routes[0].recentIngress).toBe(true);
  const missing = poll(20200, []);
  expect(view(missing, 19_799).routes[0]).toMatchObject({ recentIngress: true, directIngressActive: 0 });
  expect(view(missing, 19_800).routes[0].recentIngress).toBeFalsy();
  expect(view(poll(20500, [{ ...edge, last_activity_at: 30400 }]), 5000).routes[0].recentIngress).toBe(true);
});

test('keeps forwarding-only history and anonymous ingress without inventing IPs or requests', () => {
  const stats = { pluginName: '', totalCount: 0, successCount: 0, failedCount: 0, cancelledCount: 0,
    avgDurationMs: 0, failureRate: null, lastSeenAt: 9000 };
  const model = buildRouteTopology({
    routes: [{ path: '/pool', service_references: [reference('pool')] }, { path: '/local' }, { path: '/counted' }],
    services: [{ _uid: 'pool', name: 'pool', endpoints: [] }],
    topologyEdges: { limit: 10, truncated: false, rows: [
      { ...stats, edgeKind: 'route_service', fromId: 'route:/pool', toId: 'service:pool' },
      { ...stats, edgeKind: 'client_route', fromId: 'client:unknown', toId: 'route:/local' },
      { ...stats, edgeKind: 'client_route', fromId: 'client:unknown', toId: 'route:/counted', totalCount: 4, successCount: 4 },
    ] },
  });
  expect(model.routes.map(route => route.directIngressRequests)).toEqual([0, 0, 4]);
  expect(model.summary.clientIpCount).toBe(0);
  expect(model.edges.some(edge => edge.recent)).toBe(false);
  expect(filterActiveTopology(model).nodeIds).toEqual(new Set(['route:/pool', 'service:pool', 'route:/local', 'route:/counted']));
});

test('groups client IPs with Top-N overflow aggregate, separates direct vs dispatched route totals, and lays out equal 4-layer schematic without overlap', () => {
  const routes: Route[] = [
    {
      _uid: 'r-agy',
      path: '/agy',
      endpoints: [{ ...endpoint('https://agy-native.example/v1'), _uid: 'ep-agy' }],
      plugins: [{
        name: 'agy-router',
        enabled: true,
        options: { models: [{ target: { type: 'route', id: 'r-openai', protocol: 'responses' } }] },
      }],
    },
    { _uid: 'r-openai', path: '/openai', service_references: [reference('svc-oai')] },
    { _uid: 'r-health', path: '/healthz', direct_response: { enabled: true, status: 200, body: 'ok' } },
  ];
  const services: Service[] = [
    { _uid: 'svc-oai', name: 'openai-pool', endpoints: [{ ...endpoint('https://api.openai.com/v1'), _uid: 'ep-oai' }] },
  ];
  // 8 distinct client IPs -> Top-6 individual cards + 1 overflow aggregate (+2 IPs)
  const ipRows = Array.from({ length: 8 }, (_, idx) => ({
    fromId: `client:10.0.0.${idx + 1}`,
    toId: idx === 0 ? 'route:r-openai' : idx === 1 ? 'route:r-agy' : 'route:r-health',
    edgeKind: 'client_route' as const,
    pluginName: '',
    totalCount: (8 - idx) * 10,
    successCount: (8 - idx) * 10,
    failedCount: 0,
    cancelledCount: 0,
    avgDurationMs: 12,
    failureRate: 0,
    lastSeenAt: 1_700_000_000_000,
  }));
  const liveRuntime: RuntimeUpstreamsResponse = {
    ...runtime([{ ...observed('svc-oai', 1, 'HEALTHY'), upstream_id: 'ep-oai' }]),
    generated_at: 10000,
    active_edges: [
      { from_id: 'client:10.0.0.8', to_id: 'route:r-health', edge_kind: 'client_route', plugin_name: '', active_request_count: 0, last_activity_at: 10000 },
      { from_id: 'route:r-agy', to_id: 'route:r-openai', edge_kind: 'route_route', plugin_name: 'agy-router', active_request_count: 1 },
    ],
  };
  const model = buildRouteTopology({
    routes,
    services,
    pluginSchemas: routerSchemas,
    runtime: liveRuntime,
    topologyEdges: {
      limit: 1000,
      truncated: false,
      rows: [
        ...ipRows,
        {
          fromId: 'route:r-agy',
          toId: 'route:r-openai',
          edgeKind: 'route_route',
          pluginName: 'agy-router',
          totalCount: 5,
          successCount: 5,
          failedCount: 0,
          cancelledCount: 0,
          avgDurationMs: 20,
          failureRate: 0,
          lastSeenAt: 1_700_000_000_000,
        },
      ],
    },
  });

  expect(model.summary.clientIpCount).toBe(8);
  const allIds = new Set(model.routes.map(route => route.id));
  expect(recentTopologyClients(model, allIds)).toEqual([{ ip: '10.0.0.8', routeIds: ['route:r-health'] }]);
  const ingress = (ip: string, route: string) => ({
    from_id: `client:${ip}`, to_id: `route:${route}`, edge_kind: 'client_route' as const,
    plugin_name: '', active_request_count: 0, last_activity_at: 10000,
  });
  const busy = buildRouteTopology({ routes, services, pluginSchemas: routerSchemas, runtime: {
    ...liveRuntime, active_edges: [
      ...ipRows.map(row => ingress(row.fromId.slice(7), 'r-health')),
      ingress('10.0.0.8', 'r-agy'), ingress('unknown', 'r-openai'),
    ],
  } });
  expect(recentTopologyClients(busy, allIds)).toHaveLength(8);
  expect(busy.clients.filter(client => client.kind === 'ip')).toHaveLength(8);
  expect(busy.edges.filter(edge => edge.fromId === 'client:10.0.0.8').map(edge => edge.toId).sort())
    .toEqual(['route:r-agy', 'route:r-health']);
  expect(recentTopologyClients(busy, new Set(['route:r-agy', 'route:r-openai']))).toEqual([
    { ip: '10.0.0.8', routeIds: ['route:r-agy'] },
  ]);
  expect(model.clients).toHaveLength(7); // 6 individual + 1 aggregate
  expect(model.clients[0]).toMatchObject({ kind: 'ip', label: '10.0.0.8', activeRequests: 0 });
  expect(model.clients[6]).toMatchObject({ id: 'client:__others__', kind: 'aggregate', ipCount: 2 });

  // /openai keeps both direct external ingress (80) and internal plugin dispatch (5) separated on the same equal route node
  const openaiRoute = model.routes.find(r => r.id === 'route:r-openai')!;
  expect(openaiRoute.directIngressRequests).toBe(80);
  expect(openaiRoute.internalDispatchRequests).toBe(5);
  expect(openaiRoute.internalDispatchActive).toBe(1);

  // The rail reserves the same space at rest and when traffic arrives.
  const ordered = orderTopologyColumns(model.routes, model.services, model.endpoints, model.edges);
  const schematicLive = layoutSchematicTopology(model.clients, ordered.routes, ordered.services, ordered.endpoints, model.edges);
  const schematicIdle = layoutSchematicTopology([], ordered.routes, ordered.services, ordered.endpoints, model.edges);
  expect(schematicIdle.columns.clients).toEqual(schematicLive.columns.clients);
  expect(schematicLive.columns.clients.w).toBe(22);
  expect(schematicIdle.columns.routes.x).toBe(schematicLive.columns.routes.x);
  expect(schematicIdle.width).toBe(schematicLive.width);
  expect(schematicIdle.ingressTraces).toHaveLength(0);
  expect(schematicLive.ingressTraces.map(trace => trace.label)).toEqual(['10.0.0.8']);
  const shared = buildRouteTopology({ routes, services, pluginSchemas: routerSchemas, runtime: {
    ...liveRuntime, active_edges: [
      ingress('10.10.0.7', 'r-agy'), ingress('10.10.0.7', 'r-health'), ingress('10.10.0.7', 'r-openai'),
      ingress('10.10.0.9', 'r-health'),
    ],
  } });
  const layout = layoutSchematicTopology(shared.clients, ordered.routes, ordered.services, ordered.endpoints, shared.edges);
  expect(layout.ingressTraces).toHaveLength(2);
  expect(layout.ingressTraces.find(trace => trace.label === '10.10.0.7')!.branches.map(branch => branch.routeId).sort())
    .toEqual(['route:r-agy', 'route:r-health', 'route:r-openai']);
  expect(layout.ingressTraces.find(trace => trace.label === '10.10.0.9')!.routeIds).toEqual(['route:r-health']);
  expect(new Set(layout.ingressTraces.map(trace => trace.trunkX)).size).toBe(2);
  expect(layout.columns.routes.x).toBe(schematicIdle.columns.routes.x);
  const automatic = layoutSchematicTopology(busy.clients, ordered.routes, ordered.services, ordered.endpoints, busy.edges);
  expect(automatic.ingressTraces.flatMap(trace => trace.routeIds)).toContain('route:r-agy');
  const selected = layoutSchematicTopology(busy.clients, ordered.routes, ordered.services, ordered.endpoints, busy.edges, '10.0.0.7');
  expect(selected.ingressTraces).toHaveLength(6);
  expect(selected.ingressTraces.map(trace => trace.label)).toContain('10.0.0.7');
  expect(selected.ingressTraces.find(trace => trace.label === '10.0.0.8')!.routeIds.toSorted())
    .toEqual(['route:r-agy', 'route:r-health']);
  expect(new Set(selected.ingressTraces.flatMap(trace => trace.branches
    .filter(branch => branch.routeId === 'route:r-health').map(branch => branch.y))).size).toBe(6);
  const routeXs = new Set(ordered.routes.map(r => schematicLive.boxes.get(r.id)!.x));
  expect(routeXs.size).toBe(1);
  const svcBox = schematicLive.boxes.get('service:svc-oai')!;
  const directEpBox = schematicLive.boxes.get(model.endpoints.find(ep => ep.ownerType === 'route')!.id)!;
  expect(directEpBox.y).toBe(schematicLive.boxes.get('route:r-agy')!.y);
  expect(directEpBox.y + directEpBox.h).toBeLessThan(svcBox.y);

  // filterActiveTopology keeps only nodes and edges with recorded or live traffic in the selected window,
  // excluding idle configured routes/services/endpoints while keeping local direct-response routes that had ingress traffic.
  const activeSlice = filterActiveTopology(model);
  const idle = buildRouteTopology({
    routes, services, pluginSchemas: routerSchemas, runtime: runtime([]),
    routeUpstreams: { rows: [], limit: 1000, truncated: false, unattributedAttempts: 0 },
    topologyEdges: { rows: [], limit: 1000, truncated: false },
  });
  expect(filterActiveTopology(idle)).toEqual({ nodeIds: new Set(), edgeIds: new Set() });
  expect(activeSlice.nodeIds.has('route:r-agy')).toBe(true);
  expect(activeSlice.nodeIds.has('route:r-openai')).toBe(true);
  expect(activeSlice.nodeIds.has('route:r-health')).toBe(true);
  expect(activeSlice.edgeIds.has(JSON.stringify(['dispatch', 'route:r-agy', 'agy-router', 'route:r-openai']))).toBe(true);
  // Idle downstream service and idle route-direct endpoint had 0 recorded/live traffic and are excluded in active-only view
  expect(activeSlice.nodeIds.has('service:svc-oai')).toBe(false);
  const agyDirectEp = model.endpoints.find(ep => ep.ownerType === 'route')!;
  expect(activeSlice.nodeIds.has(agyDirectEp.id)).toBe(false);
  // Once a live edge reaches service:svc-oai, it immediately enters the active slice
  const svcEdge = model.edges.find(edge => edge.kind === 'route_service' && edge.toId === 'service:svc-oai')!;
  const liveSlice = filterActiveTopology(buildRouteTopology({ routes, services, runtime: {
    ...runtime([]), generated_at: 10000, active_edges: [{ from_id: svcEdge.fromId, to_id: svcEdge.toId, edge_kind: 'route_service',
      plugin_name: '', active_request_count: 0, last_activity_at: 9999 }],
  } }));
  expect(liveSlice.nodeIds.has('service:svc-oai')).toBe(true);
});

// ---- Orthogonal geometry helpers --------------------------------------------------------------------
// SVG paths are parsed per `M` sub-path (segments never span two sub-paths) into axis-aligned segments.
type Segment = { id: string; h: boolean; fixed: number; from: number; to: number };
function segmentsOf(paths: readonly { id: string; d: string }[]): Segment[] {
  const out: Segment[] = [];
  for (const { id, d } of paths) {
    for (const sub of d.split(/(?=M )/).filter(Boolean)) {
      const pts: { x: number; y: number }[] = [];
      let x = 0, y = 0;
      for (const [, cmd, a, b] of sub.matchAll(/([MLHV]) ([\d.-]+)(?: ([\d.-]+))?/g)) {
        if (cmd === 'M' || cmd === 'L') { x = Number(a); y = Number(b); }
        else if (cmd === 'H') x = Number(a);
        else y = Number(a);
        pts.push({ x, y });
      }
      for (let i = 0; i + 1 < pts.length; i++) {
        const p = pts[i]!, q = pts[i + 1]!;
        if (p.x === q.x && p.y === q.y) continue;
        expect(p.x === q.x || p.y === q.y).toBe(true);
        const h = p.y === q.y;
        out.push({ id, h, fixed: h ? p.y : p.x, from: h ? Math.min(p.x, q.x) : Math.min(p.y, q.y), to: h ? Math.max(p.x, q.x) : Math.max(p.y, q.y) });
      }
    }
  }
  return out;
}
const overlap = (a: Segment, b: Segment) => Math.min(a.to, b.to) - Math.max(a.from, b.from);
function expectOrthogonalGeometry(label: string, segments: readonly Segment[], cards: readonly { id: string; x: number; y: number; w: number; h: number }[]) {
  const own = new Map<string, typeof segments>();
  for (const seg of segments) {
    const list = own.get(seg.id) ?? [];
    if (list.some(other => other.h === seg.h && other.fixed === seg.fixed && overlap(other, seg) > 0.5)) continue; // same path, same level: merged by the path builder
    list.push(seg);
    own.set(seg.id, list);
  }
  const unique = [...own.values()].flat();
  let crossings = 0;
  for (let i = 0; i < unique.length; i++) for (let j = i + 1; j < unique.length; j++) {
    const a = unique[i]!, b = unique[j]!;
    if (a.h === b.h && a.fixed === b.fixed) expect([label, 'collinear overlap', a.id, b.id, overlap(a, b) > 0.5]).toEqual([label, 'collinear overlap', a.id, b.id, false]);
    if (a.h === b.h) continue;
    const h = a.h ? a : b, v = a.h ? b : a;
    if (v.fixed > h.from + 1 && v.fixed < h.to - 1 && h.fixed > v.from + 1 && h.fixed < v.to - 1) crossings++;
  }
  for (const seg of unique) for (const card of cards) {
    if (seg.id === card.id || seg.id.startsWith(`${card.id}:`)) continue;
    const cuts = seg.h
      ? seg.fixed > card.y + 0.5 && seg.fixed < card.y + card.h - 0.5 && overlap(seg, { id: '', h: true, fixed: 0, from: card.x, to: card.x + card.w }) > 0.5
      : seg.fixed > card.x + 0.5 && seg.fixed < card.x + card.w - 0.5 && overlap(seg, { id: '', h: false, fixed: 0, from: card.y, to: card.y + card.h }) > 0.5;
    expect([label, 'card penetration', seg.id, card.id, cuts]).toEqual([label, 'card penetration', seg.id, card.id, false]);
  }
  return crossings;
}
const straightCount = (segments: readonly Segment[], ids: readonly string[]) => ids.filter(id => segments.filter(seg => seg.id === id).length === 1).length;

const schematicRoute = (uid: string) => ({ id: `route:${uid}`, path: `/${uid}`, kind: 'upstream' as const, directIngressRequests: 0, directIngressActive: 0, internalDispatchRequests: 0, internalDispatchActive: 0, recordedSummary: null, recordedTargets: [] });
const schematicService = (uid: string, depth = 1) => ({ id: `service:${uid}`, name: uid, kind: 'service' as const, depth, consumerCount: 0, activeRequests: 0 });
const schematicEndpoint = (owner: string, target: string) => ({
  id: `${owner === 'route' ? 'route' : `service:${owner}`}:${target}`, ownerType: owner === 'route' ? 'route' as const : 'service' as const, ownerUid: owner, ownerLabel: owner, owners: [],
  target, displayTarget: target, health: 'unknown' as const, circuitState: 'closed' as const, healthyCount: 0, degradedCount: 0, unhealthyCount: 0, unknownCount: 0,
  activeRequests: null, activeStatus: 'unavailable' as const, instances: [], matchedRouteRecords: [],
});
const edgeId = (() => { let n = 0; return () => `geom-edge-${n++}`; })();
const structuralEdge = (kind: TopologyEdge['kind'], fromId: string, toId: string, recent = false): TopologyEdge =>
  ({ id: edgeId(), kind, fromId, toId, recent, isCycle: false, missingTarget: false }) as TopologyEdge;
const cardsOf = (layout: ReturnType<typeof layoutSchematicTopology>) => [...layout.boxes.values()];

test('routes a shuffled planar three-layer topology without crossings and with straight one-to-one traces', () => {
  const routes = ['a', 'b', 'c', 'd'].map(schematicRoute);
  const services = ['s2', 's0', 's3', 's1'].map(uid => schematicService(uid));
  const endpoints = ['t3', 't1', 't0', 't2'].map(uid => schematicEndpoint(`s${uid[1]}`, uid));
  const edges = [
    ...['a', 'b', 'c', 'd'].map((uid, index) => structuralEdge('route_service', `route:${uid}`, `service:s${index}`)),
    ...['t0', 't1', 't2', 't3'].map(uid => structuralEdge('service_endpoint', `service:s${uid[1]}`, `service:s${uid[1]}:${uid}`)),
  ];
  const sorted = orderTopologyColumns(routes, services, endpoints, edges);
  const layout = layoutSchematicTopology([], sorted.routes, sorted.services, sorted.endpoints, edges);
  const segments = segmentsOf(layout.edgePaths.map(path => ({ id: path.edge.id, d: path.path })));
  expect(segments.every(seg => seg.from !== seg.to)).toBe(true);
  expect(expectOrthogonalGeometry('planar', segments, cardsOf(layout))).toBe(0);
  expect(straightCount(segments, edges.map(edge => edge.id))).toBe(edges.length);
});

test('keeps parallel dense channels apart and frame identical between idle and live snapshots', () => {
  const routes = Array.from({ length: 10 }, (_, index) => schematicRoute(`r${index}`));
  const services = Array.from({ length: 6 }, (_, index) => schematicService(`s${index}`));
  const endpoints = [
    ...services.map(service => schematicEndpoint(service.name, `https://${service.name}.example`)),
    schematicEndpoint('route', 'https://direct.example'),
  ];
  const forward = routes.map((route, index) => structuralEdge('route_service', route.id, services[index % 2]!.id));
  const edges = [
    ...forward,
    ...services.map(service => structuralEdge('service_endpoint', service.id, `${service.id}:https://${service.name}.example`)),
    structuralEdge('route_route', 'route:r2', 'route:r7'), structuralEdge('route_route', 'route:r4', 'route:r0'),
    structuralEdge('service_service', 'service:s1', 'service:s4'), structuralEdge('service_service', 'service:s3', 'service:s2'),
    structuralEdge('route_endpoint', 'route:r5', 'route:https://direct.example'),
  ];
  const sorted = orderTopologyColumns(routes, services, endpoints, edges);
  const idle = layoutSchematicTopology([], sorted.routes, sorted.services, sorted.endpoints, edges);
  const live = layoutSchematicTopology([{ id: 'client:10.0.0.1', kind: 'ip', label: '10.0.0.1' }], sorted.routes, sorted.services, sorted.endpoints, [...edges, structuralEdge('client_route', 'client:10.0.0.1', 'route:r0', true)]);
  const segments = segmentsOf(idle.edgePaths.map(path => ({ id: path.edge.id, d: path.path })));
  expectOrthogonalGeometry('dense', segments, cardsOf(idle));
  const parallel = segments.filter(seg => forward.some(edge => edge.id === seg.id) && !seg.h);
  const xs = [...new Set(parallel.map(seg => seg.fixed))].sort((a, b) => a - b);
  expect(xs.length).toBeGreaterThan(3);
  for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(7);
  expect(live.columns).toEqual(idle.columns);
  expect(live.width).toBe(idle.width);
  expect(live.height).toBeGreaterThanOrEqual(idle.height);
});

test('orders shared-target and loop ports by height so edge ids never decide crossings', () => {
  // The lower route owns the alphabetically smaller edge id: an id-based order would swap the two
  // inbound ports of the shared service and draw an avoidable X in front of it.
  const routes = ['z-top', 'a-bot'].map(schematicRoute);
  const services = [schematicService('pool')];
  const endpoints = [schematicEndpoint('pool', 'https://pool.example')];
  const top = { ...structuralEdge('route_service', 'route:z-top', 'service:pool'), id: 'z-top-edge' };
  const bottom = { ...structuralEdge('route_service', 'route:a-bot', 'service:pool'), id: 'a-bot-edge' };
  // The same service also loops down to a lower service: the loop must leave from the bottom port so
  // it never cuts through the forward lead that leaves the card on the same side.
  const loop = { ...structuralEdge('service_service', 'service:pool', 'service:lower'), id: 'loop-edge' };
  const forward = { ...structuralEdge('service_endpoint', 'service:pool', 'service:pool:https://pool.example'), id: 'forward-edge' };
  const edges = [top, bottom, loop, forward];
  const layout = layoutSchematicTopology([], routes, [...services, schematicService('lower', 2)], endpoints, edges);
  const pathOf = (id: string) => layout.edgePaths.find(item => item.edge.id === id)!;
  expect(pathOf('z-top-edge').endY).toBeLessThan(pathOf('a-bot-edge').endY);
  expect(pathOf('loop-edge').startY).toBeGreaterThan(pathOf('forward-edge').startY);
  const segments = segmentsOf(layout.edgePaths.map(path => ({ id: path.edge.id, d: path.path })));
  expect(expectOrthogonalGeometry('ports', segments, cardsOf(layout))).toBe(0);
});

test('draws crossing client traces orthogonally with unique trunks and a frame independent of traffic', () => {
  const routes = ['agy', 'openai', 'health', 'local', 'counted', 'misc'].map(schematicRoute);
  const clients = Array.from({ length: 8 }, (_, index) => ({ id: `client:10.0.0.${index + 1}`, kind: 'ip' as const, label: `10.0.0.${index + 1}` }));
  const links: [string, string][] = [['1', 'openai'], ['2', 'agy'], ['3', 'health'], ['4', 'health'], ['5', 'local'], ['6', 'counted'], ['7', 'agy'], ['8', 'openai'], ['8', 'health'], ['7', 'misc'], ['1', 'local']];
  const structural = [structuralEdge('route_route', 'route:agy', 'route:openai')];
  const edges = [...structural, ...links.map(([ip, route]) => structuralEdge('client_route', `client:10.0.0.${ip}`, `route:${route}`, true))];
  const idle = layoutSchematicTopology([], routes, [], [], edges);
  const layout = layoutSchematicTopology(clients, routes, [], [], edges);
  const traces = layout.ingressTraces.map(trace => ({ id: `client:${trace.label}`, d: trace.path }));
  const all = [...layout.edgePaths.map(path => ({ id: path.edge.id, d: path.path })), ...traces];
  expect(new Set(layout.ingressTraces.map(trace => trace.trunkX)).size).toBe(layout.ingressTraces.length);
  expect(new Set(layout.ingressTraces.flatMap(trace => trace.branches.map(branch => `${branch.routeId}@${branch.y}`))).size)
    .toBe(layout.ingressTraces.reduce((sum, trace) => sum + trace.branches.length, 0));
  const ingressCrossings = expectOrthogonalGeometry('ingress', segmentsOf(all), cardsOf(layout));
  // Interleaved client-to-route assignments must cross somewhere; the bound is the number of links.
  expect(ingressCrossings).toBeLessThanOrEqual(links.length);
  expect(layout.columns).toEqual(idle.columns);
  expect(layout.width).toBe(idle.width);
});

test('lays out the compact topology in strict rows with orthogonal, overlap-free channels below the labels', () => {
  const routes = ['a', 'b', 'c', 'd'].map(schematicRoute);
  const services = [schematicService('s1', 1), schematicService('s2', 1), schematicService('s3', 2), schematicService('s4', 2)];
  const endpoints = ['t1', 't2', 't3', 't4', 't5'].map(uid => schematicEndpoint('s3', uid));
  const edges = [
    structuralEdge('route_service', 'route:a', 'service:s1'), structuralEdge('route_service', 'route:b', 'service:s2'),
    structuralEdge('route_service', 'route:c', 'service:s1'), structuralEdge('route_service', 'route:d', 'service:s2'),
    structuralEdge('service_service', 'service:s1', 'service:s3'), structuralEdge('service_service', 'service:s2', 'service:s4'),
    structuralEdge('service_service', 'service:s3', 'service:s4'), structuralEdge('service_service', 'service:s1', 'service:s2'),
    structuralEdge('route_route', 'route:a', 'route:c'), structuralEdge('route_route', 'route:b', 'route:d'), structuralEdge('route_route', 'route:a', 'route:d'), structuralEdge('route_route', 'route:d', 'route:b'),
    ...endpoints.map(item => structuralEdge('service_endpoint', item.id.endsWith('t3') || item.id.endsWith('t5') ? 'service:s4' : 'service:s3', item.id)),
    structuralEdge('route_endpoint', 'route:a', 'service:s3:t5'), structuralEdge('route_endpoint', 'route:d', 'service:s3:t1'), structuralEdge('route_endpoint', 'route:b', 'service:s3:t3'),
    structuralEdge('route_endpoint', 'route:c', 'service:s3:t2'), structuralEdge('route_endpoint', 'route:a', 'service:s3:t4'),
    structuralEdge('route_service', 'route:c', 'service:s3'), structuralEdge('route_service', 'route:d', 'service:s4'),
  ];
  const adjacent = edges.filter(edge => edge.kind === 'route_service' || edge.kind === 'service_endpoint');
  expect(adjacent.length).toBeGreaterThanOrEqual(8);
  expect(edges.filter(edge => edge.kind === 'route_route' || edge.kind === 'service_service').length).toBeGreaterThanOrEqual(7);
  expect(edges.filter(edge => edge.kind === 'route_endpoint').length).toBeGreaterThanOrEqual(5);
  const sorted = orderTopologyColumns(routes, services, endpoints, edges);
  const layout = layoutCompactTopology(sorted.routes, sorted.services, sorted.endpoints, edges);
  const rows = [...new Set(layout.nodes.map(node => node.y))].sort((a, b) => a - b);
  expect(rows.length).toBe(4);
  expect(layout.nodes.every(node => node.y > 0)).toBe(true);
  // Every compact row lists its nodes left-to-right in exactly the desktop column order.
  const labelOf = (node: typeof layout.nodes[number]['node']) => 'path' in node ? node.path : 'name' in node ? node.name : node.displayTarget;
  for (const y of rows) {
    const row = layout.nodes.filter(node => node.y === y).sort((a, b) => a.x - b.x).map(node => labelOf(node.node));
    const expected = [...(sorted.routes as readonly { id: string }[]), ...sorted.services, ...sorted.endpoints]
      .filter(node => layout.nodes.some(item => item.node.id === node.id && item.y === y))
      .map(node => labelOf(node as typeof layout.nodes[number]['node']));
    expect(row).toEqual(expected);
  }
  const segments = segmentsOf(layout.paths.map(path => ({ id: path.edge.id, d: path.d })));
  // Rows keep the fixed order; residual crossings between interleaved rows and loops are bounded by
  // the number of edges that do not fit a planar order.
  expect(expectOrthogonalGeometry('compact', segments, [])).toBeLessThanOrEqual(edges.length * 2);
  for (const seg of segments) {
    if (!seg.h) continue;
    const upper = rows.filter(y => y + 18 < seg.fixed).at(-1);
    if (upper !== undefined) expect(seg.fixed).toBeGreaterThanOrEqual(upper + 68);
  }
  for (const seg of segments) for (const node of layout.nodes) {
    const edge = layout.paths.find(path => path.edge.id === seg.id)!.edge;
    if (edge.fromId === node.node.id || edge.toId === node.node.id) continue;
    const clamp = (value: number) => Math.max(seg.from, Math.min(seg.to, value));
    const px = seg.h ? clamp(node.x) : seg.fixed, py = seg.h ? seg.fixed : clamp(node.y);
    expect(Math.hypot(px - node.x, py - node.y)).toBeGreaterThanOrEqual(16.5);
  }
  expect(layoutCompactTopology([], [], [], [])).toMatchObject({ nodes: [], paths: [], width: 320 });
});
