import type { PluginSchema } from '../api/plugins';
import type { EditorPluginBinding } from '../api/config-adapters';
import type { Route, Service } from '../api/routes';
import type { CircuitState, RuntimeActiveEdge, RuntimeUpstreamsResponse } from '../api/runtime';
import type { RouteUpstreamAttemptStats, RouteUpstreamAttemptsSnapshot, TopologyEdgeStatsRow, TopologyEdgeStatsSnapshot } from '../types';
import { layoutSchematicTopologyEngine, solveColumnOrder, type SchematicTopologyLayout } from './topology-routing';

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

/** Order visible columns by the fixed natural-order rule (path / name / target) shared with the compact layout. */
export function orderTopologyColumns(
  routes: readonly TopologyRoute[], services: readonly TopologyService[], endpoints: readonly TopologyEndpoint[], edges: readonly TopologyEdge[],
) {
  return solveColumnOrder({ routes, services, endpoints, edges });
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

export type {
  SchematicBox, SchematicEdgePath, SchematicIngressTrace, SchematicTopologyLayout,
} from './topology-routing';

/**
 * Industrial PCB schematic layout of the visible topology. Column geometry, loop lanes, vertical
 * alignment, bypass corridors, ports, channel tracks and the ingress rail are computed by the
 * routing engine in `topology-routing.ts`; this wrapper keeps the public call site unchanged.
 */
export function layoutSchematicTopology(
  clients: readonly TopologyClient[],
  routes: readonly TopologyRoute[],
  services: readonly TopologyService[],
  endpoints: readonly TopologyEndpoint[],
  edges: readonly TopologyEdge[],
  selectedIp: string | null = null,
): SchematicTopologyLayout {
  return layoutSchematicTopologyEngine(clients, routes, services, endpoints, edges, selectedIp);
}
