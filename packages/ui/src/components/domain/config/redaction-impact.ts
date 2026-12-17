import type { ConfigurationUpstream, LogicalConfiguration, PluginBinding, RedactionAction } from '@jeffusion/bungee-types';

export interface RedactionReference {
  readonly kind: 'log' | 'out';
  readonly label: string;
  readonly actions: readonly RedactionAction[];
  readonly disabled?: boolean;
  readonly href?: string;
}

export interface RedactionRuleImpact {
  readonly id: string;
  readonly name: string;
  readonly action: 'added' | 'removed' | 'changed';
  readonly matchChanged: boolean;
  readonly nameChanged: boolean;
  readonly references: readonly RedactionReference[];
}

interface RedactionLabels {
  logs: string;
  global: string;
  routes: string;
  services: string;
  endpoint: string;
}

type ActionValue = { ruleId: string; replacement?: string };

interface BindingSite {
  readonly scope: 'global' | 'route' | 'route-endpoint' | 'service' | 'service-endpoint';
  readonly owner: string;
  readonly endpointId?: string;
}

const logSettingsHref = '/#/plugins/request-logs/settings';

function routeHref(path: string, section: 'plugins' | 'target'): string {
  return `/#/routes/edit/${encodeURIComponent(path)}?section=${section}`;
}

function serviceHref(name: string, section: 'plugins' | 'endpoints'): string {
  return `/#/services/edit/${encodeURIComponent(name)}?section=${section}`;
}

function isRedactionAction(value: unknown): value is ActionValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { ruleId?: unknown }).ruleId === 'string';
}

/** Reference listing and deletion share this capability check and action shape gate. */
function redactionActions(
  plugin: PluginBinding,
  providers?: ReadonlySet<string>,
): readonly ActionValue[] | undefined {
  if (providers && !providers.has(plugin.name)) return undefined;
  const actions: unknown = plugin.options?.actions;
  if (!Array.isArray(actions) || !actions.every(isRedactionAction)) return undefined;
  return actions;
}

