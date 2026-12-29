import { api } from './client';

const path = '/routes/dispatch-authorization';
export interface DispatchAuthorization {
  canGrant: boolean;
  entryProtected: boolean;
  targets: {routeId: string; path: string; protected: boolean; authorized: boolean; publicationPending: boolean; grantable: boolean; plugins: string[]}[];
}
export async function getRouteDispatchAuthorization(entryRouteId: string, ids: readonly string[]): Promise<DispatchAuthorization> {
  const results: DispatchAuthorization[] = [];
  for (let i = 0; i < ids.length; i += 64) {
    const query = new URLSearchParams({entryRouteId, targetRouteIds: ids.slice(i, i + 64).join(',')});
    results.push(await api.get<DispatchAuthorization>(`${path}?${query}`));
  }
  return { canGrant: results.every(x => x.canGrant), entryProtected: results.some(x => x.entryProtected), targets: results.flatMap(x => x.targets) };
}
export async function grantRouteDispatchAuthorization(entryRouteId: string, ids: readonly string[], expectedRevision: number) {
  for (let i = 0; i < ids.length; i += 64) {
    await api.post(path, {entryRouteId, targetRouteIds: ids.slice(i, i + 64), expectedRevision});
  }
}

type Field = {name: string; type: string; items?: Field; properties?: readonly Field[]};
export function extractDeclaredRouteTargets(bindings: readonly (string | {name: string; enabled?: boolean; options?: Record<string, unknown>})[], schemas: Record<string, {configSchema: readonly Field[]}>, excluded?: string) {
  const targets = new Set<string>();
  function collect(field: Field, value: unknown) {
    if (field.type === 'array' && field.items && Array.isArray(value)) {
      for (const item of value) collect(field.items, item);
    } else if (value && typeof value === 'object') {
      const item = value as Record<string, unknown>;
      if (field.type === 'object') for (const property of field.properties ?? []) collect(property, item[property.name]);
      if (field.type === 'gateway_target' && item.type === 'route' && typeof item.id === 'string' && item.id !== excluded) targets.add(item.id);
    }
  }
  for (const binding of bindings) if (typeof binding !== 'string' && binding.enabled !== false) {
    for (const field of schemas[binding.name]?.configSchema ?? []) collect(field, binding.options?.[field.name]);
  }
  return [...targets];
}
