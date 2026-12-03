import { DataAdmissionError, definePlugin, type DispatchRequestPreparationInput, type GatewayDispatchTarget, type Plugin, type PluginConfigField, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import manifest from '../manifest.json';
import { prepareExternalRequest, type AgyTargetProtocol } from './protocol';

const CATALOG = '/v1internal:fetchAvailableModels';
const GENERATE = '/v1internal:streamGenerateContent';
const EXPERIMENTS = '/v1internal:listExperiments';
const PREFIX = 'agy-ext-';
const EXTERNAL = 'agy-router.external';
const CLOUD_HOSTS = new Set(['cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com']);
const ROUTING_FLAGS = new Set([
  'use-aicode-mendel', 'shadow-call-aicode-mendel', 'use-aicode-jetski-endpoint',
  'use-aicode-preprod-endpoint', 'enable-inference-traffic-migration', 'shadow-call-aicode-models',
]);

interface Binding {
  id: string;
  label: string;
  model: string;
  contextWindow: number;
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
  if (!Array.isArray(value) || value.length > 100) throw new Error('agy_router_invalid_bindings');
  for (const item of value) {
    const binding = object(item);
    const target = object(binding?.target);
    if (!binding || !target || !name(binding.model) ||
        typeof binding.alias !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(binding.alias) ||
        binding.alias.startsWith(PREFIX) || (binding.label !== undefined && !name(binding.label)) ||
        typeof binding.contextWindow !== 'number' || !Number.isInteger(binding.contextWindow) ||
        binding.contextWindow < 8192 || binding.contextWindow > 2_000_000 ||
        !name(target.id) || (target.type !== 'route' && target.type !== 'service') ||
        (target.protocol !== 'chat_completions' && target.protocol !== 'gemini_generate_content')) {
      throw new Error('agy_router_invalid_binding');
    }
    const id = PREFIX + binding.alias;
    if (models.has(id)) throw new Error('agy_router_duplicate_alias');
    models.set(id, { id, label: (binding.label ?? binding.alias) as string, model: binding.model,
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

function addModels(value: unknown, bindings: ReadonlyMap<string, Binding>): unknown {
  const catalog = object(value);
  const models = object(catalog?.models);
  if (!models || !catalog || !Array.isArray(catalog.agentModelSorts) || !catalog.agentModelSorts.length) {
    throw new DataAdmissionError(502, 'agy_router_invalid_catalog');
  }
  const merged = { ...models };
  const reserved = new Set(Object.values(models).map(model => object(model)?.model));
  const ids = [...bindings.keys()].sort();
  for (const id of ids) {
    if (Object.hasOwn(models, id)) throw new DataAdmissionError(502, 'agy_router_catalog_collision');
    const binding = bindings.get(id)!;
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
      displayName: binding.label, model: slot, apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE',
      recommended: true, supportsImages: false, supportsThinking: false,
      maxTokens: binding.contextWindow, maxOutputTokens: Math.min(binding.contextWindow, 32768),
      quotaInfo: { remainingFraction: 1 },
    };
  }
  const agentModelSorts = catalog.agentModelSorts.map(value => {
    const sort = object(value);
    if (!sort || !Array.isArray(sort.groups)) throw new DataAdmissionError(502, 'agy_router_invalid_catalog');
    const [first, ...rest] = sort.groups;
    const group = object(first) ?? {};
    const modelIds = Array.isArray(group.modelIds) ? group.modelIds : [];
    return { ...sort, groups: [{ ...group, modelIds: [...modelIds, ...ids] }, ...rest] };
  });
  return { ...catalog, models: merged, agentModelSorts };
}

export const AgyRouterPlugin = definePlugin(class implements Plugin {
  static readonly name = 'agy-router';
  static readonly version = '1.0.0';
  static readonly configSchema = manifest.configSchema as unknown as PluginConfigField[];
  private readonly bindings: ReadonlyMap<string, Binding>;

  constructor(options?: { models?: unknown }) {
    this.bindings = readBindings(options?.models);
  }

  async init(context: PluginInitContext): Promise<void> {
    if (context.scope?.type !== 'route') throw new Error('agy_router_requires_route_scope');
  }

  bodyRequirements(context: { method: string; url: URL }) {
    const path = cloudPath(context.url.pathname);
    return { request: 'none' as const,
      response: this.bindings.size && context.method === 'POST' && (path === CATALOG || path === EXPERIMENTS) ? ['json' as const] : [] };
  }

  register(hooks: PluginHooks): void {
    hooks.onDispatchRequest.tapPromise('agy-router.dispatch', async ({ context, targets, trustedPeer }) => {
      if (!loopback(trustedPeer) || Object.hasOwn(context.headers, 'origin')) {
        throw new DataAdmissionError(403, 'agy_router_local_client_required');
      }
      if (context.method !== 'POST' || cloudPath(context.originalUrl.pathname) !== GENERATE) return;
      const envelope = object(context.body ?? await context.bodyHandle?.json({ id: 'agy-router.dispatch', mandatory: true }));
      const model = envelope?.model;
      if (typeof model !== 'string' || !model.startsWith(PREFIX)) return;
      const binding = this.bindings.get(model);
      if (!binding) throw new DataAdmissionError(422, 'agy_router_unknown_model');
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
          const { body, adapter } = prepareExternalRequest(input, { ...binding, protocol: binding.target.protocol }, signal);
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
      let output: unknown;
      if (path === CATALOG) {
        output = addModels(body, this.bindings);
      } else {
        const experiments = object(body);
        if (!Array.isArray(experiments?.flags)) return result;
        const shouldDisable = (value: unknown) => {
          const flag = object(value);
          return typeof flag?.name === 'string' && ROUTING_FLAGS.has(flag.name) && flag.boolValue === true;
        };
        if (!experiments.flags.some(shouldDisable)) return result;
        output = { ...experiments, flags: experiments.flags.map(flag => shouldDisable(flag) ? { ...flag, boolValue: false } : flag) };
      }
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
