import { pluginConfigConstraintSatisfied, type PluginBindingScope, type PluginConfigValue } from '@jeffusion/bungee-types';
import type { EditorPluginBinding } from '$api/config-adapters';
import type { Plugin, PluginBindingCatalog, PluginSchema } from '$api/plugins';
import { isVirtualField } from '$utils/field-transform';

export function getPluginBindingScopes(plugin?: Plugin, schema?: PluginSchema): readonly PluginBindingScope[] {
  return plugin?.bindingScopes ?? schema?.bindingScopes ?? [];
}

export function getPluginConfigMode(plugin?: Plugin, schema?: PluginSchema): 'settings-page' | 'inline' | 'none' {
  if ((plugin?.bindingConfigMode ?? schema?.bindingConfigMode) === 'settings-page') return 'settings-page';
  return schema?.configSchema.length ? 'inline' : 'none';
}

export function resolvePluginSettingsHref({ plugin, scope, scopeId, canNavigate }: {
  plugin?: Plugin; scope: PluginBindingScope; scopeId: string; canNavigate: boolean;
}): string | null {
  if (!canNavigate || !scopeId.trim() || !plugin?.enabled || getPluginConfigMode(plugin) !== 'settings-page'
    || !getPluginBindingScopes(plugin).includes(scope)) return null;
  const ui = plugin.metadata?.contributes;
  const path = ui?.settings ?? (ui?.navigation?.length === 1 ? ui.navigation[0]?.path : undefined);
  if (!path || !/^(?:\/[A-Za-z0-9_~-]+)+$/.test(path)) return null;
  const namespace = ui?.settings ? 'plugins' : 'extensions';
  return `/#/${namespace}/${encodeURIComponent(plugin.name)}${path}?${scope}=${encodeURIComponent(scopeId)}`;
}

export function isSettingsPageBindingPending(binding: EditorPluginBinding | string, mode: ReturnType<typeof getPluginConfigMode>): boolean {
  return mode === 'settings-page' && typeof binding !== 'string' && binding.enabled === false
    && (!binding.options || Object.keys(binding.options).length === 0);
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

export function missingPluginConfigFields(options: Readonly<Record<string, unknown>>, schema?: PluginSchema): readonly { name: string; label: string }[] {
  return (schema?.configSchema ?? []).filter(field => field.required && (isVirtualField(field)
    ? field.fieldTransform.fields?.some((name: string) => isMissing(options[name]))
    : isMissing(options[field.name])));
}

export function isInlineBindingIncomplete(binding: EditorPluginBinding | string, schema?: PluginSchema): boolean {
  if (getPluginConfigMode(undefined, schema) !== 'inline') return false;
  const options = (typeof binding === 'string' ? {} : binding.options ?? {}) as Record<string, PluginConfigValue>;
  return missingPluginConfigFields(options, schema).length > 0
    || (schema?.configConstraints ?? []).some(constraint => !pluginConfigConstraintSatisfied(options, constraint));
}

export function getPluginBindingName(binding: EditorPluginBinding | string): string {
  return typeof binding === 'string' ? binding : binding.name;
}

export function filterSelectablePlugins({ scope, catalog, existingBindings = [] }: {
  scope: PluginBindingScope; catalog?: PluginBindingCatalog | null; existingBindings?: readonly (EditorPluginBinding | string)[];
}): readonly Plugin[] {
  if (!catalog) return [];
  const bound = new Set(existingBindings.map(getPluginBindingName));
  return catalog.plugins.filter(plugin => {
    const schema = catalog.schemas[plugin.name];
    return plugin.enabled && schema && getPluginBindingScopes(plugin, schema).includes(scope) && !bound.has(plugin.name);
  });
}

export function getPluginBindingDefaults(schema?: PluginSchema): Record<string, PluginConfigValue> {
  return Object.fromEntries((schema?.configSchema ?? [])
    .filter(field => field.default !== undefined && !isVirtualField(field))
    .map(field => [field.name, structuredClone(field.default)]));
}
