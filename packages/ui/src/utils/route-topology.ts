import type { Route, Service } from '../api/routes';
import type { CircuitState, RuntimeUpstreamsResponse } from '../api/runtime';
import type { RouteUpstreamAttemptStats, RouteUpstreamAttemptsSnapshot } from '../types';

export interface BuildRouteTopologyInput {
  routes: readonly Route[];
  services: readonly Service[];
  runtime?: RuntimeUpstreamsResponse | null;
  routeUpstreams?: RouteUpstreamAttemptsSnapshot | null;
}

type Health = 'healthy' | 'degraded' | 'unhealthy' | 'mixed' | 'unknown' | 'neutral' | 'empty';
interface ReachableState {
  health: Health;
  reachableActiveRequests: number | null;
  reachableActiveStatus: 'none' | 'unavailable' | 'complete';
  hasIssue: boolean;
}
export interface RecordedRouteTarget extends RouteUpstreamAttemptStats {
  matchStatus: 'unmatched_target' | 'unique_target' | 'shared_target';
  matchedEndpointIds: readonly string[];
}
type AttemptCounts = Pick<RouteUpstreamAttemptStats, 'totalAttempts' | 'successAttempts' | 'failedAttempts' | 'cancelledAttempts' | 'pendingAttempts'>;
interface RecordedSummary extends AttemptCounts { failureRate: number | null; truncated: boolean }
export interface TopologyRoute extends ReachableState {
  id: string;
  path: string;
  editHref: string;
  kind: 'direct_response' | 'missing_service' | 'empty' | 'upstream';
  recordedSummary: RecordedSummary | null;
  recordedTargets: RecordedRouteTarget[];
}
export interface TopologyService extends ReachableState {
  id: string;
  name: string;
  editHref?: string;
  kind: 'service' | 'missing';
  depth: number;
  consumerCount: number;
}
export interface TopologyEndpointInstance {
  id: string;
  description?: string;
  target: string;
  circuitState: CircuitState;
  activeRequests: number | null;
  activeStatus: 'complete' | 'unavailable';
  weight?: number;
  priority?: number;
}
export interface TopologyEndpoint {
  id: string;
  ownerType: 'route' | 'service';
  ownerUid: string;
  ownerLabel: string;
  target: string;
  displayTarget: string;
  editHref: string;
  health: Extract<Health, 'healthy' | 'degraded' | 'mixed' | 'unhealthy' | 'unknown'>;
  circuitState: CircuitState;
  healthyCount: number;
  degradedCount: number;
  unhealthyCount: number;
  unknownCount: number;
  activeRequests: number | null;
  activeStatus: 'complete' | 'unavailable';
  weight?: number;
  priority?: number;
  hasActiveRequests: boolean;
  instances: TopologyEndpointInstance[];
  matchedRouteRecords: RecordedRouteTarget[];
}
export interface TopologyEdge {
  id: string;
  kind: 'route_service' | 'service_service' | 'route_endpoint' | 'service_endpoint';
  fromId: string;
  toId: string;
  weight?: number;
  priority?: number;
  missingTarget: boolean;
  isCycle: boolean;
}
export interface RouteTopologyModel {
  routes: TopologyRoute[];
  services: TopologyService[];
  endpoints: TopologyEndpoint[];
  edges: TopologyEdge[];
  summary: {
    routeCount: number;
    directResponseCount: number;
    serviceCount: number;
    sharedServiceCount: number;
    missingServiceCount: number;
    endpointCount: number;
    unhealthyEndpointCount: number;
    degradedEndpointCount: number;
    cycleCount: number;
    historyAvailability: 'complete' | 'truncated' | 'unavailable';
    historyLimit: number | null;
    unattributedAttempts: number;
    unmatchedTargetRecords: number;
    unmappedRouteAttempts: number;
  };
}

