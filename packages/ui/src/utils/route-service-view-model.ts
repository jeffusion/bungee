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

export interface RouteHealthBreakdown {
  readonly enabledCount: number;
  readonly disabledCount: number;
  readonly allEnabledHealthy: boolean;
  readonly segments: ReadonlyArray<{ readonly tone: 'ok' | 'danger' | 'warn' | 'disabled'; readonly count: number }>;
}

/** Orthogonal health bands for route filtering; every route belongs to exactly one band. */
export type RouteHealthBand = 'attention' | 'healthy' | 'standby';

export interface RouteHealthBandCounts {
  readonly total: number;
  readonly attention: number;
  readonly healthy: number;
  readonly standby: number;
  readonly missing: number;
  readonly unhealthy: number;
  readonly degraded: number;
}

export interface UpstreamFleetHealthSummary {
  readonly total: number;
  readonly enabled: number;
  readonly healthy: number;
  readonly unhealthy: number;
  readonly warning: number;
  readonly halfOpen: number;
  readonly mixed: number;
  readonly unknown: number;
  readonly disabled: number;
  readonly segments: ReadonlyArray<{ readonly tone: 'ok' | 'danger' | 'warn' | 'neutral'; readonly value: number }>;
}

export type RouteInspectorNodeState =
  | 'missing'
  | 'unhealthy'
  | 'halfOpen'
  | 'mixed'
  | 'unknown'
  | 'healthy'
  | 'disabled';

export interface RouteInspectorTargetNode {
  readonly kind: 'endpoint' | 'missing_service' | 'disabled_service';
  readonly key: string;
  readonly state: RouteInspectorNodeState;
  readonly label: string;
  readonly rawTarget?: string;
  readonly description?: string;
  readonly viaService?: string;
  readonly serviceId?: string;
  readonly provider?: EndpointPreviewProvider;
  readonly weight: number;
  readonly priority: number;
  readonly activeRequests: number | null;
  readonly lastUsedTime: number | null;
  readonly ownerUid: string;
  readonly endpointUid?: string;
  readonly order: number;
}

/** Classifies a route into one of three mutually exclusive, collectively exhaustive health bands. */
export function getRouteHealthBand(
  kind: RouteTargetSummaryKind,
  aggregate: Pick<ServiceHealthAggregate, 'state'>,
): RouteHealthBand {
  if (kind === 'missing_service') return 'attention';
  if (aggregate.state === 'unhealthy' || aggregate.state === 'degraded' || aggregate.state === 'mixed') {
    return 'attention';
  }
  if (aggregate.state === 'healthy') return 'healthy';
  return 'standby';
}

/** Summarizes route counts across orthogonal health bands with exact conservation (attention + healthy + standby === total). */
export function summarizeRouteHealthBands(
  items: ReadonlyArray<{ readonly targetKind: RouteTargetSummaryKind; readonly health: Pick<ServiceHealthAggregate, 'state'> }>,
): RouteHealthBandCounts {
  let attention = 0;
  let healthy = 0;
  let standby = 0;
  let missing = 0;
  let unhealthy = 0;
  let degraded = 0;

  for (const item of items) {
    const band = getRouteHealthBand(item.targetKind, item.health);
    if (band === 'attention') {
      attention++;
      if (item.targetKind === 'missing_service') missing++;
      else if (item.health.state === 'unhealthy') unhealthy++;
      else degraded++;
    } else if (band === 'healthy') {
      healthy++;
    } else {
      standby++;
    }
  }

  return {
    total: items.length,
    attention,
    healthy,
    standby,
    missing,
    unhealthy,
    degraded,
  };
}

/**
 * Aggregates deduplicated physical upstream endpoints reachable from all routes.
 * A physical endpoint reachable via both enabled and disabled paths counts as enabled.
 */
