import type { PluginSchema } from '../api/plugins';
import type { EditorPluginBinding } from '../api/config-adapters';
import type { Route, Service } from '../api/routes';
import type { CircuitState, RuntimeActiveEdge, RuntimeUpstreamsResponse } from '../api/runtime';
import type { RouteUpstreamAttemptStats, RouteUpstreamAttemptsSnapshot, TopologyEdgeStatsRow, TopologyEdgeStatsSnapshot } from '../types';

const ACTIVITY_MS = 6000;
const FLOW_DISPLAY_MS = 30_000;
type DisplayEdge = RuntimeActiveEdge & { displayMs?: number };

/** Hold only the visual signal across snapshots. Repeated observations never renew it. */
export function createTopologyFlowDisplay() {
  const held = new Map<string, RuntimeActiveEdge & { displayUntil: number }>();
  return (snapshot: RuntimeUpstreamsResponse | null | undefined) => {
    if (!snapshot || snapshot.availability !== 'complete') {
      held.clear();
      return snapshot;
    }
    const now = snapshot.receivedAt ?? performance.now();
    const edges = new Map<string, DisplayEdge>();
    for (const edge of snapshot.active_edges ?? []) {
      const key = JSON.stringify([edge.from_id, edge.to_id, edge.edge_kind, edge.plugin_name]);
      edges.set(key, edge);
      const previous = held.get(key);
      const age = Math.max(0, snapshot.generated_at - (edge.last_activity_at ?? 0));
      if (edge.last_activity_at && age < ACTIVITY_MS && previous?.last_activity_at !== edge.last_activity_at) {
        held.set(key, {
          from_id: edge.from_id, to_id: edge.to_id, edge_kind: edge.edge_kind, plugin_name: edge.plugin_name,
          active_request_count: 0, last_activity_at: edge.last_activity_at,
          displayUntil: now + FLOW_DISPLAY_MS - age,
        });
      }
    }
    for (const [key, signal] of held) {
      if (signal.displayUntil <= now) held.delete(key);
      else edges.set(key, { ...(edges.get(key) ?? signal), displayMs: signal.displayUntil - now });
    }
    return { ...snapshot, receivedAt: now, active_edges: [...edges.values()] };
  };
}

export interface BuildRouteTopologyInput {
  routes: readonly Route[];
  services: readonly Service[];
  allRoutes?: readonly Route[];
  pluginSchemas?: Readonly<Record<string, PluginSchema>> | null;
  runtime?: RuntimeUpstreamsResponse | null;
  elapsedMs?: number;
  routeUpstreams?: RouteUpstreamAttemptsSnapshot | null;
  topologyEdges?: TopologyEdgeStatsSnapshot | null;
}

export interface TopologyEdgeStats {
  totalCount: number;
  successCount: number;
  failedCount: number;
  cancelledCount: number;
  avgDurationMs: number;
  failureRate: number | null;
  lastSeenAt: number;
}

export interface TopologyDispatchMeta {
  pluginName: string;
  bindingCount: number;
  protocols: readonly string[];
}

