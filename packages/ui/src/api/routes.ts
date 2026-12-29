import { saveLogicalConfiguration, saveRouteCopy } from './configuration-save';
import { mergeRedactionForCommit, type RedactionCommitContext } from './redaction-commit';
import type {
  FailoverConfig,
  LoadBalancingConfig,
  PluginConfig,
  PluginConfigValue,
  RouteTimeoutsConfig,
  ConfigurationRoute,
  RedactionCatalog,
} from '@jeffusion/bungee-types';
import { getConfigSnapshot, validateConfig } from './config';
import { cloneDeep, isEqual } from 'lodash-es';
import {
  toEditorRoute,
  toEditorService,
  toV2Route,
  type EditorRoute,
  type EditorService,
  type EditorUpstream,
} from './config-adapters';

export interface ModificationRules {
  add?: Record<string, unknown>;
  remove?: string[];
  replace?: Record<string, unknown>;
  default?: Record<string, unknown>;
}

export type Upstream = EditorUpstream;
export type Service = EditorService;
export type Route = EditorRoute;

export type {
  FailoverConfig,
  LoadBalancingConfig,
  PluginConfig,
  PluginConfigValue,
  RouteTimeoutsConfig,
};

export class RouteNotFoundError extends Error {
  readonly name = 'RouteNotFoundError';
  constructor(readonly path: string) { super(`Route with path "${path}" not found`); }
}

export class RouteConflictError extends Error {
  readonly name = 'RouteConflictError';
  constructor(readonly path: string) { super(`Route with path "${path}" already exists`); }
}

export class RouteStaleError extends Error {
  readonly name = 'RouteStaleError';
  constructor(readonly routePath: string, readonly reason: 'changed' | 'deleted') {
    super(reason === 'deleted'
      ? '该路由已被删除，本次未保存。未保存的更改已保留，请勿覆盖同名的新路由。'
      : '该路由已被其他操作修改，本次未保存。未保存的更改已保留，请重新加载路由后再保存。');
  }
}

export type RouteBaseline = ConfigurationRoute;

function persistedRoute(route: ConfigurationRoute, logical: Awaited<ReturnType<typeof getConfigSnapshot>>['config']['logical_configuration']): ConfigurationRoute {
  const persisted = toV2Route(toEditorRoute(route, logical.services), logical, route, route.position);
  // Baselines can carry editor keys holding undefined; only the JSON wire form is persisted.
  return JSON.parse(JSON.stringify(persisted));
}

/** Read-only leaf projection for previews and validation; never used as a save payload. */
export function resolveRouteEndpoints(
  route: Partial<Pick<Route, 'endpoints' | 'service_references'>>,
  services: Service[] = [],
): Upstream[] {
  const visit = (owner: Partial<Pick<Service, 'endpoints' | 'service_references'>>, seen: Set<string>): Upstream[] => [
    ...(owner.endpoints ?? []),
    ...(owner.service_references ?? []).flatMap(reference => {
      if (seen.has(reference.service_id)) return [];
      const service = services.find(service => service._uid === reference.service_id);
      if (!service) return [];
      return visit(service, new Set([...seen, reference.service_id])).map(endpoint => ({ ...endpoint, is_disabled: reference.is_disabled || endpoint.is_disabled }));
    }),
  ];
  return visit(route, new Set());
}

export class RoutesAPI {
  static async listSnapshot(): Promise<{ revision: number; routes: Route[]; services: Service[] }> {
    const snapshot = await getConfigSnapshot();
    const logical = snapshot.config.logical_configuration;
    return {
      revision: snapshot.revision,
      routes: logical.routes.map((route) => toEditorRoute(route, logical.services)),
      services: logical.services.map((service) => toEditorService(service)),
    };
  }

  static async list(): Promise<Route[]> {
    const { logical_configuration: logical } = (await getConfigSnapshot()).config;
    return logical.routes.map((route) => toEditorRoute(route, logical.services));
  }

  static async get(path: string): Promise<Route | null> {
    return (await this.list()).find((route) => route.path === path) ?? null;
  }

