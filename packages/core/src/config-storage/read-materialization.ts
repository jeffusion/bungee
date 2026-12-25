import type { ConfigurationAggregate } from '@jeffusion/bungee-types';
import type { Database } from 'bun:sqlite';
import { parseNormalizeCompileAggregate } from './aggregate';
import { parseCanonicalObject, type PersistedJsonObject } from './persisted-json';
import {
  groupBindings,
  groupUpstreams,
  takeGroup,
  type BindingRow,
  type UpstreamRow,
} from './relation-materialization';
import {
  requireBooleanInteger,
  requirePositiveFinite,
  requireOneOf,
  requireOptionalGlobalScalar,
  requirePluginName,
  requireSafeInteger,
  requireUuid,
} from './persisted-validation';
import { ConfigRepositoryError } from './repository-types';
import { sqliteAll } from './sqlite-query';

type SettingsRow = {
  readonly log_level: string | null;
  readonly body_parser_limit: string | null;
  readonly auth_json: string | null;
  readonly logging_json: string | null;
  readonly publication_json: string | null;
  readonly websocket_max_connections_json: string | null;
  readonly websocket_max_message_bytes: number | null;
};
type ServiceRow = { readonly id: string; readonly position: number; readonly name: string; readonly policy_json: string };
type RouteRow = { readonly id: string; readonly position: number; readonly path: string; readonly policy_json: string };
type ActivationRow = { readonly plugin_name: string };
type JsonObject = PersistedJsonObject;

const SERVICE_RESERVED = new Set(['id', 'position', 'name', 'endpoints', 'service_references', 'plugins']);
const ROUTE_RESERVED = new Set(['id', 'position', 'path', 'service_id', 'service', 'service_references', 'endpoints', 'plugins']);

function readSettings(db: Database): JsonObject {
  const hasPublication = sqliteAll<{ readonly name: string }, []>(db, 'PRAGMA table_info(settings)')
    .some(({ name }) => name === 'publication_json');
  const rows = sqliteAll<SettingsRow, []>(db,
    `SELECT log_level,body_parser_limit,auth_json,logging_json${hasPublication ? ',publication_json' : ',NULL AS publication_json'},websocket_max_connections_json,websocket_max_message_bytes FROM settings`);
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) throw new ConfigRepositoryError('schema_corrupt', 'settings singleton is broken');
  let websocketLimit: unknown;
  if (row.websocket_max_connections_json !== null) {
    try { websocketLimit = JSON.parse(row.websocket_max_connections_json); }
    catch { throw new ConfigRepositoryError('schema_corrupt', 'WebSocket connection limit is invalid'); }
    if (JSON.stringify(websocketLimit) !== row.websocket_max_connections_json) {
      throw new ConfigRepositoryError('schema_corrupt', 'WebSocket connection limit is not canonical');
    }
  }
  return {
    ...(row.websocket_max_connections_json === null ? {} : { websocket_max_connections: websocketLimit }),
    ...(row.websocket_max_message_bytes === null ? {} : { websocket_max_message_bytes: requireSafeInteger(row.websocket_max_message_bytes, 'websocket_max_message_bytes', 1) }),
    ...(row.log_level === null ? {} : { log_level: requireOptionalGlobalScalar(row.log_level, 'log_level') }),
    ...(row.body_parser_limit === null ? {} : {
      body_parser_limit: requireOptionalGlobalScalar(row.body_parser_limit, 'body_parser_limit'),
    }),
    ...(row.auth_json === null ? {} : { auth: parseCanonicalObject(row.auth_json, 'auth_json') }),
    ...(row.logging_json === null ? {} : { logging: parseCanonicalObject(row.logging_json, 'logging_json') }),
    ...(row.publication_json === null ? {} : { publication: parseCanonicalObject(row.publication_json, 'publication_json') }),
  };
}