export interface ExtractedGatewayDispatchTarget {
  pluginName: string;
  targetType: 'route' | 'service';
  targetId: string;
  protocol?: string;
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
export interface TopologyClientMember {
  readonly ip: string;
  readonly totalRequests: number;
  readonly failedRequests: number;
  readonly activeRequests: number;
  readonly avgDurationMs: number;
}
export interface TopologyClient {
  id: string;
  kind: 'ip' | 'aggregate' | 'idle';
  label: string;
  ipCount: number;
  totalRequests: number;
  failedRequests: number;
  activeRequests: number;
  avgDurationMs: number;
  memberIps?: readonly TopologyClientMember[];
  editHref?: undefined;
}
export interface TopologyRoute extends ReachableState {
  id: string;
  path: string;
  editHref?: string;
  kind: 'direct_response' | 'missing_service' | 'missing_route' | 'empty' | 'upstream';
  isDispatchContext?: boolean;
  hasDispatchIssue?: boolean;
  directIngressRequests: number;
  directIngressActive: number;
  recordedIngress?: boolean;
  recentIngress?: boolean;
  internalDispatchRequests: number;
  internalDispatchActive: number;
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
  activeRequests: number;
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
  ownerType: 'route' | 'service' | 'shared';
  ownerUid?: string;
  ownerLabel: string;
  owners: TopologyEndpoint[];
  target: string;
  displayTarget: string;
  editHref?: string;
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
  instances: TopologyEndpointInstance[];
  matchedRouteRecords: RecordedRouteTarget[];
}
export interface TopologyEdge {
  id: string;
  kind: 'client_route' | 'route_route' | 'route_service' | 'service_route' | 'service_service' | 'route_endpoint' | 'service_endpoint';
  fromId: string;
  toId: string;
  weight?: number;
  priority?: number;
  missingTarget: boolean;
  isCycle: boolean;
  dispatch?: TopologyDispatchMeta;
  stats?: TopologyEdgeStats;
  recent?: boolean;
  activeRequests?: number;
  txBytes?: number;
  rxBytes?: number;
}
export interface RouteTopologyModel {
  nextExpiryMs: number;
  recentRoutesByIp: ReadonlyMap<string, ReadonlySet<string>>;
  clients: TopologyClient[];
  routes: TopologyRoute[];
  services: TopologyService[];
  endpoints: TopologyEndpoint[];
  edges: TopologyEdge[];
  summary: {
    clientIpCount: number;
    routeCount: number;
    directResponseCount: number;
    serviceCount: number;
    sharedServiceCount: number;
    missingServiceCount: number;
    missingRouteCount: number;
    pluginDispatchCount: number;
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

interface SchemaFieldLike {
  name?: string;
  type?: string;
  items?: SchemaFieldLike;
  properties?: readonly SchemaFieldLike[];
}

/** Extract gateway_target references declared by enabled plugin bindings using trusted plugin schemas. */
export function extractGatewayDispatchTargets(
  plugins: readonly (EditorPluginBinding | string)[] | undefined,
  pluginSchemas: Readonly<Record<string, PluginSchema>> | null | undefined,
): ExtractedGatewayDispatchTarget[] {
  if (!plugins?.length || !pluginSchemas) return [];
  const results: ExtractedGatewayDispatchTarget[] = [];
  const visit = (pluginName: string, value: unknown, field: SchemaFieldLike | undefined): void => {
    if (!field || value === null || value === undefined) return;
    if (field.type === 'gateway_target' && typeof value === 'object' && !Array.isArray(value)) {
      const target = value as { type?: unknown; id?: unknown; protocol?: unknown };
      if ((target.type === 'route' || target.type === 'service') && typeof target.id === 'string' && target.id.trim()) {
        results.push({
          pluginName,
          targetType: target.type,
          targetId: target.id.trim(),
          ...(typeof target.protocol === 'string' && target.protocol.trim() ? { protocol: target.protocol.trim() } : {}),
        });
      }
      return;
    }
    if (field.type === 'array' && field.items && Array.isArray(value)) {
      for (const item of value) visit(pluginName, item, field.items);
      return;
    }
    if (field.type === 'object' && field.properties && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const property of field.properties) {
        if (property.name) visit(pluginName, record[property.name], property);
      }
    }
  };
  for (const binding of plugins) {
    if (typeof binding === 'string' || binding.enabled === false || !binding.options) continue;
    const schema = pluginSchemas[binding.name];
    if (!schema?.configSchema?.length) continue;
    for (const field of schema.configSchema as readonly SchemaFieldLike[]) {
      if (field?.name) visit(binding.name, binding.options[field.name], field);
    }
  }
  return results;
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

function endpointState(instances: TopologyEndpointInstance[]) {
  const count = { HEALTHY: 0, UNHEALTHY: 0, HALF_OPEN: 0, MIXED: 0, UNKNOWN: 0 };
  let totalActive = 0, complete = true;
  for (const instance of instances) {
    count[instance.circuitState]++;
    if (instance.activeRequests === null || !Number.isSafeInteger(totalActive + instance.activeRequests)) complete = false;
    else totalActive += instance.activeRequests;
  }
  const health: TopologyEndpoint['health'] = count.HEALTHY > 0 ? count.HEALTHY === instances.length ? 'healthy' : 'degraded'
    : count.HALF_OPEN > 0 ? 'degraded' : count.MIXED > 0 ? 'mixed' : count.UNKNOWN > 0 ? 'unknown' : 'unhealthy';
  const single = instances.length === 1 ? instances[0] : undefined;
  return {
    health, circuitState: single?.circuitState ?? 'MIXED', healthyCount: count.HEALTHY,
    degradedCount: count.HALF_OPEN + count.MIXED, unhealthyCount: count.UNHEALTHY, unknownCount: count.UNKNOWN,
    activeRequests: complete ? totalActive : null, activeStatus: complete ? 'complete' : 'unavailable',
    instances, weight: single?.weight, priority: single?.priority,
  } as const;
}

export function buildRouteTopology({ routes, services, allRoutes, pluginSchemas, runtime, elapsedMs = 0, routeUpstreams, topologyEdges }: BuildRouteTopologyInput): RouteTopologyModel {
  const routePool = allRoutes ?? routes;
  const routeByUid = new Map(routePool.flatMap(route => route._uid ? [[route._uid, route] as const] : []));
  const serviceByUid = new Map(services.flatMap(service => service._uid ? [[service._uid, service] as const] : []));
  const runtimeByKey = new Map((runtime?.upstreams ?? []).map(row => [JSON.stringify([row.state_key, row.upstream_id]), row]));
  const routeRecords = new Map<string, { route?: Route; isDispatchContext: boolean; missingId?: string }>();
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
      const state = endpointState(instances);
      endpointNodes.set(endpointId, {
        id: endpointId, ownerType, ownerUid, ownerLabel: label, owners: [], target,
        displayTarget: topologyTargetLabel(target, true), editHref: href, ...state, matchedRouteRecords: [],
      });
      addEdge({ id: endpointId, kind: `${ownerType}_endpoint`, fromId: id, toId: endpointId,
        weight: state.weight, priority: state.priority, missingTarget: false, isCycle: false });
    }
    for (const reference of owner.service_references ?? []) {
      if (reference.is_disabled) continue;
      const targetId = `service:${reference.service_id}`;
      const target = serviceByUid.get(reference.service_id);
      if (!serviceNodes.has(targetId)) serviceNodes.set(targetId, {
        ...idle, id: targetId, name: target?.name ?? reference.service_id,
        kind: target ? 'service' : 'missing', depth: Infinity, consumerCount: 0, activeRequests: 0,
        editHref: target ? serviceHref(target) : undefined,
      });
      const sources = consumers.get(targetId) ?? new Set<string>();
      sources.add(id);
      consumers.set(targetId, sources);
      addEdge({ id: JSON.stringify([id, reference.id]), kind: `${ownerType}_service`, fromId: id, toId: targetId,
        weight: reference.weight, priority: reference.priority, missingTarget: !target, isCycle: false });
    }
    if (pluginSchemas) {
      const dispatchTargets = [
        ...extractGatewayDispatchTargets(owner.plugins, pluginSchemas),
        ...(owner.endpoints ?? []).flatMap(endpoint => endpoint.is_disabled ? [] : extractGatewayDispatchTargets(endpoint.plugins, pluginSchemas)),
      ];
      const aggregated = new Map<string, { pluginName: string; targetType: 'route' | 'service'; targetId: string; count: number; protocols: Set<string> }>();
      for (const item of dispatchTargets) {
        const key = JSON.stringify([item.pluginName, item.targetType, item.targetId]);
        const entry = aggregated.get(key) ?? { pluginName: item.pluginName, targetType: item.targetType, targetId: item.targetId, count: 0, protocols: new Set<string>() };
        entry.count++;
        if (item.protocol) entry.protocols.add(item.protocol);
        aggregated.set(key, entry);
      }
      for (const entry of aggregated.values()) {
        const dispatch: TopologyDispatchMeta = {
          pluginName: entry.pluginName,
          bindingCount: entry.count,
          protocols: [...entry.protocols].sort(),
        };
        if (entry.targetType === 'service') {
          const toId = `service:${entry.targetId}`;
          const target = serviceByUid.get(entry.targetId);
          if (!serviceNodes.has(toId)) serviceNodes.set(toId, {
            ...idle, id: toId, name: target?.name ?? entry.targetId,
            kind: target ? 'service' : 'missing', depth: Infinity, consumerCount: 0, activeRequests: 0,
            editHref: target ? serviceHref(target) : undefined,
          });
          const sources = consumers.get(toId) ?? new Set<string>();
          sources.add(id);
          consumers.set(toId, sources);
          addEdge({
            id: JSON.stringify(['dispatch', id, entry.pluginName, toId]),
            kind: `${ownerType}_service`, fromId: id, toId,
            missingTarget: !target, isCycle: false, dispatch,
          });
        } else {
          const targetRoute = routeByUid.get(entry.targetId);
          const toId = targetRoute ? routeId(targetRoute) : `route:${entry.targetId}`;
          if (!routeRecords.has(toId)) {
            routeRecords.set(toId, targetRoute
              ? { route: targetRoute, isDispatchContext: true }
              : { isDispatchContext: true, missingId: entry.targetId });
          }
          addEdge({
            id: JSON.stringify(['dispatch', id, entry.pluginName, toId]),
            kind: `${ownerType}_route`, fromId: id, toId,
            missingTarget: !targetRoute, isCycle: false, dispatch,
          });
        }
      }
    }
  }

  // Breadth-first discovery expands each primary route, dispatch-context route, and shared service once.
  const expandedOwners = new Set<string>();
  const discovery: string[] = [];
  for (const route of routes) {
    const id = routeId(route);
    routeRecords.set(id, { route, isDispatchContext: false });
    expandedOwners.add(id);
    addOwner(route, 'route', id, route.path, `${routeHref(route)}?section=target`);
    discovery.push(id);
  }
  for (let index = 0; index < discovery.length; index++) {
    const id = discovery[index]!;
    for (const edge of outgoing.get(id) ?? []) {
      const serviceNode = serviceNodes.get(edge.toId);
      if (serviceNode) {
        if (!expandedOwners.has(serviceNode.id)) {
          expandedOwners.add(serviceNode.id);
          const service = serviceByUid.get(serviceNode.id.slice('service:'.length));
          if (service) {
            addOwner(service, 'service', serviceNode.id, serviceNode.name, serviceNode.editHref!);
            discovery.push(serviceNode.id);
          }
        }
        continue;
      }
      const routeRecord = routeRecords.get(edge.toId);
      if (routeRecord?.route && !expandedOwners.has(edge.toId)) {
        expandedOwners.add(edge.toId);
        addOwner(routeRecord.route, 'route', edge.toId, routeRecord.route.path, `${routeHref(routeRecord.route)}?section=target`);
        discovery.push(edge.toId);
      }
    }
  }
  // Assign minimum service depth from any route (depth 0), keeping route-to-route hops at depth 0.
  const depthQueue: Array<{ id: string; depth: number }> = [...routeRecords.keys()].map(id => ({ id, depth: 0 }));
  for (let index = 0; index < depthQueue.length; index++) {
    const { id, depth } = depthQueue[index]!;
    for (const edge of outgoing.get(id) ?? []) {
      const serviceNode = serviceNodes.get(edge.toId);
      if (!serviceNode || depth + 1 >= serviceNode.depth) continue;
      serviceNode.depth = depth + 1;
      depthQueue.push({ id: serviceNode.id, depth: serviceNode.depth });
    }
  }
  for (const service of serviceNodes.values()) service.consumerCount = consumers.get(service.id)?.size ?? 0;

