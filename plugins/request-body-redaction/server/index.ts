import { DataAdmissionError, definePlugin, type Plugin, type PluginBodyRequirementContext, type PluginBodyRequirements, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import { applyRedactionRulesInPlace, compileRedactionRules, resolveRedactionActions, type CompiledRedactionRule } from '@jeffusion/bungee-types/redaction';
import { createStatsRecorder } from './stats';

function supportsBody(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

export default definePlugin(class implements Plugin {
  static readonly name = 'request-body-redaction';
  static readonly version = '1.0.0';

  private readonly actions: unknown;
  private rules: CompiledRedactionRule[] | null = null;
  private recordRedaction?: PluginInitContext['recordRedaction'];
  private stats?: ReturnType<typeof createStatsRecorder>;

  constructor(options?: { actions?: unknown }) {
    this.actions = options?.actions;
  }

  async init(context: PluginInitContext): Promise<void> {
    this.stats = createStatsRecorder(context);
    // Only the channel the host injects at init may report; it is absent for bindings it did not authorize.
    this.recordRedaction = context.recordRedaction;
    // Unresolved actions stay null so the hook rejects instead of forwarding unredacted.
    this.rules = compileRedactionRules(resolveRedactionActions(context.redactionCatalog, this.actions));
  }

  async onDestroy(): Promise<void> {
    await this.stats?.close();
  }

  bodyRequirements({ method }: PluginBodyRequirementContext): PluginBodyRequirements {
    return { request: this.rules && supportsBody(method) ? 'json-write' : 'none' };
  }

  register(hooks: PluginHooks): void {
    hooks.onBeforeRequest.tap({ name: 'request-body-redaction', stage: 100 }, context => {
      if (!supportsBody(context.method)) return context;
      // A failed scoped initializer can be omitted by the host; keep the hook to reject instead.
      if (!this.rules) throw new DataAdmissionError(503, 'invalid_redaction_rules');
      // Mark the run before applying: a request without a hit is still evidence of execution.
      this.recordRedaction?.();
      const result = applyRedactionRulesInPlace(context.body, this.rules, hit => this.recordRedaction?.(hit));
      if (!result.ok) throw new DataAdmissionError(422, result.error);
      context.body = result.body;
      this.stats?.record(result.replacements);
      return context;
    });
  }
});
