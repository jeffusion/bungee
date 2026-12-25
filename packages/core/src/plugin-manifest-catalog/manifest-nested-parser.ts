import type { PluginConfigValue } from '@jeffusion/bungee-types';
import type { PluginContributions, StrictPluginManifest } from './types';
import { internalRoute, relativeEntry, safeIdentifier, safeSlug } from './manifest-values';
import {
  array,
  exact,
  literal,
  optionalProperty,
  optionalString,
  PluginManifestCatalogError,
  record,
  string,
  uniqueStrings,
} from './parse-utils';

const CONTRIBUTION_FIELDS = new Set([
  'nativeWidgets', 'nativeSettingsComponent', 'api', 'widgets', 'navigation', 'settings', 'commands', 'endpointProviders', 'resourceExtensions', 'conditionCatalog',
]);
const NATIVE_WIDGET_FIELDS = new Set(['id', 'title', 'size', 'component', 'props', 'presentation']);
const API_FIELDS = new Set(['path', 'methods', 'handler', 'execution', 'capability', 'methodCapabilities']);
const WIDGET_FIELDS = new Set(['title', 'path', 'size']);
const NAVIGATION_FIELDS = new Set(['label', 'path', 'icon', 'target', 'component', 'layout']);
const COMMAND_FIELDS = new Set(['command', 'title', 'category', 'icon']);
const COMPONENT_FIELDS = new Set(['name', 'entry']);
const METADATA_FIELDS = new Set(['name', 'description', 'icon']);
const AUTHOR_FIELDS = new Set(['name', 'email', 'url']);
const REPOSITORY_FIELDS = new Set(['type', 'url']);
const ENDPOINT_PROVIDER_FIELDS = new Set(['id', 'label', 'icon', 'managePath', 'listEndpoints', 'profiles']);
const ENDPOINT_PROVIDER_PROFILE_FIELDS = new Set(['origin', 'credentialPolicy']);
const CREDENTIAL_POLICY_FIELDS = new Set(['allowedOrigins', 'allowedRequests', 'allowedHeaderNames']);
const ALLOWED_REQUEST_FIELDS = new Set(['pathname', 'methods', 'outboundHeaders']);
const OUTBOUND_HEADER_FIELDS = new Set(['passthrough', 'set']);
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'] as const;
const HEADER_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const MAX_OUTBOUND_HEADER_NAMES = 32;
const MAX_FIXED_HEADER_BYTES = 8192;
const MAX_FIXED_HEADERS_BYTES = 32768;
const POLICY_FORBIDDEN_HEADERS = new Set([
  'cookie', 'set-cookie', 'host', 'connection', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'content-length', 'accept-encoding', 'transfer-encoding', 'upgrade',
]);
const FORBIDDEN_OUTBOUND_HEADERS = new Set([
  ...POLICY_FORBIDDEN_HEADERS,
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'api-key',
]);

function validateHeaderToken(value: string, path: string): string {
  if (!HEADER_TOKEN.test(value)) throw new PluginManifestCatalogError(path, 'expected an HTTP token');
  return value;
}

function validateOutboundHeaderName(value: string, path: string, forbidden: ReadonlySet<string>): string {
  validateHeaderToken(value, path);
  const normalized = value.toLowerCase();
  if (forbidden.has(normalized)
    || normalized.startsWith('x-forwarded-') || normalized.startsWith('sec-')) {
    throw new PluginManifestCatalogError(path, 'forbidden outbound header');
  }
  return value;
}

function parseHeaderNameList(
  value: PluginConfigValue | undefined,
  path: string,
  forbidden: ReadonlySet<string>,
): readonly string[] {
  const values = array(value, path).map((item, index) =>
    validateOutboundHeaderName(string(item, `${path}[${index}]`), `${path}[${index}]`, forbidden));
  if (values.length > MAX_OUTBOUND_HEADER_NAMES) throw new PluginManifestCatalogError(path, 'too many header names');
  const normalized = values.map((item) => item.toLowerCase());
  if (new Set(normalized).size !== normalized.length) throw new PluginManifestCatalogError(path, 'header names must be unique ignoring case');
  return values;
}