export function normalizeTopologyTarget(value: string): string {
  const target = value.split(/[?#]/, 1)[0];
  try {
    const url = new URL(target);
    if (url.host && url.pathname === '/' && target.endsWith('/')) return target.slice(0, -1);
  } catch { /* Non-URL targets are compared as recorded strings. */ }
  return target;
}

/** Display targets without URL credentials, query values or fragments. */
export function topologyTargetLabel(value: string, compact = false): string {
  const target = normalizeTopologyTarget(value);
  try {
    const url = new URL(target);
    return `${compact ? '' : `${url.protocol}//`}${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch { return target; }
}

export function buildRouteTopology({ routes, services, runtime, routeUpstreams }: BuildRouteTopologyInput): RouteTopologyModel {
  const serviceByUid = new Map(services.flatMap(service => service._uid ? [[service._uid, service] as const] : []));
  const runtimeByKey = new Map((runtime?.upstreams ?? []).map(row => [JSON.stringify([row.state_key, row.upstream_id]), row]));
  const serviceNodes = new Map<string, TopologyService>();
  const endpointNodes = new Map<string, TopologyEndpoint>();
  const consumers = new Map<string, Set<string>>();
  const configuredOwners = new Set<string>();
  const outgoing = new Map<string, TopologyEdge[]>();
  const edges: TopologyEdge[] = [];
  const idle: ReachableState = { health: 'empty', reachableActiveRequests: null, reachableActiveStatus: 'none', hasIssue: false };
  const routeId = (route: Route) => `route:${route._uid ?? route.path}`;
  const routeHref = (route: Route) => `/#/routes/edit/${encodeURIComponent(route.path)}`;
  const serviceHref = (service: Service) => `/#/services/edit/${encodeURIComponent(service.name)}`;
  function addEdge(edge: TopologyEdge) {
    edges.push(edge);
    const neighbors = outgoing.get(edge.fromId) ?? [];
    neighbors.push(edge);
    outgoing.set(edge.fromId, neighbors);
  }

  function addOwner(owner: Route | Service, ownerType: 'route' | 'service', id: string, label: string, href: string) {
    if (owner.endpoints?.length || owner.service_references?.length) configuredOwners.add(id);
    const ownerUid = owner._uid ?? label;
    const groups = new Map<string, TopologyEndpointInstance[]>();
    for (const [index, endpoint] of (owner.endpoints ?? []).entries()) {
      if (endpoint.is_disabled) continue;
      const target = topologyTargetLabel(endpoint.target);
      const instances = groups.get(target) ?? [];
      const observation = owner._uid && endpoint._uid
        ? runtimeByKey.get(JSON.stringify([owner._uid, endpoint._uid])) : undefined;
      const activeRequests = runtime?.availability === 'complete' ? observation?.active_request_count ?? null : null;
      instances.push({
        id: `endpoint:${JSON.stringify([ownerType, ownerUid, endpoint._uid ?? index])}`,
        description: endpoint.description, target,
        circuitState: observation?.circuit_state ?? 'UNKNOWN',
        activeRequests, activeStatus: activeRequests === null ? 'unavailable' : 'complete',
        weight: endpoint.weight, priority: endpoint.priority,
      });
      groups.set(target, instances);
    }
    for (const [target, instances] of groups) {
      const endpointId = `endpoint:${JSON.stringify([ownerType, ownerUid, target])}`;
      const count = { HEALTHY: 0, UNHEALTHY: 0, HALF_OPEN: 0, MIXED: 0, UNKNOWN: 0 };
      let totalActive = 0, complete = true, hasActiveRequests = false;
      for (const instance of instances) {
        count[instance.circuitState]++;
        if (instance.activeRequests === null || !Number.isSafeInteger(totalActive + instance.activeRequests)) complete = false;
        else totalActive += instance.activeRequests;
        hasActiveRequests ||= instance.activeStatus === 'complete' && (instance.activeRequests ?? 0) > 0;
      }
      const health = count.HEALTHY > 0 ? count.HEALTHY === instances.length ? 'healthy' : 'degraded'
        : count.HALF_OPEN > 0 ? 'degraded' : count.MIXED > 0 ? 'mixed' : count.UNKNOWN > 0 ? 'unknown' : 'unhealthy';
      const single = instances.length === 1 ? instances[0] : undefined;
      endpointNodes.set(endpointId, {
        id: endpointId, ownerType, ownerUid, ownerLabel: label, target,
        displayTarget: topologyTargetLabel(target, true), editHref: href, health,
        circuitState: single?.circuitState ?? 'MIXED', healthyCount: count.HEALTHY,
        degradedCount: count.HALF_OPEN + count.MIXED, unhealthyCount: count.UNHEALTHY, unknownCount: count.UNKNOWN,
        activeRequests: complete ? totalActive : null, activeStatus: complete ? 'complete' : 'unavailable',
        hasActiveRequests, instances, weight: single?.weight, priority: single?.priority, matchedRouteRecords: [],
      });
      addEdge({ id: endpointId, kind: `${ownerType}_endpoint`, fromId: id, toId: endpointId,
        weight: single?.weight, priority: single?.priority, missingTarget: false, isCycle: false });
    }
    for (const reference of owner.service_references ?? []) {
      if (reference.is_disabled) continue;
      const targetId = `service:${reference.service_id}`;
      const target = serviceByUid.get(reference.service_id);
      if (!serviceNodes.has(targetId)) serviceNodes.set(targetId, {
        ...idle, id: targetId, name: target?.name ?? reference.service_id,
        kind: target ? 'service' : 'missing', depth: Infinity, consumerCount: 0,
        editHref: target ? serviceHref(target) : undefined,
      });
      const sources = consumers.get(targetId) ?? new Set<string>();
      sources.add(id);
      consumers.set(targetId, sources);
      addEdge({ id: JSON.stringify([id, reference.id]), kind: `${ownerType}_service`, fromId: id, toId: targetId,
        weight: reference.weight, priority: reference.priority, missingTarget: !target, isCycle: false });
    }
  }

  // Breadth-first discovery assigns minimum depth and expands each shared service once.
  for (const route of routes) addOwner(route, 'route', routeId(route), route.path, `${routeHref(route)}?section=target`);
  const discovery = routes.map(route => ({ id: routeId(route), depth: 0 }));
  for (const { id, depth } of discovery) {
    for (const edge of outgoing.get(id) ?? []) {
      const node = serviceNodes.get(edge.toId);
      if (!node || node.depth !== Infinity) continue;
      node.depth = depth + 1;
      const service = serviceByUid.get(node.id.slice('service:'.length));
      if (service) {
        addOwner(service, 'service', node.id, node.name, node.editHref!);
        discovery.push({ id: node.id, depth: node.depth });
      }
    }
  }
  for (const service of serviceNodes.values()) service.consumerCount = consumers.get(service.id)?.size ?? 0;

  // An explicit DFS stack identifies back edges, including self references, without recursion.
  const visited = new Set<string>();
  const inPath = new Set<string>();
  for (const service of serviceNodes.values()) {
    if (visited.has(service.id)) continue;
    const stack = [{ id: service.id, cursor: 0 }];
    inPath.add(service.id);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const edge = outgoing.get(frame.id)?.[frame.cursor++];
      if (!edge) {
        visited.add(frame.id); inPath.delete(frame.id); stack.pop();
      } else if (serviceNodes.has(edge.toId)) {
        if (inPath.has(edge.toId)) edge.isCycle = true;
        else if (!visited.has(edge.toId)) {
          inPath.add(edge.toId); stack.push({ id: edge.toId, cursor: 0 });
        }
      }
    }
  }

  function walk(start: string) {
    const nodes = new Set([start]);
    let missing = false, cycle = false;
    for (const id of nodes) {
      for (const edge of outgoing.get(id) ?? []) {
        missing ||= edge.missingTarget;
        cycle ||= edge.isCycle;
        nodes.add(edge.toId);
      }
    }
    return { nodes, missing, cycle };
  }

  function stateOf(id: string, { nodes, missing, cycle } = walk(id)): ReachableState {
    let endpointCount = 0;
    let healthy = 0, unhealthy = 0, degraded = 0, mixed = 0, unknown = 0, active = 0;
    let complete = runtime?.availability === 'complete';
    for (const key of nodes) {
      const endpoint = endpointNodes.get(key);
      if (!endpoint) continue;
      for (const instance of endpoint.instances) {
        endpointCount++;
        switch (instance.circuitState) {
          case 'HEALTHY': healthy++; break;
          case 'UNHEALTHY': unhealthy++; break;
          case 'HALF_OPEN': degraded++; break;
          case 'MIXED': mixed++; break;
          default: unknown++;
        }
        if (instance.activeRequests === null || !Number.isSafeInteger(active + instance.activeRequests)) complete = false;
        else active += instance.activeRequests;
      }
    }
    const broken = missing || cycle;
    const health = healthy > 0 ? healthy === endpointCount && !broken ? 'healthy' : 'degraded'
      : degraded > 0 ? 'degraded' : mixed > 0 ? 'mixed' : unknown > 0 || broken ? 'unknown'
      : unhealthy > 0 ? 'unhealthy' : configuredOwners.has(id) ? 'neutral' : 'empty';
    return { health, hasIssue: broken || unhealthy > 0 || degraded > 0 || mixed > 0,
      reachableActiveStatus: !endpointCount ? 'none' : complete ? 'complete' : 'unavailable',
      reachableActiveRequests: endpointCount && complete ? active : null };
  }
  for (const service of serviceNodes.values()) Object.assign(service, service.kind === 'missing'
    ? { health: 'unknown', hasIssue: true } : stateOf(service.id));

  const rowsByPath = new Map<string, RouteUpstreamAttemptStats[]>();
  for (const row of routeUpstreams?.rows ?? []) {
    const rows = rowsByPath.get(row.routePath) ?? [];
    rows.push(row); rowsByPath.set(row.routePath, rows);
  }
  let unmatchedTargetRecords = 0;
  const routeNodes: TopologyRoute[] = routes.map(route => {
    const id = routeId(route);
    const structure = walk(id);
    const state = stateOf(id, structure);
    const direct = !configuredOwners.has(id) && Boolean(route.direct_response?.enabled || route.redirect?.enabled || route.response_rules?.some(rule => rule.enabled));
    const byTarget = new Map<string, TopologyEndpoint[]>();
    const rows = rowsByPath.get(route.path) ?? [];
    rowsByPath.delete(route.path);
    if (rows.length) for (const key of structure.nodes) {
      const endpoint = endpointNodes.get(key);
      if (!endpoint) continue;
      const matches = byTarget.get(endpoint.target) ?? [];
      matches.push(endpoint); byTarget.set(endpoint.target, matches);
    }
    const recordedSummary: RecordedSummary | null = routeUpstreams ? {
      totalAttempts: 0, successAttempts: 0, failedAttempts: 0, cancelledAttempts: 0, pendingAttempts: 0,
      failureRate: null, truncated: routeUpstreams.truncated,
    } : null;
    const recordedTargets = rows.map((row): RecordedRouteTarget => {
      const matches = byTarget.get(topologyTargetLabel(row.upstream)) ?? [];
      const matchedEndpointIds = matches.flatMap(endpoint => endpoint.instances.map(instance => instance.id));
      const matchStatus = !matchedEndpointIds.length ? 'unmatched_target' : matchedEndpointIds.length === 1 ? 'unique_target' : 'shared_target';
      const record = { ...row, matchedEndpointIds, matchStatus };
      if (matchStatus === 'unmatched_target') unmatchedTargetRecords++;
      for (const endpoint of matches) endpoint.matchedRouteRecords.push(record);
      if (recordedSummary) {
        recordedSummary.totalAttempts += row.totalAttempts;
        recordedSummary.successAttempts += row.successAttempts;
        recordedSummary.failedAttempts += row.failedAttempts;
        recordedSummary.cancelledAttempts += row.cancelledAttempts;
        recordedSummary.pendingAttempts += row.pendingAttempts;
      }
      return record;
    });
    if (recordedSummary) {
      const eligible = recordedSummary.totalAttempts - recordedSummary.cancelledAttempts - recordedSummary.pendingAttempts;
      recordedSummary.failureRate = eligible > 0 ? recordedSummary.failedAttempts / eligible * 100 : null;
    }
    return { ...state, id, path: route.path, editHref: routeHref(route),
      kind: direct ? 'direct_response' : structure.missing ? 'missing_service' : configuredOwners.has(id) ? 'upstream' : 'empty',
      health: direct ? 'neutral' : state.health, hasIssue: state.hasIssue,
      recordedSummary, recordedTargets };
  });
  let unmappedRouteAttempts = 0;
  for (const rows of rowsByPath.values()) for (const row of rows) unmappedRouteAttempts += row.totalAttempts;
  const reachableServices = [...serviceNodes.values()];
  const endpoints = [...endpointNodes.values()];
  return { routes: routeNodes, services: reachableServices, endpoints, edges, summary: {
    routeCount: routeNodes.length,
    directResponseCount: routeNodes.filter(route => route.kind === 'direct_response').length,
    serviceCount: reachableServices.filter(service => service.kind === 'service').length,
    sharedServiceCount: reachableServices.filter(service => service.kind === 'service' && service.consumerCount > 1).length,
    missingServiceCount: reachableServices.filter(service => service.kind === 'missing').length,
    endpointCount: endpoints.reduce((count, endpoint) => count + endpoint.instances.length, 0),
    unhealthyEndpointCount: endpoints.reduce((count, endpoint) => count + endpoint.unhealthyCount, 0),
    degradedEndpointCount: endpoints.reduce((count, endpoint) => count + endpoint.degradedCount, 0),
    cycleCount: edges.filter(edge => edge.isCycle).length,
    historyAvailability: !routeUpstreams ? 'unavailable' : routeUpstreams.truncated ? 'truncated' : 'complete',
    historyLimit: routeUpstreams?.limit ?? null, unattributedAttempts: routeUpstreams?.unattributedAttempts ?? 0,
    unmatchedTargetRecords, unmappedRouteAttempts,
  } };
}

/** Order visible columns using their neighbors without changing the graph or the route cutoff. */
export function orderTopologyColumns(
  routes: readonly TopologyRoute[], services: readonly TopologyService[], endpoints: readonly TopologyEndpoint[], edges: readonly TopologyEdge[],
) {
  const routeServices = new Map<string, Set<string>>();
  const routeEndpoints = new Set<string>();
  const endpointOwnerId = new Map<string, string>();
  const serviceParents = new Map(services.map(service => [service.id, new Set<string>()]));
  const serviceChildren = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.kind === 'route_endpoint') routeEndpoints.add(edge.fromId);
    if (edge.kind === 'route_endpoint' || edge.kind === 'service_endpoint') endpointOwnerId.set(edge.toId, edge.fromId);
    if (edge.kind === 'route_service') {
      const targets = routeServices.get(edge.fromId) ?? new Set<string>();
      targets.add(edge.toId); routeServices.set(edge.fromId, targets);
      serviceParents.get(edge.toId)?.add(edge.fromId);
    } else if (edge.kind === 'service_service' && !edge.isCycle && serviceParents.has(edge.fromId)) {
      serviceParents.get(edge.toId)?.add(edge.fromId);
      const children = serviceChildren.get(edge.fromId) ?? new Set<string>();
      children.add(edge.toId); serviceChildren.set(edge.fromId, children);
    }
  }

  const serviceRoutes = routes.filter(route => routeServices.has(route.id));
  const directRoutes = routes.filter(route => !routeServices.has(route.id) && routeEndpoints.has(route.id));
  const otherRoutes = routes.filter(route => !routeServices.has(route.id) && !routeEndpoints.has(route.id));
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

  // Back edges remain visible but provide no ordering constraint.
  const pending = new Map([...serviceParents].map(([id, parents]) => [id, [...parents].filter(parent => serviceParents.has(parent)).length]));
  const traversal = services.filter(service => pending.get(service.id) === 0).map(service => service.id);
  for (const id of traversal) for (const child of serviceChildren.get(id) ?? []) {
    const count = (pending.get(child) ?? 0) - 1;
    pending.set(child, count);
    if (count === 0) traversal.push(child);
  }

  function serviceScores(routeIds: readonly TopologyRoute[], first: boolean) {
    const scores = new Map(routeIds.map((route, index) => [route.id, index]));
    for (const id of traversal) {
      const neighbors = [...(serviceParents.get(id) ?? [])].flatMap(parent => {
        const score = scores.get(parent);
        return score === undefined ? [] : [score];
      });
      if (neighbors.length) scores.set(id, first ? neighbors.reduce((a, b) => Math.min(a, b)) : mean(neighbors));
    }
    return scores;
  }

  const initialScores = serviceScores(serviceRoutes, true);
  const initialServices = services.toSorted((a, b) => (initialScores.get(a.id) ?? Infinity) - (initialScores.get(b.id) ?? Infinity) || a.depth - b.depth);
  const initialIndices = new Map(initialServices.map((service, index) => [service.id, index]));
  const routeScores = new Map(serviceRoutes.map(route => [route.id, mean([...(routeServices.get(route.id) ?? [])].map(id => initialIndices.get(id) ?? Infinity))]));
  const orderedRoutes = [...serviceRoutes.toSorted((a, b) => routeScores.get(a.id)! - routeScores.get(b.id)!), ...directRoutes, ...otherRoutes];
  const adjustedScores = serviceScores(orderedRoutes, false);
  const orderedServices = initialServices.toSorted((a, b) => (adjustedScores.get(a.id) ?? Infinity) - (adjustedScores.get(b.id) ?? Infinity) || a.depth - b.depth);
  const pureDirectIds = new Set(directRoutes.map(route => route.id));
  const ownerPos = new Map([...orderedRoutes.map((route, index) => [route.id, index] as const),
    ...orderedServices.map((service, index) => [service.id, index] as const)]);
  const endpointRank = new Map(endpoints.map(endpoint => {
    const owner = endpointOwnerId.get(endpoint.id) ?? '';
    return [endpoint.id, { direct: Number(pureDirectIds.has(owner)), position: ownerPos.get(owner) ?? Infinity }] as const;
  }));
  const orderedEndpoints = endpoints.toSorted((a, b) => {
    const left = endpointRank.get(a.id)!, right = endpointRank.get(b.id)!;
    return left.direct - right.direct || left.position - right.position;
  });
  return { routes: orderedRoutes, services: orderedServices, endpoints: orderedEndpoints };
}

