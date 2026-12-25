import type {
  ConfigurationAggregate,
  ServiceReference,
  PluginBinding,
  ConfigurationRoute,
  ConfigurationService,
  ConfigurationUpstream,
} from '@jeffusion/bungee-types';
import type { Database } from 'bun:sqlite';
import { canonicalJson } from './content-hash';

type BindingOwner =
  | { readonly kind: 'global'; readonly id: '' }
  | { readonly kind: 'service'; readonly id: string }
  | { readonly kind: 'route'; readonly id: string }
  | { readonly kind: 'upstream'; readonly id: string };

function writeBindings(db: Database, bindings: readonly PluginBinding[], owner: BindingOwner): void {
  for (const binding of bindings) {
    db.run(`INSERT INTO plugin_bindings
      (id,scope_kind,scope_owner,service_id,route_id,upstream_id,position,plugin_name,options_json,enabled)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, [
      binding.id,
      owner.kind,
      owner.id,
      owner.kind === 'service' ? owner.id : null,
      owner.kind === 'route' ? owner.id : null,
      owner.kind === 'upstream' ? owner.id : null,
      binding.position,
      binding.name,
      binding.options === undefined ? null : canonicalJson(binding.options),
      binding.enabled ? 1 : 0,
    ]);
  }
}

function upstreamPolicy(upstream: ConfigurationUpstream): Record<string, unknown> {
  const { id, position, target, weight, priority, is_disabled, plugins, ...policy } = upstream;
  return policy;
}

function writeUpstreams(
  db: Database,
  upstreams: readonly ConfigurationUpstream[],
  owner: { readonly kind: 'service' | 'route'; readonly id: string },
): void {
  for (const upstream of upstreams) {
    db.run(`INSERT INTO upstreams
      (id,owner_kind,service_id,route_id,position,target,weight,priority,is_disabled,policy_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, [
      upstream.id,
      owner.kind,
      owner.kind === 'service' ? owner.id : null,
      owner.kind === 'route' ? owner.id : null,
      upstream.position,
      upstream.target,
      upstream.weight,
      upstream.priority,
      upstream.is_disabled ? 1 : 0,
      canonicalJson(upstreamPolicy(upstream)),
    ]);
    writeBindings(db, upstream.plugins, { kind: 'upstream', id: upstream.id });
  }
}

function servicePolicy(service: ConfigurationService): Record<string, unknown> {
  const { id, position, name, endpoints, service_references, plugins, ...policy } = service;
  return policy;
}

function routePolicy(route: ConfigurationRoute): Record<string, unknown> {
  const { id, position, path, plugins, ...remainder } = route;
  const { endpoints, service_references, ...policy } = remainder;
  return policy;
}

function writeServices(db: Database, services: readonly ConfigurationService[]): void {
  for (const service of services) {
    db.run('INSERT INTO services (id,position,name,policy_json) VALUES (?,?,?,?)', [
      service.id, service.position, service.name, canonicalJson(servicePolicy(service)),
    ]);
    writeUpstreams(db, service.endpoints, { kind: 'service', id: service.id });
    writeBindings(db, service.plugins, { kind: 'service', id: service.id });
  }
}

function writeRoutes(db: Database, routes: readonly ConfigurationRoute[]): void {
  for (const route of routes) {
    db.run('INSERT INTO routes (id,position,path,policy_json) VALUES (?,?,?,?)', [
      route.id, route.position, route.path, canonicalJson(routePolicy(route)),
    ]);
    if (route.endpoints !== undefined) writeUpstreams(db, route.endpoints, { kind: 'route', id: route.id });
    writeBindings(db, route.plugins, { kind: 'route', id: route.id });
  }
}

export function replaceActiveMaterialization(db: Database, aggregate: ConfigurationAggregate): void {
  // The frozen baseline calls this with an empty aggregate before relation migration.
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name='service_references'").get()) db.run('DELETE FROM service_references');
  db.run('DELETE FROM plugin_bindings');
  db.run('DELETE FROM plugin_activations');
  db.run('DELETE FROM upstreams');
  db.run('DELETE FROM routes');
  db.run('DELETE FROM services');
  db.run('DELETE FROM settings');
  const logical = aggregate.logical_configuration;
  const settingsColumns = new Set(db.query<{ readonly name: string }, []>('PRAGMA table_info(settings)').all().map(({ name }) => name));
  const publicationColumn = settingsColumns.has('publication_json') ? ',publication_json' : '';
  const publicationValue = settingsColumns.has('publication_json') ? ',?' : '';
  // The frozen baseline initializes the empty aggregate before this column exists.
  const hasWebSocketLimit = settingsColumns.has('websocket_max_connections_json');
  const hasWebSocketMessageSize = settingsColumns.has('websocket_max_message_bytes');
  db.run(`INSERT INTO settings
    (id,log_level,body_parser_limit,auth_json,logging_json${publicationColumn}${hasWebSocketLimit ? ',websocket_max_connections_json' : ''}${hasWebSocketMessageSize ? ',websocket_max_message_bytes' : ''}) VALUES (1,?,?,?,?${publicationValue}${hasWebSocketLimit ? ',?' : ''}${hasWebSocketMessageSize ? ',?' : ''})`, [
    logical.log_level ?? null,
    logical.body_parser_limit ?? null,
    logical.auth === undefined ? null : canonicalJson(logical.auth),
    logical.logging === undefined ? null : canonicalJson(logical.logging),
    ...(settingsColumns.has('publication_json')
      ? [logical.publication === undefined ? null : canonicalJson(logical.publication)] : []),
    ...(hasWebSocketLimit ? [logical.websocket_max_connections === undefined ? null : canonicalJson(logical.websocket_max_connections)] : []),
    ...(hasWebSocketMessageSize ? [logical.websocket_max_message_bytes ?? null] : []),
  ]);
  writeServices(db, logical.services);
  writeRoutes(db, logical.routes);
  for (const service of logical.services) writeReferences(db, service.service_references ?? [], 'service', service.id);
  for (const route of logical.routes) writeReferences(db, route.service_references ?? [], 'route', route.id);
  writeBindings(db, logical.plugins, { kind: 'global', id: '' });
  for (const activation of aggregate.plugin_activations) {
    db.run('INSERT INTO plugin_activations (plugin_name) VALUES (?)', [activation.plugin_name]);
  }
}

function writeReferences(db: Database, references: readonly ServiceReference[], ownerKind: 'service' | 'route', ownerId: string): void {
  const hasCondition = db.query<{ readonly name: string }, []>('PRAGMA table_info(service_references)').all().some(({ name }) => name === 'condition');
  for (const ref of references) {
    if (hasCondition) {
      db.run(`INSERT INTO service_references
        (id,owner_kind,owner_service_id,route_id,position,service_id,weight,priority,is_disabled,condition) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [ref.id, ownerKind, ownerKind === 'service' ? ownerId : null, ownerKind === 'route' ? ownerId : null,
          ref.position, ref.service_id, ref.weight, ref.priority, ref.is_disabled ? 1 : 0, ref.condition ?? null]);
    } else {
      db.run(`INSERT INTO service_references
        (id,owner_kind,owner_service_id,route_id,position,service_id,weight,priority,is_disabled) VALUES(?,?,?,?,?,?,?,?,?)`,
        [ref.id, ownerKind, ownerKind === 'service' ? ownerId : null, ownerKind === 'route' ? ownerId : null,
          ref.position, ref.service_id, ref.weight, ref.priority, ref.is_disabled ? 1 : 0]);
    }
  }
}
