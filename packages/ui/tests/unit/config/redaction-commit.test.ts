import { expect, test } from 'bun:test';
import type { LogicalConfiguration, PluginBinding, RedactionRule } from '@jeffusion/bungee-types';
import { validateRedactionCatalog } from '@jeffusion/bungee-types/redaction';
import { mergeRedactionForCommit, outboundBindings, RedactionRuleConflictError, validBindings, withBindingActions } from '../../../src/api/redaction-commit';
import { collectRedactionReferences, removeRedactionRule } from '../../../src/components/domain/config/redaction-impact';
import { toEditorService, toV2Service } from '../../../src/api/config-adapters';

const routeRule: RedactionRule = {
  id: '11111111-1111-4111-8111-111111111111', name: 'region', type: 'literal', pattern: 'east',
};
const logRule: RedactionRule = {
  id: '22222222-2222-4222-8222-222222222222', name: 'account', type: 'literal', pattern: 'account',
};
const addition: RedactionRule = {
  id: '33333333-3333-4333-8333-333333333333', name: 'zone', type: 'literal', pattern: 'south',
};
const unused: RedactionRule = {
  id: '44444444-4444-4444-8444-444444444444', name: 'unused', type: 'literal', pattern: 'unused',
};
const binding: PluginBinding = {
  id: '55555555-5555-4555-8555-555555555555', position: 0, name: 'request-body-redaction', enabled: true,
  options: { actions: [{ ruleId: routeRule.id, replacement: 'region' }, { ruleId: addition.id }] },
};
const pluginNames = [binding.name];

test('a new draft binding adds only linked rules and preserves concurrent log rule edits', () => {
  const concurrentLogRule = { ...logRule, pattern: 'account-label' };
  const live: LogicalConfiguration = {
    plugins: [], routes: [], services: [],
    logging: { redaction: { rules: [concurrentLogRule, routeRule], logRuleIds: [logRule.id] } },
  };
  const merged = mergeRedactionForCommit(live, [binding], {
    pluginNames, baselineRules: [routeRule, logRule], pendingRules: [addition, unused],
  });

  expect(merged.logging?.redaction).toEqual({
    rules: [concurrentLogRule, routeRule, addition], logRuleIds: [logRule.id],
  });
});

test('a rule changed after the binding was reviewed blocks the atomic write', () => {
  const live: LogicalConfiguration = {
    plugins: [], routes: [], services: [],
    logging: { redaction: { rules: [{ ...routeRule, pattern: 'west' }], logRuleIds: [] } },
  };
  expect(() => mergeRedactionForCommit(live, [binding], {
    pluginNames, baselineRules: [routeRule], pendingRules: [addition],
  })).toThrow(RedactionRuleConflictError);
});

test('changing the action on a shared match leaves other bindings and log selection intact', () => {
  const live: LogicalConfiguration = {
    plugins: [], routes: [],
    services: [{ name: 'company', id: 'company', position: 0, endpoints: [], plugins: [binding] }],
    logging: { redaction: { rules: [routeRule, addition], logRuleIds: [routeRule.id] } },
  };
  const actions = [{ ruleId: addition.id }, { ruleId: routeRule.id }, { ruleId: routeRule.id, replacement: '' }];
  const edited = { ...binding, ...withBindingActions(binding, actions, true), enabled: true };
  const merged = mergeRedactionForCommit(live, [edited], { pluginNames, baselineRules: [routeRule, addition], pendingRules: [] });
  expect(outboundBindings([edited], pluginNames)[0]?.actions).toEqual(actions);
  expect(merged.services[0]?.plugins[0]?.options?.actions).toEqual([{ ruleId: routeRule.id, replacement: 'region' }, { ruleId: addition.id }]);
  expect(merged.logging?.redaction).toEqual({ rules: [routeRule, addition], logRuleIds: [routeRule.id] });
  const original = live.services[0]!;
  const service = toEditorService(original);
  service.plugins = [withBindingActions({ ...binding, _uid: binding.id }, [], true)];
  expect(toV2Service(service, original, 0).plugins[0]).toEqual({ ...binding, enabled: false, options: {} });
});

