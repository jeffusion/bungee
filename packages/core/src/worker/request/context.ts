import { AsyncLocalStorage } from 'node:async_hooks';
import type { PluginConfigValue } from '../../plugin.types';
import type { Endpoint, RedactionHit } from '@jeffusion/bungee-types';
import { isRedactionRuleId, isSafeRedactionPath } from '@jeffusion/bungee-types/redaction';

/**
 * Join base path and relative path with slash normalization.
 * Rules:
 * - No double slashes in result
 * - Single slash between segments
 * - Empty segments handled gracefully
 */
export function joinPaths(base: string, relative: string): string {
  if (!base && !relative) return '/';
  if (!base) return normalizeSlashes(relative) || '/';
  if (!relative) return normalizeSlashes(base) || '/';

  const baseNorm = normalizeSlashes(base).replace(/\/+$/, '');
  const relNorm = normalizeSlashes(relative).replace(/^\/+/, '');

  if (!baseNorm) return '/' + relNorm;
  if (!relNorm) return baseNorm;
  return `${baseNorm}/${relNorm}`;
}

function normalizeSlashes(path: string): string {
  return path.replace(/\/+/g, '/');
}

/**
 * Mutable request context interface (what the pipeline passes around).
 * This matches the actual context shape used in handler.ts.
 */
export interface MutableRequestContext {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: any;
  annotations?: Record<string, PluginConfigValue>;
  query?: Record<string, string>;
  upstreamId?: string;
  routeId?: string;
  serviceName?: string;
  [key: string]: any;
}

// Keep observations out of mutable plugin annotations and isolate failover branches.
const redactions = new WeakMap<MutableRequestContext, { hits: RedactionHit[]; truncated: boolean }>();
// A waterfall tap may return a different object. Keep the owner outside plugin-visible data.
const redactionScope = new AsyncLocalStorage<{ owner?: MutableRequestContext }>();

export async function withRedactionScope<T>(owner: MutableRequestContext, run: () => Promise<T>): Promise<T> {
  const scope: { owner?: MutableRequestContext } = { owner };
  try { return await redactionScope.run(scope, run); }
  finally { delete scope.owner; }
}

/** `names` holds every rule ID bound to this handler with its validated catalog name, or undefined when the name
 *  is unusable; other rule IDs are not recorded. A bound rule is recorded even without a usable name. */
export function bindingRedactionRecorder(names: ReadonlyMap<string, string | undefined>) {
  return (hit?: RedactionHit) => {
    const owner = redactionScope.getStore()?.owner;
    if (!owner) return;
    if (hit === undefined) recordOutboundRedaction(owner);
    // The name comes from the bound catalog only; a plugin-supplied name is never shown.
    else if (typeof hit?.ruleId === 'string' && names.has(hit.ruleId)) recordOutboundRedaction(owner, hit, names.get(hit.ruleId));
  };
}

const RULE_NAME_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function recordOutboundRedaction(ctx: MutableRequestContext, hit?: RedactionHit, ruleName?: string): void {
  let evidence = redactions.get(ctx);
  if (!evidence) {
    evidence = { hits: [], truncated: false };
    redactions.set(ctx, evidence);
  }
  if (hit === undefined || evidence.truncated) return;
  if (evidence.hits.length >= 64 || !hit || typeof hit.ruleId !== 'string'
    || !isRedactionRuleId(hit.ruleId)
    || typeof hit.path !== 'string' || !isSafeRedactionPath(hit.path)
    || !Number.isSafeInteger(hit.matches) || hit.matches < 1
    || !Number.isSafeInteger(hit.replacements) || hit.replacements < 0 || hit.replacements > hit.matches) {
    evidence.truncated = true;
    return;
  }
  const { ruleId, path, matches, replacements } = hit;
  // A name is kept only when a binding supplied it and it is bounded, plain text.
  const named = ruleName !== undefined && ruleName.length <= 80 && !RULE_NAME_CONTROL.test(ruleName);
  evidence.hits.push(named ? { ruleId, path, matches, replacements, ruleName } : { ruleId, path, matches, replacements });
}

export function outboundRedactionEvidence(ctx: MutableRequestContext) {
  return redactions.get(ctx);
}

/**
 * Deep clone a mutable request context for failover attempts.
 * Each failover attempt starts from the same base state.
 * Mutations on the clone do NOT affect the original.
 */
export function cloneMutableRequestContext(ctx: MutableRequestContext): MutableRequestContext {
  const clone = {
    ...ctx,
    url: new URL(ctx.url.toString()),
    headers: { ...ctx.headers },
    body: ctx.body !== undefined ? structuredClone(ctx.body) : undefined,
    annotations: ctx.annotations !== undefined ? structuredClone(ctx.annotations) : undefined,
    query: ctx.query ? { ...ctx.query } : undefined,
  };
  const evidence = redactions.get(ctx);
  if (evidence) redactions.set(clone, { hits: [...evidence.hits], truncated: evidence.truncated });
  return clone;
}

/**
 * Rebase a route-relative context to a specific upstream target.
 * Called after Phase 1+2 (route and service plugins) have modified the context,
 * before Phase 3 (upstream/endpoint plugins) executes.
 *
 * Algorithm:
 * 1. Parse upstream.target as URL
 * 2. Set ctx.url.protocol/host/port from target
 * 3. Join paths: joinPaths(targetUrl.pathname, ctx.url.pathname)
 * 4. Preserve query string from Phase 1+2
 * 5. Set upstreamId
 */
export function rebaseToUpstream(
  ctx: MutableRequestContext,
  upstream: Endpoint
): void {
  const targetUrl = new URL(upstream.target);

  ctx.url.protocol = targetUrl.protocol;
  ctx.url.hostname = targetUrl.hostname;
  ctx.url.port = targetUrl.port;

  const joinedPath = joinPaths(targetUrl.pathname, ctx.url.pathname);
  ctx.url.pathname = joinedPath;

  ctx.upstreamId = upstream.id || upstream.target;
}

/**
 * Build context for request-level onFinally hooks.
 * These execute once per request: global -> route -> service (in that order).
 */
export function buildRequestLevelFinallyContext(
  routeId: string,
  serviceName?: string
): Record<string, any> {
  return {
    phase: 'request-level',
    routeId,
    ...(serviceName && { serviceName }),
  };
}

/**
 * Build context for final-upstream-level onFinally hooks.
 * These execute for the final upstream only (the one that actually responded).
 */
export function buildFinalUpstreamFinallyContext(
  routeId: string,
  upstreamId: string,
  serviceName?: string
): Record<string, any> {
  return {
    phase: 'final-upstream-level',
    routeId,
    upstreamId,
    ...(serviceName && { serviceName }),
  };
}
