import { expect, test } from 'bun:test';
import type { Plugin, PluginSchema } from '../../../src/api/plugins';
import { buildSeparatePluginEntries, resolveSeparatePluginHref } from '../../../src/components/domain/plugin/separate-management';
import { buildAgyModelDisplayRows, buildRedactionRuleDisplayRows } from '../../../src/components/domain/plugin/plugin-config-display-utils';
import { agyBindingId } from '../../../../../plugins/agy-router/server/config';

const agy: Plugin = { name: 'agy-router', enabled: true, metadata: { contributes: { settings: '/settings' } } };
const redaction: Plugin = { name: 'request-body-redaction', enabled: true, metadata: { contributes: { navigation: [{ label: 'Rules', path: '/settings' }] } } };
const schema: PluginSchema = { name: agy.name, configSchema: [{ name: 'models', label: 'models.label' }] };

test('links to the declared settings or navigation page with the encoded route ID', () => {
  expect(resolveSeparatePluginHref(agy, 'route', 'a+b/&')).toBe('/#/plugins/agy-router/settings?route=a%2Bb%2F%26');
  expect(resolveSeparatePluginHref(redaction, 'route', 'route-id')).toBe('/#/extensions/request-body-redaction/settings?route=route-id');
  expect(resolveSeparatePluginHref(agy, 'route', '')).toBeNull();
  expect(resolveSeparatePluginHref({ ...agy, enabled: false }, 'route', 'route-id')).toBeNull();
  expect(resolveSeparatePluginHref(agy, 'service', 'route-id')).toBeNull();
});

test('shows existing bindings first, including disabled ones, and offers unbound enabled route plugins', () => {
  const plugins = [{ name: agy.name, enabled: false, options: { models: [] } }, 'ordinary-plugin'];
  const input = { scope: 'route', scopeId: 'route-id', plugins, catalog: [redaction, { ...agy, enabled: false }, { name: 'ordinary-plugin', enabled: true }], schemas: [schema] };
  expect(buildSeparatePluginEntries(input)).toMatchObject([
    { name: agy.name, configured: true, bindingEnabled: false, pluginEnabled: false, href: null, schema, options: { models: [] } },
    { name: redaction.name, configured: false, pluginEnabled: true, href: '/#/extensions/request-body-redaction/settings?route=route-id', options: undefined },
  ]);
  expect(buildSeparatePluginEntries({ ...input, scope: 'service' })).toEqual([]);
});


test('previews model bindings with client identity, destination and roles, without dumping invalid entries', () => {
  const add = { alias: 'atlas', label: ' Atlas ', model: 'atlas-upstream', contextWindow: 512,
    target: { type: 'service', id: 'inference', protocol: 'responses' }, orchestratorPlanner: true };
  const replace = { source: 'native-1', label: 'native-1', model: 'alternate',
    target: { type: 'route', id: '/fallback', protocol: 'chat_completions' }, orchestratorExecutor: true };
  const preview = buildAgyModelDisplayRows([add, replace, { alias: 'broken', privateValue: 'hidden' }, add, replace, add], {
    resolveClientId: agyBindingId,
    displayTarget: target => `${target.type}: ${target.id}`,
    protocolLabel: protocol => protocol === 'responses' ? 'Responses' : 'Chat Completions',
    modeLabel: mode => mode === 'replace' ? 'Replace' : 'Add',
    roleLabels: { planner: 'Planner', executor: 'Executor' },
    invalidLabel: 'Invalid configuration',
  });
  expect(preview).toMatchObject({ count: 6, overflow: 1 });
  expect(preview?.rows).toHaveLength(5);
  expect(preview?.rows.slice(0, 3)).toEqual([
    { tag: 'Add', primary: 'agy-ext-atlas', secondary: 'Atlas', detail: '→ atlas-upstream · Responses · service: inference · 512 tokens', badges: ['Planner'] },
    { tag: 'Replace', primary: 'native-1', secondary: undefined, detail: '→ alternate · Chat Completions · route: /fallback', badges: ['Executor'] },
    { primary: 'Invalid configuration' },
  ]);
});

test('summarizes redaction rules in order without exposing patterns or replacement text', () => {
  const preview = buildRedactionRuleDisplayRows([
    { type: 'literal', pattern: 'private-pattern' },
    { type: 'regex', pattern: 'private-pattern', replacement: '' },
    { type: 'literal', pattern: 'private-pattern', replacement: 'private-replacement' },
    { type: 'literal', pattern: 'private-pattern', replacement: { hidden: true } },
  ], {
    positionLabel: position => `Rule ${position}`,
    typeLabel: type => type === 'regex' ? 'Regex' : 'Literal',
    replacementLabels: { default: 'Default', delete: 'Delete', custom: 'Custom' },
    invalidLabel: 'Invalid rule',
  });
  expect(preview).toEqual({ count: 4, overflow: 0, rows: [
    { tag: 'Literal', primary: 'Rule 1', detail: '→ Default' },
    { tag: 'Regex', primary: 'Rule 2', detail: '→ Delete' },
    { tag: 'Literal', primary: 'Rule 3', detail: '→ Custom' },
    { primary: 'Invalid rule' },
  ] });
});
