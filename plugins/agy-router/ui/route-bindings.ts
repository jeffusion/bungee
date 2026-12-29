import { cloneDeep, isEqual } from 'lodash-es';
import { v4 as uuidv4 } from 'uuid';
import { ConfigurationStaleError, getConfigSnapshot } from '$api/config';
import { saveLogicalConfiguration } from '$api/configuration-save';
import type { AgyModelBinding } from './model-bindings';
import { AGY_ROUTER_PLUGIN, AgyRouteConflictError, applyAgyRouteBinding, projectAgyRoute, type AgyRouteBinding } from './route-binding-model';

export async function loadAgyRoutes(): Promise<AgyRouteBinding[]> {
  return (await getConfigSnapshot()).config.logical_configuration.routes.map(projectAgyRoute);
}

export async function saveAgyRouteBinding(baseline: AgyRouteBinding, models: AgyModelBinding[] | null): Promise<{route: AgyRouteBinding; revision: number; mutationId: string}> {
  baseline = cloneDeep(baseline);
  const nextModels = models === null ? null : JSON.parse(JSON.stringify(models)) as AgyModelBinding[];
  const snapshot = await getConfigSnapshot();
  const logical = snapshot.config.logical_configuration;
  const route = logical.routes.find(candidate => candidate.id === baseline.id);
  if (!route || !snapshot.config.plugin_activations.some(plugin => plugin.plugin_name === AGY_ROUTER_PLUGIN)
    || !isEqual(projectAgyRoute(route), baseline)) throw new AgyRouteConflictError();

  const nextRoute = applyAgyRouteBinding(route, nextModels, uuidv4());
  try {
    const saved = await saveLogicalConfiguration(snapshot, { ...logical, routes: logical.routes.map(item => item.id === route.id ? nextRoute : item) });
    return {route: projectAgyRoute(nextRoute), revision: saved.operation.committed_revision, mutationId: saved.operation.mutation_id};
  } catch (error) {
    if (error instanceof ConfigurationStaleError) throw new AgyRouteConflictError();
    throw error;
  }
}
