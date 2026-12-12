import type { RouteConfig } from '@jeffusion/bungee-types';
import type { RuntimeEdgeKind, RuntimeStateStore } from '../worker/state/runtime-state';

export function normalizeTopologyClientId(trustedPeer: string | null | undefined): string {
  const raw = trustedPeer?.trim();
  if (!raw) return 'client:unknown';
  const unwrapped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const normalized = unwrapped.toLowerCase().startsWith('::ffff:') ? unwrapped.slice(7) : unwrapped;
  return `client:${normalized || 'unknown'}`;
}

function normalizeTopologyEndpointTarget(value: string): string {
  const base = value.split(/[?#]/, 1)[0];
  try {
    const url = new URL(base);
    return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return base;
  }
}

export type AttemptEdgeRef = { readonly fromId: string; readonly toId: string; readonly edgeKind: RuntimeEdgeKind; readonly pluginName: string };

export function buildAttemptEdges(
  clientId: string | undefined,
  entryRoute: RouteConfig,
  targetRoute: RouteConfig,
  dispatchTarget: import('./contracts').GatewayDispatchTarget | undefined,
  dispatchPluginName: string | undefined,
  serviceIds: readonly string[],
  endpointTarget: string,
): AttemptEdgeRef[] {
  const entryId = `route:${entryRoute.id ?? entryRoute.path}`;
  const edges: AttemptEdgeRef[] = [];
  if (clientId) edges.push({ fromId: clientId, toId: entryId, edgeKind: 'client_route', pluginName: '' });
  const routeNodeId = `route:${targetRoute.id ?? targetRoute.path}`;
  if (dispatchTarget) {
    edges.push({
      fromId: entryId,
      toId: dispatchTarget.type === 'route' ? `route:${dispatchTarget.id}` : `service:${dispatchTarget.id}`,
      edgeKind: dispatchTarget.type === 'route' ? 'route_route' : 'route_service',
      pluginName: dispatchPluginName ?? '',
    });
  }
  if (serviceIds.length > 0) {
    if (dispatchTarget?.type !== 'service') {
      edges.push({ fromId: routeNodeId, toId: `service:${serviceIds[0]}`, edgeKind: 'route_service', pluginName: '' });
    }
    for (let i = 0; i < serviceIds.length - 1; i++) {
      edges.push({ fromId: `service:${serviceIds[i]}`, toId: `service:${serviceIds[i + 1]}`, edgeKind: 'service_service', pluginName: '' });
    }
  }
  const targetLabel = normalizeTopologyEndpointTarget(endpointTarget);
  if (serviceIds.length > 0) {
    const ownerUid = serviceIds[serviceIds.length - 1]!;
    edges.push({
      fromId: `service:${ownerUid}`,
      toId: `endpoint:${JSON.stringify(['service', ownerUid, targetLabel])}`,
      edgeKind: 'service_endpoint',
      pluginName: '',
    });
  } else {
    const ownerUid = targetRoute.id ?? targetRoute.path;
    edges.push({
      fromId: routeNodeId,
      toId: `endpoint:${JSON.stringify(['route', ownerUid, targetLabel])}`,
      edgeKind: 'route_endpoint',
      pluginName: '',
    });
  }
  return edges;
}

/** The returned releaser is not idempotent; the caller releases exactly once. */
export function trackActiveEdges(runtimeState: RuntimeStateStore | undefined, edges: readonly AttemptEdgeRef[]): () => void {
  if (!runtimeState) return () => {};
  const tracked = edges.filter(edge => runtimeState.incrementActiveEdge(edge.fromId, edge.toId, edge.edgeKind, edge.pluginName));
  return () => {
    for (const edge of tracked) runtimeState.decrementActiveEdge(edge.fromId, edge.toId, edge.edgeKind, edge.pluginName);
  };
}