test('a missing definition or invalid group in an action blocks a write, but unrelated actions are ignored', () => {
  const rule: RedactionRule = { ...routeRule, type: 'regex', pattern: 'east-([0-9]+)' };
  const edited = { ...binding, options: { actions: [{ ruleId: rule.id, replacement: '$2' }] } };
  const live: LogicalConfiguration = {
    plugins: [], routes: [], services: [], logging: { redaction: { rules: [rule], logRuleIds: [] } },
  };
  const context = { pluginNames, baselineRules: [rule], pendingRules: [] };
  expect(() => mergeRedactionForCommit(live, [edited], context)).toThrow(RedactionRuleConflictError);
  expect(() => mergeRedactionForCommit({ ...live, logging: {} }, [binding], context)).toThrow(RedactionRuleConflictError);
  expect(mergeRedactionForCommit(live, [{ ...edited, name: 'other' }], context)).toBe(live);
});

const labels = { logs: 'logs', global: 'global', routes: 'routes', services: 'services', endpoint: 'endpoint' };

function endpoint(id: string, plugins: PluginBinding[]) {
  return { id, position: 0, target: `http://${id}.test`, weight: 100, priority: 1, is_disabled: false, plugins };
}

test('reference links point to the editor location that can change each binding', () => {
  const providers = new Set(pluginNames);
  const globalBinding: PluginBinding = {
    id: 'b-global', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }] },
  };
  const unrelatedBinding: PluginBinding = {
    id: 'b-other', position: 1, name: 'other-plugin', enabled: true,
    options: { actions: [{ ruleId: routeRule.id, replacement: 'ignore' }] },
  };
  const routeBinding: PluginBinding = {
    id: 'b-route', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }] },
  };
  const routeEndpointBinding: PluginBinding = {
    id: 'b-route-ep', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }] },
  };
  const serviceBinding: PluginBinding = {
    id: 'b-service', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }] },
  };
  const serviceEndpointBinding: PluginBinding = {
    id: 'b-service-ep', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }] },
  };
  const config: LogicalConfiguration = {
    plugins: [globalBinding, unrelatedBinding],
    routes: [{
      id: 'r-1', position: 0, path: '/api/v1', plugins: [routeBinding],
      endpoints: [endpoint('route-ep', [routeEndpointBinding])],
    }],
    services: [{
      id: 's-1', position: 0, name: 'company', plugins: [serviceBinding],
      endpoints: [endpoint('service-ep', [serviceEndpointBinding])],
    }],
    logging: { redaction: { rules: [routeRule, logRule], logRuleIds: [logRule.id] } },
  };
  const refs = collectRedactionReferences(config, labels, providers);

  expect(refs.get(logRule.id)).toEqual([{
    kind: 'log', label: 'logs', actions: [{ ruleId: logRule.id }],
    href: '/#/plugins/request-logs/settings',
  }]);
  expect(refs.get(routeRule.id)?.map(({ label, href, disabled }) => ({ label, href, disabled }))).toEqual([
    { label: 'global', href: undefined, disabled: false },
    {
      label: 'routes · /api/v1', disabled: false,
      href: `/#/routes/edit/${encodeURIComponent('/api/v1')}?section=plugins`,
    },
    {
      label: 'routes · /api/v1 · endpoint route-ep', disabled: false,
      href: `/#/routes/edit/${encodeURIComponent('/api/v1')}?section=target`,
    },
    {
      label: 'services · company', disabled: false,
      href: '/#/services/edit/company?section=plugins',
    },
    {
      label: 'services · company · endpoint service-ep', disabled: false,
      href: '/#/services/edit/company?section=endpoints',
    },
  ]);
});

