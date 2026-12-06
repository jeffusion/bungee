import type { EditorPluginBinding } from '$api/config-adapters';
import type { Plugin, PluginSchema } from '$api/plugins';

const separatelyManagedRoutePlugins = new Set(['request-body-redaction', 'agy-router']);

export function isSeparatelyManagedPlugin(name: string): boolean {
  return separatelyManagedRoutePlugins.has(name);
}

export function resolveSeparatePluginHref(plugin: Plugin | undefined, scope: string, scopeId: string): string | null {
  const id = scopeId.trim();
  if (scope !== 'route' || !plugin?.enabled || !id) return null;
  const name = encodeURIComponent(plugin.name);
  const settings = plugin.metadata?.contributes?.settings || plugin.metadata?.ui?.settings;
  const navigation = plugin.metadata?.contributes?.navigation?.[0]?.path;
  const path = settings ? `/#/plugins/${name}${settings}`
    : navigation ? `/#/extensions/${name}${navigation}` : `/#/plugins/${name}`;
  return `${path}${path.includes('?') ? '&' : '?'}route=${encodeURIComponent(id)}`;
}

export interface SeparatePluginEntry {
  name: string;
  plugin?: Plugin;
  schema?: PluginSchema;
  options?: Record<string, unknown>;
  configured: boolean;
  bindingEnabled: boolean;
  pluginEnabled: boolean;
  href: string | null;
}

export function buildSeparatePluginEntries({ scope, scopeId = '', plugins = [], catalog, schemas }: {
  scope: string;
  scopeId?: string;
  plugins?: readonly (EditorPluginBinding | string)[];
  catalog: readonly Plugin[];
  schemas: readonly PluginSchema[];
}): SeparatePluginEntry[] {
  if (scope !== 'route') return [];
  const bindings = new Map<string, EditorPluginBinding | string>();
  for (const binding of plugins) {
    const name = typeof binding === 'string' ? binding : binding.name;
    if (isSeparatelyManagedPlugin(name) && !bindings.has(name)) bindings.set(name, binding);
  }
  const names = new Set(bindings.keys());
  for (const plugin of catalog) {
    if (plugin.enabled && isSeparatelyManagedPlugin(plugin.name)) names.add(plugin.name);
  }
  return [...names].map(name => {
    const plugin = catalog.find(item => item.name === name);
    const schema = schemas.find(item => item.name === name);
    const binding = bindings.get(name);
    return {
      name, plugin, schema,
      options: typeof binding === 'object' ? binding.options : undefined,
      configured: binding !== undefined,
      bindingEnabled: binding !== undefined && (typeof binding === 'string' || binding.enabled !== false),
      pluginEnabled: plugin?.enabled === true,
      href: resolveSeparatePluginHref(plugin, scope, scopeId),
    };
  });
}