export function summarizeUpstreamFleet(
  routes: readonly Route[],
  services: readonly Service[] = [],
  runtime: RuntimeUpstreamsResponse | null = null,
): UpstreamFleetHealthSummary {
  const servicesById = new Map(services.map(service => [service._uid, service]));
  const physicalEndpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined; enabled: boolean }>();

  const collect = (
    owner: Partial<Pick<Route, '_uid' | 'endpoints' | 'service_references'>>,
    inheritedDisabled: boolean,
    visitingServices: Set<string>,
  ) => {
    const ownerUid = owner._uid ?? '';
    (owner.endpoints ?? []).forEach((endpoint, index) => {
      const endpointIdentity = endpoint._uid ?? `${endpoint.target}#${index}`;
      const key = JSON.stringify([ownerUid, endpointIdentity]);
      const isEnabled = !inheritedDisabled && !endpoint.is_disabled;
      const existing = physicalEndpoints.get(key);
      if (existing) {
        if (isEnabled) existing.enabled = true;
      } else {
        physicalEndpoints.set(key, { ownerUid, endpointUid: endpoint._uid, enabled: isEnabled });
      }
    });

    for (const reference of owner.service_references ?? []) {
      if (visitingServices.has(reference.service_id)) continue;
      const service = servicesById.get(reference.service_id);
      if (!service) continue;
      const nextVisiting = new Set(visitingServices);
      nextVisiting.add(reference.service_id);
      collect(service, inheritedDisabled || Boolean(reference.is_disabled), nextVisiting);
    }
  };

  for (const route of routes) {
    collect(route, false, new Set());
  }

  let enabled = 0;
  let healthy = 0;
  let unhealthy = 0;
  let halfOpen = 0;
  let mixed = 0;
  let unknown = 0;
  let disabled = 0;

  for (const entry of physicalEndpoints.values()) {
    if (!entry.enabled) {
      disabled++;
      continue;
    }
    enabled++;
    const circuit = findRuntimeUpstream(runtime, entry.ownerUid, entry.endpointUid)?.circuit_state ?? 'UNKNOWN';
    if (circuit === 'HEALTHY') healthy++;
    else if (circuit === 'UNHEALTHY') unhealthy++;
    else if (circuit === 'HALF_OPEN') halfOpen++;
    else if (circuit === 'MIXED') mixed++;
    else unknown++;
  }

  const warning = halfOpen + mixed + unknown;
  const total = enabled + disabled;
  const segments = [
    { tone: 'ok' as const, value: healthy },
    { tone: 'danger' as const, value: unhealthy },
    { tone: 'warn' as const, value: warning },
    { tone: 'neutral' as const, value: disabled },
  ].filter(segment => segment.value > 0);

  return {
    total,
    enabled,
    healthy,
    unhealthy,
    warning,
    halfOpen,
    mixed,
    unknown,
    disabled,
    segments,
  };
}

const inspectorStateRank: Record<RouteInspectorNodeState, number> = {
  missing: 0,
  unhealthy: 1,
  halfOpen: 2,
  mixed: 2,
  unknown: 3,
  healthy: 4,
  disabled: 5,
};

/**
 * Resolves a route's physical upstream targets (plus missing/disabled service markers)
 * sorted by operational priority: missing → fault → degraded/warn → unknown → active healthy → idle healthy → disabled.
 */
