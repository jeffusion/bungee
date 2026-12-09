import type { ConfigurationRoute, ConfigurationService, PluginBinding, PluginConfigValue } from '@jeffusion/bungee-types';
import { cloneDeep, isEqual } from 'lodash-es';
import { v4 as uuidv4 } from 'uuid';
import { ConfigurationStaleError, getConfigSnapshot } from '$api/config';
import { saveLogicalConfiguration } from '$api/configuration-save';
import { configurationWrite } from '$stores/configuration-write';
import { get } from 'svelte/store';
import { compileRedactionRules } from '../rules';

const pluginName = 'request-body-redaction';
export { configurationWrite as redactionConfigurationWrite };

export type RedactionScope = 'route' | 'service';

export interface RedactionTargetBinding {
  key: string;
  scope: RedactionScope;
  id: string;
  label: string;
  binding: { id: string; enabled: boolean; rules: unknown } | null;
}

export function redactionTargetKey(scope: RedactionScope, id: string): string {
  return `${scope}:${id}`;
}

export function redactionTargetBindingStatus({ binding }: RedactionTargetBinding): 'unconfigured' | 'configured' | 'pending' | 'disabled' {
  if (!binding) return 'unconfigured';
  if (binding.enabled) return 'configured';
  return binding.rules === undefined ? 'pending' : 'disabled';
}

export function redactionTargetRulesDraft(target?: RedactionTargetBinding): unknown {
  return !target?.binding || redactionTargetBindingStatus(target) === 'pending' ? [] : target.binding.rules;
}

export class RedactionTargetConflictError extends Error {}

function projectBinding(bindings: readonly PluginBinding[]): RedactionTargetBinding['binding'] {
  const binding = bindings.find(plugin => plugin.name === pluginName);
  return binding ? { id: binding.id, enabled: binding.enabled, rules: binding.options?.rules } : null;
}

export function projectRoute(route: ConfigurationRoute): RedactionTargetBinding {
  return {
    key: redactionTargetKey('route', route.id),
    scope: 'route',
    id: route.id,
    label: route.path,
    binding: projectBinding(route.plugins),
  };
}

export function projectService(service: ConfigurationService): RedactionTargetBinding {
  return {
    key: redactionTargetKey('service', service.id),
    scope: 'service',
    id: service.id,
    label: service.name,
    binding: projectBinding(service.plugins),
  };
}

export async function loadRedactionTargets(): Promise<RedactionTargetBinding[]> {
  const logical = (await getConfigSnapshot()).config.logical_configuration;
  return [
    ...logical.routes.map(projectRoute),
    ...logical.services.map(projectService),
  ];
}

type TargetCollection = { readonly plugins: readonly PluginBinding[]; readonly id: string };

function replaceBinding(
  entity: TargetCollection,
  current: readonly PluginBinding[],
  replacement: PluginBinding | null,
): readonly PluginBinding[] {
  return current.length
    ? entity.plugins.flatMap(plugin => plugin.id !== current[0]?.id ? [plugin] : replacement ? [replacement] : [])
    : replacement ? [...entity.plugins, replacement] : entity.plugins;
}

// A cleared binding keeps the plugin attached but disabled and without rules, the same shape the
// route and service editors produce when the binding is first added (pending setup). The runtime
// skips disabled bindings, so a target without rules never rejects requests.
function clearedBinding(current: readonly PluginBinding[]): PluginBinding | null {
  const existing = current[0];
  if (!existing) return null;
  const options = { ...existing.options };
  delete options.rules;
  return {
    id: existing.id,
    position: existing.position,
    name: existing.name,
    enabled: false,
    ...(Object.keys(options).length ? { options } : {}),
  };
}

function nextBinding(
  entity: TargetCollection,
  current: readonly PluginBinding[],
  rules: PluginConfigValue[] | null,
): PluginBinding | null {
  if (rules === null) return null;
  if (rules.length === 0) return clearedBinding(current);
  return {
    name: pluginName,
    id: current[0]?.id ?? uuidv4(),
    position: current[0]?.position ?? entity.plugins.reduce((max, plugin) => Math.max(max, plugin.position), -1) + 1,
    enabled: true,
    options: { ...current[0]?.options, rules },
  };
}

export async function saveRedactionTargetBinding(
  baseline: RedactionTargetBinding, rules: unknown[] | null,
): Promise<RedactionTargetBinding> {
  baseline = cloneDeep(baseline);
  // `null` removes the binding; an empty list clears the rules and leaves the binding pending setup.
  const nextRules = rules === null ? null : JSON.parse(JSON.stringify(rules)) as PluginConfigValue[];
  if (nextRules?.length && !compileRedactionRules(nextRules)) throw new Error('invalid_redaction_rules');
  const snapshot = await getConfigSnapshot();
  const logical = snapshot.config.logical_configuration;
  const collection = baseline.scope === 'route' ? logical.routes : logical.services;
  const entity = collection.find(candidate => candidate.id === baseline.id);
  const projected = baseline.scope === 'route'
    ? (entity === undefined ? undefined : projectRoute(entity as ConfigurationRoute))
    : (entity === undefined ? undefined : projectService(entity as ConfigurationService));
  if (!entity || !snapshot.config.plugin_activations.some(plugin => plugin.plugin_name === pluginName)
    || !isEqual(projected, baseline)) throw new RedactionTargetConflictError();
  const current = entity.plugins.filter(plugin => plugin.name === pluginName);
  if (current.length > 1) throw new RedactionTargetConflictError();

  const replacement = nextBinding(entity, current, nextRules);
  const plugins = replaceBinding(entity, current, replacement);
  const { pending, corrupt } = get(configurationWrite);
  if (corrupt || pending && !pending.accepted) throw new Error('configuration_write_unconfirmed');
  const nextEntity = { ...entity, plugins };
  try {
    await saveLogicalConfiguration(snapshot, baseline.scope === 'route'
      ? { ...logical, routes: logical.routes.map(item => item.id === entity.id ? nextEntity as ConfigurationRoute : item) }
      : { ...logical, services: logical.services.map(item => item.id === entity.id ? nextEntity as ConfigurationService : item) });
  } catch (error) {
    if (error instanceof ConfigurationStaleError) throw new RedactionTargetConflictError();
    throw error;
  }
  return baseline.scope === 'route'
    ? projectRoute(nextEntity as ConfigurationRoute)
    : projectService(nextEntity as ConfigurationService);
}