  // An explicit DFS stack identifies back edges across routes and services, including self references.
  const graphNodeIds = [...serviceNodes.keys(), ...routeRecords.keys()];
  const graphNodeSet = new Set(graphNodeIds);
  const visited = new Set<string>();
  const inPath = new Set<string>();
  for (const nodeId of graphNodeIds) {
    if (visited.has(nodeId)) continue;
    const stack = [{ id: nodeId, cursor: 0 }];
    inPath.add(nodeId);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const edge = outgoing.get(frame.id)?.[frame.cursor++];
      if (!edge) {
        visited.add(frame.id); inPath.delete(frame.id); stack.pop();
      } else if (graphNodeSet.has(edge.toId)) {
        if (inPath.has(edge.toId)) edge.isCycle = true;
        else if (!visited.has(edge.toId)) {
          inPath.add(edge.toId); stack.push({ id: edge.toId, cursor: 0 });
        }
      }
    }
  }

  function walk(start: string, includeDispatch = true) {
    const nodes = new Set([start]);
    let missing = false, cycle = false;
    for (const id of nodes) {
      for (const edge of outgoing.get(id) ?? []) {
        if (!includeDispatch && edge.dispatch) continue;
        missing ||= edge.missingTarget;
        cycle ||= edge.isCycle;
        nodes.add(edge.toId);
      }
    }
    return { nodes, missing, cycle };
  }

  function hasDispatchTargetIssue(start: string): boolean {
    const dispatchEdges = (outgoing.get(start) ?? []).filter(edge => Boolean(edge.dispatch));
    if (!dispatchEdges.length) return false;
    const nodes = new Set<string>();
    for (const edge of dispatchEdges) {
      if (edge.missingTarget || edge.isCycle) return true;
      nodes.add(edge.toId);
    }
    for (const id of nodes) {
      const routeRecord = routeRecords.get(id);
      if (routeRecord && !routeRecord.route) return true;
      const serviceNode = serviceNodes.get(id);
      if (serviceNode?.kind === 'missing') return true;
      const endpoint = endpointNodes.get(id);
      if (endpoint && (endpoint.unhealthyCount > 0 || endpoint.degradedCount > 0 || endpoint.health === 'mixed')) return true;
      for (const edge of outgoing.get(id) ?? []) {
        if (edge.missingTarget || edge.isCycle) return true;
        nodes.add(edge.toId);
      }
    }
    return false;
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
  const routeNodes: TopologyRoute[] = [...routeRecords.entries()].map(([id, record]) => {
    if (!record.route) {
      return {
        ...idle, id, path: record.missingId!, editHref: undefined, kind: 'missing_route', isDispatchContext: true,
        health: 'unknown', hasIssue: true, hasDispatchIssue: false,
        directIngressRequests: 0, directIngressActive: 0, internalDispatchRequests: 0, internalDispatchActive: 0,
        recordedSummary: null, recordedTargets: [],
      };
    }
    const route = record.route;
    const nativeStructure = walk(id, false);
    const fullStructure = walk(id, true);
    const nativeState = stateOf(id, nativeStructure);
    const fullState = stateOf(id, fullStructure);
    const hasNativeConfig = configuredOwners.has(id);
    const hasDispatchEdges = (outgoing.get(id) ?? []).some(edge => Boolean(edge.dispatch));
    const hasDispatchIssue = hasDispatchTargetIssue(id);
    const direct = !hasNativeConfig && Boolean(route.direct_response?.enabled || route.redirect?.enabled || route.response_rules?.some(rule => rule.enabled));
    const byTarget = new Map<string, TopologyEndpoint[]>();
    const rows = rowsByPath.get(route.path) ?? [];
    rowsByPath.delete(route.path);
    if (rows.length) for (const key of fullStructure.nodes) {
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
      const item: RecordedRouteTarget = { ...row, matchedEndpointIds, matchStatus };
      if (matchStatus === 'unmatched_target') unmatchedTargetRecords++;
      for (const endpoint of matches) endpoint.matchedRouteRecords.push(item);
      if (recordedSummary) {
        recordedSummary.totalAttempts += row.totalAttempts;
        recordedSummary.successAttempts += row.successAttempts;
        recordedSummary.failedAttempts += row.failedAttempts;
        recordedSummary.cancelledAttempts += row.cancelledAttempts;
        recordedSummary.pendingAttempts += row.pendingAttempts;
      }
      return item;
    });
    if (recordedSummary) {
      const eligible = recordedSummary.totalAttempts - recordedSummary.cancelledAttempts - recordedSummary.pendingAttempts;
      recordedSummary.failureRate = eligible > 0 ? recordedSummary.failedAttempts / eligible * 100 : null;
    }
    const primaryHealth = direct ? 'neutral' : hasNativeConfig ? nativeState.health : hasDispatchEdges ? fullState.health : nativeState.health;
    return {
      health: primaryHealth,
      reachableActiveRequests: fullState.reachableActiveRequests,
      reachableActiveStatus: fullState.reachableActiveStatus,
      hasIssue: nativeState.hasIssue || hasDispatchIssue,
      ...(hasDispatchIssue ? { hasDispatchIssue: true } : {}),
      ...(record.isDispatchContext ? { isDispatchContext: true } : {}),
      id, path: route.path, editHref: routeHref(route),
      kind: direct ? 'direct_response' : nativeStructure.missing ? 'missing_service' : hasNativeConfig || hasDispatchEdges ? 'upstream' : 'empty',
      directIngressRequests: 0, directIngressActive: 0, internalDispatchRequests: 0, internalDispatchActive: 0,
      recordedSummary, recordedTargets,
    };
  });
  let unmappedRouteAttempts = 0;
  for (const rows of rowsByPath.values()) for (const row of rows) unmappedRouteAttempts += row.totalAttempts;
  const routeNodeById = new Map(routeNodes.map(node => [node.id, node]));
  if (topologyEdges?.rows?.length) {
    const statsByKey = new Map<string, TopologyEdgeStatsRow>();
    for (const row of topologyEdges.rows) {
      statsByKey.set(JSON.stringify([row.fromId, row.toId, row.edgeKind, row.pluginName]), row);
    }
    for (const edge of edges) {
      const key = JSON.stringify([edge.fromId, edge.toId, edge.kind, edge.dispatch?.pluginName ?? '']);
      const matched = statsByKey.get(key);
      if (matched) {
        edge.stats = {
          totalCount: matched.totalCount,
          successCount: matched.successCount,
          failedCount: matched.failedCount,
          cancelledCount: matched.cancelledCount,
          avgDurationMs: matched.avgDurationMs,
          failureRate: matched.failureRate,
          lastSeenAt: matched.lastSeenAt,
        };
        if (edge.kind === 'route_route') {
          const targetRoute = routeNodeById.get(edge.toId);
          if (targetRoute) targetRoute.internalDispatchRequests += matched.totalCount;
        }
      }
    }
  }
  // Only historical clients may be grouped. Live ingress needs exact client-to-route edges.
  const CLIENT_DETAIL_LIMIT = 6;
  type ClientRouteAccum = { totalCount: number; successCount: number; failedCount: number; cancelledCount: number; durationSum: number; lastSeenAt: number; active: number; recent?: boolean };
  const clientMap = new Map<string, {
    ip: string;
    totalRequests: number;
    failedRequests: number;
    durationSum: number;
    activeRequests: number;
    routes: Map<string, ClientRouteAccum>;
  }>();
  const ensureClient = (fromId: string) => {
    const ip = fromId.startsWith('client:') ? fromId.slice(7) : fromId;
    let entry = clientMap.get(ip);
    if (!entry) {
      entry = { ip, totalRequests: 0, failedRequests: 0, durationSum: 0, activeRequests: 0, routes: new Map() };
      clientMap.set(ip, entry);
    }
    return entry;
  };
  const ensureClientRoute = (client: ReturnType<typeof ensureClient>, routeId: string): ClientRouteAccum => {
    let acc = client.routes.get(routeId);
    if (!acc) {
      acc = { totalCount: 0, successCount: 0, failedCount: 0, cancelledCount: 0, durationSum: 0, lastSeenAt: 0, active: 0 };
      client.routes.set(routeId, acc);
    }
    return acc;
  };
  for (const row of topologyEdges?.rows ?? []) {
    if (row.edgeKind !== 'client_route' || !routeNodeById.has(row.toId)) continue;
    const targetRoute = routeNodeById.get(row.toId)!;
    targetRoute.directIngressRequests += row.totalCount;
    if (row.lastSeenAt > 0) targetRoute.recordedIngress = true;
    if (row.fromId === 'client:unknown') continue;
    const client = ensureClient(row.fromId);
    const acc = ensureClientRoute(client, row.toId);
    client.totalRequests += row.totalCount;
    client.failedRequests += row.failedCount;
    client.durationSum += row.avgDurationMs * row.totalCount;
    acc.totalCount += row.totalCount;
    acc.successCount += row.successCount;
    acc.failedCount += row.failedCount;
    acc.cancelledCount += row.cancelledCount;
    acc.durationSum += row.avgDurationMs * row.totalCount;
    acc.lastSeenAt = Math.max(acc.lastSeenAt, row.lastSeenAt);
  }
  let nextExpiryMs = Infinity;
  const recentRoutesByIp = new Map<string, Set<string>>();
  const edgesByKey = new Map<string, TopologyEdge | null>();
  for (const edge of edges) {
    if (edge.missingTarget) continue;
    const key = JSON.stringify([edge.fromId, edge.toId, edge.kind, edge.dispatch?.pluginName ?? '']);
    // Parallel references with the same observation key cannot be distinguished.
    edgesByKey.set(key, edgesByKey.has(key) ? null : edge);
  }
  const liveEdges: readonly DisplayEdge[] = runtime?.active_edges ?? [];
  for (const live of liveEdges) {
    const age = Math.max(0, runtime!.generated_at - (live.last_activity_at ?? 0));
    const expires = live.displayMs ?? (live.last_activity_at ? ACTIVITY_MS - age : 0);
    const recent = elapsedMs < expires;
    if (live.edge_kind === 'client_route') {
      if (!routeNodeById.has(live.to_id) || live.plugin_name || (!recent && live.active_request_count <= 0)) continue;
    } else {
      const edge = edgesByKey.get(JSON.stringify([live.from_id, live.to_id, live.edge_kind, live.plugin_name]));
      if (edge === undefined) continue;
      if (edge) {
        edge.recent = recent;
        edge.activeRequests = live.active_request_count;
        edge.txBytes = live.tx_bytes;
        edge.rxBytes = live.rx_bytes;
      }
    }
    if (recent) nextExpiryMs = Math.min(nextExpiryMs, expires);
    if (live.edge_kind === 'route_service' || live.edge_kind === 'service_service') {
      const service = serviceNodes.get(live.to_id);
      if (service) service.activeRequests += live.active_request_count;
      continue;
    }
    if (live.edge_kind === 'route_route' || live.edge_kind === 'service_route') {
      const targetRoute = routeNodeById.get(live.to_id);
      if (targetRoute) targetRoute.internalDispatchActive += live.active_request_count;
      continue;
    }
    if (live.edge_kind !== 'client_route') continue;
    const targetRoute = routeNodeById.get(live.to_id)!;
    targetRoute.directIngressActive += live.active_request_count;
    if (recent) targetRoute.recentIngress = true;
    if (live.from_id === 'client:unknown') continue;
    const client = ensureClient(live.from_id);
    const acc = ensureClientRoute(client, live.to_id);
    if (recent) {
      const entries = recentRoutesByIp.get(client.ip) ?? new Set<string>();
      entries.add(live.to_id);
      recentRoutesByIp.set(client.ip, entries);
      acc.recent = true;
    }
    client.activeRequests += live.active_request_count;
    acc.active += live.active_request_count;
  }