function mapChanged<T>(items: readonly T[], map: (item: T) => T): readonly T[] {
  let changed = false;
  const next = items.map(item => {
    const updated = map(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : items;
}

/** Walks global, route, service and endpoint bindings and replaces individual bindings without mutating input. */
function mapBindings(
  config: LogicalConfiguration,
  transform: (plugin: PluginBinding, site: BindingSite) => PluginBinding,
): LogicalConfiguration {
  const mapPlugins = (plugins: readonly PluginBinding[], site: BindingSite) =>
    mapChanged(plugins, plugin => transform(plugin, site));
  const mapEndpoints = (
    endpoints: readonly ConfigurationUpstream[] | undefined,
    site: (endpoint: ConfigurationUpstream) => BindingSite,
  ) => endpoints === undefined ? undefined : mapChanged(endpoints, endpoint => {
    const plugins = mapPlugins(endpoint.plugins, site(endpoint));
    return plugins === endpoint.plugins ? endpoint : { ...endpoint, plugins };
  });

  const plugins = mapPlugins(config.plugins, { scope: 'global', owner: '' });
  const routes = mapChanged(config.routes, route => {
    const plugins = mapPlugins(route.plugins, { scope: 'route', owner: route.path });
    const endpoints = mapEndpoints(route.endpoints, endpoint => ({ scope: 'route-endpoint', owner: route.path, endpointId: endpoint.id }));
    if (plugins === route.plugins && endpoints === route.endpoints) return route;
    return { ...route, plugins, ...(endpoints === undefined ? {} : { endpoints }) };
  });
  const services = mapChanged(config.services, service => {
    const plugins = mapPlugins(service.plugins, { scope: 'service', owner: service.name });
    const endpoints = mapEndpoints(service.endpoints, endpoint => ({ scope: 'service-endpoint', owner: service.name, endpointId: endpoint.id }));
    if (plugins === service.plugins && endpoints === service.endpoints) return service;
    return { ...service, plugins, ...(endpoints === undefined ? {} : { endpoints }) };
  });
  if (plugins === config.plugins && routes === config.routes && services === config.services) return config;
  return { ...config, plugins, routes, services };
}

function referenceLocation(site: BindingSite, labels: RedactionLabels): { label: string; href?: string } {
  const owner = site.scope.startsWith('route') ? labels.routes : labels.services;
  const base = site.scope === 'global'
    ? labels.global
    : `${owner} · ${site.owner}${site.scope.endsWith('endpoint') ? ` · ${labels.endpoint} ${site.endpointId}` : ''}`;
  const href = site.scope === 'global' ? undefined
    : site.scope.startsWith('route')
      ? routeHref(site.owner, site.scope === 'route' ? 'plugins' : 'target')
      : serviceHref(site.owner, site.scope === 'service' ? 'plugins' : 'endpoints');
  return { label: base, href };
}

export function collectRedactionReferences(
  config: LogicalConfiguration,
  labels: RedactionLabels,
  providers?: ReadonlySet<string>,
): Map<string, RedactionReference[]> {
  const refs = new Map<string, RedactionReference[]>();
  const add = (ref: RedactionReference) => {
    for (const ruleId of new Set(ref.actions.map(action => action.ruleId))) refs.set(ruleId, [...(refs.get(ruleId) ?? []), ref]);
  };
  add({
    kind: 'log',
    label: labels.logs,
    actions: (config.logging?.redaction?.logRuleIds ?? []).map(ruleId => ({ ruleId })),
    href: logSettingsHref,
  });
  mapBindings(config, (plugin, site) => {
    const actions = redactionActions(plugin, providers);
    if (!actions) return plugin;
    const { label, href } = referenceLocation(site, labels);
    add({ kind: 'out', label, actions, disabled: !plugin.enabled, ...(href === undefined ? {} : { href }) });
    return plugin;
  });
  return refs;
}

export function removeRedactionRule(
  config: LogicalConfiguration,
  ruleId: string,
  providers: ReadonlySet<string>,
): LogicalConfiguration {
  const mapped = mapBindings(config, plugin => {
    const actions = redactionActions(plugin, providers);
    if (!actions) return plugin;
    const remaining = actions.filter(action => action.ruleId !== ruleId);
    if (remaining.length === actions.length) return plugin;
    const options = { ...plugin.options };
    if (remaining.length) options.actions = remaining;
    else delete options.actions;
    return { ...plugin, options, enabled: remaining.length ? plugin.enabled : false };
  });
  const catalog = config.logging?.redaction;
  if (!catalog) return mapped;
  const rules = catalog.rules.filter(rule => rule.id !== ruleId);
  const logRuleIds = catalog.logRuleIds.filter(id => id !== ruleId);
  if (rules.length === catalog.rules.length && logRuleIds.length === catalog.logRuleIds.length) return mapped;
  return {
    ...mapped,
    logging: { ...config.logging, redaction: { ...catalog, rules, logRuleIds } },
  };
}

export function summarizeRedactionImpacts(
  before: LogicalConfiguration,
  after: LogicalConfiguration,
  labels: { logs: string; global: string; routes: string; services: string; endpoint: string },
): RedactionRuleImpact[] {
  const oldRules = new Map((before.logging?.redaction?.rules ?? []).map(rule => [rule.id, rule]));
  const newRules = new Map((after.logging?.redaction?.rules ?? []).map(rule => [rule.id, rule]));
  const refsAfter = collectRedactionReferences(after, labels);
  const refsBefore = collectRedactionReferences(before, labels);
  const impacts: RedactionRuleImpact[] = [];

  for (const rule of after.logging?.redaction?.rules ?? []) {
    const prev = oldRules.get(rule.id);
    const references = refsAfter.get(rule.id) ?? [];
    if (!prev) {
      impacts.push({
        id: rule.id, name: rule.name, action: 'added',
        matchChanged: false, nameChanged: false, references,
      });
    } else {
      const matchChanged = prev.type !== rule.type || prev.pattern !== rule.pattern;
      const nameChanged = prev.name !== rule.name;
      if (matchChanged || nameChanged) {
        impacts.push({
          id: rule.id, name: rule.name, action: 'changed',
          matchChanged, nameChanged, references,
        });
      }
    }
  }
  for (const prev of before.logging?.redaction?.rules ?? []) {
    if (!newRules.has(prev.id)) {
      const references = refsBefore.get(prev.id) ?? [];
      impacts.push({
        id: prev.id, name: prev.name, action: 'removed',
        matchChanged: false, nameChanged: false, references,
      });
    }
  }
  return impacts;
}

export interface RedactionLogOrderImpact {
  readonly changed: boolean;
  readonly rules: readonly { readonly id: string; readonly name: string }[];
}

export function summarizeRedactionLogOrder(
  before: LogicalConfiguration,
  after: LogicalConfiguration,
): RedactionLogOrderImpact {
  const prev = before.logging?.redaction?.logRuleIds ?? [];
  const next = after.logging?.redaction?.logRuleIds ?? [];
  const changed = prev.length !== next.length || prev.some((id, index) => id !== next[index]);
  const byId = new Map((after.logging?.redaction?.rules ?? []).map(rule => [rule.id, rule.name]));
  return {
    changed,
    rules: next.map(id => ({ id, name: byId.get(id) ?? id })),
  };
}
