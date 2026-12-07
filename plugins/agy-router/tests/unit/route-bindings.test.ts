import { describe, expect, test } from 'bun:test';
import type { ConfigurationRoute, PluginBinding } from '@jeffusion/bungee-types';
import type { AgyModelBinding } from '../../ui/model-bindings';
import { AgyRouteConflictError, agyRouteBindingStatus, applyAgyRouteBinding, isCloudCodeOriginUrl, projectAgyRoute, selectInitialAgyRouteId } from '../../ui/route-binding-model';

const manual = {
  alias: 'example', model: 'upstream-model', contextWindow: 4096,
  target: { type: 'service', id: 'service', protocol: 'responses' },
} satisfies AgyModelBinding;
const other = { id: 'other', name: 'other-plugin', position: 4, enabled: false, options: { value: 'keep' } } satisfies PluginBinding;
const binding = {
  id: 'binding', name: 'agy-router', position: 7, enabled: true, options: { models: [manual], unrelated: 'keep' },
} satisfies PluginBinding;
const entry = { id: 'entry', path: '/entry', position: 1, plugins: [other] } satisfies ConfigurationRoute;
const cloud = 'https://daily-cloudcode-pa.googleapis.com';

function routeWithUpstream(id: string, target: string): ConfigurationRoute {
  return { ...entry, id, path: `/${id}`, endpoints: [{ id: `${id}-endpoint`, position: 0, weight: 1, priority: 0, is_disabled: false, target, plugins: [] }] };
}

describe('AGY entry-route workbench', () => {
  test('recognizes the native Cloud Code origins and local test endpoints', () => {
    for (const url of [cloud, 'https://cloudcode-pa.googleapis.com', 'http://127.0.0.2:18080', 'http://[::1]:18080']) {
      expect(isCloudCodeOriginUrl(url)).toBe(true);
    }
    for (const url of ['https://cloudcode-pa.googleapis.com:8080', 'http://cloudcode-pa.googleapis.com', 'https://example.com', 'invalid']) {
      expect(isCloudCodeOriginUrl(url)).toBe(false);
    }
  });

  test('projects the route and prefers the current route, then a configured or Cloud Code route', () => {
    const plain = projectAgyRoute(entry);
    const native = projectAgyRoute(routeWithUpstream('native', cloud));
    const configured = projectAgyRoute({ ...entry, id: 'configured', plugins: [other, binding] });
    expect(plain).toMatchObject({ binding: null, cloudCodeOrigin: false, usesServiceReference: false, upstreamTargets: [] });
    expect(native).toMatchObject({ id: 'native', path: '/native', cloudCodeOrigin: true, upstreamTargets: [cloud] });
    expect(configured.binding).toEqual({ id: 'binding', enabled: true, models: [manual] });
    expect(selectInitialAgyRouteId([plain, native, configured])).toBe(configured.id);
    expect(selectInitialAgyRouteId([plain, native], 'missing')).toBe(native.id);
    expect(selectInitialAgyRouteId([plain, native, configured], plain.id)).toBe(plain.id);
    expect(selectInitialAgyRouteId([plain])).toBe(plain.id);
    expect(selectInitialAgyRouteId([])).toBe('');
  });

  test('adds, updates and removes only the selected route’s AGY binding', () => {
    const added = applyAgyRouteBinding(entry, [manual], 'added');
    expect(added).toEqual({ ...entry, plugins: [other, { name: 'agy-router', id: 'added', position: 5, enabled: true, options: { models: [manual] } }] });
    const before = { ...entry, plugins: [other, binding] };
    const edited = { ...manual, model: 'different-model' };
    const updated = applyAgyRouteBinding(before, [edited], 'unused');
    expect(updated).toEqual({ ...entry, plugins: [other, { ...binding, options: { models: [edited], unrelated: 'keep' } }] });
    expect(before.plugins).toEqual([other, binding]);
    expect(applyAgyRouteBinding(updated, null, 'unused')).toEqual(entry);
  });

  test('configures or removes the saved inactive placeholder without replacing its identity', () => {
    const { id, name, position } = binding;
    const pending = { ...entry, plugins: [other, { id, name, position, enabled: false }] };
    expect(agyRouteBindingStatus(projectAgyRoute(pending))).toBe('pending');
    const configured = applyAgyRouteBinding(pending, [manual], 'unused');
    expect(configured.plugins).toEqual([other, { id, name, position, enabled: true, options: { models: [manual] } }]);
    expect(agyRouteBindingStatus(projectAgyRoute(configured))).toBe('configured');
    expect(agyRouteBindingStatus(projectAgyRoute({ ...entry, plugins: [{ ...binding, enabled: false }] }))).toBe('disabled');
    expect(applyAgyRouteBinding(pending, null, 'unused')).toEqual(entry);
  });

  test('rejects ambiguous duplicate bindings without updating or removing either', () => {
    const duplicate = { ...entry, plugins: [other, binding, { ...binding, id: 'duplicate' }] };
    expect(() => applyAgyRouteBinding(duplicate, [manual], 'unused')).toThrow(AgyRouteConflictError);
    expect(() => applyAgyRouteBinding(duplicate, null, 'unused')).toThrow(AgyRouteConflictError);
  });
});
