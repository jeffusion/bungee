import type { ConfigurationUpstream, PluginConfigUpdatePolicy, Sha256Digest } from '@jeffusion/bungee-types';
import { canonicalJsonEquals } from '../config-storage/content-hash';
import type { RepositorySnapshot } from '../config-storage/repository-types';
import { validateDigest } from '../config-storage/repository-validation';

export type HotSwapIneligibilityReason =
  | 'catalog_hash_changed'
  | 'data_policy_unverified'
  | 'data_policy_changed'
  | 'plugin_activations_changed'
  | 'active_plugin_requires_cold_swap'
  | 'global_config_changed'
  | 'unknown_field_present'
  | 'plugin_binding_or_scope_changed'
  | 'managed_upstream_changed'
  | 'route_auth_changed'
  | 'route_policy_requires_cold_swap'
  | 'topology_changed';

export type HotSwapEligibilityResult =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: HotSwapIneligibilityReason };

export type HotSwapEligibilityContext = {
  readonly currentCatalogHash: Sha256Digest;
  readonly candidateCatalogHash: Sha256Digest;
  readonly currentDataPolicyHash?: Sha256Digest;
  readonly candidateDataPolicyHash?: Sha256Digest;
  /** Declared update policy per plugin; an omitted plugin or `static` declaration forces replacement. */
  readonly pluginUpdatePolicies?: ReadonlyMap<string, PluginConfigUpdatePolicy>;
};

const KNOWN_AGGREGATE_KEYS = new Set(['logical_configuration', 'plugin_activations']);
const KNOWN_LOGICAL_KEYS = new Set(['services', 'routes', 'plugins', 'websocket_max_connections',
  'websocket_max_message_bytes', 'log_level', 'body_parser_limit', 'auth', 'logging', 'publication']);
const KNOWN_SERVICE_KEYS = new Set(['id', 'position', 'name', 'endpoints', 'service_references', 'plugins',
  'health_check', 'failover', 'load_balancing']);
const KNOWN_ROUTE_KEYS = new Set(['id', 'position', 'path', 'service_references', 'load_balancing', 'failover',
  'endpoints', 'path_rewrite', 'auth', 'plugins', 'timeouts', 'websocket', 'rate_limit', 'cors', 'response_rules',
  'direct_response', 'redirect', 'retry', 'request', 'response']);
const KNOWN_ENDPOINT_KEYS = new Set(['id', 'position', 'target', 'weight', 'priority', 'is_disabled',
  'description', 'condition', 'request', 'response', 'managedBy', 'plugins']);
const COLD_ROUTE_POLICIES = ['websocket', 'rate_limit', 'cors', 'response_rules', 'direct_response', 'redirect'] as const;

function hasUnknownKey(value: object, known: ReadonlySet<string>): boolean {
  return Object.keys(value).some(key => !known.has(key));
}

function sameIdentities<T extends { readonly id: string }>(current: readonly T[], candidate: readonly T[]): ReadonlyMap<string, T> | null {
  if (current.length !== candidate.length) return null;
  const currentIds = new Set(current.map(item => item.id));
  const byId = new Map(candidate.map(item => [item.id, item]));
  return currentIds.size === current.length && byId.size === candidate.length && [...currentIds].every(id => byId.has(id))
    ? byId : null;
}

function endpointChange(
  current: readonly ConfigurationUpstream[] | undefined,
  candidate: readonly ConfigurationUpstream[] | undefined,
): HotSwapIneligibilityReason | undefined {
  if (current === undefined || candidate === undefined) return current === candidate ? undefined : 'topology_changed';
  const byId = sameIdentities(current, candidate);
  if (byId === null) return 'topology_changed';
  for (const endpoint of current) {
    const next = byId.get(endpoint.id)!;
    if (canonicalJsonEquals(endpoint, next)) continue;
    if (endpoint.managedBy !== undefined || next.managedBy !== undefined) return 'managed_upstream_changed';
    // Enabling or disabling an endpoint can create or remove its reachable plugin scope.
    if (endpoint.plugins.length > 0 || next.plugins.length > 0) return 'plugin_binding_or_scope_changed';
  }
}

function reject(reason: HotSwapIneligibilityReason): HotSwapEligibilityResult {
  return { eligible: false, reason };
}