/** Trace observed endpoint activity upstream only through unambiguous configuration edges. */
export function getStrictActiveEdgeIds(model: RouteTopologyModel, isCompleteGraph = true): Set<string> {
  const activeEndpoints = new Set(model.endpoints
    .filter(endpoint => endpoint.hasActiveRequests)
    .map(endpoint => endpoint.id));
  const activeEdges = new Set<string>();
  const incoming = new Map<string, TopologyEdge[]>();
  const upstreamServices = new Set<string>();

  for (const edge of model.edges) {
    if (edge.missingTarget) continue;
    if (edge.kind === 'route_endpoint' || edge.kind === 'service_endpoint') {
      if (!edge.isCycle && activeEndpoints.has(edge.toId)) {
        activeEdges.add(edge.id);
        if (edge.kind === 'service_endpoint') upstreamServices.add(edge.fromId);
      }
    } else if (isCompleteGraph) {
      // Count cyclic and parallel references too: either can make the source ambiguous.
      const entries = incoming.get(edge.toId) ?? [];
      entries.push(edge);
      incoming.set(edge.toId, entries);
    }
  }

  if (isCompleteGraph) {
    for (const serviceId of upstreamServices) {
      const entries = incoming.get(serviceId);
      if (entries?.length !== 1 || entries[0].isCycle) continue;
      const [edge] = entries;
      activeEdges.add(edge.id);
      if (edge.kind === 'service_service') upstreamServices.add(edge.fromId);
    }
  }
  return activeEdges;
}

/** Directional traversal avoids highlighting unrelated siblings via a shared ancestor. */
export function getRelatedTopologyElements(model: RouteTopologyModel, nodeId: string | null) {
  const nodeIds = new Set<string>(), edgeIds = new Set<string>();
  if (!nodeId) return { nodeIds, edgeIds };
  for (const [source, target] of [['fromId', 'toId'], ['toId', 'fromId']] as const) {
    const adjacency = new Map<string, TopologyEdge[]>();
    for (const edge of model.edges) {
      const neighbors = adjacency.get(edge[source]) ?? [];
      neighbors.push(edge); adjacency.set(edge[source], neighbors);
    }
    const visited = new Set([nodeId]);
    for (const id of visited) {
      nodeIds.add(id);
      for (const edge of adjacency.get(id) ?? []) {
        edgeIds.add(edge.id); visited.add(edge[target]);
      }
    }
  }
  return { nodeIds, edgeIds };
}
