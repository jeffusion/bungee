import { parseConfigConstraints } from './plugin-manifest-catalog/config-constraint-parser';
import { parseConfigFields } from './plugin-manifest-catalog/config-field-parser';
import * as fs from 'fs';
import * as path from 'path';
import { CORE_HOST_VERSION } from './core-version';
import type { PluginConfigValue } from '@jeffusion/bungee-types';
import type { PluginManifest } from './plugin.types';
import { parseBoundedJson } from './plugin-manifest-catalog/manifest-json';
import { parseContributions, parseControl } from './plugin-manifest-catalog/manifest-nested-parser';
import { configUpdatePolicy, parseBindingCapabilities } from './plugin-manifest-catalog/manifest-values';
import { validateEngineRange } from './plugin-manifest-catalog/manifest-semver';
import {
  negotiateCapabilities,
  negotiateSchemaVersion,
  throwManifestValidationError,
  toPluginManifestContractSnapshot,
  validateArtifactKind,
  validateBungeeEngineRange,
  validateCapabilities,
  validateRequiredString,
  validateSchemaVersion,
  validateUiExtensionMode,
} from './plugin-artifact-negotiation';
import {
  CURRENT_PLUGIN_SCHEMA_VERSION,
  PLUGIN_MANIFEST_ENGINE_MISMATCH_ERROR,
  PLUGIN_MANIFEST_MISSING_ARTIFACT_ERROR,
  PLUGIN_MANIFEST_SCHEMA_MISMATCH_ERROR,
  PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR,
  SUPPORTED_PLUGIN_CAPABILITIES,
  type LoadedPluginArtifactManifest,
  type PluginArtifactKind,
  type PluginCapability,
  type PluginManifestNegotiationOptions,
  type PluginManifestValidationFailureCode,
  type PluginUiExtensionMode,
} from './plugin-artifact-types';

export * from './plugin-artifact-types';
export { toPluginManifestContractSnapshot } from './plugin-artifact-negotiation';

type PluginRoot = { readonly lexical: string; readonly physical: string };

async function validatePluginRoot(pluginDir: string): Promise<PluginRoot> {
  let status: fs.Stats;
  try { status = await fs.promises.lstat(pluginDir); }
  catch { throw new Error('artifact validation error: plugin directory is missing'); }
  if (status.isSymbolicLink() || !status.isDirectory()) {
    throw new Error('artifact validation error: plugin directory must be a real directory');
  }
  return { lexical: path.resolve(pluginDir), physical: await fs.promises.realpath(pluginDir) };
}

function isContained(root: string, candidate: string): boolean {
  const relation = path.relative(root, candidate);
  return relation !== '' && relation !== '..' && !relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation);
}

async function validateArtifactEntry(root: PluginRoot, entry: string, field: string): Promise<string> {
  const candidate = path.resolve(root.lexical, entry);
  if (!isContained(root.lexical, candidate)) {
    throw new Error(`artifact validation error: manifest field "${field}" escapes plugin directory`);
  }
  let status: fs.Stats;
  try { status = await fs.promises.lstat(candidate); } catch { throw new Error(`artifact validation error: manifest field "${field}" is missing`); }
  if (status.isSymbolicLink() || !status.isFile() || status.nlink !== 1) {
    throw new Error(`artifact validation error: manifest field "${field}" must be a regular file`);
  }
  const physical = await fs.promises.realpath(candidate);
  if (!isContained(root.physical, physical)) {
    throw new Error(`artifact validation error: manifest field "${field}" escapes plugin directory`);
  }
  return physical;
}

