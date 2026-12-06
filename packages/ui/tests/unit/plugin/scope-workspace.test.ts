import { describe, expect, test } from 'bun:test';
import {
  filterScopeItems, groupScopeItems, hasMixedScopeKinds, isSelectedScopeHidden, parseRequestedScopeId,
  scopeItemKey, shouldShowScopeFilters, type PluginScopeItem,
} from '../../../src/components/domain/plugin/scope-workspace';

const service: PluginScopeItem = {
  key: scopeItemKey('service', 'demo'), kind: 'service', id: 'demo', label: 'East', configured: true, subtitle: 'Inference mesh',
};
const route: PluginScopeItem = {
  key: scopeItemKey('route', 'demo'), kind: 'route', id: 'demo', label: '/inference', configured: false,
};
const backup: PluginScopeItem = {
  key: scopeItemKey('service', 'backup'), kind: 'service', id: 'backup', label: 'West', configured: true, searchText: 'inference fallback',
};
const items = [service, route, backup];

describe('plugin scope workspace', () => {
  test('reads only the requested scope ID and handles absent or blank values', () => {
    const query = 'section=plugins&route=%20r%2B%26%2F%20&service=s';
    expect(parseRequestedScopeId(query, 'route')).toBe('r+&/');
    expect(parseRequestedScopeId(query, 'service')).toBe('s');
    expect(parseRequestedScopeId('route=%20', 'route')).toBeUndefined();
    expect(parseRequestedScopeId('service=s', 'route')).toBeUndefined();
    expect(parseRequestedScopeId(undefined, 'route')).toBeUndefined();
  });
  test('distinguishes route and service identities with the same ID', () => {
    expect(route.key).toBe('route:demo');
    expect(service.key).toBe('service:demo');
  });

  test('shows filters above the threshold unless visibility is explicit', () => {
    const six = [...items, ...items.map(item => {
      const id = `${item.id}-extra`;
      return { ...item, id, key: scopeItemKey(item.kind, id) };
    })];
    expect(shouldShowScopeFilters(six.slice(0, 5))).toBe(false);
    expect(shouldShowScopeFilters(six)).toBe(true);
    expect(shouldShowScopeFilters(items, 'auto', 2)).toBe(true);
    expect(shouldShowScopeFilters(items, 'always')).toBe(true);
    expect(shouldShowScopeFilters(six, 'never')).toBe(false);
  });

  test('combines case-insensitive search and configuration status in input order', () => {
    expect(filterScopeItems(items, ' InFeReNcE ', 'all')).toEqual(items);
    expect(filterScopeItems(items, 'inference', 'configured')).toEqual([service, backup]);
    expect(filterScopeItems(items, 'inference', 'unconfigured')).toEqual([route]);
    expect(filterScopeItems(items, 'none', 'all')).toEqual([]);
  });

  test('shows routes first when types are mixed and omits empty groups', () => {
    expect(hasMixedScopeKinds(items)).toBe(true);
    expect(hasMixedScopeKinds([service, backup])).toBe(false);
    expect(groupScopeItems(items, true)).toEqual([
      { kind: 'route', items: [route] }, { kind: 'service', items: [service, backup] },
    ]);
    expect(groupScopeItems([service], true)).toEqual([{ kind: 'service', items: [service] }]);
    expect(groupScopeItems([route], false)).toEqual([{ kind: 'all', items: [route] }]);
    expect(groupScopeItems([], false)).toEqual([]);
  });

  test('detects an existing selection hidden by search or filters', () => {
    expect(isSelectedScopeHidden(items, [service], route.key)).toBe(true);
    expect(isSelectedScopeHidden(items, [service], service.key)).toBe(false);
    expect(isSelectedScopeHidden(items, [], 'route:missing')).toBe(false);
  });
});
