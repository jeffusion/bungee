import { DataAdmissionError, definePlugin, type Plugin, type PluginBodyRequirementContext, type PluginBodyRequirements, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import { applyRedactionRulesInPlace, compileRedactionRules } from '../rules';
import { createStatsRecorder } from './stats';

function supportsBody(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

export default definePlugin(class implements Plugin {
  static readonly name = 'request-body-redaction';
  static readonly version = '1.0.0';

  private readonly rules: ReturnType<typeof compileRedactionRules>;
  private stats?: ReturnType<typeof createStatsRecorder>;

  constructor(options?: { rules?: unknown }) {
    this.rules = compileRedactionRules(options?.rules);
  }

  async init(context: PluginInitContext): Promise<void> {
    this.stats = createStatsRecorder(context);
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
      const result = applyRedactionRulesInPlace(context.body, this.rules);
      if (!result.ok) throw new DataAdmissionError(422, result.error);
      context.body = result.body;
      this.stats?.record(result.replacements);
      return context;
    });
  }
});
