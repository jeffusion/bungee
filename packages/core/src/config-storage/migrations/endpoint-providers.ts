import type { Database } from 'bun:sqlite';
import type { ConfigurationAggregate, ConfigurationUpstream, EndpointProviderRef, PluginBinding } from '@jeffusion/bungee-types';
import { randomUUID } from 'node:crypto';
import { readActivePublication, readPublicationOwner } from '../active-publication';
import { auditConfigurationTables, verifyActiveRequestIdentity } from '../cross-table-audit';
import { hashConfigurationContent, hashConfigurationRequest } from '../content-hash';
import { commitTransaction } from '../commit-transaction';
import { readManagementProtection } from '../management-protection';
import { finalizeOfflineOperation } from '../operation-store';
import { prepareCommitCommand } from '../prepared-command';
import { readRawActiveAggregate } from '../read-materialization';
import { verifyRepositoryIntegrity, readRepositorySnapshot } from '../repository-snapshot';
import { ConfigRepositoryError, type ConfigRepositoryOptions } from '../repository-types';
import { canonicalServingAggregate } from '../serving-snapshot';
import { sqliteGet } from '../sqlite-query';
import { requireNoUnfinishedOperations } from '../unfinished-operations';
import type { ConfigMigration } from './plan';

const UPGRADE = 'endpoint provider upgrade';
const CHATGPT_PLUGIN = 'chatgpt-oauth';
const CHATGPT_PROVIDER = 'chatgpt-account';

type LegacyManagedBy = {
  readonly plugin?: unknown;
  readonly contributionId?: unknown;
  readonly bindingId?: unknown;
};

type RawBinding = {
  readonly id?: unknown;
  readonly position?: unknown;
  readonly name?: unknown;
  readonly options?: unknown;
  readonly enabled?: unknown;
};

type RawEndpoint = Record<string, unknown> & {
  readonly managedBy?: LegacyManagedBy;
  readonly provider?: unknown;
  readonly plugins?: unknown;
};

type RawOwner = Record<string, unknown> & { readonly endpoints?: unknown };

/** Data-only step: `managedBy` + accountRef binding becomes a self-contained endpoint provider reference. */
export const ENDPOINT_PROVIDERS_MIGRATION: ConfigMigration = {
  version: 19,
  name: 'endpoint_providers',
  up() {},
};

