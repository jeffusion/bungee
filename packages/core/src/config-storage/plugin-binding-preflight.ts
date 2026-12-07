import type { LogicalConfiguration, PluginBindingScope } from '@jeffusion/bungee-types';
import type { ConfigurationCompileOptions } from './plugin-schema';
import { ConfigRepositoryError } from './repository-types';

type ScopedConfiguration = Pick<LogicalConfiguration, 'services' | 'routes'>;
type ScopeOptions = Pick<ConfigurationCompileOptions, 'globalPlugins' | 'pluginBindingScopes'>;

export type InvalidScopedPluginBinding = {
  scope: PluginBindingScope;
  path: string;
  owner: string;
  plugin: string;
  enabled: boolean;
  reason: 'global_plugin' | 'disallowed_scope';
  allowedScopes: readonly PluginBindingScope[];
};

function quote(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, char =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function endpointLabel(target: unknown): string {
  if (typeof target === 'string') {
    try {
      const url = new URL(target);
      if (url.origin !== 'null') return `endpoint ${quote(url.origin + url.pathname)}`;
    } catch { /* Do not echo unparsed targets. */ }
  }
  return 'endpoint';
}

export function findInvalidScopedPluginBindings(
  config: ScopedConfiguration | undefined,
  options?: ScopeOptions,
): InvalidScopedPluginBinding[] {
  const issues: InvalidScopedPluginBinding[] = [];
  if (!config || (!options?.globalPlugins?.size && !options?.pluginBindingScopes?.size)) return issues;

  function inspect(bindings: unknown, path: string, scope: PluginBindingScope, owner: () => string): void {
    if (!Array.isArray(bindings)) return;
    bindings.forEach((binding, index) => {
      if (typeof binding?.name !== 'string') return;
      const plugin = binding.name;
      const global = options?.globalPlugins?.has(plugin);
      const allowed = options?.pluginBindingScopes?.get(plugin);
      if (!global && (!allowed || allowed.includes(scope))) return;
      issues.push({
        scope, path: `${path}[${index}]`, owner: owner(), plugin, enabled: binding.enabled !== false,
        reason: global ? 'global_plugin' : 'disallowed_scope', allowedScopes: global ? [] : allowed ?? [],
      });
    });
  }

  function inspectEndpoints(endpoints: unknown, path: string, owner: () => string): void {
    if (!Array.isArray(endpoints)) return;
    endpoints.forEach((endpoint, index) => {
      inspect(endpoint?.plugins, `${path}.endpoints[${index}].plugins`, 'upstream',
        () => `${owner()} ${endpointLabel(endpoint?.target)}`);
    });
  }

  if (Array.isArray(config.services)) config.services.forEach((service, index) => {
    const path = `services[${index}]`;
    const owner = () => typeof service?.name === 'string' ? `service ${quote(service.name)}` : 'service';
    inspect(service?.plugins, `${path}.plugins`, 'service', owner);
    inspectEndpoints(service?.endpoints, path, owner);
  });
  if (Array.isArray(config.routes)) config.routes.forEach((route, index) => {
    const path = `routes[${index}]`;
    const owner = () => typeof route?.path === 'string' ? `route ${quote(route.path)}` : 'route';
    inspect(route?.plugins, `${path}.plugins`, 'route', owner);
    if (route && typeof route === 'object' && 'endpoints' in route) inspectEndpoints(route.endpoints, path, owner);
  });
  return issues;
}

export function formatInvalidScopedPluginBindings(issues: readonly InvalidScopedPluginBinding[]): string {
  const details = issues.map(({ owner, path, plugin, enabled, scope, reason, allowedScopes }) => {
    const allowed = reason === 'global_plugin'
      ? 'global provider plugin; allowed: global'
      : `allowed: ${allowedScopes.join(', ') || 'none'}`;
    return `${owner} at ${path}: plugin ${quote(plugin)} (${enabled ? 'enabled' : 'disabled'}) cannot be bound to ${scope} scope (${allowed})`;
  });
  return `Incompatible plugin bindings: ${details.join('; ')}. Remove these bindings or move them to an allowed scope before upgrading. Disabling a binding is not enough.`;
}

export function assertCompatibleScopedPluginBindings(config: ScopedConfiguration, options: ScopeOptions): void {
  const issues = findInvalidScopedPluginBindings(config, options);
  if (issues.length) throw new ConfigRepositoryError('invalid_configuration', formatInvalidScopedPluginBindings(issues));
}
