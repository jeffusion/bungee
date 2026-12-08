export type PluginScopeKind = 'route' | 'service';
export type PluginScopeFilter = 'all' | 'configured' | 'unconfigured';
export type PluginScopeFilterVisibility = 'auto' | 'always' | 'never';
export const DEFAULT_SCOPE_FILTER_THRESHOLD = 5;

export interface PluginScopeItem {
  key: string;
  id: string;
  kind: PluginScopeKind;
  label: string;
  subtitle?: string;
  configured: boolean;
  statusTone?: 'ok' | 'warn' | 'idle';
  statusText?: string;
  meta?: string;
  dirty?: boolean;
  searchText?: string;
}

export interface PluginScopeGroup {
  kind: PluginScopeKind | 'all';
  items: PluginScopeItem[];
}

const kinds = ['route', 'service'] as const;

export function scopeItemKey(kind: PluginScopeKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseRequestedScopeId(querystring: string | undefined, kind: PluginScopeKind): string | undefined {
  return new URLSearchParams(querystring).get(kind)?.trim() || undefined;
}

export function shouldShowScopeFilters(items: readonly PluginScopeItem[], mode: PluginScopeFilterVisibility = 'auto',
  threshold = DEFAULT_SCOPE_FILTER_THRESHOLD): boolean {
  return mode === 'always' || (mode === 'auto' && items.length > threshold);
}

export function hasMixedScopeKinds(items: readonly PluginScopeItem[]): boolean {
  return kinds.every(kind => items.some(item => item.kind === kind));
}

export function filterScopeItems(items: readonly PluginScopeItem[], query: string, filter: PluginScopeFilter): PluginScopeItem[] {
  const text = query.trim().toLowerCase();
  return items.filter(item => (filter === 'all' || item.configured === (filter === 'configured')) && (!text ||
    [item.label, item.subtitle, item.searchText].some(value => value?.toLowerCase().includes(text))));
}

export function groupScopeItems(items: readonly PluginScopeItem[], mixed: boolean): PluginScopeGroup[] {
  if (!mixed) return items.length ? [{ kind: 'all', items: [...items] }] : [];
  return kinds.map(kind => ({ kind, items: items.filter(item => item.kind === kind) })).filter(group => group.items.length);
}

export function isSelectedScopeHidden(items: readonly PluginScopeItem[], visibleItems: readonly PluginScopeItem[], selectedKey: string): boolean {
  return items.some(item => item.key === selectedKey) && !visibleItems.some(item => item.key === selectedKey);
}
