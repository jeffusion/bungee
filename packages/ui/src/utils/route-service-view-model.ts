import type { Route, Service, Upstream } from '../api/routes';
import { resolveProviderEndpoint, type EndpointProviderIndex } from '../api/endpoint-providers';
import { findRuntimeUpstream, type RuntimeUpstreamsResponse } from '../api/runtime';
import { sortBy } from 'lodash-es';
import { topologyTargetLabel } from './route-topology';

export type RouteTargetSummaryKind = 'service' | 'mixed' | 'custom_endpoints' | 'direct_response' | 'missing_service' | 'empty';

export type RouteFeatureBadgeSection =
  | 'websocket'
  | 'cors'
  | 'rateLimit'
  | 'retry'
  | 'directResponse'
  | 'plugins'
  | 'modification'
  | 'availability';

export interface RouteTargetSummary {
  kind: RouteTargetSummaryKind;
  label: string;
  serviceName?: string;
  serviceNames?: string[];
  endpointCount: number;
}

export interface RouteFeatureBadgeDescriptor {
  id: string;
  section: RouteFeatureBadgeSection;
  label: string;
  labelKey?: string;
}

export interface ServiceConsumersViewModel {
  serviceName: string;
  count: number;
  routes: Route[];
  services: Service[];
  routePaths: string[];
}

export interface ServiceHealthAggregate {
  total: number;
  healthy: number;
  halfOpen: number;
  mixed: number;
  unknown: number;
  unhealthy: number;
  disabled: number;
  state: 'healthy' | 'degraded' | 'mixed' | 'unknown' | 'unhealthy' | 'neutral' | 'empty';
}

export interface EndpointPreview {
  items: Upstream[];
  overflowCount: number;
  total: number;
}

const DEFAULT_PREVIEW_COUNT = 3;

function hasMeaningfulValue(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }

  if (value === null) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.length > 0 && value.some((item) => hasMeaningfulValue(item));
  }

  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) => hasMeaningfulValue(item));
  }

  return true;
}

function hasModificationContainer(value: unknown): boolean {
  return typeof value === 'object' && value !== null && hasMeaningfulValue(value);
}

function hasDirectResponseCapability(route: Partial<Route>): boolean {
  return Boolean(route.direct_response?.enabled || route.redirect?.enabled || route.response_rules?.some((rule) => rule.enabled));
}

function hasModificationRules(route: Partial<Route>): boolean {
  return hasModificationContainer(route.request)
    || hasModificationContainer(route.response?.headers)
    || hasModificationContainer(route.response?.body)
    || hasModificationContainer(route.path_rewrite);
}

export function getRouteTargetSummary(route: Partial<Route>, services: Service[] = []): RouteTargetSummary {
  const endpointCount = route.endpoints?.length ?? 0;
  if (route.service_references?.length) {
    const references = [...route.service_references].sort((a, b) => a.priority - b.priority || a.position - b.position);
    const targets = references.map(reference => services.find(service => service._uid === reference.service_id));
    const names = targets.map((service, index) => service?.name ?? references[index].service_id);
    const missing = targets.some(service => !service);
    return { kind: missing ? 'missing_service' : endpointCount ? 'mixed' : 'service', label: `${endpointCount ? `${endpointCount} EP + ` : ''}${missing ? 'missing service' : 'service'}: ${names.join(', ')}`,
      serviceName: names.join(', '), serviceNames: names, endpointCount };
  }

  if (route.endpoints && route.endpoints.length > 0) {
    return {
      kind: 'custom_endpoints',
      label: `${route.endpoints.length} custom endpoint${route.endpoints.length === 1 ? '' : 's'}`,
      endpointCount: route.endpoints.length,
    };
  }

  if (hasDirectResponseCapability(route)) {
    return {
      kind: 'direct_response',
      label: 'direct response',
      endpointCount: 0,
    };
  }

  return {
    kind: 'empty',
    label: 'empty',
    endpointCount: 0,
  };
}

