import { PluginDependencyGraph } from '../plugin-dependencies';
import { readdir, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PluginConfigUpdatePolicy, Sha256Digest } from '@jeffusion/bungee-types';
import type { PluginScanRoot } from '../plugin-path-resolver';
import { hashConfigurationContent } from '../config-storage/content-hash';
import type { ConfigurationCompileOptions } from '../config-storage/plugin-schema';
import { finalizePluginManifestRecord, loadPluginManifestRecord } from './manifest-filesystem';
import { pluginBindingCapabilities } from './manifest-values';
import { PluginManifestCatalogError } from './parse-utils';
import type { PluginManifestRecord, PluginManifestRecordBase, ReadonlyPluginConfigField } from './types';

export interface CatalogPathResolver {
  getScanRoots?: () => PluginScanRoot[];
  getScanDirectories?: () => string[];
}

export interface PluginManifestCatalogBuildOptions {
  scanDirectories?: readonly string[];
  pathResolver?: CatalogPathResolver;
}

export type BuildPluginManifestCatalogOptions = PluginManifestCatalogBuildOptions;
const CATALOG_CONSTRUCTOR_TOKEN = Symbol('PluginManifestCatalog.constructor');

function hashRecords(records: readonly PluginManifestRecord[]): Sha256Digest {
  const semanticCatalog = records.map(({ name, manifest, runtimeHash }) => ({ name, manifest, runtimeHash }));
  return hashConfigurationContent(semanticCatalog);
}

function fields(fieldsToVisit: readonly ReadonlyPluginConfigField[]): ReadonlyPluginConfigField[] {
  const found: ReadonlyPluginConfigField[] = [];
  const pending = [...fieldsToVisit];
  while (pending.length > 0) {
    const field = pending.pop();
    if (field === undefined) continue;
    found.push(field);
    if (field.properties) pending.push(...field.properties);
    if (field.items) pending.push(field.items);
  }
  return found;
}

function validateCatalogReferences(records: readonly PluginManifestRecordBase[]): void {
  const names = new Set(records.map(({ name }) => name));
  const componentOwners = new Map<string, string>();
  for (const record of records) {
    for (const component of record.manifest.ui?.components ?? []) {
      const owner = componentOwners.get(component.name);
      if (owner !== undefined) {
        throw new PluginManifestCatalogError(
          `${record.name}.ui.components`, `duplicate UI component ${component.name} also declared by ${owner}`,
        );
      }
      componentOwners.set(component.name, record.name);
    }
    const ownComponents = new Set((record.manifest.ui?.components ?? []).map(value => value.name));
    if (record.manifest.management?.loginComponent && !ownComponents.has(record.manifest.management.loginComponent)) throw new PluginManifestCatalogError(record.name, 'management loginComponent must be a declared UI component');
    if (record.manifest.management?.setupComponent && !ownComponents.has(record.manifest.management.setupComponent)) throw new PluginManifestCatalogError(record.name, 'management setupComponent must be a declared UI component');
    for (const extension of record.manifest.contributes?.resourceExtensions ?? []) if (!ownComponents.has(extension.component)) throw new PluginManifestCatalogError(record.name, 'resource component must be a declared UI component');
    for (const field of fields(record.configSchema)) {
      if (field.catalogPlugin !== undefined && !names.has(field.catalogPlugin)) {
        throw new PluginManifestCatalogError(
          `${record.name}.configSchema.${field.name}.catalogPlugin`,
          `unknown catalog plugin ${field.catalogPlugin}`,
        );
      }
    }
  }
}

export class PluginManifestCatalog {
  readonly hash: Sha256Digest;
  readonly dependencies: PluginDependencyGraph;
  readonly #records: ReadonlyMap<string, PluginManifestRecord>;

  private constructor(records: readonly PluginManifestRecord[], token: symbol) {
    if (token !== CATALOG_CONSTRUCTOR_TOKEN) throw new TypeError('PluginManifestCatalog constructor is private');
    const ordered = [...records].sort((left, right) => left.name.localeCompare(right.name));
    this.dependencies = new PluginDependencyGraph(ordered.map(record => record.manifest));
    this.#records = new Map(ordered.map((record) => [record.name, record]));
    this.hash = hashRecords(ordered);
    Object.freeze(this);
  }