export function readRawActiveAggregate(db: Database): unknown {
  const references = new Map<string, JsonObject[]>();
  const hasReferenceCondition = sqliteAll<{ readonly name: string }, []>(db, 'PRAGMA table_info(service_references)')
    .some(({ name }) => name === 'condition');
  for (const row of sqliteAll<{id:string;owner_kind:string;owner_service_id:string|null;route_id:string|null;position:number;service_id:string;weight:number;priority:number;is_disabled:number;condition:string|null}, []>(db,
    `SELECT id,owner_kind,owner_service_id,route_id,position,service_id,weight,priority,is_disabled${hasReferenceCondition ? ',condition' : ',NULL AS condition'} FROM service_references ORDER BY owner_kind,position`)) {
    const ownerKind = requireOneOf(row.owner_kind, ['service', 'route'], 'service_references.owner_kind');
    const ownerId = ownerKind === 'service' ? row.owner_service_id : row.route_id;
    if (ownerId === null || (ownerKind === 'service' ? row.route_id !== null : row.owner_service_id !== null)) {
      throw new ConfigRepositoryError('schema_corrupt', 'service reference owner is invalid');
    }
    if (row.condition !== null && typeof row.condition !== 'string') {
      throw new ConfigRepositoryError('schema_corrupt', 'service_references.condition must be a string');
    }
    const key = `${ownerKind}:${requireUuid(ownerId, 'service_references.owner_id')}`;
    const values = references.get(key) ?? [];
    values.push({id:requireUuid(row.id, 'service_references.id'),position:requireSafeInteger(row.position, 'service_references.position'),
      service_id:requireUuid(row.service_id, 'service_references.service_id'),weight:requirePositiveFinite(row.weight, 'service_references.weight'),
      priority:requirePositiveFinite(row.priority, 'service_references.priority'),is_disabled:requireBooleanInteger(row.is_disabled, 'service_references.is_disabled'),
      ...(row.condition === null ? {} : { condition: row.condition })});
    references.set(key,values);
  }
  const takeReferences = (key: string): JsonObject => {
    const values = references.get(key); references.delete(key);
    return values?.length ? {service_references: values} : {};
  };
  const bindings = groupBindings(sqliteAll<BindingRow, []>(db, `SELECT id,scope_kind,scope_owner,service_id,route_id,
    upstream_id,position,plugin_name,options_json,enabled FROM plugin_bindings ORDER BY scope_kind,scope_owner,position`));
  const upstreams = groupUpstreams(sqliteAll<UpstreamRow, []>(db, `SELECT id,owner_kind,service_id,route_id,
    position,target,weight,priority,is_disabled,policy_json FROM upstreams ORDER BY owner_kind,position`), bindings);
  const services = sqliteAll<ServiceRow, []>(db, 'SELECT id,position,name,policy_json FROM services ORDER BY position')
    .map((row) => ({ ...parseCanonicalObject(row.policy_json, 'service policy_json', SERVICE_RESERVED),
      id: requireUuid(row.id, 'services.id'), position: requireSafeInteger(row.position, 'services.position'),
      ...takeReferences(`service:${row.id}`), name: row.name, endpoints: takeGroup(upstreams, `service:${row.id}`),
      plugins: takeGroup(bindings, `service:${row.id}`) }));
  const routes = sqliteAll<RouteRow, []>(db, 'SELECT id,position,path,policy_json FROM routes ORDER BY position')
    .map((row) => {
      const key = `route:${row.id}`;
      const hasReferences = references.has(key);
      const endpoints = takeGroup(upstreams, key);
      return { ...parseCanonicalObject(row.policy_json, 'route policy_json', ROUTE_RESERVED),
        id: requireUuid(row.id, 'routes.id'), position: requireSafeInteger(row.position, 'routes.position'),
        path: row.path, ...(hasReferences ? takeReferences(key) : {}),
        ...(!hasReferences || endpoints.length ? { endpoints } : {}),
        plugins: takeGroup(bindings, key) };
    });
  const activations = sqliteAll<ActivationRow, []>(db, 'SELECT plugin_name FROM plugin_activations ORDER BY plugin_name');
  const input = { logical_configuration: { ...readSettings(db), services, routes,
    plugins: takeGroup(bindings, 'global:') }, plugin_activations: activations.map(({ plugin_name }) => ({
      plugin_name: requirePluginName(plugin_name, 'plugin_activations.plugin_name'),
    })) };
  if (bindings.size !== 0 || upstreams.size !== 0 || references.size !== 0) {
    throw new ConfigRepositoryError('schema_corrupt', 'normalized relation rows were not consumed');
  }
  return input;
}

export function readActiveAggregate(db: Database): ConfigurationAggregate {
  const result = parseNormalizeCompileAggregate(readRawActiveAggregate(db));
  if (!result.ok) throw new ConfigRepositoryError('schema_corrupt', 'active configuration is invalid', result.errors);
  return result.value;
}