test('removing a rule clears every reference across scopes without touching other plugins or actions', () => {
  const providers = new Set(pluginNames);
  const keepGlobalAction = { ruleId: addition.id, replacement: 'global-keep' };
  const keepRouteAction = { ruleId: addition.id, replacement: 'route-keep' };
  const keepServiceAction = { ruleId: addition.id, replacement: 'service-keep' };
  const globalBinding: PluginBinding = {
    id: 'global-1', position: 0, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id, replacement: 'remove' }, keepGlobalAction], flag: true },
  };
  const unrelatedBinding: PluginBinding = {
    id: 'other-1', position: 1, name: 'other-plugin', enabled: true,
    options: { actions: [{ ruleId: routeRule.id, replacement: 'untouched' }] },
  };
  const routeBinding: PluginBinding = {
    id: 'route-1', position: 2, name: binding.name, enabled: true,
    options: {
      actions: [{ ruleId: routeRule.id }, keepRouteAction, { ruleId: routeRule.id, replacement: 'duplicate' }],
      keep: 'route-option',
    },
  };
  const routeEndpointBinding: PluginBinding = {
    id: 'route-ep-1', position: 3, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }], keep: 'endpoint-option' },
  };
  const serviceBinding: PluginBinding = {
    id: 'service-1', position: 4, name: binding.name, enabled: false,
    options: { actions: [keepServiceAction, { ruleId: routeRule.id, replacement: 'remove-service' }] },
  };
  const serviceEndpointBinding: PluginBinding = {
    id: 'service-ep-1', position: 5, name: binding.name, enabled: true,
    options: { actions: [{ ruleId: routeRule.id }, { ruleId: routeRule.id, replacement: 'again' }] },
  };
  const config: LogicalConfiguration = {
    plugins: [globalBinding, unrelatedBinding],
    routes: [{
      id: 'route', position: 0, path: '/api/v1', plugins: [routeBinding],
      endpoints: [endpoint('route-ep', [routeEndpointBinding])],
    }],
    services: [{
      id: 'service', position: 0, name: 'company', plugins: [serviceBinding],
      endpoints: [endpoint('service-ep', [serviceEndpointBinding])],
    }],
    logging: { redaction: { rules: [logRule, routeRule, addition], logRuleIds: [logRule.id, routeRule.id] } },
  };
  const before = structuredClone(config);

  const next = removeRedactionRule(config, routeRule.id, providers);

  expect(next.logging?.redaction).toEqual({ rules: [logRule, addition], logRuleIds: [logRule.id] });
  expect(next.plugins[0]).toEqual({
    ...globalBinding,
    options: { actions: [keepGlobalAction], flag: true },
  });
  expect(next.plugins[1]).toBe(unrelatedBinding);
  expect(next.routes[0]?.plugins[0]).toEqual({
    ...routeBinding,
    options: { actions: [keepRouteAction], keep: 'route-option' },
  });
  expect(next.routes[0]?.plugins[0]?.options?.actions).toEqual([keepRouteAction]);
  expect((next.routes[0]?.plugins[0]?.options?.actions as unknown[])[0]).toBe(keepRouteAction);
  expect(next.routes[0]?.endpoints?.[0]?.plugins[0]).toEqual({
    id: 'route-ep-1', position: 3, name: binding.name, enabled: false, options: { keep: 'endpoint-option' },
  });
  expect('actions' in (next.routes[0]?.endpoints?.[0]?.plugins[0]?.options ?? {})).toBe(false);
  expect(next.services[0]?.plugins[0]).toEqual({
    ...serviceBinding,
    options: { actions: [keepServiceAction] },
  });
  expect(next.services[0]?.endpoints[0]?.plugins[0]).toEqual({
    id: 'service-ep-1', position: 5, name: binding.name, enabled: false, options: {},
  });
  expect('actions' in (next.services[0]?.endpoints[0]?.plugins[0]?.options ?? {})).toBe(false);
  expect(config).toEqual(before);
  expect(validateRedactionCatalog(next.logging?.redaction)).toBe(true);
  expect(collectRedactionReferences(next, labels, providers).get(routeRule.id)).toBeUndefined();
});

test('removing the last rule and outbound action leaves a valid catalog and disabled binding', () => {
  const actions = [{ ruleId: routeRule.id, replacement: 'first' }, { ruleId: routeRule.id }];
  const onlyBinding: PluginBinding = {
    id: 'only-binding', position: 7, name: binding.name, enabled: true,
    options: { actions, keep: 'other' },
  };
  const config: LogicalConfiguration = {
    plugins: [onlyBinding], routes: [], services: [],
    logging: { redaction: { rules: [routeRule], logRuleIds: [routeRule.id] } },
  };

  const next = removeRedactionRule(config, routeRule.id, new Set(pluginNames));

  expect(next.logging?.redaction).toEqual({ rules: [], logRuleIds: [] });
  expect(validateRedactionCatalog(next.logging?.redaction)).toBe(true);
  const kept = next.plugins[0]!;
  expect(kept).toEqual({
    id: 'only-binding', position: 7, name: binding.name, enabled: false, options: { keep: 'other' },
  });
  expect('actions' in (kept.options ?? {})).toBe(false);
  expect(validBindings(next.logging!.redaction!, outboundBindings(next.plugins, pluginNames))).toBe(true);
  expect(collectRedactionReferences(next, labels, new Set(pluginNames)).size).toBe(0);
  expect(config.plugins[0]?.options?.actions).toEqual(actions);
  expect(config.logging?.redaction?.rules).toEqual([routeRule]);
});