export function getRouteFeatureBadges(route: Partial<Route>): RouteFeatureBadgeDescriptor[] {
  const badges: RouteFeatureBadgeDescriptor[] = [];

  if (route.websocket?.enabled) {
    badges.push({ id: 'websocket', section: 'websocket', label: 'WebSocket', labelKey: 'routeFeatures.websocket' });
  }

  if (route.cors?.enabled) {
    badges.push({ id: 'cors', section: 'cors', label: 'CORS', labelKey: 'routeFeatures.cors' });
  }

  if (route.rate_limit?.enabled) {
    badges.push({ id: 'rate-limit', section: 'rateLimit', label: 'Rate limit', labelKey: 'routeFeatures.rateLimit' });
  }

  if (route.retry?.enabled) {
    badges.push({ id: 'retry', section: 'retry', label: 'Retry', labelKey: 'routeFeatures.retry' });
  }

  if (hasDirectResponseCapability(route)) {
    badges.push({ id: 'direct-response', section: 'directResponse', label: 'Direct response', labelKey: 'routeFeatures.directResponse' });
  }

  if (Array.isArray(route.plugins) && route.plugins.length > 0) {
    badges.push({ id: 'plugins', section: 'plugins', label: 'Plugins', labelKey: 'routeFeatures.plugins' });
  }

  if (hasModificationRules(route)) {
    badges.push({ id: 'modification', section: 'modification', label: 'Modification', labelKey: 'routeFeatures.modification' });
  }

  return badges;
}

export function getServiceFeatureBadges(service: Partial<Service>): RouteFeatureBadgeDescriptor[] {
  const badges: RouteFeatureBadgeDescriptor[] = [];

  if (service.failover?.enabled) {
    badges.push({ id: 'failover', section: 'availability', label: 'Failover', labelKey: 'serviceFeatures.failover' });
  }

  if (service.health_check?.enabled) {
    badges.push({ id: 'health-check', section: 'availability', label: 'Health Check', labelKey: 'serviceFeatures.healthCheck' });
  }

  if (service.load_balancing) {
    badges.push({ id: 'load-balancing', section: 'availability', label: 'Load Balancing', labelKey: 'serviceFeatures.loadBalancing' });
  }

  if (Array.isArray(service.plugins) && service.plugins.length > 0) {
    badges.push({ id: 'plugins', section: 'plugins', label: 'Plugins', labelKey: 'routeFeatures.plugins' });
  }

  return badges;
}

export function getServiceConsumers(serviceId: string, routes: Route[] = [], services: Service[] = []): ServiceConsumersViewModel {
  const references = (owner: Partial<Service>) => Boolean(serviceId && owner.service_references?.some(reference => reference.service_id === serviceId));
  const matchedRoutes = routes.filter(references), matchedServices = services.filter(references);
  return { serviceName: services.find(service => service._uid === serviceId)?.name ?? serviceId,
    count: matchedRoutes.length + matchedServices.length, routes: matchedRoutes, services: matchedServices,
    routePaths: matchedRoutes.map(route => route.path) };
}

export function getServiceHealthAggregate(service: Partial<Service>, runtime: RuntimeUpstreamsResponse | null = null, services: Service[] = []): ServiceHealthAggregate {
  const aggregate: ServiceHealthAggregate = { total: 0, healthy: 0, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'empty' };
  const collect = (owner: Partial<Service>, seen: Set<string>, disabled = false) => {
    for (const endpoint of owner.endpoints ?? []) {
      aggregate.total++;
      if (disabled || endpoint.is_disabled) { aggregate.disabled++; continue; }
      const status = findRuntimeUpstream(runtime, owner._uid ?? '', endpoint._uid)?.circuit_state ?? 'UNKNOWN';
      if (status === 'HEALTHY') aggregate.healthy++;
      else if (status === 'HALF_OPEN') aggregate.halfOpen++;
      else if (status === 'UNHEALTHY') aggregate.unhealthy++;
      else if (status === 'MIXED') aggregate.mixed++;
      else aggregate.unknown++;
    }
    for (const reference of owner.service_references ?? []) {
      const target = services.find(service => service._uid === reference.service_id);
      if (!target || seen.has(reference.service_id)) {
        aggregate.total++;
        if (disabled || reference.is_disabled) aggregate.disabled++; else aggregate.unknown++;
      } else collect(target, new Set([...seen, reference.service_id]), disabled || reference.is_disabled);
    }
  };
  collect(service, new Set(service._uid ? [service._uid] : []));
  const active = aggregate.total - aggregate.disabled;
  if (!aggregate.total) aggregate.state = 'empty';
  else if (!active) aggregate.state = 'neutral';
  else if (aggregate.healthy > 0) aggregate.state = aggregate.healthy === active ? 'healthy' : 'degraded';
  else if (aggregate.halfOpen > 0) aggregate.state = 'degraded';
  else if (aggregate.mixed > 0) aggregate.state = 'mixed';
  else if (aggregate.unknown > 0) aggregate.state = 'unknown';
  else aggregate.state = 'unhealthy';
  return aggregate;
}

