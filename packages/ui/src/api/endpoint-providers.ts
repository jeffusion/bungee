import type { EndpointProviderRef, LogicalConfiguration } from '@jeffusion/bungee-types';
import { v4 as uuidv4 } from 'uuid';
import { requestPluginControl } from './client';
import { PluginsAPI, type EndpointProviderContribution, type Plugin } from './plugins';
import type { EditorUpstream } from './config-adapters';

/** A plugin contribution that supplies endpoints the host may attach to routes and services. */
export interface EndpointProvider {
  readonly plugin: Plugin;
  readonly contribution: EndpointProviderContribution;
}

export type EndpointProviderItemStatus = 'active' | 'disabled' | 'reauth_required' | 'unavailable';

/** One resource a provider exposes; `ref` is opaque to the host. */
export interface EndpointProviderItem {
  readonly ref: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly profile: string;
  readonly available: boolean;
  readonly status?: EndpointProviderItemStatus;
  readonly reason?: string;
}

export type EndpointProviderIndexEntry = { readonly provider: EndpointProvider; readonly item: EndpointProviderItem };
/** Resolved provider resources keyed by `plugin/provider/ref`. */
export type EndpointProviderIndex = ReadonlyMap<string, EndpointProviderIndexEntry>;

export function providerKey(plugin: string, provider: string, ref: string): string {
  return `${plugin}/${provider}/${ref}`;
}

export function endpointProviderKey(ref: EndpointProviderRef): string {
  return providerKey(ref.plugin, ref.provider, ref.ref);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value && !url.username && !url.password;
  } catch { return false; }
}

export function listEndpointProviders(options: { enabledOnly?: boolean } = {}): Promise<EndpointProvider[]> {
  const enabledOnly = options.enabledOnly ?? false;
  return PluginsAPI.list().then(plugins => plugins.flatMap(plugin => {
    if (enabledOnly && !plugin.enabled) return [];
    const contributions = plugin.metadata?.contributes?.endpointProviders ?? [];
    return contributions
      .filter((contribution): contribution is EndpointProviderContribution => isRecord(contribution)
        && typeof contribution.id === 'string' && contribution.id.length > 0
        && typeof contribution.label === 'string'
        && typeof contribution.listEndpoints === 'string'
        && isRecord(contribution.profiles) && Object.values(contribution.profiles).every(isRecord))
      .map(contribution => ({ plugin, contribution }));
  }));
}

/** The single control GET endpoint the manifest declares for listing this provider's resources. */
export function providerListEndpoint(provider: EndpointProvider): { method: 'GET'; path: string } {
  const matches = provider.plugin.metadata?.contributes?.api?.filter(endpoint =>
    endpoint.handler === provider.contribution.listEndpoints && endpoint.execution === 'control' && endpoint.methods.includes('GET')) ?? [];
  if (matches.length !== 1) throw new Error('endpoint provider list declaration is unavailable');
  return { method: 'GET', path: matches[0]!.path };
}

export async function listProviderEndpoints(provider: EndpointProvider, signal?: AbortSignal): Promise<EndpointProviderItem[]> {
  if (!provider.plugin.enabled) throw new Error('endpoint provider plugin is disabled');
  const endpoint = providerListEndpoint(provider);
  const response = await requestPluginControl<{ items?: unknown }>(provider.plugin.name, endpoint.path, endpoint.method, undefined, signal);
  if (!isRecord(response) || !Array.isArray(response.items)) throw new Error('endpoint provider response is invalid');
  const profiles = provider.contribution.profiles;
  return response.items.flatMap(item => {
    if (!isRecord(item) || typeof item.ref !== 'string' || !item.ref || item.ref.length > 128
      || typeof item.label !== 'string' || !item.label
      || typeof item.profile !== 'string' || !(item.profile in profiles)
      || typeof item.available !== 'boolean') return [];
    return [{
      ref: item.ref,
      label: item.label,
      ...(typeof item.subtitle === 'string' && item.subtitle ? { subtitle: item.subtitle } : {}),
      ...(typeof item.badge === 'string' && item.badge ? { badge: item.badge } : {}),
      profile: item.profile,
      available: item.available,
      ...(item.status === 'active' || item.status === 'disabled' || item.status === 'reauth_required' || item.status === 'unavailable' ? { status: item.status } : {}),
      ...(typeof item.reason === 'string' && item.reason ? { reason: item.reason } : {}),
    } satisfies EndpointProviderItem];
  });
}

/** A new editor endpoint bound to a provider resource; the profile origin is the only allowed target. */
export function createProviderEndpoint(
  provider: EndpointProvider,
  item: EndpointProviderItem,
  defaults: { weight?: number; priority?: number; position?: number } = {},
): EditorUpstream {
  const origin = provider.contribution.profiles[item.profile]?.origin;
  if (!validOrigin(origin)) throw new Error('endpoint provider profile origin is invalid');
  return {
    _uid: uuidv4(),
    ...(defaults.position === undefined ? {} : { _position: defaults.position }),
    target: origin,
    provider: Object.freeze({ plugin: provider.plugin.name, provider: provider.contribution.id, profile: item.profile, ref: item.ref }),
    weight: defaults.weight ?? 100,
    priority: defaults.priority ?? 1,
    request: {},
    response: {},
    plugins: [],
  };
}

/** Current configuration references; never a claim about live worker usage. */
export function providerResourceReferences(logical: LogicalConfiguration, plugin: string, ref: string) {
  const uses = (endpoints: readonly { provider?: EndpointProviderRef }[] | undefined) =>
    (endpoints ?? []).some(endpoint => endpoint.provider?.plugin === plugin && endpoint.provider.ref === ref);
  const services = logical.services.filter(service => uses(service.endpoints));
  const ids = new Set(services.map(service => service.id));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const service of logical.services) {
      if (!ids.has(service.id) && service.service_references?.some(reference => ids.has(reference.service_id))) {
        ids.add(service.id);
        services.push(service);
        expanded = true;
      }
    }
  }
  const routes = logical.routes.filter(route => uses('endpoints' in route ? route.endpoints : undefined)
    || route.service_references?.some(reference => ids.has(reference.service_id)));
  return {
    services: services.map(({ id, name }) => ({ id, name })),
    routes: routes.map(({ id, path }) => ({ id, path })),
    runtime: 'unknown' as const,
  };
}

export function providerManageHref(provider: EndpointProvider): string | null {
  const path = provider.contribution.managePath;
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  return `#/plugins/${encodeURIComponent(provider.plugin.name)}${path}`;
}

/** Fetches every enabled provider once; one failing provider never blocks the others. */
export async function loadProviderEndpointIndex(providers: readonly EndpointProvider[], signal?: AbortSignal): Promise<EndpointProviderIndex> {
  const entries = await Promise.all(providers.filter(provider => provider.plugin.enabled).map(async provider => {
    try {
      const items = await listProviderEndpoints(provider, signal);
      return items.map(item => [providerKey(provider.plugin.name, provider.contribution.id, item.ref), { provider, item }] as const);
    } catch { return [] as const; }
  }));
  return new Map(entries.flat());
}

export function resolveProviderEndpoint(ref: EndpointProviderRef, index?: EndpointProviderIndex): EndpointProviderIndexEntry | undefined {
  return index?.get(endpointProviderKey(ref));
}
