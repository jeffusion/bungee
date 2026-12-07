import type { ConfigurationRoute, PluginBinding } from '@jeffusion/bungee-types';
import type { AgyModelBinding } from './model-bindings';

export const AGY_ROUTER_PLUGIN = 'agy-router';

export interface AgyRouteBinding {
  id: string;
  path: string;
  binding: { id: string; enabled: boolean; models: AgyModelBinding[] } | null;
  cloudCodeOrigin: boolean;
  usesServiceReference: boolean;
  upstreamTargets: string[];
}

export class AgyRouteConflictError extends Error {}

export function isCloudCodeOriginUrl(rawUrl: string): boolean {
  try {
    const { protocol, port, hostname } = new URL(rawUrl);
    return (protocol === 'https:' && !port && (hostname === 'cloudcode-pa.googleapis.com' || hostname === 'daily-cloudcode-pa.googleapis.com'))
      || (protocol === 'http:' && (hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)));
  } catch {
    return false;
  }
}

export function projectAgyRoute(route: ConfigurationRoute): AgyRouteBinding {
  const binding = route.plugins.find(plugin => plugin.name === AGY_ROUTER_PLUGIN);
  const models = binding?.options?.models;
  const upstreamTargets = route.endpoints?.map(endpoint => endpoint.target) ?? [];
  return {
    id: route.id,
    path: route.path,
    binding: binding ? { id: binding.id, enabled: binding.enabled, models: Array.isArray(models) ? models as AgyModelBinding[] : [] } : null,
    cloudCodeOrigin: upstreamTargets.some(isCloudCodeOriginUrl),
    usesServiceReference: Boolean(route.service_references?.length),
    upstreamTargets,
  };
}

export function agyRouteBindingStatus({ binding }: AgyRouteBinding) {
  if (!binding) return 'unconfigured';
  if (binding.enabled) return 'configured';
  return binding.models.length === 0 ? 'pending' : 'disabled';
}

export function selectInitialAgyRouteId(routes: readonly AgyRouteBinding[], currentId?: string): string {
  if (currentId && routes.some(route => route.id === currentId)) return currentId;
  return (routes.find(route => route.binding) ?? routes.find(route => route.cloudCodeOrigin) ?? routes[0])?.id ?? '';
}

export function applyAgyRouteBinding(route: ConfigurationRoute, models: AgyModelBinding[] | null, newBindingId: string): ConfigurationRoute {
  const matches = route.plugins.filter(plugin => plugin.name === AGY_ROUTER_PLUGIN);
  if (matches.length > 1) throw new AgyRouteConflictError();
  const existing = matches[0];
  if (models === null) {
    return existing ? { ...route, plugins: route.plugins.filter(plugin => plugin !== existing) } : route;
  }
  const replacement: PluginBinding = {
    name: AGY_ROUTER_PLUGIN,
    id: existing?.id ?? newBindingId,
    position: existing?.position ?? route.plugins.reduce((max, plugin) => Math.max(max, plugin.position), -1) + 1,
    enabled: true,
    options: { ...existing?.options, models },
  };
  return { ...route, plugins: existing ? route.plugins.map(plugin => plugin === existing ? replacement : plugin) : [...route.plugins, replacement] };
}
