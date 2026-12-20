import { extname } from 'node:path';
import type {
  PluginBindingConfigMode, PluginBindingScope, PluginConfigUpdatePolicy, PluginConfigValue, PluginRuntimeScope,
} from '@jeffusion/bungee-types';
import { VALID_PLUGIN_CONFIG_UPDATE_POLICIES } from '@jeffusion/bungee-types';
import { literal, PluginManifestCatalogError, uniqueStrings } from './parse-utils';

const BINDING_SCOPES = Object.freeze(['route', 'service', 'upstream'] as const);
const BINDING_CONFIG_MODES = ['inline', 'settings-page'] as const;

type BindingManifest = {
  runtimeScope?: PluginRuntimeScope;
  bindingScopes?: readonly PluginBindingScope[];
  bindingConfigMode?: PluginBindingConfigMode;
  contributes?: { endpointProviders?: readonly unknown[] };
};

export function pluginBindingCapabilities(manifest: BindingManifest & { capabilities?: readonly string[] }):
  Required<Omit<BindingManifest, 'runtimeScope' | 'contributes'>> & { bodyRedaction?: true } {
  const bodyRedaction = manifest.capabilities?.includes('bodyRedaction');
  // A pure endpoint provider is instantiated by the host per provider endpoint;
  // it is never a middleware users bind by hand.
  const unbindable = manifest.runtimeScope === 'global' || (manifest.contributes?.endpointProviders?.length ?? 0) > 0;
  return {
    bindingScopes: manifest.bindingScopes ?? (unbindable ? [] : BINDING_SCOPES),
    bindingConfigMode: bodyRedaction ? 'settings-page' : manifest.bindingConfigMode ?? 'inline',
    ...(bodyRedaction ? { bodyRedaction: true } : {}),
  };
}

export function parseBindingCapabilities(
  scopes: PluginConfigValue | undefined,
  mode: PluginConfigValue | undefined,
  runtimeScope: PluginRuntimeScope | undefined,
  contributes: { settings?: string; navigation?: readonly { path: string }[] } | undefined,
): Pick<BindingManifest, 'bindingScopes' | 'bindingConfigMode'> {
  const bindingScopes = scopes === undefined ? undefined : uniqueStrings(scopes, 'bindingScopes', false)
    .map((scope, index) => literal(scope, BINDING_SCOPES, `bindingScopes[${index}]`));
  const bindingConfigMode = mode === undefined ? undefined : literal(mode, BINDING_CONFIG_MODES, 'bindingConfigMode');
  if (runtimeScope === 'global' && bindingScopes !== undefined) {
    throw new PluginManifestCatalogError('bindingScopes', 'global plugins cannot declare binding scopes');
  }
  if (bindingConfigMode === 'settings-page') {
    if (runtimeScope === 'global') {
      throw new PluginManifestCatalogError('bindingConfigMode', 'global plugins cannot declare a binding settings page');
    }
    const path = contributes?.settings ?? (contributes?.navigation?.length === 1 ? contributes.navigation[0]?.path : undefined);
    if (!path || path.includes(':')) {
      throw new PluginManifestCatalogError('bindingConfigMode', 'settings-page requires an explicit settings path or one static navigation page');
    }
  }
  return {
    ...(bindingScopes === undefined ? {} : { bindingScopes }),
    ...(bindingConfigMode === undefined ? {} : { bindingConfigMode }),
  };
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ROUTE_SEGMENT = /^(?:[A-Za-z0-9_~-]+|:[A-Za-z_$][A-Za-z0-9_$]*)$/;
const PORTABLE_PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const OBJECT_PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));
const ECMASCRIPT_RESERVED_WORDS = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);
const MAIN_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);
const UI_EXTENSIONS = new Set(['.svelte']);

export const PLUGIN_PERMISSIONS = [
  'network', 'filesystem', 'database', 'storage',
  'ui:modals', 'ui:popups', 'ui:forms', 'ui:navigation',
  'api:routes', 'api:plugins', 'api:logs',
] as const;

export function isDangerousObjectName(value: string): boolean {
  return value === 'prototype' || OBJECT_PROTOTYPE_NAMES.has(value);
}

export function safeIdentifier(value: string, path: string): string {
  if (!IDENTIFIER.test(value) || isDangerousObjectName(value)
    || ECMASCRIPT_RESERVED_WORDS.has(value)) {
    throw new PluginManifestCatalogError(path, 'invalid safe identifier');
  }
  return value;
}

export function safeSlug(value: string, path: string): string {
  if (!SLUG.test(value) || isDangerousObjectName(value)) {
    throw new PluginManifestCatalogError(path, 'invalid identifier');
  }
  return value;
}

export function relativeEntry(value: string, path: string, kind: 'main' | 'ui'): string {
  const segments = value.split('/');
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')
    || segments.some((segment) => segment === '.' || segment === '..' || !PORTABLE_PATH_SEGMENT.test(segment))) {
    throw new PluginManifestCatalogError(path, 'must use safe portable path segments without dot segments');
  }
  const extensions = kind === 'main' ? MAIN_EXTENSIONS : UI_EXTENSIONS;
  if (!extensions.has(extname(value).toLowerCase())) {
    throw new PluginManifestCatalogError(path, `has an unsupported ${kind} extension`);
  }
  return value;
}

/** Host-visible manifest facts that bound which configuration update policy is granted. */
export type PluginConfigUpdateContext = Readonly<{
  capabilities: readonly string[];
  hasControl: boolean;
  hasIngress: boolean;
  hasManagement: boolean;
  hasServices: boolean;
  hasEndpointProviders: boolean;
}>;

/**
 * Resolves the declared configuration update policy. `dynamic` is a request the
 * host grants only for stateless worker hooks: a plugin that owns ingress,
 * control-plane, management, service, endpoint-provider or request-logging
 * surfaces is replaced for every publication instead.
 */
export function configUpdatePolicy(
  value: PluginConfigValue | undefined,
  context: PluginConfigUpdateContext,
): PluginConfigUpdatePolicy | undefined {
  if (value === undefined) return undefined;
  const policy = VALID_PLUGIN_CONFIG_UPDATE_POLICIES.find((candidate) => candidate === value);
  if (policy === undefined) {
    throw new PluginManifestCatalogError('configUpdate', 'expected static or dynamic');
  }
  if (policy === 'static') return policy;
  if (!context.capabilities.includes('hooks')) {
    throw new PluginManifestCatalogError('configUpdate', 'dynamic configUpdate requires the hooks capability');
  }
  if (context.capabilities.includes('requestLogging')) {
    throw new PluginManifestCatalogError('configUpdate', 'dynamic configUpdate is not supported for request logging plugins');
  }
  for (const [owned, surface] of [
    [context.hasIngress, 'ingress'], [context.hasManagement, 'management'],
    [context.hasServices, 'service'], [context.hasEndpointProviders, 'endpoint provider'],
    [context.hasControl, 'control plane'],
  ] as const) {
    if (owned) {
      throw new PluginManifestCatalogError('configUpdate', `dynamic configUpdate is not supported for ${surface} plugins`);
    }
  }
  return policy;
}

export function internalRoute(value: string, path: string): string {
  if (!value.startsWith('/') || value === '/' || value.includes('\\') || value.includes('?')
    || value.includes('#') || value.includes('//')) {
    throw new PluginManifestCatalogError(path, 'invalid internal path');
  }
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => (!ROUTE_SEGMENT.test(segment) && segment !== ':keyId') || segment === '.' || segment === '..')) {
    throw new PluginManifestCatalogError(path, 'invalid internal path segment');
  }
  return value;
}
