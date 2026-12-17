import type { ConfigurationUpstream, LogicalConfiguration, PluginBinding } from '@jeffusion/bungee-types';

/** Visits every binding owner scope: global, service, route and the endpoints of both. */
export function mapPluginBindings(
  logical: LogicalConfiguration,
  map: (binding: PluginBinding, path: string) => PluginBinding,
): LogicalConfiguration {
  const replace = (bindings: readonly PluginBinding[], path: string): PluginBinding[] =>
    bindings.map((binding, index) => map(binding, `${path}[${index}]`));
  const endpoints = (values: readonly ConfigurationUpstream[], path: string): ConfigurationUpstream[] =>
    values.map((endpoint, index) => ({ ...endpoint, plugins: replace(endpoint.plugins, `${path}[${index}].plugins`) }));
  return {
    ...logical,
    plugins: replace(logical.plugins, 'plugins'),
    services: logical.services.map((service, index) => {
      const path = `services[${index}]`;
      return { ...service, plugins: replace(service.plugins, `${path}.plugins`),
        endpoints: endpoints(service.endpoints, `${path}.endpoints`) };
    }),
    routes: logical.routes.map((route, index) => {
      const path = `routes[${index}]`;
      return { ...route, plugins: replace(route.plugins, `${path}.plugins`),
        ...(route.endpoints === undefined ? {} : { endpoints: endpoints(route.endpoints, `${path}.endpoints`) }) };
    }),
  };
}

/** Bindings with their configuration paths, in normalized order. */
export function pluginBindings(logical: LogicalConfiguration): readonly (readonly [PluginBinding, string])[] {
  const found: [PluginBinding, string][] = [];
  mapPluginBindings(logical, (binding, path) => {
    found.push([binding, path]);
    return binding;
  });
  return found;
}