  const sortedClients = [...clientMap.values()].sort((a, b) =>
    Number(recentRoutesByIp.has(b.ip)) - Number(recentRoutesByIp.has(a.ip))
    || b.activeRequests - a.activeRequests
    || b.totalRequests - a.totalRequests
    || a.ip.localeCompare(b.ip));
  const clientNodes: TopologyClient[] = [];
  const pushClientEdge = (fromId: string, toId: string, acc: ClientRouteAccum) => {
    const eligible = acc.totalCount - acc.cancelledCount;
    edges.push({
      id: JSON.stringify(['client', fromId, toId]),
      kind: 'client_route',
      fromId,
      toId,
      missingTarget: false,
      isCycle: false,
      recent: acc.recent,
      activeRequests: acc.active,
      ...(acc.totalCount > 0 || acc.lastSeenAt > 0 ? {
        stats: {
          totalCount: acc.totalCount,
          successCount: acc.successCount,
          failedCount: acc.failedCount,
          cancelledCount: acc.cancelledCount,
          avgDurationMs: acc.totalCount ? Math.round(acc.durationSum / acc.totalCount) : 0,
          failureRate: eligible > 0 ? acc.failedCount / eligible * 100 : null,
          lastSeenAt: acc.lastSeenAt,
        },
      } : {}),
    });
  };
  if (sortedClients.length === 0) {
    clientNodes.push({
      id: 'client:__idle__',
      kind: 'idle',
      label: 'client',
      ipCount: 0,
      totalRequests: 0,
      failedRequests: 0,
      activeRequests: 0,
      avgDurationMs: 0,
    });
  } else {
    const individualCount = Math.max(CLIENT_DETAIL_LIMIT, recentRoutesByIp.size);
    for (const item of sortedClients.slice(0, individualCount)) {
      const id = `client:${item.ip}`;
      clientNodes.push({
        id,
        kind: 'ip',
        label: item.ip,
        ipCount: 1,
        totalRequests: item.totalRequests,
        failedRequests: item.failedRequests,
        activeRequests: item.activeRequests,
        avgDurationMs: item.totalRequests > 0 ? Math.round(item.durationSum / item.totalRequests) : 0,
      });
      for (const [routeId, acc] of item.routes) pushClientEdge(id, routeId, acc);
    }
    if (sortedClients.length > individualCount) {
      const overflowClients = sortedClients.slice(individualCount);
      const aggId = 'client:__others__';
      const aggRoutes = new Map<string, ClientRouteAccum>();
      let totalRequests = 0, failedRequests = 0, durationSum = 0, activeRequests = 0;
      const memberIps: TopologyClientMember[] = overflowClients.map(item => {
        totalRequests += item.totalRequests;
        failedRequests += item.failedRequests;
        durationSum += item.durationSum;
        activeRequests += item.activeRequests;
        for (const [routeId, acc] of item.routes) {
          const merged = aggRoutes.get(routeId) ?? { totalCount: 0, successCount: 0, failedCount: 0, cancelledCount: 0, durationSum: 0, lastSeenAt: 0, active: 0 };
          merged.totalCount += acc.totalCount;
          merged.successCount += acc.successCount;
          merged.failedCount += acc.failedCount;
          merged.cancelledCount += acc.cancelledCount;
          merged.durationSum += acc.durationSum;
          merged.lastSeenAt = Math.max(merged.lastSeenAt, acc.lastSeenAt);
          merged.active += acc.active;
          aggRoutes.set(routeId, merged);
        }
        return {
          ip: item.ip,
          totalRequests: item.totalRequests,
          failedRequests: item.failedRequests,
          activeRequests: item.activeRequests,
          avgDurationMs: item.totalRequests > 0 ? Math.round(item.durationSum / item.totalRequests) : 0,
        };
      });
      clientNodes.push({
        id: aggId,
        kind: 'aggregate',
        label: `+${overflowClients.length}`,
        ipCount: overflowClients.length,
        totalRequests,
        failedRequests,
        activeRequests,
        avgDurationMs: totalRequests > 0 ? Math.round(durationSum / totalRequests) : 0,
        memberIps,
      });
      for (const [routeId, acc] of aggRoutes) pushClientEdge(aggId, routeId, acc);
    }
  }
  const reachableServices = [...serviceNodes.values()];
  const endpoints = [...endpointNodes.values()];
  return { nextExpiryMs, recentRoutesByIp, clients: clientNodes, routes: routeNodes, services: reachableServices, endpoints, edges, summary: {
    clientIpCount: sortedClients.length,
    routeCount: routeNodes.filter(route => route.kind !== 'missing_route').length,
    directResponseCount: routeNodes.filter(route => route.kind === 'direct_response').length,
    serviceCount: reachableServices.filter(service => service.kind === 'service').length,
    sharedServiceCount: reachableServices.filter(service => service.kind === 'service' && service.consumerCount > 1).length,
    missingServiceCount: reachableServices.filter(service => service.kind === 'missing').length,
    missingRouteCount: routeNodes.filter(route => route.kind === 'missing_route').length,
    pluginDispatchCount: edges.filter(edge => Boolean(edge.dispatch)).length,
    endpointCount: endpoints.reduce((count, endpoint) => count + endpoint.instances.length, 0),
    unhealthyEndpointCount: endpoints.reduce((count, endpoint) => count + endpoint.unhealthyCount, 0),
    degradedEndpointCount: endpoints.reduce((count, endpoint) => count + endpoint.degradedCount, 0),
    cycleCount: edges.filter(edge => edge.isCycle).length,
    historyAvailability: !routeUpstreams ? 'unavailable' : routeUpstreams.truncated ? 'truncated' : 'complete',
    historyLimit: routeUpstreams?.limit ?? null, unattributedAttempts: routeUpstreams?.unattributedAttempts ?? 0,
    unmatchedTargetRecords, unmappedRouteAttempts,
  } };
}

