export interface DispatchSourceRoute {
  readonly id: string;
  readonly path: string;
  readonly plugins?: readonly ({ readonly name?: string; readonly enabled?: boolean; readonly options?: Record<string, unknown> } | string)[];
}
export interface RouteDispatchSource {
  readonly entryId: string;
  readonly entryPath: string;
  readonly isPublic: boolean;
}
interface SchemaFieldLike {
  name?: string;
  type?: string;
  items?: SchemaFieldLike;
  properties?: readonly SchemaFieldLike[];
}
function extractDispatchTargets(plugins: DispatchSourceRoute['plugins'], pluginSchemas: Readonly<Record<string, { configSchema?: readonly unknown[] }>> | null | undefined): Array<{ targetType: 'route' | 'service'; targetId: string }> {
  if (!plugins?.length || !pluginSchemas) return [];
  const results: Array<{ targetType: 'route' | 'service'; targetId: string }> = [];
  const visit = (value: unknown, field: SchemaFieldLike | undefined): void => {
    if (!field || value === null || value === undefined) return;
    if (field.type === 'gateway_target' && typeof value === 'object' && !Array.isArray(value)) {
      const target = value as { type?: unknown; id?: unknown };
      if ((target.type === 'route' || target.type === 'service') && typeof target.id === 'string' && target.id.trim()) {
        results.push({ targetType: target.type, targetId: target.id.trim() });
      }
      return;
    }
    if (field.type === 'array' && field.items && Array.isArray(value)) {
      for (const item of value) visit(item, field.items);
      return;
    }
    if (field.type === 'object' && field.properties && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const property of field.properties) {
        if (property.name) visit(record[property.name], property);
      }
    }
  };
  for (const binding of plugins) {
    if (typeof binding === 'string' || binding.enabled === false || !binding.options || !binding.name) continue;
    const schema = pluginSchemas[binding.name];
    if (!schema?.configSchema?.length) continue;
    for (const field of schema.configSchema as readonly SchemaFieldLike[]) {
      if (field?.name) visit(binding.options[field.name], field);
    }
  }
  return results;
}
export function collectRouteDispatchSources(
  routes: readonly DispatchSourceRoute[],
  enabledPluginNames: ReadonlySet<string>,
  pluginSchemas: Readonly<Record<string, { configSchema?: readonly unknown[] }>> | null | undefined,
  protectedRouteIds: readonly string[],
): Record<string, RouteDispatchSource[]> {
  const protectedSet = new Set(protectedRouteIds);
  const grouped = new Map<string, Map<string, RouteDispatchSource>>();
  for (const entry of routes) {
    const enabledPlugins = entry.plugins?.filter(plugin => typeof plugin === 'string' || !plugin.name || enabledPluginNames.has(plugin.name));
    for (const target of extractDispatchTargets(enabledPlugins, pluginSchemas)) {
      if (target.targetType !== 'route' || target.targetId === entry.id) continue;
      let sources = grouped.get(target.targetId);
      if (!sources) { sources = new Map(); grouped.set(target.targetId, sources); }
      if (!sources.has(entry.id)) {
        sources.set(entry.id, { entryId: entry.id, entryPath: entry.path, isPublic: !protectedSet.has(entry.id) });
      }
    }
  }
  return Object.fromEntries([...grouped.entries()].map(([targetId, sources]) => [targetId, [...sources.values()].sort((a, b) => Number(b.isPublic) - Number(a.isPublic) || a.entryPath.localeCompare(b.entryPath))]));
}
