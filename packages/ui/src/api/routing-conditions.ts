import { PluginsAPI, type Plugin } from './plugins';
import { requestPluginControl } from './client';

export interface RoutingConditionItem {
  plugin: string;
  key: string;
  label: string;
  description?: string;
  expression: string;
  enabled: boolean;
  status?: string;
}

export async function listRoutingConditionProviders(): Promise<Plugin[]> {
  try {
    const plugins = await PluginsAPI.list();
    return plugins.filter(plugin =>
      plugin.enabled
      && typeof plugin.metadata?.contributes?.conditionCatalog === 'string'
      && Array.isArray(plugin.metadata?.contributes?.api),
    );
  } catch {
    return [];
  }
}

async function readRoutingConditionCatalog(plugin: Plugin, signal?: AbortSignal): Promise<RoutingConditionItem[]> {
  const contributes = plugin.metadata?.contributes;
  const endpoint = contributes?.api?.find(entry => entry.handler === contributes.conditionCatalog && entry.methods.includes('GET'));
  if (!endpoint) return [];
  const response = await requestPluginControl<{ items?: RoutingConditionItem[] }>(plugin.name, endpoint.path, 'GET', undefined, signal);
  return Array.isArray(response.items) ? response.items : [];
}

export async function listRoutingConditionsForPlugin(pluginName: string, signal?: AbortSignal, provider?: Plugin): Promise<RoutingConditionItem[]> {
  const plugin = provider ?? (await PluginsAPI.list({ signal })).find(candidate => candidate.enabled && candidate.name === pluginName);
  return plugin ? readRoutingConditionCatalog(plugin, signal) : [];
}

export async function listRoutingConditions(signal?: AbortSignal): Promise<RoutingConditionItem[]> {
  const providers = await listRoutingConditionProviders();
  const results = await Promise.all(providers.map(plugin => readRoutingConditionCatalog(plugin, signal).catch(() => [])));
  return results.flat();
}