export function recentTopologyClients(model: RouteTopologyModel, visibleRouteIds: ReadonlySet<string>) {
  return Array.from(model.recentRoutesByIp, ([ip, ids]) => ({
    ip, routeIds: [...ids].filter(id => visibleRouteIds.has(id)),
  })).filter(client => client.routeIds.length).sort((a, b) => a.ip.localeCompare(b.ip));
}

/** Merge only visible destinations. Edge IDs still identify the original owner for live observations. */
export function projectTopologyTargets(model: RouteTopologyModel, edges: readonly TopologyEdge[]): RouteTopologyModel {
  const visible = new Set(edges.map(edge => edge.toId));
  const groups = new Map<string, TopologyEndpoint[]>();
  const ids = new Map<string, string>();
  const labelCounts = new Map<string, number>();
  for (const endpoint of model.endpoints) {
    if (!visible.has(endpoint.id)) continue;
    const { target, displayTarget } = endpoint;
    const group = groups.get(target) ?? [];
    if (!group.length) {
      labelCounts.set(displayTarget, (labelCounts.get(displayTarget) ?? 0) + 1);
      groups.set(target, group);
    }
    group.push(endpoint);
    ids.set(endpoint.id, `endpoint:${target}`);
  }
  const endpoints = Array.from(groups, ([target, owners]): TopologyEndpoint => {
    const first = owners[0]!;
    const id = ids.get(first.id)!;
    const displayTarget = labelCounts.get(first.displayTarget) === 1 ? first.displayTarget : target;
    if (owners.length === 1) return { ...first, id, displayTarget, owners };
    return {
      id, target, displayTarget, owners, ownerType: 'shared', ownerLabel: '',
      ...endpointState(owners.flatMap(owner => owner.instances)),
      // A single route attempt can be reachable via several owners of this target.
      matchedRouteRecords: [...new Set(owners.flatMap(owner => owner.matchedRouteRecords))],
    };
  });
  return { ...model, endpoints, edges: edges.map(edge => {
    const toId = ids.get(edge.toId);
    return toId ? { ...edge, toId } : edge;
  }) };
}

