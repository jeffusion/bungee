import TokenStatsPlugin from '../../server/index';
import TokenMeteringPlugin from '../../../token-metering/server/index';
import { PluginServiceHost } from '../../../../packages/core/src/plugin-services';
import type { AttemptObservationEvent, PluginHooks } from '../../../../packages/core/src/hooks';
import type { PluginStorage, PluginBodyRequirementContext, PluginBodyRequirements } from '../../../../packages/core/src/plugin.types';

type FixtureConfig = { storageKey: string; observationsKey: string; crossProviderFailover?: boolean; splitChunks?: boolean; intercept?: boolean };

export default class TokenStatsBinding {
  static name = 'token-stats';
  static version = '3.0.0';
  static async createHandler(config: FixtureConfig, initContext: Parameters<TokenStatsPlugin['init']>[0]) {
    const plugin = new TokenStatsPlugin();
    const root = globalThis as typeof globalThis & Record<string, unknown>;
    const storage = root[config.storageKey] as PluginStorage;
    const observations = root[config.observationsKey] as AttemptObservationEvent[];
    const services = new PluginServiceHost();
    const provider = new TokenMeteringPlugin();
    await provider.init({ ...initContext, scope: { type: 'global' }, storage, services: services.createContext('token-metering') });
    services.markReady('token-metering');
    await plugin.init({ ...initContext, storage, services: services.createContext('token-stats', 'global', { 'token-metering': '^1.0.0' }) });
    return {
      pluginName: 'token-stats',
      bodyRequirements(ctx: PluginBodyRequirementContext): PluginBodyRequirements { return { ...provider.bodyRequirements(ctx), request: config.crossProviderFailover ? 'json-write' : 'none', response: config.splitChunks ? ['sse-json'] : [] }; },
      register(hooks: PluginHooks) {
        provider.register(hooks);
        plugin.register(hooks);
        hooks.onAttemptObservation.tapPromise('integration-observation-capture', async (event) => { observations.push(event); });
        if (config.crossProviderFailover) hooks.onBeforeRequest.tapPromise('integration-provider-switch', async (ctx) => {
          ctx.body = ctx.upstreamId === 'upstream-a'
            ? { anthropic_version: '2023-06-01', model: 'claude-3-7-sonnet-20250219', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] }
            : { model: 'gpt-4o-mini', input: 'hello' };
          return ctx;
        });
        if (config.splitChunks) hooks.onStreamChunk.tapPromise('test-n-to-m-transformer', async (chunk) => [chunk, structuredClone(chunk)]);
        if (config.intercept) hooks.onInterceptRequest.tapPromise('test-local-intercept', async () => ({ action: 'respond', response: new Response('local response') }));
      },
      async destroy() { await plugin.onDestroy?.(); await provider.onDestroy?.(); },
    };
  }
}
