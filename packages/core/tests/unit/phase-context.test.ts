import { describe, it, expect } from 'bun:test';
import type { Endpoint } from '@jeffusion/bungee-types';
import {
  buildFinalUpstreamFinallyContext,
  buildRequestLevelFinallyContext,
  cloneMutableRequestContext,
  bindingRedactionRecorder,
  withRedactionScope,
  outboundRedactionEvidence,
  recordOutboundRedaction,
  joinPaths,
  rebaseToUpstream,
  type MutableRequestContext,
} from '../../src/worker/request/context';

describe('phase context utilities', () => {
  describe('cloneMutableRequestContext', () => {
    it('limits concurrent redaction observations to the active request and the binding’s own rules', async () => {
      const id = crypto.randomUUID();
      const record = bindingRedactionRecorder(new Map([[id, 'Payment card']]));
      const requests = [0, 1].map(() => ({ url: new URL('http://local/'), method: 'POST', headers: {} }));
      await Promise.all(requests.map((ctx, index) => withRedactionScope(ctx, async () => {
        await Promise.resolve();
        const hit = { ruleId: id, path: `$[${index}]`, matches: 1, replacements: 1 };
        record({ ...hit, ruleId: crypto.randomUUID(), ruleName: 'Payment card' });
        // A name supplied by the plugin is ignored; the bound catalog names the hit.
        record({ ...hit, ruleName: 'plugin supplied name' });
      })));
      requests.forEach((ctx, index) => {
        expect(outboundRedactionEvidence(ctx)?.hits).toEqual([{ ruleId: id, ruleName: 'Payment card', path: `$[${index}]`, matches: 1, replacements: 1 }]);
      });
    });

    it('keeps no rule name that the binding did not supply as bounded plain text', async () => {
      const root = { url: new URL('http://local/'), method: 'POST', headers: {} };
      const id = crypto.randomUUID();
      const hit = { ruleId: id, ruleName: 'fake', path: '$.text', matches: 1, replacements: 1 };
      recordOutboundRedaction(root, hit);
      recordOutboundRedaction(root, { ...hit, path: '$.messages[0].content' }, 'bad\u0007name');
      expect(outboundRedactionEvidence(root)?.hits).toEqual([
        { ruleId: id, path: '$.text', matches: 1, replacements: 1 },
        { ruleId: id, path: '$.messages[0].content', matches: 1, replacements: 1 },
      ]);
      const named = { url: new URL('http://local/'), method: 'POST', headers: {} };
      recordOutboundRedaction(named, hit, 'Email address');
      expect(outboundRedactionEvidence(named)?.hits).toEqual([{ ruleId: id, ruleName: 'Email address', path: '$.text', matches: 1, replacements: 1 }]);

      // Through the binding recorder a bound rule is recorded with its ID alone when its catalog name is unusable;
      // a rule ID outside the binding stays unrecorded even when a plugin supplies a name for it.
      const unnamed = crypto.randomUUID();
      const unbound = crypto.randomUUID();
      const record = bindingRedactionRecorder(new Map<string, string | undefined>([[id, 'Email address'], [unnamed, undefined]]));
      const bound = { url: new URL('http://local/'), method: 'POST', headers: {} };
      await Promise.all([withRedactionScope(bound, async () => {
        record({ ruleId: unnamed, ruleName: 'fake', path: '$.text', matches: 1, replacements: 1 });
        record({ ruleId: unbound, ruleName: 'Email address', path: '$.messages[0].content', matches: 1, replacements: 1 });
        record({ ...hit, ruleName: 'fake' });
      })]);
      expect(outboundRedactionEvidence(bound)?.hits).toEqual([
        { ruleId: unnamed, path: '$.text', matches: 1, replacements: 1 },
        { ruleId: id, ruleName: 'Email address', path: '$.text', matches: 1, replacements: 1 },
      ]);
    });

    it('inherits only parent redaction evidence and never retains arbitrary keys from a plugin', () => {
      const root = { url: new URL('http://local/'), method: 'POST', headers: {} };
      const hit = { ruleId: crypto.randomUUID(), path: '$.messages[0].content', matches: 2, replacements: 1 };
      expect(outboundRedactionEvidence(root)).toBeUndefined();
      recordOutboundRedaction(root);
      expect(outboundRedactionEvidence(root)).toEqual({ hits: [], truncated: false });
      recordOutboundRedaction(root, hit);
      const branch = cloneMutableRequestContext(root);
      recordOutboundRedaction(branch, { ...hit, path: '$.privateCustomerName' });
      expect(outboundRedactionEvidence(branch)).toEqual({ hits: [hit], truncated: true });
      expect(outboundRedactionEvidence(cloneMutableRequestContext(root))).toEqual({ hits: [hit], truncated: false });
    });

    it('deep clones independently mutable request context fields', () => {
      const original: MutableRequestContext = {
        url: new URL('http://gateway.local/v1/chat?model=test'),
        method: 'POST',
        headers: {
          authorization: 'Bearer original',
          'content-type': 'application/json',
        },
        body: {
          messages: [{ role: 'user', content: 'hello' }],
          options: { temperature: 0.2 },
        },
        annotations: { trace: { stages: ['route', 'service'], detail: { value: 'baseline' } } },
        query: {
          model: 'test',
          stream: 'false',
        },
        routeId: 'route-chat',
      };

      const clone = cloneMutableRequestContext(original);

      expect(clone).not.toBe(original);
      expect(clone.url).not.toBe(original.url);
      expect(clone.headers).not.toBe(original.headers);
      expect(clone.body).not.toBe(original.body);
      expect(clone.query).not.toBe(original.query);
      expect(clone.annotations).not.toBe(original.annotations);

      expect(clone.url.pathname).toBe('/v1/chat');
      expect(clone.url.search).toBe('?model=test');
      expect(clone.method).toBe('POST');
      expect(clone.headers.authorization).toBe('Bearer original');

      clone.url.pathname = '/v1/embeddings';
      clone.headers.authorization = 'Bearer clone';
      clone.body.messages[0].content = 'changed';
      clone.query!.model = 'other';
      (clone.annotations!.trace as any).stages.push('upstream');
      (clone.annotations!.trace as any).detail.value = 'attempt';

      expect(original.url.pathname).toBe('/v1/chat');
      expect(original.headers.authorization).toBe('Bearer original');
      expect(original.body.messages[0].content).toBe('hello');
      expect(original.query?.model).toBe('test');
      expect(original.annotations).toEqual({ trace: { stages: ['route', 'service'], detail: { value: 'baseline' } } });
      expect(cloneMutableRequestContext(original).annotations).toEqual(original.annotations);
    });
  });

  it('keeps absent annotations absent when cloning', () => {
    expect(cloneMutableRequestContext({ url: new URL('http://local/'), method: 'GET', headers: {} }).annotations).toBeUndefined();
  });

  describe('rebaseToUpstream', () => {
    it('rebases URL origin and path while preserving query string and setting upstreamId', () => {
      const ctx: MutableRequestContext = {
        url: new URL('http://gateway.local/v1/chat?model=test&stream=false'),
        method: 'POST',
        headers: { authorization: 'Bearer token' },
        body: { prompt: 'hello' },
        query: { model: 'test', stream: 'false' },
      };
      const upstream: Endpoint = {
        id: 'primary-openai',
        target: 'https://api.openai.com:8443/api',
      };

      rebaseToUpstream(ctx, upstream);

      expect(ctx.url.protocol).toBe('https:');
      expect(ctx.url.hostname).toBe('api.openai.com');
      expect(ctx.url.port).toBe('8443');
      expect(ctx.url.pathname).toBe('/api/v1/chat');
      expect(ctx.url.search).toBe('?model=test&stream=false');
      expect(ctx.query).toEqual({ model: 'test', stream: 'false' });
      expect(ctx.upstreamId).toBe('primary-openai');
    });

    it('uses upstream target as upstreamId when id is absent', () => {
      const ctx: MutableRequestContext = {
        url: new URL('http://gateway.local/chat'),
        method: 'GET',
        headers: {},
      };
      const upstream: Endpoint = { target: 'http://fallback.local/base' };

      rebaseToUpstream(ctx, upstream);

      expect(ctx.upstreamId).toBe('http://fallback.local/base');
    });
  });

  describe('joinPaths', () => {
  it.each([
    ['/api', '/v1/chat', '/api/v1/chat'],
    ['/api/', '/v1/chat', '/api/v1/chat'],
    ['/api', 'v1/chat', '/api/v1/chat'],
    ['', '/v1/chat', '/v1/chat'],
    ['/api', '', '/api'],
    ['/', '/', '/'],
    ['/api//', '//v1', '/api/v1'],
    ['//', '/', '/'],
    ['/a///b', '/c//d', '/a/b/c/d'],
  ])('joins %p and %p as %p', (base, relative, expected) => {
      const result = joinPaths(base, relative);

      expect(result).toBe(expected);
      expect(result).not.toContain('//');
    });
  });

  describe('buildRequestLevelFinallyContext', () => {
    it('returns request-level finally context with route and service metadata', () => {
      expect(buildRequestLevelFinallyContext('route-chat', 'llm-service')).toEqual({
        phase: 'request-level',
        routeId: 'route-chat',
        serviceName: 'llm-service',
      });
    });
  });

  describe('buildFinalUpstreamFinallyContext', () => {
    it('returns final-upstream-level finally context with route, upstream, and service metadata', () => {
      expect(buildFinalUpstreamFinallyContext('route-chat', 'primary-openai', 'llm-service')).toEqual({
        phase: 'final-upstream-level',
        routeId: 'route-chat',
        upstreamId: 'primary-openai',
        serviceName: 'llm-service',
      });
    });
  });
});