function parseOutboundHeaders(
  value: PluginConfigValue,
  path: string,
  allowedHeaderNames: ReadonlySet<string>,
): { passthrough: readonly string[]; set: Readonly<Record<string, string>> } {
  const object = record(value, path);
  exact(object, OUTBOUND_HEADER_FIELDS, path);
  const passthrough = parseHeaderNameList(object.passthrough, `${path}.passthrough`, FORBIDDEN_OUTBOUND_HEADERS);
  const setObject = record(object.set, `${path}.set`);
  const set: Record<string, string> = Object.create(null) as Record<string, string>;
  let totalBytes = 0;
  if (Object.keys(setObject).length > MAX_OUTBOUND_HEADER_NAMES) {
    throw new PluginManifestCatalogError(`${path}.set`, 'too many header names');
  }
  const seen = new Set<string>();
  for (const [name, rawValue] of Object.entries(setObject)) {
    const headerPath = `${path}.set.${name}`;
    const normalized = validateOutboundHeaderName(name, headerPath, FORBIDDEN_OUTBOUND_HEADERS).toLowerCase();
    if (seen.has(normalized)) throw new PluginManifestCatalogError(`${path}.set`, 'header names must be unique ignoring case');
    if (allowedHeaderNames.has(normalized)) throw new PluginManifestCatalogError(headerPath, 'header conflicts with allowedHeaderNames');
    if (typeof rawValue !== 'string' || rawValue.length === 0 || rawValue !== rawValue.trim()
      || /[\u0000\r\n]/.test(rawValue)) {
      throw new PluginManifestCatalogError(headerPath, 'invalid fixed header value');
    }
    const bytes = new TextEncoder().encode(rawValue).byteLength;
    if (bytes > MAX_FIXED_HEADER_BYTES) throw new PluginManifestCatalogError(headerPath, 'fixed header value is too large');
    totalBytes += bytes;
    if (totalBytes > MAX_FIXED_HEADERS_BYTES) throw new PluginManifestCatalogError(`${path}.set`, 'fixed header values are too large');
    seen.add(normalized);
    set[name] = rawValue;
  }
  for (const name of passthrough) {
    const normalized = name.toLowerCase();
    if (allowedHeaderNames.has(normalized) || seen.has(normalized)) {
      throw new PluginManifestCatalogError(`${path}.passthrough`, 'header conflicts with another header group');
    }
    seen.add(normalized);
  }
  return { passthrough, set };
}

function objects<T>(value: PluginConfigValue | undefined, path: string, parse: (item: PluginConfigValue, path: string) => T): readonly T[] | undefined {
  return value === undefined ? undefined : array(value, path).map((item, index) => parse(item, `${path}[${index}]`));
}

function managementCapability(value: PluginConfigValue | undefined, path: string): string {
  const capability = string(value,path);
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(capability)) throw new PluginManifestCatalogError(path,'invalid management capability');
  return capability;
}

