import { businessRpc } from './rpc';
import type { Plugin, PluginInitContext } from '@jeffusion/bungee-core/plugin';
import type { PluginHooks, RawResponseContext } from '@jeffusion/bungee-core/plugin';
import { definePlugin } from '@jeffusion/bungee-core/plugin';
import { ChatgptOauthAdapter, assertResponsesEntryPath, isResponsesRequest } from './adapter';

export type EndpointProfile = 'codex' | 'siwc';

export const ChatgptOauthPlugin = definePlugin(
  class implements Plugin {
    static readonly controlRpcContract = businessRpc;
    static readonly name = 'chatgpt-oauth';
    static readonly version = '1.0.0';

    private readonly adapter: ChatgptOauthAdapter;

    init(context: PluginInitContext): void {
      const profile = context.endpointProvider?.profile;
      this.profile = profile === 'siwc' || profile === 'codex' ? profile : undefined;
    }

    private profile: EndpointProfile | undefined;

    constructor() {
      this.adapter = new ChatgptOauthAdapter(() => this.profile);
    }

    bodyRequirements(context: import('@jeffusion/bungee-core/plugin').PluginBodyRequirementContext): import('@jeffusion/bungee-core/plugin').PluginBodyRequirements {
      const path = context.url.pathname;
      if (path === '/v1/models' && context.method.toUpperCase() === 'GET') return { request: 'none', response: ['json'] };
      return context.method.toUpperCase() === 'POST' && (isResponsesRequest(context.url) || ['/v1/chat/completions', '/backend-api/codex/responses'].includes(path)) ? { request: 'json-write', response: ['json', 'sse-json'] } : { request: 'none' };
    }

    register(hooks: PluginHooks): void {
      hooks.onFinally.tap('chatgpt-oauth.request-cleanup',context=>this.adapter.endRequest(context.requestId));
      hooks.onWebSocketHandshake.tap('chatgpt-oauth', context => {
        assertResponsesEntryPath(context.url.pathname);
        const profile = this.profile;
        if (profile === 'codex' || (profile === undefined && context.url.origin === 'https://chatgpt.com')) {
          if (isResponsesRequest(context.url)) context.url.pathname = '/backend-api/codex/responses';
        } else if (profile === 'siwc' || (profile === undefined && context.url.origin === 'https://api.openai.com')) {
          if (isResponsesRequest(context.url)) context.url.pathname = '/v1/responses';
        }
        return context;
      });
      hooks.onBeforeRequest.tap(
        { name: 'chatgpt-oauth', stage: -10 },
        (context) => this.adapter.beforeRequest(context),
      );
      // Reconcile after the currently registered request-transform stages; higher stages/scopes may still run later.
      hooks.onBeforeRequest.tap(
        { name: 'chatgpt-oauth-outbound-reconciliation', stage: 1000 },
        (context) => this.adapter.reconcileOutboundRequest(context),
      );
      hooks.onRawResponse.tapPromise(
        { name: 'chatgpt-oauth', stage: -10 },
        (result, context: RawResponseContext) => this.adapter.rawResponse(result, context),
      );
    }
  },
);

export default ChatgptOauthPlugin;