export type ServiceTargetPreviewState = ServiceHealthAggregate['state'] | 'disabled' | 'missing';

/** Provider-bound endpoints are identified by their plugin resource, not by the shared profile origin. */
export interface EndpointPreviewProvider {
  /** Plugin id owning the provider. */
  plugin: string;
  /** Raw contribution label; translate with `getPluginText(source, plugin, _)`. */
  source: string;
  /** Resource label reported by the provider, or the raw ref when unresolved. */
  label: string;
  badge?: string;
  unresolved: boolean;
}

export interface ServiceEndpointPreviewGroup {
  kind: 'endpoint';
  key: string;
  target: string;
  provider?: EndpointPreviewProvider;
  state: Exclude<ServiceTargetPreviewState, 'missing' | 'empty' | 'neutral'>;
  count: number;
  enabledCount: number;
  disabledCount: number;
  healthy: number;
  halfOpen: number;
  mixed: number;
  unknown: number;
  unhealthy: number;
}

export interface ServiceReferencePreviewItem {
  kind: 'service';
  key: string;
  serviceId: string;
  name: string | undefined;
  state: ServiceTargetPreviewState;
  aggregate: ServiceHealthAggregate | null;
}

export type ServiceTargetPreviewEntry = ServiceEndpointPreviewGroup | ServiceReferencePreviewItem;

export interface ServiceTargetPreviewSummary {
  items: ServiceTargetPreviewEntry[];
  totalGroups: number;
  overflowGroups: number;
  totalTargets: number;
  overflowTargets: number;
}

function providerPreview(endpoint: Upstream, providerIndex: EndpointProviderIndex): EndpointPreviewProvider | undefined {
  const ref = endpoint.provider;
  if (ref === undefined) return undefined;
  const resolved = resolveProviderEndpoint(ref, providerIndex);
  return {
    plugin: ref.plugin,
    source: resolved?.provider.contribution.label ?? ref.provider,
    label: resolved?.item.label ?? ref.ref,
    ...(resolved?.item.badge ? { badge: resolved.item.badge } : {}),
    unresolved: resolved === undefined,
  };
}

/** Display label for an endpoint row: provider resource when bound, otherwise the target host. */
export function endpointDisplayLabel(endpoint: Upstream, providerIndex: EndpointProviderIndex = new Map()): string {
  const provider = providerPreview(endpoint, providerIndex);
  return provider ? provider.label : topologyTargetLabel(endpoint.target, false);
}

/** Searchable values for an endpoint row (label, subtitle, badge and raw ref included). */
export function endpointSearchValues(endpoint: Upstream, providerIndex: EndpointProviderIndex = new Map()): string[] {
  const ref = endpoint.provider;
  if (ref === undefined) return [endpoint.target, endpoint.description ?? ''];
  const resolved = resolveProviderEndpoint(ref, providerIndex);
  return [resolved?.item.label, resolved?.item.subtitle, resolved?.item.badge, ref.ref, ref.plugin].filter(
    (value): value is string => typeof value === 'string' && value.length > 0);
}