export function collectRouteInspectorTargets(
  route: Partial<Route>,
  services: readonly Service[] = [],
  runtime: RuntimeUpstreamsResponse | null = null,
  providerIndex: EndpointProviderIndex = new Map(),
): RouteInspectorTargetNode[] {
  const servicesById = new Map(services.map(service => [service._uid, service]));
  const nodes: RouteInspectorTargetNode[] = [];
  const seenEndpoints = new Set<string>();
  let order = 0;

  const visit = (
    owner: Partial<Pick<Route, '_uid' | 'endpoints' | 'service_references'>>,
    inheritedDisabled: boolean,
    viaService: string | undefined,
    visitingServices: Set<string>,
  ) => {
    const ownerUid = owner._uid ?? '';
    const directTargets = [
      ...(owner.endpoints ?? []).map((endpoint, index) => ({
        kind: 'endpoint' as const,
        endpoint,
        index,
        priority: endpoint.priority ?? 1,
        position: endpoint._position ?? index,
      })),
      ...(owner.service_references ?? []).map(reference => ({
        kind: 'service' as const,
        reference,
        priority: reference.priority,
        position: reference.position,
      })),
    ].sort((a, b) => a.priority - b.priority || a.position - b.position);

    for (const entry of directTargets) {
      if (entry.kind === 'endpoint') {
        const { endpoint, index } = entry;
        const endpointIdentity = endpoint._uid ?? `${endpoint.target}#${index}`;
        const dedupeKey = JSON.stringify([ownerUid, endpointIdentity, viaService ?? '']);
        if (seenEndpoints.has(dedupeKey)) continue;
        seenEndpoints.add(dedupeKey);

        const isDisabled = inheritedDisabled || Boolean(endpoint.is_disabled);
        const obs = isDisabled ? undefined : findRuntimeUpstream(runtime, ownerUid, endpoint._uid);
        const circuit = obs?.circuit_state ?? 'UNKNOWN';
        const state: RouteInspectorNodeState = isDisabled
          ? 'disabled'
          : circuit === 'HEALTHY'
            ? 'healthy'
            : circuit === 'UNHEALTHY'
              ? 'unhealthy'
              : circuit === 'HALF_OPEN'
                ? 'halfOpen'
                : circuit === 'MIXED'
                  ? 'mixed'
                  : 'unknown';
        const provider = providerPreview(endpoint, providerIndex);
        const label = provider?.label ?? topologyTargetLabel(endpoint.target, false);

        nodes.push({
          kind: 'endpoint',
          key: `ep:${ownerUid}:${endpointIdentity}:${viaService ?? 'direct'}`,
          state,
          label,
          rawTarget: endpoint.target,
          description: endpoint.description,
          ...(viaService ? { viaService } : {}),
          ...(provider ? { provider } : {}),
          weight: endpoint.weight ?? 100,
          priority: entry.priority,
          activeRequests: !isDisabled && runtime?.availability === 'complete' ? (obs?.active_request_count ?? null) : null,
          lastUsedTime: obs?.last_used_time ?? null,
          ownerUid,
          endpointUid: endpoint._uid,
          order: order++,
        });
      } else {
        const { reference } = entry;
        const linked = servicesById.get(reference.service_id);
        if (!linked) {
          nodes.push({
            kind: 'missing_service',
            key: `missing:${reference.id}`,
            state: reference.is_disabled ? 'disabled' : 'missing',
            label: reference.service_id,
            serviceId: reference.service_id,
            weight: reference.weight ?? 100,
            priority: reference.priority,
            activeRequests: null,
            lastUsedTime: null,
            ownerUid,
            order: order++,
          });
          continue;
        }
        if (visitingServices.has(reference.service_id)) continue;
        const nextVisiting = new Set(visitingServices);
        nextVisiting.add(reference.service_id);
        const serviceLabel = viaService ? `${viaService} / ${linked.name}` : linked.name;
        const beforeCount = nodes.length;
        visit(linked, inheritedDisabled || Boolean(reference.is_disabled), serviceLabel, nextVisiting);
        if (nodes.length === beforeCount && reference.is_disabled) {
          nodes.push({
            kind: 'disabled_service',
            key: `disabled-svc:${reference.id}`,
            state: 'disabled',
            label: linked.name,
            serviceId: reference.service_id,
            weight: reference.weight ?? 100,
            priority: reference.priority,
            activeRequests: null,
            lastUsedTime: null,
            ownerUid,
            order: order++,
          });
        }
      }
    }
  };

  visit(route, false, undefined, new Set());

  return nodes.sort((a, b) => {
    const rankDiff = inspectorStateRank[a.state] - inspectorStateRank[b.state];
    if (rankDiff !== 0) return rankDiff;
    if (a.state === 'healthy' && b.state === 'healthy') {
      const aActive = a.activeRequests ?? 0;
      const bActive = b.activeRequests ?? 0;
      if (aActive !== bActive) return bActive - aActive;
    }
    return a.order - b.order;
  });
}

/** Separates enabled upstream health from manually disabled endpoints so disabled items are never read as faults. */
export function getRouteHealthBreakdown(kind: RouteTargetSummaryKind, aggregate: ServiceHealthAggregate): RouteHealthBreakdown {
  const enabledCount = Math.max(0, aggregate.total - aggregate.disabled);
  if (kind === 'direct_response' || kind === 'missing_service' || kind === 'empty' || aggregate.total === 0) {
    return { enabledCount: 0, disabledCount: aggregate.disabled, allEnabledHealthy: false, segments: [] };
  }
  const warningCount = aggregate.halfOpen + aggregate.mixed + aggregate.unknown;
  const segments = [
    { tone: 'ok' as const, count: aggregate.healthy },
    { tone: 'danger' as const, count: aggregate.unhealthy },
    { tone: 'warn' as const, count: warningCount },
    { tone: 'disabled' as const, count: aggregate.disabled },
  ].filter(segment => segment.count > 0);
  return {
    enabledCount,
    disabledCount: aggregate.disabled,
    allEnabledHealthy: enabledCount > 0 && aggregate.healthy === enabledCount && aggregate.state === 'healthy',
    segments,
  };
}

/** Indexes routes referencing each service ID so shared services and upstream activity attribution stay explicit. */
export function buildServiceRouteShareMap(routes: readonly Route[]): ReadonlyMap<string, readonly Route[]> {
  const map = new Map<string, Route[]>();
  for (const route of routes) {
    const seen = new Set<string>();
    for (const reference of route.service_references ?? []) {
      if (reference.is_disabled || seen.has(reference.service_id)) continue;
      seen.add(reference.service_id);
      const list = map.get(reference.service_id);
      if (list) list.push(route);
      else map.set(reference.service_id, [route]);
    }
  }
  return map;
}

