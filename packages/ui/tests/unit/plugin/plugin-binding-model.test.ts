import { expect, test } from 'bun:test';
import type { Plugin, PluginSchema } from '../../../src/api/plugins';
import {
  filterSelectablePlugins, getPluginConfigMode, isInlineBindingIncomplete, isSettingsPageBindingPending, resolvePluginSettingsHref,
} from '../../../src/components/domain/plugin/plugin-binding-model';
import { buildAgyModelDisplayRows, buildRedactionRuleDisplayRows } from '../../../src/components/domain/plugin/plugin-config-display-utils';
import { agyBindingId } from '../../../../../plugins/agy-router/server/config';

const agy: Plugin = { name: 'agy-router', enabled: true, bindingScopes: ['route'], bindingConfigMode: 'settings-page', metadata: { contributes: { settings: '/settings' } } };
const redaction: Plugin = { name: 'body-filter', enabled: true, bindingScopes: ['route', 'service'], bodyRedaction: true };
const navOnly: Plugin = { name: 'request-logs', enabled: true, bindingScopes: ['route'], bindingConfigMode: 'settings-page', metadata: { contributes: { navigation: [{ label: 'Logs', path: '/logs' }] } } };

test('links to a declared binding settings page only for a saved and navigable scope', () => {
  const base = { plugin: agy, scope: 'route', scopeId: 'a+b/&', canNavigate: true } as const;
  expect(resolvePluginSettingsHref(base)).toBe('/#/plugins/agy-router/settings?route=a%2Bb%2F%26');
  expect(resolvePluginSettingsHref({ ...base, plugin: redaction, scopeId: 'route-id' })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, plugin: redaction, scope: 'service', scopeId: 'service-id' })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, plugin: navOnly })).toBe('/#/extensions/request-logs/logs?route=a%2Bb%2F%26');
  expect(resolvePluginSettingsHref({ ...base, plugin: { ...agy, bindingScopes: ['service'] }, scope: 'service' })).toBe('/#/plugins/agy-router/settings?service=a%2Bb%2F%26');
  expect(resolvePluginSettingsHref({ ...base, scopeId: '' })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, canNavigate: false })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, plugin: { ...agy, enabled: false } })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, scope: 'service' })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, plugin: { ...agy, metadata: undefined } })).toBeNull();
  expect(resolvePluginSettingsHref({ ...base, plugin: { ...agy, metadata: { contributes: { settings: '/settings/:id' } } } })).toBeNull();
});

test('offers only enabled, unbound plugins supporting the target scope', () => {
  const plugins: Plugin[] = [agy, redaction, { name: 'dual', enabled: true, bindingScopes: ['route', 'service'] },
    { name: 'oauth', enabled: true, bindingScopes: ['upstream'] }, { name: 'global', enabled: true, bindingScopes: [] },
    { name: 'offline', enabled: false, bindingScopes: ['route'] }, { name: 'unverified', enabled: true }];
  const catalog = { plugins, schemas: Object.fromEntries(plugins.map(({ name }) => [name, { name, configSchema: [] }])) };
  expect(filterSelectablePlugins({ scope: 'route', catalog, existingBindings: [agy.name] }).map(plugin => plugin.name)).toEqual([redaction.name, 'dual']);
  expect(filterSelectablePlugins({ scope: 'service', catalog }).map(plugin => plugin.name)).toEqual([redaction.name, 'dual']);
  expect(filterSelectablePlugins({ scope: 'upstream', catalog }).map(plugin => plugin.name)).toEqual(['oauth']);
  expect(filterSelectablePlugins({ scope: 'route', catalog: null })).toEqual([]);
});

test('distinguishes pending dedicated bindings from incomplete inline settings', () => {
  const schema: PluginSchema = { name: 'inline-plugin', configSchema: [
    { name: 'enabled', required: true }, { name: 'limit', required: true },
    { name: 'virtual', required: true, fieldTransform: { type: 'split', fields: ['region', 'zone'] } },
  ], configConstraints: [{ type: 'allowed-tuples', fields: ['enabled', 'limit'], tuples: [[false, 0]] }] };
  expect(getPluginConfigMode(agy, schema)).toBe('settings-page');
  expect(getPluginConfigMode(undefined, schema)).toBe('inline');
  expect(getPluginConfigMode(undefined, { ...schema, configSchema: [] })).toBe('none');
  const pending = { name: agy.name, enabled: false };
  expect(isSettingsPageBindingPending(pending, 'settings-page')).toBe(true);
  expect(isSettingsPageBindingPending(pending, 'inline')).toBe(false);
  expect(isSettingsPageBindingPending({ ...pending, options: { models: [] } }, 'settings-page')).toBe(false);
  const draft = { name: schema.name, options: { enabled: false, limit: 0, region: 'east', zone: 'one' } };
  expect(isInlineBindingIncomplete(draft, schema)).toBe(false);
  expect(isInlineBindingIncomplete({ ...draft, options: { ...draft.options, zone: '' } }, schema)).toBe(true);
  expect(isInlineBindingIncomplete({ ...draft, options: { ...draft.options, limit: 1 } }, schema)).toBe(true);
  expect(isInlineBindingIncomplete({ name: schema.name }, schema)).toBe(true);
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
    { tag: 'Add', tagTone: 'add', primary: 'agy-ext-atlas', secondary: 'Atlas', detail: '→ atlas-upstream · Responses · service: inference · 512 tokens', badges: ['Planner'] },
    { tag: 'Replace', tagTone: 'replace', primary: 'native-1', secondary: undefined, detail: '→ alternate · Chat Completions · route: /fallback', badges: ['Executor'] },
    { primary: 'Invalid configuration' },
  ]);
});

test('summarizes ordered redaction references without exposing invalid values', () => {
  const id = 'cb4eacc4-06c6-43e0-ad86-f445ee29d0cc';
  const preview = buildRedactionRuleDisplayRows([{ ruleId: id }, { ruleId: 'private-pattern' },
    { ruleId: id, replacement: 'private-replacement' }, { replacement: 'private-replacement' }], 'Invalid rule');
  expect(preview).toEqual({ count: 4, overflow: 0, rows: [
    { tag: '1', primary: id },
    { tag: '2', primary: 'Invalid rule' },
    { tag: '3', primary: id },
    { tag: '4', primary: 'Invalid rule' },
  ] });
});
