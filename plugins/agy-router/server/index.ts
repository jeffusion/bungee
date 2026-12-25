import { createHash } from 'node:crypto';
import { DataAdmissionError, definePlugin, type DispatchRequestPreparationInput, type GatewayDispatchTarget, type Plugin, type PluginConfigField, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import { ADAPTER_PLUGIN, CONVERSION_SERVICE_ID, CONVERSION_VERSION, type ConversionService, type EffectiveCapabilities } from '../../llm-protocol-adapter/contract';
import manifest from '../manifest.json';
import { AGY_MODEL_PREFIX, AGY_THINKING_LEVELS, agyBindingId, isAgyEffort, type AgyEffort } from './config';
import { isAgyModelIconId, resolveAgyModelIconDetails, type AgyModelIconId } from './icons';
import { prepareExternalRequest, type AgyTargetProtocol } from './protocol';

const CATALOG = '/v1internal:fetchAvailableModels';
const GENERATE = '/v1internal:streamGenerateContent';
const EXPERIMENTS = '/v1internal:listExperiments';
const ROLE_SELECTION_FLAG = 'enable-orchestrator-model-selection';
const MODEL_ROLES_FLAG = 'orchestrator-model-roles';
const EXTERNAL = 'agy-router.external';
const CLOUD_HOSTS = new Set(['cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com']);
const ROUTING_FLAGS = new Set([
  'use-aicode-mendel', 'shadow-call-aicode-mendel', 'use-aicode-jetski-endpoint',
  'use-aicode-preprod-endpoint', 'enable-inference-traffic-migration', 'shadow-call-aicode-models',
]);

interface Binding {
  source?: string;
  provider?: string;
  icon?: AgyModelIconId;
  effortGroup: string;
  label: string;
  model: string;
  contextWindow: number;
  orchestratorPlanner?: boolean;
  orchestratorExecutor?: boolean;
  target: GatewayDispatchTarget & { protocol: AgyTargetProtocol };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function name(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value;
}

function readBindings(value: unknown): Map<string, Binding> {
  const models = new Map<string, Binding>();
  if (value === undefined) return models;
  if (!Array.isArray(value)) throw new Error('agy_router_invalid_bindings');
  for (const item of value) {
    const binding = object(item);
    const target = object(binding?.target);
    if (!binding || !target || !name(binding.model) ||
        (binding.icon !== undefined && !isAgyModelIconId(binding.icon)) ||
        (binding.label !== undefined && !name(binding.label)) || (binding.provider !== undefined && !name(binding.provider)) ||
        (binding.orchestratorPlanner !== undefined && typeof binding.orchestratorPlanner !== 'boolean') ||
        (binding.orchestratorExecutor !== undefined && typeof binding.orchestratorExecutor !== 'boolean') ||
        typeof binding.contextWindow !== 'number' || !Number.isSafeInteger(binding.contextWindow) || binding.contextWindow <= 0 ||
        !name(target.id) || (target.type !== 'route' && target.type !== 'service') ||
        (target.protocol !== 'chat_completions' && target.protocol !== 'gemini_generate_content' && target.protocol !== 'responses')) {
      throw new Error('agy_router_invalid_binding');
    }
    const { alias, source } = binding;
    const replacement = source !== undefined;
    const identity = replacement ? source : alias;
    if (typeof identity !== 'string' || !identity || identity.trim() !== identity ||
        (replacement && (alias !== undefined || identity.length > 512 || identity.startsWith(AGY_MODEL_PREFIX)))) {
      throw new Error('agy_router_invalid_binding');
    }
    const id = agyBindingId(replacement ? { source: identity } : { alias: identity });
    if (models.has(id)) throw new Error('agy_router_duplicate_model_id');
    // Keep generated variants in the plugin namespace even for a native replacement.
    const effortGroup = replacement
      ? AGY_MODEL_PREFIX + '-replace-' + createHash('sha256').update(id).digest('hex').slice(0, 24)
      : id;
    models.set(id, { source: replacement ? identity : undefined, provider: binding.provider, icon: binding.icon, effortGroup,
      label: binding.label ?? identity, model: binding.model,
      orchestratorPlanner: binding.orchestratorPlanner, orchestratorExecutor: binding.orchestratorExecutor,
      contextWindow: binding.contextWindow, target: { id: target.id, type: target.type, protocol: target.protocol } });
  }
  return models;
}

function loopback(peer: string | null | undefined): boolean {
  if (peer === '::1') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(peer?.replace(/^::ffff:/i, '') ?? '');
}

function nativeUpstream(url: URL): boolean {
  return (url.protocol === 'https:' && !url.port && CLOUD_HOSTS.has(url.hostname)) ||
    (url.protocol === 'http:' && (loopback(url.hostname) || url.hostname === '[::1]'));
}

function cloudPath(path: string): string {
  return path.slice(path.lastIndexOf('/'));
}

function bindingProfile(binding: Binding, conversion: ConversionService): EffectiveCapabilities | null {
  return binding.provider ? conversion.resolveCapabilities({
    provider: binding.provider, model: binding.model, targetProtocol: binding.target.protocol,
  }) : null;
}

function supportedEfforts(profile: EffectiveCapabilities | null): AgyEffort[] {
  if (!profile) return [];
  return Object.keys(AGY_THINKING_LEVELS).filter((level): level is AgyEffort =>
    isAgyEffort(level) && profile.supportedEfforts.includes(level));
}

function publishedVariants(binding: Binding, profile: EffectiveCapabilities | null, bindings: ReadonlyMap<string, Binding>) {
  return supportedEfforts(profile).flatMap(effort => {
    const id = binding.effortGroup + '-' + effort;
    return bindings.has(id) ? [] : [{ id, effort }];
  });
}

function mergeModels(value: unknown, bindings: ReadonlyMap<string, Binding>, conversion: ConversionService): unknown {
  const catalog = object(value);
  const models = object(catalog?.models);
  if (!models || !catalog || !Array.isArray(catalog.agentModelSorts) || !catalog.agentModelSorts.length) {
    throw new DataAdmissionError(502, 'agy_router_invalid_catalog');
  }
  const merged = { ...models };
  const groupedModels = { ...object(catalog.groupedModels) };
  const reserved = new Set(Object.values(models).map(model => object(model)?.model));
  const additions: string[] = [];
  const replacements = new Map<string, string[]>();
  const replacedIds = new Set<string>();
  const addModel = (id: string, description: Record<string, unknown>) => {
    if (Object.hasOwn(merged, id) || Object.hasOwn(groupedModels, id)) {
      throw new DataAdmissionError(502, 'agy_router_catalog_collision');
    }
    // Start each alias at its own slot to avoid renumbering unrelated entries on edits.
    const slotCount = 451;
    const seed = [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % slotCount, 0);
    let slot: string | undefined;
    for (let offset = 0; offset < slotCount; offset++) {
      const candidate = 'MODEL_PLACEHOLDER_M' + (1200 + (seed + offset) % slotCount);
      if (!reserved.has(candidate)) { slot = candidate; break; }
    }
    if (!slot) throw new DataAdmissionError(502, 'agy_router_catalog_slots_exhausted');
    reserved.add(slot);
    merged[id] = {
      ...description, model: slot, apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE',
      recommended: true,
    };
  };
  for (const id of [...bindings.keys()].sort()) {
    const binding = bindings.get(id)!;
    if (binding.source !== undefined && !Object.hasOwn(models, id)) continue;
    const profile = bindingProfile(binding, conversion);
    const maxOutputTokens = profile?.outputLimit == null ? binding.contextWindow
      : Math.min(profile.outputLimit, profile.contextWindow ?? binding.contextWindow, binding.contextWindow);
    const description = {
      displayName: binding.label, iconDetails: resolveAgyModelIconDetails(binding), supportsImages: false, supportsThinking: false,
      maxTokens: binding.contextWindow, maxOutputTokens,
      quotaInfo: { remainingFraction: 1 },
    };
    if (binding.source !== undefined) {
      const native = object(models[id]);
      if (typeof native?.model !== 'string') throw new DataAdmissionError(502, 'agy_router_invalid_catalog');
      const { thinkingLevel: _thinkingLevel, ...entry } = native;
      merged[id] = { ...entry, ...description };
      replacedIds.add(id);
    } else if (Object.hasOwn(merged, id) || Object.hasOwn(groupedModels, id)) {
      throw new DataAdmissionError(502, 'agy_router_catalog_collision');
    }
    const groupId = binding.effortGroup;
    const variants = publishedVariants(binding, profile, bindings);
    if (!variants.length) {
      if (binding.source === undefined) {
        addModel(id, description);
        additions.push(id);
      }
      continue;
    }
    if (Object.hasOwn(merged, groupId) || Object.hasOwn(groupedModels, groupId)) {
      throw new DataAdmissionError(502, 'agy_router_catalog_collision');
    }
    groupedModels[groupId] = {
      displayName: binding.label,
      supportedThinkingLevels: variants.map(({ effort }) => ({ thinkingSuffix: effort, thinkingDisplayName: AGY_THINKING_LEVELS[effort].label })),
    };
    const variantIds = variants.map(({ id, effort }) => {
      const level = AGY_THINKING_LEVELS[effort];
      addModel(id, { ...description, displayName: binding.label + ' ' + level.label, supportsThinking: true, thinkingLevel: level.catalog });
      return id;
    });
    if (binding.source === undefined) additions.push(...variantIds);
    else replacements.set(id, [id, ...variantIds]);
  }
  if (replacedIds.size) {
    for (const [id, value] of Object.entries(object(catalog.groupedModels) ?? {})) {
      const group = object(value);
      const levels = group?.supportedThinkingLevels;
      if (!Array.isArray(levels)) continue;
      const supportedThinkingLevels = levels.filter(value => {
        const suffix = object(value)?.thinkingSuffix;
        return typeof suffix !== 'string' || !replacedIds.has(id + '-' + suffix);
      });
      if (supportedThinkingLevels.length === levels.length) continue;
      if (supportedThinkingLevels.length) groupedModels[id] = { ...group, supportedThinkingLevels };
      else delete groupedModels[id];
    }
  }
  if (!additions.length && !replacements.size) return replacedIds.size ? { ...catalog, models: merged, groupedModels } : value;
  const agentModelSorts = catalog.agentModelSorts.map(value => {
    const sort = object(value);
    if (!sort || !Array.isArray(sort.groups)) throw new DataAdmissionError(502, 'agy_router_invalid_catalog');
    const groups = sort.groups.map((value, index) => {
      const group = object(value);
      const ids = Array.isArray(group?.modelIds) ? group.modelIds : [];
      if (!(index === 0 && additions.length) && !ids.some(id => replacements.has(id))) return value;
      const modelIds = ids.flatMap(id => replacements.get(id) ?? [id]);
      return { ...group, modelIds: index === 0 ? [...modelIds, ...additions] : modelIds };
    });
    if (!groups.length && additions.length) groups.push({ modelIds: additions });
    return { ...sort, groups };
  });
  return { ...catalog, models: merged, groupedModels, agentModelSorts };
}

function isModelList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string');
}

function mergeModelRoles(flag: Record<string, unknown>, bindings: ReadonlyMap<string, Binding>, conversion: ConversionService): Record<string, unknown> {
  if (typeof flag.stringValue !== 'string') return flag;
  let roles: Record<string, unknown> | undefined;
  try {
    roles = object(JSON.parse(flag.stringValue));
  } catch {
    return flag;
  }
  if (!roles || !isModelList(roles.orchestrators) || !isModelList(roles.executors)) return flag;

  let orchestrators: Set<string> | undefined;
  let executors: Set<string> | undefined;
  for (const [id, binding] of bindings) {
    if (!binding.orchestratorPlanner && !binding.orchestratorExecutor) continue;
    const variants = publishedVariants(binding, bindingProfile(binding, conversion), bindings);
    const models = [id];
    if (variants.length) models.push(binding.effortGroup, ...variants.map(({ id }) => id));
    if (binding.orchestratorPlanner) {
      orchestrators ??= new Set(roles.orchestrators);
      for (const model of models) orchestrators.add(model);
    }
    if (binding.orchestratorExecutor) {
      executors ??= new Set(roles.executors);
      for (const model of models) executors.add(model);
    }
  }
  if (!orchestrators && !executors) return flag;
  if (orchestrators) roles.orchestrators = [...orchestrators];
  if (executors) roles.executors = [...executors];
  return { ...flag, stringValue: JSON.stringify(roles) };
}

function mergeExperiments(value: unknown, bindings: ReadonlyMap<string, Binding>, conversion: ConversionService): unknown {
  const experiments = object(value);
  const upstreamFlags = experiments?.flags;
  if (!Array.isArray(upstreamFlags)) return value;
  const flags = upstreamFlags.map(object);
  const roleFlag = flags.some(flag => flag?.name === ROLE_SELECTION_FLAG && flag.boolValue === true)
    ? flags.find(flag => flag?.name === MODEL_ROLES_FLAG && typeof flag.stringValue === 'string')
    : undefined;
  const updated = upstreamFlags.map((value, index) => {
    const flag = flags[index];
    if (!flag) return value;
    if (flag === roleFlag) return mergeModelRoles(flag, bindings, conversion);
    if (typeof flag.name === 'string' && ROUTING_FLAGS.has(flag.name) && flag.boolValue === true) {
      return { ...flag, boolValue: false };
    }
    return flag;
  });
  return updated.some((flag, index) => flag !== upstreamFlags[index]) ? { ...experiments, flags: updated } : value;
}

export const AgyRouterPlugin = definePlugin(class implements Plugin {
  static readonly name = 'agy-router';
  static readonly version = '1.0.0';
  static readonly configSchema = manifest.configSchema as unknown as PluginConfigField[];
  private readonly bindings: ReadonlyMap<string, Binding>;
  private readonly effortGroups = new Map<string, Binding>();
  private conversion!: ConversionService;

  constructor(options?: { models?: unknown }) {
    this.bindings = readBindings(options?.models);
    for (const binding of this.bindings.values()) {
      if (this.effortGroups.has(binding.effortGroup)) throw new Error('agy_router_duplicate_model_id');
      this.effortGroups.set(binding.effortGroup, binding);
    }
  }

  async init(context: PluginInitContext): Promise<void> {
    if (context.scope?.type !== 'route') throw new Error('agy_router_requires_route_scope');
    this.conversion = context.services!.consume(ADAPTER_PLUGIN, CONVERSION_SERVICE_ID, CONVERSION_VERSION);
  }

  bodyRequirements(context: { method: string; url: URL }) {
    const path = cloudPath(context.url.pathname);
    return { request: 'none' as const,
      response: this.bindings.size && context.method === 'POST' && (path === CATALOG || path === EXPERIMENTS) ? ['json' as const] : [] };
  }

  register(hooks: PluginHooks): void {
    hooks.onDispatchRequest.tapPromise('agy-router.dispatch', async ({ context, targets }) => {
      if (context.method !== 'POST' || cloudPath(context.originalUrl.pathname) !== GENERATE) return;
      const envelope = object(context.body ?? await context.bodyHandle?.json({ id: 'agy-router.dispatch', mandatory: true }));
      const model = envelope?.model;
      if (typeof model !== 'string') return;
      let binding = this.bindings.get(model);
      let effort: AgyEffort | undefined;
      if (!binding) {
        const suffix = model.lastIndexOf('-');
        const level = model.slice(suffix + 1);
        const group = this.effortGroups.get(model.slice(0, suffix));
        if (group && isAgyEffort(level) && supportedEfforts(bindingProfile(group, this.conversion)).includes(level)) {
          binding = group;
          effort = level;
        }
      }
      if (!binding) {
        if (model.startsWith(AGY_MODEL_PREFIX)) throw new DataAdmissionError(422, 'agy_router_unknown_model');
        return;
      }
      if (!targets.some(target => target.type === binding.target.type && target.id === binding.target.id)) {
        throw new DataAdmissionError(422, 'agy_router_target_unavailable');
      }
      const input = envelope?.request;
      context.headers = { 'content-type': 'application/json', accept: 'text/event-stream' };
      context.url.search = '';
      context.body = { model: binding.model, stream: true };
      context.annotations = { ...context.annotations, [EXTERNAL]: true };
      return { target: { type: binding.target.type, id: binding.target.id }, protocol: binding.target.protocol,
        prepareRequest: async ({ context, signal }: DispatchRequestPreparationInput) => {
          const { body, adapter } = prepareExternalRequest(input, { ...binding, protocol: binding.target.protocol, effort }, signal);
          context.body = body;
          return { adapter };
        } };
    });

    hooks.onValidateOutbound.tap('agy-router.native-origin', context => {
      if (context.annotations?.[EXTERNAL] !== true && !nativeUpstream(new URL(context.url))) {
        throw new DataAdmissionError(502, 'agy_router_native_origin_mismatch');
      }
    });

    hooks.onRawResponse.tapPromise('agy-router.catalog', async (result, context) => {
      if (!this.bindings.size || context.method !== 'POST' || result.response.status !== 200 ||
          !context.upstreamUrl || !nativeUpstream(new URL(context.upstreamUrl))) return result;
      const path = cloudPath(context.originalUrl.pathname);
      if (path !== CATALOG && path !== EXPERIMENTS) return result;
      const body = await context.bodyHandle!.json({ id: 'agy-router.catalog', mandatory: true });
      const output = path === CATALOG
        ? mergeModels(body, this.bindings, this.conversion)
        : mergeExperiments(body, this.bindings, this.conversion);
      if (output === body) return result;
      const headers = new Headers(result.response.headers);
      for (const header of ['content-length', 'content-encoding', 'transfer-encoding', 'etag', 'last-modified']) headers.delete(header);
      headers.set('content-type', 'application/json');
      headers.set('cache-control', 'private, no-store');
      context.responseOrigin = 'gateway';
      return { ...result, response: new Response(JSON.stringify(output), { status: result.response.status, headers }) };
    });
  }
});

export default AgyRouterPlugin;