export function parseContributions(value: PluginConfigValue | undefined, path: string): PluginContributions | undefined {
  if (value === undefined) return undefined;
  const object = record(value, path);
  exact(object, CONTRIBUTION_FIELDS, path);
  const nativeWidgetIds = new Set<string>();
  const nativeWidgets = objects(object.nativeWidgets, `${path}.nativeWidgets`, (item, itemPath) => {
    const widget = record(item, itemPath);
    exact(widget, NATIVE_WIDGET_FIELDS, itemPath);
    const id = safeSlug(string(widget.id, `${itemPath}.id`), `${itemPath}.id`);
    if (nativeWidgetIds.has(id)) throw new PluginManifestCatalogError(`${itemPath}.id`, 'widget ids must be unique');
    nativeWidgetIds.add(id);
    return {
      id, title: string(widget.title, `${itemPath}.title`),
      size: literal(widget.size, ['small', 'medium', 'large', 'full'] as const, `${itemPath}.size`),
      component: safeIdentifier(string(widget.component, `${itemPath}.component`), `${itemPath}.component`),
      ...optionalProperty('presentation', widget.presentation === undefined ? undefined
        : literal(widget.presentation, ['kpi'] as const, `${itemPath}.presentation`)),
      ...optionalProperty('props', widget.props === undefined ? undefined : record(widget.props, `${itemPath}.props`)),
    };
  });
  const api = objects(object.api, `${path}.api`, (item, itemPath) => {
    const endpoint = record(item, itemPath);
    exact(endpoint, API_FIELDS, itemPath);
    const methods = array(endpoint.methods, `${itemPath}.methods`).map((method, index) =>
      literal(method, ['GET', 'POST', 'PUT', 'DELETE'] as const, `${itemPath}.methods[${index}]`));
    if (methods.length === 0 || new Set(methods).size !== methods.length) {
      throw new PluginManifestCatalogError(`${itemPath}.methods`, 'methods must be nonempty and unique');
    }
    return {
      path: internalRoute(string(endpoint.path, `${itemPath}.path`), `${itemPath}.path`),
      methods,
      handler: safeIdentifier(string(endpoint.handler, `${itemPath}.handler`), `${itemPath}.handler`),
      execution: literal(endpoint.execution, ['control'] as const, `${itemPath}.execution`),
      ...optionalProperty('capability', endpoint.capability === undefined ? undefined : managementCapability(endpoint.capability, `${itemPath}.capability`)),
      ...optionalProperty('methodCapabilities', endpoint.methodCapabilities === undefined ? undefined : (() => {
        const caps = record(endpoint.methodCapabilities, `${itemPath}.methodCapabilities`);
        if (Object.keys(caps).some(method => !methods.includes(method as typeof methods[number]))) throw new PluginManifestCatalogError(itemPath, 'capability method must be declared');
        return Object.fromEntries(Object.entries(caps).map(([method, value]) => [method, managementCapability(value, itemPath)]));
      })()),
    };
  });
  const parseCredentialPolicy = (policy: PluginConfigValue, policyPath: string, requiredOrigin?: string) => {
    const policyObject = record(policy, policyPath);
    exact(policyObject, CREDENTIAL_POLICY_FIELDS, policyPath);
    const origins = uniqueStrings(policyObject.allowedOrigins, `${policyPath}.allowedOrigins`, false);
    for (const [index, origin] of origins.entries()) {
      let parsed: URL;
      try { parsed = new URL(origin); } catch { throw new PluginManifestCatalogError(`${policyPath}.allowedOrigins[${index}]`, 'invalid URL'); }
      if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) {
        throw new PluginManifestCatalogError(`${policyPath}.allowedOrigins[${index}]`, 'must be an exact HTTPS origin');
      }
    }
    if (requiredOrigin !== undefined && !origins.includes(requiredOrigin)) {
      throw new PluginManifestCatalogError(`${policyPath}.allowedOrigins`, 'must include the profile origin');
    }
    const headerNames = parseHeaderNameList(
      policyObject.allowedHeaderNames,
      `${policyPath}.allowedHeaderNames`,
      POLICY_FORBIDDEN_HEADERS,
    );
    const allowedHeaderNames = new Set(headerNames.map((header) => header.toLowerCase()));
    const requests = array(policyObject.allowedRequests, `${policyPath}.allowedRequests`).map((request, index) => {
      const requestPath = `${policyPath}.allowedRequests[${index}]`;
      const requestObject = record(request, requestPath);
      exact(requestObject, ALLOWED_REQUEST_FIELDS, requestPath);
      const pathname = string(requestObject.pathname, `${requestPath}.pathname`);
      if (!pathname.startsWith('/') || pathname.includes('?') || pathname.includes('#') || pathname.includes('//')) {
        throw new PluginManifestCatalogError(`${requestPath}.pathname`, 'must be a valid absolute pathname');
      }
      const methods = array(requestObject.methods, `${requestPath}.methods`).map((method, methodIndex) =>
        literal(method, HTTP_METHODS, `${requestPath}.methods[${methodIndex}]`));
      if (methods.length === 0 || new Set(methods).size !== methods.length) {
        throw new PluginManifestCatalogError(`${requestPath}.methods`, 'methods must be nonempty and unique');
      }
      const outboundHeaders = requestObject.outboundHeaders === undefined ? undefined
        : parseOutboundHeaders(requestObject.outboundHeaders, `${requestPath}.outboundHeaders`, allowedHeaderNames);
      return { pathname, methods, ...(outboundHeaders === undefined ? {} : { outboundHeaders }) };
    });
    const requestMethods = new Set<string>();
    for (const request of requests) {
      for (const method of request.methods) {
        const key = `${request.pathname}\u0000${method}`;
        if (requestMethods.has(key)) {
          throw new PluginManifestCatalogError(`${policyPath}.allowedRequests`, 'pathname and method pairs must be unique');
        }
        requestMethods.add(key);
      }
    }
    return { allowedOrigins: origins, allowedRequests: requests, allowedHeaderNames: headerNames };
  };
  const endpointProviderIds = new Set<string>();
  const endpointProviders = objects(object.endpointProviders, `${path}.endpointProviders`, (item, itemPath) => {
    const provider = record(item, itemPath);
    exact(provider, ENDPOINT_PROVIDER_FIELDS, itemPath);
    const id = safeSlug(string(provider.id, `${itemPath}.id`), `${itemPath}.id`);
    if (endpointProviderIds.has(id)) throw new PluginManifestCatalogError(`${itemPath}.id`, 'endpoint provider ids must be unique');
    endpointProviderIds.add(id);
    const profilesValue = record(provider.profiles, `${itemPath}.profiles`);
    const profileIds = Object.keys(profilesValue);
    if (profileIds.length === 0) throw new PluginManifestCatalogError(`${itemPath}.profiles`, 'must declare at least one profile');
    const profiles: Record<string, { origin: string; credentialPolicy: ReturnType<typeof parseCredentialPolicy> }> = {};
    for (const [profileId, profileValue] of Object.entries(profilesValue)) {
      const profilePath = `${itemPath}.profiles.${profileId}`;
      safeSlug(profileId, profilePath);
      const profile = record(profileValue, profilePath);
      exact(profile, ENDPOINT_PROVIDER_PROFILE_FIELDS, profilePath);
      const origin = string(profile.origin, `${profilePath}.origin`);
      let parsed: URL;
      try { parsed = new URL(origin); } catch { throw new PluginManifestCatalogError(`${profilePath}.origin`, 'invalid URL'); }
      if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) {
        throw new PluginManifestCatalogError(`${profilePath}.origin`, 'must be an exact HTTPS origin');
      }
      profiles[profileId] = { origin, credentialPolicy: parseCredentialPolicy(profile.credentialPolicy, `${profilePath}.credentialPolicy`, origin) };
    }
    return {
      id,
      label: string(provider.label, `${itemPath}.label`),
      ...optionalProperty('icon', provider.icon === undefined ? undefined : optionalString(provider.icon, `${itemPath}.icon`)),
      ...optionalProperty('managePath', provider.managePath === undefined ? undefined : internalRoute(string(provider.managePath, `${itemPath}.managePath`), `${itemPath}.managePath`)),
      listEndpoints: safeIdentifier(string(provider.listEndpoints, `${itemPath}.listEndpoints`), `${itemPath}.listEndpoints`),
      profiles,
    };
  });
  const widgets = objects(object.widgets, `${path}.widgets`, (item, itemPath) => {
    const widget = record(item, itemPath);
    exact(widget, WIDGET_FIELDS, itemPath);
    return {
      title: string(widget.title, `${itemPath}.title`),
      path: internalRoute(string(widget.path, `${itemPath}.path`), `${itemPath}.path`),
      ...optionalProperty('size', widget.size === undefined ? undefined
        : literal(widget.size, ['small', 'medium', 'large', 'full'] as const, `${itemPath}.size`)),
    };
  });
  const navigation = objects(object.navigation, `${path}.navigation`, (item, itemPath) => {
    const navigationItem = record(item, itemPath);
    exact(navigationItem, NAVIGATION_FIELDS, itemPath);
    if (navigationItem.layout !== undefined && navigationItem.component === undefined) {
      throw new PluginManifestCatalogError(`${itemPath}.layout`, 'requires a native component');
    }
    return {
      label: string(navigationItem.label, `${itemPath}.label`),
      path: internalRoute(string(navigationItem.path, `${itemPath}.path`), `${itemPath}.path`),
      ...optionalProperty('component', navigationItem.component === undefined ? undefined
        : safeIdentifier(string(navigationItem.component, `${itemPath}.component`), `${itemPath}.component`)),
      ...optionalProperty('layout', navigationItem.layout === undefined ? undefined
        : literal(navigationItem.layout, ['standalone'] as const, `${itemPath}.layout`)),
      ...optionalProperty('icon', optionalString(navigationItem.icon, `${itemPath}.icon`)),
      ...optionalProperty('target', navigationItem.target === undefined ? undefined
        : literal(navigationItem.target, ['sidebar', 'header'] as const, `${itemPath}.target`)),
    };
  });
  const commands = objects(object.commands, `${path}.commands`, (item, itemPath) => {
    const command = record(item, itemPath);
    exact(command, COMMAND_FIELDS, itemPath);
    return {
      command: safeIdentifier(string(command.command, `${itemPath}.command`), `${itemPath}.command`),
      title: string(command.title, `${itemPath}.title`),
      ...optionalProperty('category', optionalString(command.category, `${itemPath}.category`)),
      ...optionalProperty('icon', optionalString(command.icon, `${itemPath}.icon`)),
    };
  });
  return {
    ...optionalProperty('resourceExtensions', objects(object.resourceExtensions, `${path}.resourceExtensions`, (value, field) => {
      const extension = record(value, field); exact(extension, new Set(['resource','component','path']), field);
      return { resource: literal(extension.resource, ['api-key'] as const, field), component: safeIdentifier(string(extension.component, field), field), path: literal(extension.path, ['/keys/:keyId'] as const, field) };
    })),
    ...optionalProperty('nativeWidgets', nativeWidgets), ...optionalProperty('api', api),
    ...optionalProperty('widgets', widgets), ...optionalProperty('navigation', navigation),
    ...optionalProperty('endpointProviders', endpointProviders),
    ...optionalProperty('settings', object.settings === undefined ? undefined
      : internalRoute(string(object.settings, `${path}.settings`), `${path}.settings`)),
    ...optionalProperty('nativeSettingsComponent', object.nativeSettingsComponent === undefined ? undefined
      : safeIdentifier(string(object.nativeSettingsComponent, `${path}.nativeSettingsComponent`), `${path}.nativeSettingsComponent`)),
    ...optionalProperty('commands', commands),
    ...optionalProperty('conditionCatalog', object.conditionCatalog === undefined ? undefined
      : safeIdentifier(string(object.conditionCatalog, `${path}.conditionCatalog`), `${path}.conditionCatalog`)),
  };
}