  static async getForEdit(path: string, id?: string): Promise<{ route: Route; baseline: RouteBaseline; catalog?: RedactionCatalog } | null> {
    const logical = (await getConfigSnapshot()).config.logical_configuration;
    const existing = logical.routes.find((route) => id === undefined ? route.path === path : route.id === id);
    if (existing === undefined) return null;
    return { route: toEditorRoute(existing, logical.services), baseline: structuredClone(persistedRoute(existing, logical)), catalog: logical.logging?.redaction };
  }

  static async create(route: Route, redaction?: RedactionCommitContext, onCommitted?: (commit: {revision: number; mutationId: string}) => void): Promise<RouteBaseline> {
    // Snapshot reactive drafts before the first await.
    route = cloneDeep(route);
    redaction = redaction ? cloneDeep(redaction) : undefined;
    const snapshot = await getConfigSnapshot();
    const logical = snapshot.config.logical_configuration;
    if (logical.routes.some((candidate) => candidate.path === route.path)) throw new RouteConflictError(route.path);
    const position = logical.routes.reduce((maximum, candidate) => Math.max(maximum, candidate.position), -1) + 1;
    const created = toV2Route(route, logical, undefined, position);
    const merged = mergeRedactionForCommit(logical, created.plugins, redaction);
    const committed = await saveLogicalConfiguration(snapshot, {
      ...merged,
      routes: [...logical.routes, created],
    });
    onCommitted?.({revision:committed.operation.committed_revision, mutationId:committed.operation.mutation_id});
    return created;
  }

  static async update(originalPath: string, updatedRoute: Route, baseline?: RouteBaseline, redaction?: RedactionCommitContext, onCommitted?: (commit: {revision: number; mutationId: string}) => void): Promise<RouteBaseline> {
    // Snapshot reactive drafts before the first await.
    updatedRoute = cloneDeep(updatedRoute);
    baseline = cloneDeep(baseline);
    redaction = redaction ? cloneDeep(redaction) : undefined;
    const snapshot = await getConfigSnapshot();
    const logical = snapshot.config.logical_configuration;
    const existing = baseline === undefined
      ? logical.routes.find((route) => route.path === originalPath)
      : logical.routes.find((route) => route.id === baseline.id);
    if (existing === undefined) {
      if (baseline !== undefined) throw new RouteStaleError(originalPath, 'deleted');
      throw new RouteNotFoundError(originalPath);
    }
    if (baseline !== undefined && !isEqual(persistedRoute(existing, logical), persistedRoute(baseline, logical))) {
      throw new RouteStaleError(originalPath, 'changed');
    }
    if (originalPath !== updatedRoute.path && logical.routes.some((route) => route.path === updatedRoute.path)) {
      throw new RouteConflictError(updatedRoute.path);
    }
    const replacement = toV2Route(updatedRoute, logical, existing, existing.position);
    const merged = mergeRedactionForCommit(logical, replacement.plugins, redaction);
    const committed = await saveLogicalConfiguration(snapshot, {
      ...merged,
      routes: logical.routes.map((route) => route.id === existing.id ? replacement : route),
    });
    onCommitted?.({revision:committed.operation.committed_revision, mutationId:committed.operation.mutation_id});
    return replacement;
  }

  static async delete(path: string): Promise<void> {
    const snapshot = await getConfigSnapshot();
    const logical = snapshot.config.logical_configuration;
    const existing = logical.routes.find((route) => route.path === path);
    if (existing === undefined) throw new RouteNotFoundError(path);
    await saveLogicalConfiguration(snapshot, {
      ...logical,
      routes: logical.routes.filter((route) => route.id !== existing.id),
    });
  }

  static async validateRoute(route: Route): Promise<{ readonly valid: boolean; readonly error?: string }> {
    const snapshot = await getConfigSnapshot();
    const logical = snapshot.config.logical_configuration;
    const previous = logical.routes.find((candidate) => candidate.path === route.path);
    const converted = toV2Route(route, logical, previous, previous?.position ?? logical.routes.length);
    return await validateConfig(snapshot, { ...logical, routes: [converted] });
  }

  static async duplicate(path: string, expectedRevision: number): Promise<void> {
    await saveRouteCopy(path, expectedRevision);
  }

  static async services(): Promise<Service[]> {
    const { logical_configuration: logical } = (await getConfigSnapshot()).config;
    return logical.services.map(toEditorService);
  }
}