/** Classifies compiled, authenticated snapshots; the caller must establish current serving and policy identity. */
export function classifyHotSwapEligibility(
  current: RepositorySnapshot, candidate: RepositorySnapshot, context: HotSwapEligibilityContext,
): HotSwapEligibilityResult {
  const { currentCatalogHash, candidateCatalogHash, currentDataPolicyHash, candidateDataPolicyHash } = context;
  if (!validateDigest(currentCatalogHash) || !validateDigest(candidateCatalogHash) || currentCatalogHash !== candidateCatalogHash) {
    return reject('catalog_hash_changed');
  }
  if (currentDataPolicyHash === undefined || candidateDataPolicyHash === undefined
    || !validateDigest(currentDataPolicyHash) || !validateDigest(candidateDataPolicyHash)) return reject('data_policy_unverified');
  if (currentDataPolicyHash !== candidateDataPolicyHash) return reject('data_policy_changed');

  const left = current.aggregate.logical_configuration;
  const right = candidate.aggregate.logical_configuration;
  if (hasUnknownKey(current.aggregate, KNOWN_AGGREGATE_KEYS) || hasUnknownKey(candidate.aggregate, KNOWN_AGGREGATE_KEYS)
    || hasUnknownKey(left, KNOWN_LOGICAL_KEYS) || hasUnknownKey(right, KNOWN_LOGICAL_KEYS)) return reject('unknown_field_present');

  const byName = (a: { plugin_name: string }, b: { plugin_name: string }) => a.plugin_name.localeCompare(b.plugin_name);
  if (!canonicalJsonEquals([...current.aggregate.plugin_activations].sort(byName), [...candidate.aggregate.plugin_activations].sort(byName))) {
    return reject('plugin_activations_changed');
  }
  if (current.aggregate.plugin_activations.some(({ plugin_name }) =>
    context.pluginUpdatePolicies?.get(plugin_name) !== 'dynamic')) {
    return reject('active_plugin_requires_cold_swap');
  }

  const { services: currentServices, routes: currentRoutes, plugins: currentPlugins, ...currentGlobals } = left;
  const { services: candidateServices, routes: candidateRoutes, plugins: candidatePlugins, ...candidateGlobals } = right;
  if (!canonicalJsonEquals(currentPlugins, candidatePlugins)) return reject('plugin_binding_or_scope_changed');
  if (!canonicalJsonEquals(currentGlobals, candidateGlobals)) return reject('global_config_changed');
  for (const side of [left, right]) {
    if (side.services.some(service => hasUnknownKey(service, KNOWN_SERVICE_KEYS))
      || side.routes.some(route => hasUnknownKey(route, KNOWN_ROUTE_KEYS))
      || [...side.services, ...side.routes].some(owner => owner.endpoints?.some(endpoint => hasUnknownKey(endpoint, KNOWN_ENDPOINT_KEYS)))) {
      return reject('unknown_field_present');
    }
  }

  const services = sameIdentities(currentServices, candidateServices);
  if (services === null) return reject('topology_changed');
  for (const service of currentServices) {
    const next = services.get(service.id)!;
    if (!canonicalJsonEquals(service.plugins, next.plugins)) return reject('plugin_binding_or_scope_changed');
    if (!canonicalJsonEquals(service.service_references, next.service_references)) return reject('topology_changed');
    const reason = endpointChange(service.endpoints, next.endpoints);
    if (reason !== undefined) return reject(reason);
  }

  const routes = sameIdentities(currentRoutes, candidateRoutes);
  if (routes === null) return reject('topology_changed');
  for (const route of currentRoutes) {
    const next = routes.get(route.id)!;
    // Routing uses the first matching prefix, so position can change which protections apply.
    if (route.path !== next.path || route.position !== next.position) return reject('topology_changed');
    if (!canonicalJsonEquals(route.auth, next.auth)) return reject('route_auth_changed');
    if (!canonicalJsonEquals(route.plugins, next.plugins)) return reject('plugin_binding_or_scope_changed');
    if (!canonicalJsonEquals(route.service_references, next.service_references)) return reject('topology_changed');
    if (COLD_ROUTE_POLICIES.some(key => !canonicalJsonEquals(route[key], next[key]))) return reject('route_policy_requires_cold_swap');
    const reason = endpointChange(route.endpoints, next.endpoints);
    if (reason !== undefined) return reject(reason);
  }
  return { eligible: true };
}