export function getSharedRoutePeers(route: Partial<Route>, shareMap: ReadonlyMap<string, readonly Route[]>): Route[] {
  const peers = new Map<string, Route>();
  for (const reference of route.service_references ?? []) {
    if (reference.is_disabled) continue;
    for (const candidate of shareMap.get(reference.service_id) ?? []) {
      if (candidate.path !== route.path) peers.set(candidate.path, candidate);
    }
  }
  return [...peers.values()];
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

export type ServiceNodeCellState =
  | 'healthy'
  | 'unhealthy'
  | 'halfOpen'
  | 'mixed'
  | 'unknown'
  | 'disabled'
  | 'missing';

export interface ServiceNodeCell {
  readonly kind: 'endpoint' | 'service';
  readonly key: string;
  readonly state: ServiceNodeCellState;
  readonly label: string;
  readonly rawTarget?: string;
  readonly description?: string;
  readonly serviceId?: string;
  readonly provider?: EndpointPreviewProvider;
  readonly priority: number;
  readonly weight: number;
  readonly activeRequests: number | null;
  readonly lastUsedTime: number | null;
  readonly ownerUid: string;
  readonly endpointUid?: string;
  readonly childSummary: ServiceHealthAggregate | null;
}

export interface ServicePriorityGroup {
  readonly priority: number;
  readonly cells: readonly ServiceNodeCell[];
}

function stripHttpProtocol(value: string): string {
  return value.replace(/^https?:\/\//i, '');
}

function mapChildHealthToCellState(aggregate: ServiceHealthAggregate): ServiceNodeCellState {
  if (aggregate.state === 'healthy') return 'healthy';
  if (aggregate.state === 'unhealthy') return 'unhealthy';
  if (aggregate.state === 'mixed') return 'mixed';
  if (aggregate.state === 'degraded') {
    return aggregate.halfOpen > 0 && aggregate.unhealthy === 0 ? 'halfOpen' : 'mixed';
  }
  if (aggregate.state === 'neutral') return 'disabled';
  return 'unknown';
}

/**
 * Collects a service's direct physical endpoints and direct child service references
 * ordered by (priority asc, position asc) for LED matrix rendering and priority inspection.
 */
export function collectServiceNodeCells(
  service: Partial<Service>,
  services: readonly Service[] = [],
  runtime: RuntimeUpstreamsResponse | null = null,
  providerIndex: EndpointProviderIndex = new Map(),
): ServiceNodeCell[] {
  const ownerUid = service._uid ?? '';
  const servicesById = new Map(services.map(item => [item._uid, item]));
  const directTargets = [
    ...(service.endpoints ?? []).map((endpoint, index) => ({
      kind: 'endpoint' as const,
      endpoint,
      index,
      priority: endpoint.priority ?? 1,
      position: endpoint._position ?? index,
    })),
    ...(service.service_references ?? []).map(reference => ({
      kind: 'service' as const,
      reference,
      priority: reference.priority,
      position: reference.position,
    })),
  ].sort((a, b) => a.priority - b.priority || a.position - b.position);

  const cells: ServiceNodeCell[] = [];
  for (const entry of directTargets) {
    if (entry.kind === 'endpoint') {
      const { endpoint, index, priority } = entry;
      const endpointIdentity = endpoint._uid ?? `${endpoint.target}#${index}`;
      const isDisabled = Boolean(endpoint.is_disabled);
      const obs = isDisabled ? undefined : findRuntimeUpstream(runtime, ownerUid, endpoint._uid);
      const circuit = obs?.circuit_state ?? 'UNKNOWN';
      const state: ServiceNodeCellState = isDisabled
        ? 'disabled'
        : circuit === 'HEALTHY'
          ? 'healthy'
          : circuit === 'UNHEALTHY'
            ? 'unhealthy'
            : circuit === 'HALF_OPEN'
              ? 'halfOpen'
              : circuit === 'MIXED'
                ? 'mixed'
                : 'unknown';
      const provider = providerPreview(endpoint, providerIndex);
      const sanitizedTarget = topologyTargetLabel(endpoint.target, false);
      const label = provider ? provider.label : stripHttpProtocol(sanitizedTarget);

      cells.push({
        kind: 'endpoint',
        key: `ep:${ownerUid}:${endpointIdentity}`,
        state,
        label,
        ...(provider ? {} : { rawTarget: sanitizedTarget }),
        ...(endpoint.description ? { description: endpoint.description } : {}),
        ...(provider ? { provider } : {}),
        priority,
        weight: endpoint.weight ?? 100,
        activeRequests: !isDisabled && runtime?.availability === 'complete' ? (obs?.active_request_count ?? null) : null,
        lastUsedTime: !isDisabled ? (obs?.last_used_time ?? null) : null,
        ownerUid,
        endpointUid: endpoint._uid,
        childSummary: null,
      });
    } else {
      const { reference, priority } = entry;
      const linked = servicesById.get(reference.service_id);
      const isDisabled = Boolean(reference.is_disabled);
      const childSummary = linked && !isDisabled ? getServiceHealthAggregate(linked, runtime, [...services]) : null;
      const state: ServiceNodeCellState = isDisabled
        ? 'disabled'
        : !linked
          ? 'missing'
          : mapChildHealthToCellState(childSummary!);

      cells.push({
        kind: 'service',
        key: `svc:${reference.id}`,
        state,
        label: linked?.name ?? reference.service_id,
        serviceId: reference.service_id,
        priority,
        weight: reference.weight ?? 100,
        activeRequests: null,
        lastUsedTime: null,
        ownerUid,
        childSummary,
      });
    }
  }

  return cells;
}

/** Groups service node cells by ascending priority (P1, P2, P3, ...), preserving intra-tier order. */
export function groupServiceNodesByPriority(cells: readonly ServiceNodeCell[]): ServicePriorityGroup[] {
  const byPriority = new Map<number, ServiceNodeCell[]>();
  for (const cell of cells) {
    const bucket = byPriority.get(cell.priority);
    if (bucket) bucket.push(cell);
    else byPriority.set(cell.priority, [cell]);
  }
  return [...byPriority.entries()]
    .sort(([a], [b]) => a - b)
    .map(([priority, groupCells]) => ({ priority, cells: groupCells }));
}

/** Detects whether a service has any enabled direct child service reference pointing to a missing service. */
export function hasMissingChildService(service: Partial<Service>, services: readonly Service[] = []): boolean {
  const references = service.service_references;
  if (!references?.length) return false;
  const serviceIds = new Set(services.map(item => item._uid).filter((id): id is string => Boolean(id)));
  return references.some(reference => !reference.is_disabled && !serviceIds.has(reference.service_id));
}

/**
 * Aggregates deduplicated direct physical endpoints across all services by (service._uid, endpoint._uid).
 * Disabled endpoints are counted separately so they are never mixed into enabled health denominators.
 */
export function summarizeServicePoolFleet(
  services: readonly Service[],
  runtime: RuntimeUpstreamsResponse | null = null,
): UpstreamFleetHealthSummary {
  const physicalEndpoints = new Map<string, { ownerUid: string; endpointUid: string | undefined; enabled: boolean }>();

  for (const service of services) {
    const ownerUid = service._uid ?? '';
    (service.endpoints ?? []).forEach((endpoint, index) => {
      const endpointIdentity = endpoint._uid ?? `${endpoint.target}#${index}`;
      const key = JSON.stringify([ownerUid, endpointIdentity]);
      const isEnabled = !endpoint.is_disabled;
      const existing = physicalEndpoints.get(key);
      if (existing) {
        if (isEnabled) existing.enabled = true;
      } else {
        physicalEndpoints.set(key, { ownerUid, endpointUid: endpoint._uid, enabled: isEnabled });
      }
    });
  }

  let enabled = 0;
  let healthy = 0;
  let unhealthy = 0;
  let halfOpen = 0;
  let mixed = 0;
  let unknown = 0;
  let disabled = 0;

  for (const entry of physicalEndpoints.values()) {
    if (!entry.enabled) {
      disabled++;
      continue;
    }
    enabled++;
    const circuit = findRuntimeUpstream(runtime, entry.ownerUid, entry.endpointUid)?.circuit_state ?? 'UNKNOWN';
    if (circuit === 'HEALTHY') healthy++;
    else if (circuit === 'UNHEALTHY') unhealthy++;
    else if (circuit === 'HALF_OPEN') halfOpen++;
    else if (circuit === 'MIXED') mixed++;
    else unknown++;
  }

  const warning = halfOpen + mixed + unknown;
  const total = enabled + disabled;
  const segments = [
    { tone: 'ok' as const, value: healthy },
    { tone: 'danger' as const, value: unhealthy },
    { tone: 'warn' as const, value: warning },
    { tone: 'neutral' as const, value: disabled },
  ].filter(segment => segment.value > 0);

  return {
    total,
    enabled,
    healthy,
    unhealthy,
    warning,
    halfOpen,
    mixed,
    unknown,
    disabled,
    segments,
  };
}