/** A display-only grouping of direct targets; configuration and endpoint identities are unchanged. */
export function summarizeServiceTargets(
  service: Partial<Service>, services: Service[] = [], runtime: RuntimeUpstreamsResponse | null = null, limit = 3,
  providerIndex: EndpointProviderIndex = new Map(),
): ServiceTargetPreviewSummary {
  const targets = [
    ...(service.endpoints ?? []).map((endpoint, index) => ({
      kind: 'endpoint' as const, endpoint, priority: endpoint.priority ?? 1, position: endpoint._position ?? index,
    })),
    ...(service.service_references ?? []).map(reference => ({
      kind: 'service' as const, reference, priority: reference.priority, position: reference.position,
    })),
  ].sort((a, b) => a.priority - b.priority || a.position - b.position);
  const groups = new Map<string, ServiceEndpointPreviewGroup>();
  const entries: ServiceTargetPreviewEntry[] = [];
  for (const target of targets) {
    if (target.kind === 'service') {
      const { reference } = target;
      const linked = services.find(item => item._uid === reference.service_id);
      const aggregate = linked && !reference.is_disabled ? getServiceHealthAggregate(linked, runtime, services) : null;
      entries.push({ kind: 'service', key: `service:${reference.id}`, serviceId: reference.service_id, name: linked?.name,
        state: reference.is_disabled ? 'disabled' : aggregate?.state ?? 'missing', aggregate });
      continue;
    }
    const { endpoint } = target;
    const provider = providerPreview(endpoint, providerIndex);
    const label = provider?.label ?? topologyTargetLabel(endpoint.target, false);
    const groupKey = provider ? `endpoint:${provider.plugin}/${label}` : `endpoint:${label}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { kind: 'endpoint', key: groupKey, target: label, state: 'disabled', count: 0,
        enabledCount: 0, disabledCount: 0, healthy: 0, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0,
        ...(provider ? { provider } : {}) };
      groups.set(groupKey, group);
      entries.push(group);
    }
    group.count++;
    if (endpoint.is_disabled) {
      group.disabledCount++;
      continue;
    }
    group.enabledCount++;
    const status = findRuntimeUpstream(runtime, service._uid ?? '', endpoint._uid)?.circuit_state;
    if (status === 'HEALTHY') group.healthy++;
    else if (status === 'HALF_OPEN') group.halfOpen++;
    else if (status === 'MIXED') group.mixed++;
    else if (status === 'UNHEALTHY') group.unhealthy++;
    else group.unknown++;
  }
  for (const group of groups.values()) {
    if (group.enabledCount === 0) continue;
    if (group.healthy === group.enabledCount) group.state = 'healthy';
    else if (group.healthy > 0 || group.halfOpen > 0) group.state = 'degraded';
    else if (group.mixed > 0) group.state = 'mixed';
    else if (group.unknown > 0) group.state = 'unknown';
    else group.state = 'unhealthy';
  }
  const items = entries.slice(0, Math.max(0, limit));
  return {
    items,
    totalGroups: entries.length,
    overflowGroups: entries.length - items.length,
    totalTargets: targets.length,
    overflowTargets: targets.length - items.reduce((count, entry) => count + (entry.kind === 'endpoint' ? entry.count : 1), 0),
  };
}

export function getRouteHealthAggregate(route: Partial<Route>, services: Service[] = [], runtime: RuntimeUpstreamsResponse | null = null): ServiceHealthAggregate {
  if (!route.service_references?.length && hasDirectResponseCapability(route) && !route.endpoints?.length) {
    return { total: 0, healthy: 0, halfOpen: 0, mixed: 0, unknown: 0, unhealthy: 0, disabled: 0, state: 'neutral' };
  }
  return getServiceHealthAggregate({_uid: route._uid, name: route.path, endpoints: route.endpoints, service_references: route.service_references}, runtime, services);
}

export function sortEndpointsForDisplay(endpoints: Upstream[]): Upstream[] {
  return sortBy(endpoints, (endpoint) => endpoint.priority ?? 1);
}

export function getEndpointPreview(endpoints: Upstream[] = [], limit = DEFAULT_PREVIEW_COUNT): EndpointPreview {
  const visibleCount = Math.max(0, limit);
  const items = sortEndpointsForDisplay(endpoints).slice(0, visibleCount).map((endpoint) => ({ ...endpoint }));

  return {
    items,
    overflowCount: Math.max(0, endpoints.length - visibleCount),
    total: endpoints.length,
  };
}

export function getRouteDisplayViewModel(route: Partial<Route>, services: Service[] = [], previewCount = DEFAULT_PREVIEW_COUNT) {
  const target = getRouteTargetSummary(route, services);
  const badges = getRouteFeatureBadges(route);
  const preview = getEndpointPreview(
    route.endpoints ?? [],
    previewCount
  );

  return {
    target,
    badges,
    preview,
  };
}