function fail(message: string): never {
  throw new ConfigRepositoryError('migration_failed', `${UPGRADE}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function accountRefOf(bindings: readonly RawBinding[], managedBy: LegacyManagedBy): string {
  const bindingId = managedBy.bindingId;
  const plugin = managedBy.plugin;
  if (typeof bindingId !== 'string' || typeof plugin !== 'string') {
    fail('managed endpoint binding identity is invalid');
  }
  const matches = bindings.filter(binding => binding.id === bindingId && binding.name === plugin);
  if (matches.length !== 1) fail('managed endpoint must reference exactly one binding');
  const options = matches[0]!.options;
  if (!isObject(options) || typeof options.accountRef !== 'string' || options.accountRef.length === 0) {
    fail('managed endpoint binding is missing accountRef');
  }
  return options.accountRef;
}

function convertEndpoint(
  endpoint: RawEndpoint,
  bindingId: string,
  plugin: string,
): { readonly endpoint: ConfigurationUpstream; readonly changed: boolean } {
  const managedBy = endpoint.managedBy;
  if (!isObject(managedBy)) return { endpoint: endpoint as unknown as ConfigurationUpstream, changed: false };
  const rawBindings = Array.isArray(endpoint.plugins) ? endpoint.plugins as readonly RawBinding[] : [];
  const ref = accountRefOf(rawBindings, managedBy);
  const contributionId = managedBy.contributionId;
  if (typeof contributionId !== 'string' || contributionId.length === 0) {
    fail('managed endpoint contributionId is invalid');
  }

  let provider: EndpointProviderRef;
  let target = endpoint.target;
  if (plugin === CHATGPT_PLUGIN) {
    if (contributionId === 'chatgpt-siwc') {
      provider = { plugin: CHATGPT_PLUGIN, provider: CHATGPT_PROVIDER, profile: 'siwc', ref };
      target = 'https://api.openai.com';
    } else if (contributionId === 'chatgpt' || contributionId === 'upstream') {
      provider = { plugin: CHATGPT_PLUGIN, provider: CHATGPT_PROVIDER, profile: 'codex', ref };
      target = 'https://chatgpt.com';
    } else {
      fail(`unknown ChatGPT endpoint contribution ${contributionId}`);
    }
  } else {
    provider = { plugin, provider: contributionId, profile: 'default', ref };
  }

  const remaining = rawBindings
    .filter(binding => !(binding.id === bindingId && binding.name === plugin))
    .map((binding, position) => ({ ...binding, position }));

  const { managedBy: _managedBy, plugins: _plugins, ...rest } = endpoint;
  return {
    endpoint: {
      ...rest,
      target: target as string,
      provider,
      plugins: remaining as unknown as PluginBinding[],
    } as unknown as ConfigurationUpstream,
    changed: true,
  };
}

function convertOwner(owner: RawOwner): { readonly owner: RawOwner; readonly changed: boolean } {
  if (!Array.isArray(owner.endpoints)) return { owner, changed: false };
  let changed = false;
  const endpoints = owner.endpoints.map(candidate => {
    if (!isObject(candidate)) return candidate;
    const raw = candidate as RawEndpoint;
    const managedBy = raw.managedBy;
    if (!isObject(managedBy)) return candidate;
    const bindingId = managedBy.bindingId;
    const plugin = managedBy.plugin;
    if (typeof bindingId !== 'string' || typeof plugin !== 'string') fail('managed endpoint marker is invalid');
    const result = convertEndpoint(raw, bindingId, plugin);
    changed ||= result.changed;
    return result.endpoint;
  });
  return { owner: changed ? { ...owner, endpoints } : owner, changed };
}

/** Runs inside the schema migration transaction, never as a runtime format fallback. */
export function convertManagedEndpointsToProviders(db: Database, options: ConfigRepositoryOptions): void {
  // Without a managed endpoint and without a publication to resume, an unrelated upgrade never reads the old configuration.
  if (readPublicationOwner(db) === null
      && sqliteGet(db, "SELECT 1 FROM upstreams WHERE json_extract(policy_json, '$.managedBy') IS NOT NULL LIMIT 1") === null) return;

  verifyRepositoryIntegrity(db);
  const audited = auditConfigurationTables(db);
  const raw = readRawActiveAggregate(db) as ConfigurationAggregate;
  const rawHash = hashConfigurationContent(raw);
  if (rawHash !== audited.activeRevisionRow.content_hash) {
    throw new ConfigRepositoryError('schema_corrupt', 'pre-upgrade configuration content hash does not match');
  }
  verifyActiveRequestIdentity(audited, raw);

  let changed = false;
  const logical = raw.logical_configuration;
  const services = logical.services.map(service => {
    const next = convertOwner(service as unknown as RawOwner);
    changed ||= next.changed;
    return next.owner;
  });
  const routes = logical.routes.map(route => {
    const next = convertOwner(route as unknown as RawOwner);
    changed ||= next.changed;
    return next.owner;
  });

  if (!changed) {
    // Nothing to convert. An unfinished publication may only resume from a snapshot this version can load.
    const owner = readPublicationOwner(db);
    if (owner !== null) {
      try { readActivePublication(db); }
      catch (error) {
        if (!(error instanceof ConfigRepositoryError) || error.code !== 'invalid_configuration') throw error;
        throw new ConfigRepositoryError('migration_failed', `${UPGRADE} cannot resume publication ${owner.operation.mutation_id} (${owner.operation.state}); finish it with the previous executable before upgrading`);
      }
    }
    return;
  }

  requireNoUnfinishedOperations(db, UPGRADE);
  const aggregate = {
    ...raw,
    logical_configuration: { ...logical, services, routes },
  } as unknown as ConfigurationAggregate;
  // UUIDs and names increase the snapshot size. Reject unpublishable data before committing the upgrade.
  canonicalServingAggregate(aggregate);
  const operationId = randomUUID();
  const now = Math.max(Date.now(), sqliteGet<{ updated_at: number }, []>(db,
    'SELECT updated_at FROM configuration_state WHERE id=1')?.updated_at ?? 0);
  const prepared = prepareCommitCommand({ mutation_id: operationId, expected_revision: audited.activeRevision,
    aggregate, kind: 'config', created_at: now, target_worker_slots: [] });
  const provider = readManagementProtection(db).selectedProvider;
  const command = { ...prepared, managementProvider: provider,
    requestHash: hashConfigurationRequest({ kind: prepared.kind, expected_revision: prepared.expectedRevision,
      aggregate: prepared.aggregate, target_worker_slots: [], management_provider: provider }) };
  const snapshot = { revision: audited.activeRevision, content_hash: rawHash, aggregate: raw };
  const result = commitTransaction(db, command, options, snapshot);
  if (result.kind !== 'committed') throw new ConfigRepositoryError('migration_failed', `${UPGRADE} commit failed (${result.kind})`);
  finalizeOfflineOperation(db, operationId, now);
  // Include materialization, request identity and hash auditing in the same rollback boundary.
  readRepositorySnapshot(db);
}