export async function loadPluginArtifactManifest(
  pluginDir: string,
  options: PluginManifestNegotiationOptions = {},
): Promise<LoadedPluginArtifactManifest> {
  const root = await validatePluginRoot(pluginDir);
  let manifestPath: string;
  try { manifestPath = await validateArtifactEntry(root, 'manifest.json', 'manifest.json'); }
  catch (error) {
    if (error instanceof Error && error.message.includes('is missing')) {
      throw new Error('artifact validation error: manifest.json is required');
    }
    throw error;
  }
  const content = await Bun.file(manifestPath).text();
  let manifest: PluginManifest;
  try {
    const value = parseBoundedJson(content, manifestPath);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError('manifest must be an object');
    manifest = value as PluginManifest;
  } catch {
    throwManifestValidationError('artifact validation error: manifest.json is invalid JSON', {
      manifestContract: 'unknown', capabilities: [], validationFailureCode: 'invalid-manifest',
    });
  }
  if ('requiresManagementAuth' in manifest) {
    throwManifestValidationError('artifact validation error: unsupported manifest field', {
      ...toPluginManifestContractSnapshot(manifest), validationFailureCode: 'invalid-manifest',
    });
  }
  try {
    if (manifest.configConstraints !== undefined) parseConfigConstraints(manifest.configConstraints as unknown as PluginConfigValue, parseConfigFields(manifest.configSchema as unknown as PluginConfigValue, 'configSchema'));
    if (manifest.control !== undefined) parseControl(manifest.control as PluginConfigValue, 'control');
    const contributes = parseContributions(manifest.contributes as PluginConfigValue | undefined, 'contributes');
    parseBindingCapabilities(manifest.bindingScopes as PluginConfigValue | undefined, manifest.bindingConfigMode, manifest.runtimeScope, contributes);
  } catch (error) {
    throwManifestValidationError(error instanceof Error ? `artifact validation error: ${error.message}` : String(error), {
      ...toPluginManifestContractSnapshot(manifest), validationFailureCode: 'invalid-manifest',
    });
  }
  const manifestContract = 'vnext' as const;
  const supportedSchemas = options.supportedSchemaVersions ?? [CURRENT_PLUGIN_SCHEMA_VERSION];
  const snapshot = toPluginManifestContractSnapshot(manifest, { manifestContract });
  let name: string;
  let version: string;
  let main: string;
  try {
    name = validateRequiredString(manifest.name, 'name');
    version = validateRequiredString(manifest.version, 'version');
    main = validateRequiredString(manifest.main, 'main');
  } catch (error) {
    throwManifestValidationError(error instanceof Error ? error.message : String(error), snapshot);
  }
  const hostVersion = options.hostVersion ?? CORE_HOST_VERSION;
  let schemaVersion: number | string;
  let artifactKind: PluginArtifactKind;
  let capabilities: PluginCapability[];
  let uiExtensionMode: PluginUiExtensionMode;
  let bungeeRange: string;
  try {
    schemaVersion = negotiateSchemaVersion(validateSchemaVersion(manifest.schemaVersion), supportedSchemas);
    artifactKind = validateArtifactKind(manifest.artifactKind);
    capabilities = negotiateCapabilities(
      validateCapabilities(manifest.capabilities),
      options.hostCapabilities ?? SUPPORTED_PLUGIN_CAPABILITIES,
    );
    uiExtensionMode = validateUiExtensionMode(manifest.uiExtensionMode);
    if (manifest.runtimeScope !== undefined && manifest.runtimeScope !== 'global' && manifest.runtimeScope !== 'scoped' && manifest.runtimeScope !== 'global-and-scoped') {
      throw new Error('invalid manifest runtimeScope');
    }
    if ((manifest.runtimeScope === 'global' || manifest.runtimeScope === 'global-and-scoped') && !capabilities.includes('hooks') && !capabilities.includes('controlPlane')) {
      throw new Error('global runtimeScope requires a runtime entry capability');
    }
    bungeeRange = validateBungeeEngineRange(manifest.engines?.bungee);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let validationFailureCode: PluginManifestValidationFailureCode | undefined;
    if (message.includes(PLUGIN_MANIFEST_SCHEMA_MISMATCH_ERROR)) validationFailureCode = 'schema-mismatch';
    else if (message.includes(PLUGIN_MANIFEST_UNSUPPORTED_CAPABILITY_ERROR)) validationFailureCode = 'unsupported-capability';
    throwManifestValidationError(message, {
      ...snapshot, schemaVersion: manifest.schemaVersion, artifactKind: manifest.artifactKind, main,
      capabilities: Array.isArray(manifest.capabilities)
        ? manifest.capabilities.filter((capability): capability is string => typeof capability === 'string')
        : [],
      uiExtensionMode: manifest.uiExtensionMode, engines: manifest.engines, validationFailureCode,
    });
  }
  const details = { ...snapshot, schemaVersion, artifactKind, main, capabilities, uiExtensionMode,
    engines: { ...manifest.engines, bungee: bungeeRange } };
  try {
    configUpdatePolicy(manifest.configUpdate, {
      capabilities, hasControl: manifest.control !== undefined, hasIngress: manifest.ingress !== undefined,
      hasManagement: manifest.management !== undefined, hasServices: manifest.services !== undefined,
      hasEndpointProviders: (manifest.contributes?.endpointProviders?.length ?? 0) > 0,
    });
  } catch (error) {
    throwManifestValidationError(
      error instanceof Error ? `artifact validation error: ${error.message}` : String(error),
      { ...details, validationFailureCode: 'invalid-manifest' },
    );
  }
  const control = manifest.control;
  if (capabilities.includes('controlPlane') !== (control !== undefined)) {
    throwManifestValidationError('artifact validation error: controlPlane capability/control declaration mismatch',
      { ...details, validationFailureCode: 'invalid-manifest' });
  }
  if (control !== undefined && (typeof control.entry !== 'string' || !Array.isArray(control.rpc))) {
    throwManifestValidationError('artifact validation error: control declaration is invalid',
      { ...details, validationFailureCode: 'invalid-manifest' });
  }
  if (Array.isArray(manifest.contributes?.api)) {
    if (manifest.control === undefined || !capabilities.includes('controlPlane')) {
      throwManifestValidationError('artifact validation error: contributes.api requires control entry and controlPlane capability',
        { ...details, validationFailureCode: 'invalid-manifest' });
    }
    const apiRoutes = new Set<string>();
    for (const [index, endpoint] of manifest.contributes.api.entries()) {
      if (endpoint.execution !== 'control') {
        throwManifestValidationError(`artifact validation error: contributes.api[${index}].execution is required and must be control`,
          { ...details, validationFailureCode: 'invalid-manifest' });
      }
      if (typeof endpoint.path === 'string' && Array.isArray(endpoint.methods)) {
        for (const method of endpoint.methods) {
          const key = `${method}:${endpoint.path.replace(/\/+$/, '') || '/'}`;
          if (apiRoutes.has(key)) {
            throwManifestValidationError(`artifact validation error: duplicate control namespace path ${endpoint.path}`,
              { ...details, validationFailureCode: 'invalid-manifest' });
          }
          apiRoutes.add(key);
        }
      }
    }
  }
  try {
    validateEngineRange(bungeeRange, 'engines.bungee', hostVersion);
  } catch {
    throwManifestValidationError(`${PLUGIN_MANIFEST_ENGINE_MISMATCH_ERROR}: ${bungeeRange} vs ${hostVersion}`,
      { ...details, validationFailureCode: 'engine-mismatch' });
  }
  if (manifest.engines?.node !== undefined) {
    try {
      validateEngineRange(manifest.engines.node, 'engines.node', process.version);
    } catch {
      throwManifestValidationError(
        `artifact validation error: engines.node is not compatible with process version: ${manifest.engines.node} vs ${process.version}`,
        { ...details, validationFailureCode: 'engine-mismatch' },
      );
    }
  }
  if (manifest.contributes?.nativeWidgets?.length && uiExtensionMode !== 'native-static') {
    throwManifestValidationError(
      'artifact validation error: manifest contributes.nativeWidgets requires uiExtensionMode "native-static"',
      { ...details, validationFailureCode: 'invalid-manifest' },
    );
  }
  if (manifest.contributes?.nativeWidgets?.length && !capabilities.includes('nativeWidgetsStatic')) {
    throwManifestValidationError(
      'artifact validation error: manifest contributes.nativeWidgets requires capability "nativeWidgetsStatic"',
      { ...details, validationFailureCode: 'invalid-manifest' },
    );
  }
  let mainPath: string;
  try { mainPath = await validateArtifactEntry(root, main, 'main'); } catch {
    throwManifestValidationError(`${PLUGIN_MANIFEST_MISSING_ARTIFACT_ERROR} at ${main}`,
      { ...details, validationFailureCode: 'missing-artifact' });
  }
  let controlPath: string | undefined;
  if (manifest.control !== undefined) {
    try { controlPath = await validateArtifactEntry(root, manifest.control.entry, 'control.entry'); } catch (error) {
      throwManifestValidationError(error instanceof Error ? error.message : String(error),
        { ...details, validationFailureCode: 'missing-artifact' });
    }
  }
  const lexicalUiAssetsPath = path.join(root.lexical, 'ui');
  let uiAssetsPath: string | undefined;
  try {
    const uiStatus = await fs.promises.lstat(lexicalUiAssetsPath);
    if (uiStatus.isSymbolicLink() || !uiStatus.isDirectory()) {
      throw new Error('artifact validation error: manifest field "ui" must be a real directory');
    }
    const physicalUiAssetsPath = await fs.promises.realpath(lexicalUiAssetsPath);
    if (!isContained(root.physical, physicalUiAssetsPath)) {
      throw new Error('artifact validation error: manifest field "ui" escapes plugin directory');
    }
    uiAssetsPath = physicalUiAssetsPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return {
    ...manifest, name, version, schemaVersion, artifactKind, main, capabilities, uiExtensionMode,
    manifestContract, engines: { ...manifest.engines, bungee: bungeeRange },
    pluginDir: root.physical, manifestPath, mainPath, ...(controlPath === undefined ? {} : { controlPath }),
    ...(uiAssetsPath === undefined ? {} : { uiAssetsPath }),
  };
}