export function parseControl(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['control'] {
  if (value === undefined) return undefined;
  const object = record(value, path);
  exact(object, new Set(['entry', 'rpc']), path);
  const names = new Set<string>();
  const rpc = array(object.rpc, `${path}.rpc`).map((item, index) => {
    const rpcPath = `${path}.rpc[${index}]`;
    const declaration = record(item, rpcPath);
    exact(declaration, new Set(['name', 'access']), rpcPath);
    const name = safeIdentifier(string(declaration.name, `${rpcPath}.name`), `${rpcPath}.name`);
    if (names.has(name)) throw new PluginManifestCatalogError(`${rpcPath}.name`, 'rpc names must be unique');
    names.add(name);
    return { name, access: literal(declaration.access, ['bound-attempt'] as const, `${rpcPath}.access`) };
  });
  return { entry: relativeEntry(string(object.entry, `${path}.entry`), `${path}.entry`, 'main'), rpc };
}

export function parseMetadata(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['metadata'] {
  if (value === undefined) return undefined;
  const object = record(value, path);
  exact(object, METADATA_FIELDS, path);
  return {
    ...optionalProperty('name', optionalString(object.name, `${path}.name`)),
    ...optionalProperty('description', optionalString(object.description, `${path}.description`)),
    ...optionalProperty('icon', optionalString(object.icon, `${path}.icon`)),
  };
}

export function parseUi(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['ui'] {
  if (value === undefined) return undefined;
  const object = record(value, path);
  exact(object, new Set(['components']), path);
  const components = objects(object.components, `${path}.components`, (item, itemPath) => {
    const component = record(item, itemPath);
    exact(component, COMPONENT_FIELDS, itemPath);
    return {
      name: safeIdentifier(string(component.name, `${itemPath}.name`), `${itemPath}.name`),
      entry: relativeEntry(string(component.entry, `${itemPath}.entry`), `${itemPath}.entry`, 'ui'),
    };
  });
  return { ...optionalProperty('components', components) };
}

export function parseAuthor(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['author'] {
  if (value === undefined || typeof value === 'string') return value === undefined ? undefined : string(value, path);
  const object = record(value, path);
  exact(object, AUTHOR_FIELDS, path);
  return {
    name: string(object.name, `${path}.name`),
    ...optionalProperty('email', optionalString(object.email, `${path}.email`)),
    ...optionalProperty('url', optionalString(object.url, `${path}.url`)),
  };
}

export function parseRepository(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['repository'] {
  if (value === undefined || typeof value === 'string') return value === undefined ? undefined : string(value, path);
  const object = record(value, path);
  exact(object, REPOSITORY_FIELDS, path);
  return { type: string(object.type, `${path}.type`), url: string(object.url, `${path}.url`) };
}

export function parseStringRecord(value: PluginConfigValue | undefined, path: string): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  const object = record(value, path);
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(object)) {
    if (key.length === 0) throw new PluginManifestCatalogError(path, 'keys must not be empty');
    output[key] = string(item, `${path}.${key}`);
  }
  return output;
}

export function parseTranslations(value: PluginConfigValue | undefined, path: string): StrictPluginManifest['translations'] {
  if (value === undefined) return undefined;
  const object = record(value, path);
  const translations: Record<string, Readonly<Record<string, string>>> = {};
  for (const [locale, messages] of Object.entries(object)) {
    if (locale.length === 0) throw new PluginManifestCatalogError(path, 'locale must not be empty');
    translations[locale] = parseStringRecord(messages, `${path}.${locale}`) ?? {};
  }
  return translations;
}

export function parseOptionalStringList(value: PluginConfigValue | undefined, path: string): readonly string[] | undefined {
  return value === undefined ? undefined : uniqueStrings(value, path);
}