/** Order visible columns using their neighbors without changing the graph or the route cutoff. */
export function orderTopologyColumns(
  routes: readonly TopologyRoute[], services: readonly TopologyService[], endpoints: readonly TopologyEndpoint[], edges: readonly TopologyEdge[],
) {
  const routeServices = new Map<string, Set<string>>();
  const routeEndpoints = new Set<string>();
  const routeChildren = new Map<string, Set<string>>();
  const routeInDegree = new Map<string, number>();
  const endpointOwnerId = new Map<string, string>();
  const serviceParents = new Map(services.map(service => [service.id, new Set<string>()]));
  const serviceChildren = new Map<string, Set<string>>();
  const routeIdSet = new Set(routes.map(route => route.id));
  for (const edge of edges) {
    if (edge.kind === 'route_endpoint') routeEndpoints.add(edge.fromId);
    if (edge.kind === 'route_endpoint' || (edge.kind === 'service_endpoint' && !endpointOwnerId.has(edge.toId))) {
      endpointOwnerId.set(edge.toId, edge.fromId);
    }
    if (edge.kind === 'route_service') {
      const targets = routeServices.get(edge.fromId) ?? new Set<string>();
      targets.add(edge.toId); routeServices.set(edge.fromId, targets);
      serviceParents.get(edge.toId)?.add(edge.fromId);
    } else if (edge.kind === 'service_service' && !edge.isCycle && serviceParents.has(edge.fromId)) {
      serviceParents.get(edge.toId)?.add(edge.fromId);
      const children = serviceChildren.get(edge.fromId) ?? new Set<string>();
      children.add(edge.toId); serviceChildren.set(edge.fromId, children);
    } else if (edge.kind === 'route_route' && !edge.isCycle && routeIdSet.has(edge.fromId) && routeIdSet.has(edge.toId) && edge.fromId !== edge.toId) {
      const children = routeChildren.get(edge.fromId) ?? new Set<string>();
      if (!children.has(edge.toId)) {
        children.add(edge.toId);
        routeChildren.set(edge.fromId, children);
        routeInDegree.set(edge.toId, (routeInDegree.get(edge.toId) ?? 0) + 1);
      }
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
  let orderedRoutes = [...serviceRoutes.toSorted((a, b) => routeScores.get(a.id)! - routeScores.get(b.id)!), ...directRoutes, ...otherRoutes];
  if (routeChildren.size) {
    // Keep route-to-route dispatch targets centered among their dispatchers so loopback traces sit in adjacent gaps.
    const byId = new Map(orderedRoutes.map(route => [route.id, route]));
    const baseRank = new Map(orderedRoutes.map((route, index) => [route.id, index]));
    const routeParents = new Map<string, string[]>();
    for (const [parentId, children] of routeChildren) {
      for (const childId of children) {
        const list = routeParents.get(childId) ?? [];
        list.push(parentId);
        routeParents.set(childId, list);
      }
    }
    const placed = new Set<string>();
    const compactRoutes: TopologyRoute[] = [];
    const targetIds = [...routeParents.keys()].sort((a, b) => (baseRank.get(a) ?? Infinity) - (baseRank.get(b) ?? Infinity));
    for (const targetId of targetIds) {
      const parents = (routeParents.get(targetId) ?? [])
        .filter(id => !placed.has(id))
        .sort((a, b) => (baseRank.get(a) ?? Infinity) - (baseRank.get(b) ?? Infinity));
      const beforeCount = Math.ceil(parents.length / 2);
      for (const id of parents.slice(0, beforeCount)) {
        const r = byId.get(id);
        if (r && !placed.has(id)) { placed.add(id); compactRoutes.push(r); }
      }
      const target = byId.get(targetId);
      if (target && !placed.has(targetId)) { placed.add(targetId); compactRoutes.push(target); }
      for (const id of parents.slice(beforeCount)) {
        const r = byId.get(id);
        if (r && !placed.has(id)) { placed.add(id); compactRoutes.push(r); }
      }
    }
    // Dispatch pairs move ahead of normal routes. Keep the remaining service groups in that same order.
    const remaining = orderedRoutes.filter(route => !placed.has(route.id));
    const priorities = serviceScores(compactRoutes, true);
    const rank = new Map(remaining.map(route => {
      const scores = Array.from(routeServices.get(route.id) ?? [], id => priorities.get(id) ?? Infinity);
      return [route.id, Math.min(...scores)];
    }));
    compactRoutes.push(...remaining.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!));
    orderedRoutes = compactRoutes;
  }

  const adjustedScores = serviceScores(orderedRoutes, false);
  const firstSource = serviceScores(orderedRoutes, true);
  const orderedServices = initialServices.toSorted((a, b) => (adjustedScores.get(a.id) ?? Infinity) - (adjustedScores.get(b.id) ?? Infinity)
    || (firstSource.get(a.id) ?? Infinity) - (firstSource.get(b.id) ?? Infinity) || a.depth - b.depth);
  const ownerPos = new Map([...orderedRoutes.map((route, index) => [route.id, index] as const),
    ...orderedServices.map((service, index) => [service.id, index] as const)]);
  const endpointRank = new Map(endpoints.map(endpoint => {
    const owner = endpointOwnerId.get(endpoint.id) ?? '';
    return [endpoint.id, { direct: Number(routeIdSet.has(owner)), position: ownerPos.get(owner) ?? Infinity }] as const;
  }));
  const orderedEndpoints = endpoints.toSorted((a, b) => {
    const left = endpointRank.get(a.id)!, right = endpointRank.get(b.id)!;
    return left.direct - right.direct || left.position - right.position;
  });
  return { routes: orderedRoutes, services: orderedServices, endpoints: orderedEndpoints };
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

export interface ActiveTopologySlice {
  readonly nodeIds: ReadonlySet<string>;
  readonly edgeIds: ReadonlySet<string>;
}

/**
 * Filter topology down to nodes and edges that actually have recorded traffic within the selected
 * time range, recent forwarding, or in-flight requests.
 */
export function filterActiveTopology(model: RouteTopologyModel): ActiveTopologySlice {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const routesWithEdgeStats = new Set<string>();

  for (const edge of model.edges) {
    const recorded = edge.stats && (edge.stats.totalCount > 0 || edge.stats.lastSeenAt > 0);
    if (!recorded && !edge.recent && !edge.activeRequests) continue;
    if (edge.kind === 'client_route') continue;
    edgeIds.add(edge.id);
    nodeIds.add(edge.fromId);
    nodeIds.add(edge.toId);
    if (edge.fromId.startsWith('route:')) routesWithEdgeStats.add(edge.fromId);
  }

  // Include routes that have direct ingress/internal activity (e.g. local direct-response routes with no downstream edge)
  // or legacy recordedSummary attempts when edge-level stats have not yet populated for that route.
  const outgoing = new Map<string, TopologyEdge[]>();
  for (const edge of model.edges) {
    if (edge.kind === 'client_route') continue;
    const list = outgoing.get(edge.fromId) ?? [];
    list.push(edge);
    outgoing.set(edge.fromId, list);
  }
  const activeEndpointByRoute = new Map<string, Set<string>>();
  for (const ep of model.endpoints) {
    for (const rec of ep.matchedRouteRecords) {
      if (rec.totalAttempts <= 0) continue;
      const set = activeEndpointByRoute.get(rec.routePath) ?? new Set<string>();
      set.add(ep.id);
      activeEndpointByRoute.set(rec.routePath, set);
    }
  }

  for (const route of model.routes) {
    const hasIngress = route.recordedIngress || route.recentIngress || route.directIngressRequests > 0 || route.directIngressActive > 0
      || route.internalDispatchRequests > 0 || route.internalDispatchActive > 0;
    const hasAttempts = (route.recordedSummary?.totalAttempts ?? 0) > 0;
    if (hasIngress) nodeIds.add(route.id);
    if (hasAttempts && !routesWithEdgeStats.has(route.id)) {
      nodeIds.add(route.id);
      const targetEps = activeEndpointByRoute.get(route.path);
      if (targetEps?.size) {
        // Walk only paths from this route that reach one of its recorded endpoints
        const visit = (cur: string, seen: Set<string>): boolean => {
          if (targetEps.has(cur)) return true;
          let matched = false;
          for (const edge of outgoing.get(cur) ?? []) {
            if (seen.has(edge.toId)) continue;
            seen.add(edge.toId);
            if (visit(edge.toId, seen)) {
              edgeIds.add(edge.id);
              nodeIds.add(edge.fromId);
              nodeIds.add(edge.toId);
              matched = true;
            }
            seen.delete(edge.toId);
          }
          return matched;
        };
        visit(route.id, new Set([route.id]));
      }
    }
  }

  return { nodeIds, edgeIds };
}

export interface SchematicBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly inTopY: number;
  readonly inBottomY: number;
  readonly outY: number;
}

export interface SchematicEdgePath {
  readonly edge: TopologyEdge;
  readonly path: string;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

export interface SchematicIngressTrace {
  readonly clientId: string;
  readonly routeIds: readonly string[];
  readonly branches: readonly { routeId: string; edgeId: string; y: number }[];
  readonly path: string;
  readonly trunkX: number;
  readonly label: string;
  readonly y: number;
  readonly startX: number;
  readonly endX: number;
}

export interface SchematicTopologyLayout {
  readonly width: number;
  readonly height: number;
  readonly columns: {
    readonly clients: { readonly x: number; readonly w: number; readonly y: number; readonly h: number };
    readonly routes: { readonly x: number; readonly w: number };
    readonly services: { readonly x: number; readonly w: number } | null;
    readonly endpoints: { readonly x: number; readonly w: number };
  };
  readonly boxes: ReadonlyMap<string, SchematicBox>;
  readonly edgePaths: readonly SchematicEdgePath[];
  readonly ingressTraces: readonly SchematicIngressTrace[];
}

function orthogonalPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  if (points.length < 2) return '';
  return points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
}

/**
 * High-density industrial PCB schematic layout:
 * - Slim 24px vertical INGRESS bus rail permanently anchored on the left (zero layout shift)
 * - Compact adaptive card density (46px for small graphs, 40px for dense graphs >= 7 rows)
 * - Zero top dead-space: dense service/endpoint columns pack from top headerY instead of floating down to centroid
 * - Per-gap corridor allocation: only gaps traversed by route_route loopbacks widen; all other gaps stay tight
 */
export function layoutSchematicTopology(
  clients: readonly TopologyClient[],
  routes: readonly TopologyRoute[],
  services: readonly TopologyService[],
  endpoints: readonly TopologyEndpoint[],
  edges: readonly TopologyEdge[],
  selectedIp: string | null = null,
): SchematicTopologyLayout {
  const hasServices = services.length > 0;
  const maxColCount = Math.max(routes.length, services.length, endpoints.length);
  const dense = maxColCount >= 7;

  const headerY = 26;
  const padX = 12;
  const padBottom = 10;
  const railW = 22;
  const gapRailRoute = 188;
  const routeW = dense ? 226 : 242;
  const serviceW = dense ? 194 : 210;
  const endpointW = dense ? 248 : 268;
  const gapRouteNext = dense ? 76 : 86;
  const gapServiceEndpoint = dense ? 60 : 70;

  const railX = padX;
  const routeX = railX + railW + gapRailRoute;
  const serviceX = hasServices ? routeX + routeW + gapRouteNext : 0;
  const endpointX = hasServices ? serviceX + serviceW + gapServiceEndpoint : routeX + routeW + gapRouteNext;

  const outgoingByNode = new Map<string, TopologyEdge[]>();
  const incomingByNode = new Map<string, TopologyEdge[]>();
  for (const edge of edges) {
    const out = outgoingByNode.get(edge.fromId) ?? [];
    out.push(edge);
    outgoingByNode.set(edge.fromId, out);
    const inc = incomingByNode.get(edge.toId) ?? [];
    inc.push(edge);
    incomingByNode.set(edge.toId, inc);
  }

  const boxes = new Map<string, SchematicBox>();
  const cardH = dense ? 40 : 46;
  const tightGap = dense ? 7 : 10;
  const loopGap = dense ? 15 : 17;
  const inTopOffset = Math.round(cardH * 0.28);
  const inBottomOffset = cardH - Math.round(cardH * 0.25);

  // Both directions share the gap below the same card. Reserve a separate lane for each return.
  const routeIndex = new Map(routes.map((r, i) => [r.id, i] as const));
  const serviceIndex = new Map(services.map((s, i) => [s.id, i]));
  const corridors = new Map<string, number>();
  const loopLane = new Map<string, { above: string; offset: number }>();
  for (const edge of edges) {
    if (edge.kind !== 'route_route' && edge.kind !== 'service_service') continue;
    const index = edge.kind === 'route_route' ? routeIndex : serviceIndex;
    const fi = index.get(edge.fromId);
    const ti = index.get(edge.toId);
    if (fi === undefined || ti === undefined) continue;
    const above = fi < ti ? (edge.kind === 'route_route' ? routes : services)[ti - 1]!.id : edge.toId;
    const lane = corridors.get(above) ?? 0;
    loopLane.set(edge.id, { above, offset: loopGap / 2 + lane * 6 });
    corridors.set(above, lane + 1);
  }
  function gapAfter(id: string) {
    const count = corridors.get(id);
    return count ? loopGap + (count - 1) * 6 : tightGap;
  }

  // 1. Place Routes column (tight gaps by default; only widen gaps traversed by loopback traces)
  let routeY = headerY;
  routes.forEach((route, idx) => {
    boxes.set(route.id, {
      id: route.id, x: routeX, y: routeY, w: routeW, h: cardH,
      inTopY: routeY + inTopOffset,
      inBottomY: routeY + inBottomOffset,
      outY: Math.round(routeY + cardH / 2),
    });
    const gap = gapAfter(route.id);
    routeY += cardH + (idx < routes.length - 1 ? gap : 0);
  });
  const routesBottom = Math.max(headerY + cardH, routeY);
  const routesSpan = routesBottom - headerY;

  function placeTightColumn(
    ids: readonly string[],
    x: number,
    w: number,
    startY: number,
  ): number {
    let cursor = startY;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const y = Math.round(cursor);
      boxes.set(id, {
        id, x, y, w, h: cardH,
        inTopY: y + inTopOffset,
        inBottomY: y + inBottomOffset,
        outY: Math.round(y + cardH / 2),
      });
      cursor = y + cardH + (i < ids.length - 1 ? gapAfter(id) : 0);
    }
    return ids.length ? cursor : startY;
  }

  // Place a column compactly without creating top dead-space:
  // only shift a short column vertically toward its upstream centroid if it stays within routesSpan.
  function placeBalancedColumn(
    ids: readonly string[],
    x: number,
    w: number,
    desiredCenterOf: (id: string) => number | null,
  ): number {
    if (!ids.length) return headerY;
    const packedSpan = ids.length * cardH + ids.slice(0, -1).reduce((sum, id) => sum + gapAfter(id), 0);
    if (packedSpan >= routesSpan * 0.72) {
      return placeTightColumn(ids, x, w, headerY);
    }
    const centers = ids.map(desiredCenterOf).filter((v): v is number => v !== null);
    const avgCenter = centers.length ? centers.reduce((a, b) => a + b, 0) / centers.length : headerY + packedSpan / 2;
    const maxStartY = Math.max(headerY, routesBottom - packedSpan);
    const startY = Math.max(headerY, Math.min(maxStartY, Math.round(avgCenter - packedSpan / 2)));
    return placeTightColumn(ids, x, w, startY);
  }

  // 2. Place Services column (zero top dead-space on dense topologies)
  const servicesBottom = hasServices ? placeBalancedColumn(
    services.map(service => service.id),
    serviceX,
    serviceW,
    id => {
      const ys = (incomingByNode.get(id) ?? [])
        .map(edge => boxes.get(edge.fromId)?.outY)
        .filter((v): v is number => v !== undefined);
      return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : null;
    },
  ) : headerY;

  // Anchor each target to all visible sources, reserving enough room below for the remaining cards.
  const pitch = cardH + tightGap;
  const columnBottom = Math.max(routesBottom, servicesBottom, headerY + endpoints.length * pitch - tightGap);
  const anchors = endpoints.map(({ id }) => {
    const sources = (incomingByNode.get(id) ?? []).flatMap(edge => boxes.get(edge.fromId) ?? []);
    const y = sources.length ? sources.reduce((sum, source) => sum + source.y, 0) / sources.length : headerY;
    // Keep long bypasses in route order even when a shared service pulls their target upward.
    const direct = sources.filter(source => source.x === routeX);
    const rank = direct.length ? direct.reduce((sum, source) => sum + source.y, 0) / direct.length : y;
    return { id, y, rank };
  }).sort((a, b) => a.rank - b.rank || a.y - b.y);
  let endpointsBottom = headerY - tightGap;
  anchors.forEach(({ id, y }, i) => {
    const latest = columnBottom - cardH - (anchors.length - i - 1) * pitch;
    const top = Math.min(latest, Math.max(endpointsBottom + tightGap, y));
    endpointsBottom = placeTightColumn([id], endpointX, endpointW, top);
  });

  // 4. Assign sorted port coordinates (outgoing sorted by target Y, incoming sorted by source Y) to eliminate self-crossings
  const outPortY = new Map<string, number>();
  for (const route of [...routes, ...services]) {
    const from = boxes.get(route.id);
    if (!from) continue;
    const outEdges = (outgoingByNode.get(route.id) ?? [])
      .filter(e => boxes.has(e.toId))
      .sort((a, b) => boxes.get(a.toId)!.outY - boxes.get(b.toId)!.outY || a.id.localeCompare(b.id));
    const step = Math.min(dense ? 8 : 9, (cardH - 10) / Math.max(1, outEdges.length - 1));
    outEdges.forEach((edge, idx) => {
      outPortY.set(edge.id, from.outY + (idx - (outEdges.length - 1) / 2) * step);
    });
  }

  const routeLoopInPortY = new Map<string, number>();
  const routeLoopInCount = new Map<string, number>();
  for (const route of routes) {
    const to = boxes.get(route.id);
    if (!to) continue;
    const loops = (incomingByNode.get(route.id) ?? [])
      .filter(e => e.kind === 'route_route' && boxes.has(e.fromId))
      .sort((a, b) => boxes.get(a.fromId)!.outY - boxes.get(b.fromId)!.outY || a.id.localeCompare(b.id));
    routeLoopInCount.set(route.id, loops.length);
    const step = Math.min(6, (cardH - inBottomOffset - 3) * 2 / Math.max(1, loops.length - 1));
    loops.forEach((edge, idx) => {
      routeLoopInPortY.set(edge.id, to.inBottomY + (idx - (loops.length - 1) / 2) * step);
    });
  }

  const svcInPortY = new Map<string, number>();
  for (const service of services) {
    const to = boxes.get(service.id);
    if (!to) continue;
    const sEdges = (incomingByNode.get(service.id) ?? [])
      .filter(e => (e.kind === 'route_service' || e.kind === 'service_service') && boxes.has(e.fromId))
      .sort((a, b) => outPortY.get(a.id)! - outPortY.get(b.id)! || a.id.localeCompare(b.id));
    const step = Math.min(10, (cardH - 10) / Math.max(1, sEdges.length - 1));
    sEdges.forEach((edge, idx) => {
      svcInPortY.set(edge.id, to.outY + (idx - (sEdges.length - 1) / 2) * step);
    });
  }

  const endpointInPortY = new Map<string, number>();
  for (const endpoint of endpoints) {
    const to = boxes.get(endpoint.id)!;
    const inputs = incomingByNode.get(endpoint.id) ?? [];
    inputs.sort((a, b) => outPortY.get(a.id)! - outPortY.get(b.id)! || a.id.localeCompare(b.id));
    const step = Math.min(10, (cardH - 10) / Math.max(1, inputs.length - 1));
    inputs.forEach((edge, i) => endpointInPortY.set(edge.id, to.outY + (i - (inputs.length - 1) / 2) * step));
  }

  // 5. Reserve the same rail even when idle. Cover distinct direct routes before filling spare slots.
  const limit = 6, spacing = 22;
  const railH = Math.max(limit * spacing, routesBottom - headerY);
  const candidates = clients.filter(client => client.kind === 'ip').map(client => {
    const links = (outgoingByNode.get(client.id) ?? []).filter(edge => edge.kind === 'client_route' && edge.recent && boxes.has(edge.toId));
    return { client, links };
  }).filter(source => source.links.length);
  const chosen: typeof candidates = [];
  const covered = new Set<string>();
  while (chosen.length < limit && candidates.length) {
    let best = 0, gain = -1;
    for (const [index, source] of candidates.entries()) {
      if (source.client.label === selectedIp) { best = index; break; }
      const count = source.links.reduce((sum, edge) => sum + Number(!covered.has(edge.toId)), 0);
      if (count > gain) { best = index; gain = count; }
    }
    const source = candidates.splice(best, 1)[0]!;
    chosen.push(source);
    for (const edge of source.links) covered.add(edge.toId);
  }
  const sources = chosen
    .map(({ client, links }) => ({
      client, links, center: links.reduce((sum, edge) => sum + boxes.get(edge.toId)!.outY, 0) / links.length,
    }))
    .sort((a, b) => a.center - b.center || a.client.label.localeCompare(b.client.label));
  const startX = railX + railW;
  let nextY = headerY + 18;
  const occupiedPorts: number[] = [];
  const ingressTraces: SchematicIngressTrace[] = sources.map(({ client, links, center }, index) => {
    const lastY = headerY + railH - 4 - (sources.length - index - 1) * spacing;
    const first = sources.findIndex(source => source.center === center);
    const size = sources.filter(source => source.center === center).length;
    const idealY = center + (index - first - (size - 1) / 2) * spacing;
    const y = Math.min(lastY, Math.max(nextY, Math.round(idealY)));
    nextY = y + spacing;
    // Keep six separate tracks between the IP labels and the final 32px reserved for loopbacks.
    const trunkX = startX + 110 + index * 8;
    const branches = links.map(edge => {
      const to = boxes.get(edge.toId)!;
      const peers = sources.filter(source => source.links.some(link => link.toId === edge.toId));
      const slot = peers.findIndex(source => source.client.id === client.id);
      const loop = routeLoopInCount.get(edge.toId);
      const step = Math.min(7, ((loop ? inTopOffset : cardH / 2) - 4) * 2 / Math.max(1, peers.length - 1));
      return { routeId: edge.toId, edgeId: edge.id, y: (loop ? to.inTopY : to.outY) + (slot - (peers.length - 1) / 2) * step };
    });
    const ports = branches.map(branch => branch.y);
    // A later lead crosses earlier trunks. Step around their horizontal branches after the label.
    let leadY = y;
    for (let offset = 1; occupiedPorts.some(port => Math.abs(port - leadY) < 4); offset++) {
      const candidate = y + (offset % 2 ? 1 : -1) * Math.ceil(offset / 2);
      if (candidate >= headerY + 4 && candidate <= headerY + railH - 4) leadY = candidate;
    }
    occupiedPorts.push(...ports);
    const path = [
      `M ${startX} ${y} H ${startX + 105} V ${leadY} H ${trunkX}`,
      `M ${trunkX} ${leadY} V ${Math.min(leadY, ...ports)}`,
      `M ${trunkX} ${leadY} V ${Math.max(leadY, ...ports)}`,
      ...ports.map(port => `M ${trunkX} ${port} H ${routeX}`),
    ].join(' ');
    return { clientId: client.id, label: client.label, routeIds: branches.map(branch => branch.routeId), branches, startX, trunkX, endX: routeX, y, path };
  });

  // 6. Route sharp 90-degree orthogonal industrial PCB traces (no arrowheads, hard square corners)
  const ortho = (x1: number, y1: number, midX: number, x2: number, y2: number) =>
    y1 === y2
      ? `M ${x1} ${y1} H ${x2}`
      : orthogonalPath([
        { x: x1, y: y1 },
        { x: midX, y: y1 },
        { x: midX, y: y2 },
        { x: x2, y: y2 },
      ]);

  const edgePaths: SchematicEdgePath[] = [];

  // All edge types in a gutter share tracks. Disjoint vertical spans can reuse the same track.
  const tracks: { x: number; top: number; bottom: number }[] = [];
  function track(left: number, right: number, y1: number, y2: number) {
    const top = Math.min(y1, y2), bottom = Math.max(y1, y2);
    const occupied = tracks.filter(t => t.x > left && t.x < right && t.bottom + 8 >= top && t.top - 8 <= bottom)
      .map(t => t.x).sort((a, b) => a - b);
    let x = (left + right) / 2, widest = 0;
    for (const next of [...occupied, right]) {
      if (next - left > widest) {
        widest = next - left;
        x = (left + next) / 2;
      }
      left = next;
    }
    if (y1 !== y2) tracks.push({ x, top, bottom });
    return x;
  }
  const serviceTop = hasServices ? boxes.get(services[0]!.id)!.y : headerY;
  const bypasses: number[] = [];
  function bypass(start: number, end: number) {
    const clear = (y: number) => (y < serviceTop - 4 || y > servicesBottom + 4)
      && bypasses.every(other => Math.abs(other - y) >= 5);
    const candidates = [end, start];
    for (let offset = 6; offset <= 6 + bypasses.length * 6; offset += 6) {
      if (serviceTop - offset >= headerY) candidates.push(serviceTop - offset);
      candidates.push(servicesBottom + offset);
    }
    const distance = (y: number) => Math.abs(start - y) + Math.abs(end - y);
    const y = candidates.filter(clear).sort((a, b) => distance(a) - distance(b))[0]!;
    bypasses.push(y);
    return y;
  }

  for (const edge of edges) {
    if (edge.kind === 'client_route') continue;
    const from = boxes.get(edge.fromId);
    const to = boxes.get(edge.toId);
    if (!from || !to) continue;

    const startX = from.x + from.w;
    const startY = outPortY.get(edge.id) ?? from.outY;
    const endX = to.x;
    const endY = routeLoopInPortY.get(edge.id) ?? svcInPortY.get(edge.id) ?? endpointInPortY.get(edge.id) ?? to.outY;
    if (from.x === to.x) {
      const lane = loopLane.get(edge.id)!;
      const corridorY = boxes.get(lane.above)!.y + cardH + lane.offset;
      const outBusX = track(startX, from.x === routeX && hasServices ? serviceX : endpointX, startY, corridorY);
      const inBusX = track(to.x === routeX ? endX - 32 : routeX + routeW, endX, corridorY, endY);
      const path = orthogonalPath([
        { x: startX, y: startY },
        { x: outBusX, y: startY },
        { x: outBusX, y: corridorY },
        { x: inBusX, y: corridorY },
        { x: inBusX, y: endY },
        { x: endX, y: endY },
      ]);
      edgePaths.push({ edge, path, startX, startY, endX, endY });
      continue;
    }

    let path: string;
    if (edge.kind === 'route_endpoint' && hasServices) {
      const y = bypass(startY, endY);
      const left = track(startX, serviceX, startY, y);
      const right = track(serviceX + serviceW, endX, y, endY);
      path = y === endY ? ortho(startX, startY, left, endX, endY)
        : y === startY ? ortho(startX, startY, right, endX, endY)
        : orthogonalPath([{ x: startX, y: startY }, { x: left, y: startY }, { x: left, y },
          { x: right, y }, { x: right, y: endY }, { x: endX, y: endY }]);
    } else {
      path = ortho(startX, startY, track(startX, endX, startY, endY), endX, endY);
    }
    edgePaths.push({ edge, path, startX, startY, endX, endY });
  }

  const totalWidth = endpointX + endpointW + padX;
  const totalHeight = Math.max(headerY + railH, servicesBottom, endpointsBottom, ...bypasses) + padBottom;
  return {
    width: totalWidth,
    height: totalHeight,
    columns: {
      clients: { x: railX, w: railW, y: headerY, h: railH },
      routes: { x: routeX, w: routeW },
      services: hasServices ? { x: serviceX, w: serviceW } : null,
      endpoints: { x: endpointX, w: endpointW },
    },
    boxes,
    edgePaths,
    ingressTraces,
  };
}