  static async build(options: PluginManifestCatalogBuildOptions): Promise<PluginManifestCatalog> {
    const declaredRoots = options.scanDirectories?.map((path) => ({ path, required: true }))
      ?? options.pathResolver?.getScanRoots?.()
      ?? options.pathResolver?.getScanDirectories?.().map((path) => ({ path, required: true }))
      ?? [];
    if (declaredRoots.length === 0 || !declaredRoots.some(({ required }) => required)) {
      throw new PluginManifestCatalogError('scanDirectories', 'at least one required scan root is required');
    }
    const roots = (await Promise.all(declaredRoots.map(canonicalRoot))).filter((root) => root !== undefined);
    if (!roots.some(({ required }) => required)) {
      throw new PluginManifestCatalogError('scanDirectories', 'no required scan root exists');
    }
    const uniqueRoots = [...new Map(roots.map((root) => [root.path, root])).values()]
      .sort((left, right) => left.path.localeCompare(right.path));
    const records: PluginManifestRecordBase[] = [];
    const names = new Set<string>();
    for (const root of uniqueRoots) {
      const entries = (await readdir(root.path, { withFileTypes: true }))
        .sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (!await stat(resolve(root.path, entry.name, 'manifest.json')).then(() => true).catch(() => false)) continue;
        const record = await loadPluginManifestRecord(resolve(root.path, entry.name), root.path);
        if (names.has(record.name)) throw new PluginManifestCatalogError(record.name, 'duplicate plugin name');
        names.add(record.name);
        records.push(record);
      }
    }
    if (records.length === 0) throw new PluginManifestCatalogError('scanDirectories', 'catalog must contain at least one plugin');
    validateCatalogReferences(records);
    new PluginDependencyGraph(records.map(record => record.manifest));
    const finalized = await Promise.all(records.map(finalizePluginManifestRecord));
    return new PluginManifestCatalog(finalized, CATALOG_CONSTRUCTOR_TOKEN);
  }

  get(name: string): PluginManifestRecord | undefined { return this.#records.get(name); }
  has(name: string): boolean { return this.#records.has(name); }
  names(): readonly string[] { return Object.freeze([...this.#records.keys()]); }
  records(): readonly PluginManifestRecord[] { return Object.freeze([...this.#records.values()]); }
  schemaEntries(): ReadonlyMap<string, readonly ReadonlyPluginConfigField[]> {
    return new Map([...this.#records].map(([name, record]) => [name, record.configSchema]));
  }
  /** Declared configuration update policy per plugin; an omitted declaration is `static`. */
  configUpdatePolicies(): ReadonlyMap<string, PluginConfigUpdatePolicy> {
    return new Map([...this.#records].map(([name, record]) => [name, record.manifest.configUpdate ?? 'static']));
  }
  toCompileOptions(): ConfigurationCompileOptions {
    const endpointProviders = new Map<string, Map<string, Map<string, string>>>();
    for (const [name, record] of this.#records) {
      const contributed = record.manifest.contributes?.endpointProviders;
      if (!contributed?.length) continue;
      const byProvider = new Map<string, Map<string, string>>();
      for (const provider of contributed) {
        byProvider.set(provider.id, new Map(Object.entries(provider.profiles).map(([profile, { origin }]) => [profile, origin])));
      }
      endpointProviders.set(name, byProvider);
    }
    return Object.freeze({
      rejectLegacyAuth: true,
      managementProviders: new Set([...this.#records.values()].filter(record => record.manifest.management).map(record => record.name)),
      pluginSchemas: this.schemaEntries(),
      endpointProviders,
      pluginBindingScopes: new Map([...this.#records].map(([name, { manifest }]) => [name, pluginBindingCapabilities(manifest).bindingScopes])),
      pluginConstraints: new Map([...this.#records].map(([name, record]) => [name, record.manifest.configConstraints ?? []])),
      availablePlugins: new Set(this.#records.keys()),
      pluginCatalogHash: this.hash,
      pluginDependencies: this.dependencies,
      globalPlugins: new Set([...this.#records.values()].filter(record => record.manifest.runtimeScope === 'global').map(record => record.name)),
    });
  }
}

async function canonicalRoot(root: PluginScanRoot): Promise<PluginScanRoot | undefined> {
  const absolute = resolve(root.path);
  try {
    const status = await stat(absolute);
    if (!status.isDirectory()) throw new PluginManifestCatalogError(absolute, 'scan root must be a directory');
    return { path: await realpath(absolute), required: root.required };
  } catch (error) {
    if (!root.required && error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    if (error instanceof PluginManifestCatalogError) throw error;
    throw new PluginManifestCatalogError(absolute, root.required ? 'required scan root is missing or unreadable' : 'scan root is unreadable', { cause: error });
  }
}

export async function buildPluginManifestCatalog(
  options: PluginManifestCatalogBuildOptions,
): Promise<PluginManifestCatalog> {
  return PluginManifestCatalog.build(options);
}
