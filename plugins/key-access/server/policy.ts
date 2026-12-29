import { createHash, timingSafeEqual } from 'node:crypto';
import { ANONYMOUS_PRINCIPAL, type DataPrincipal, type AdmissionTarget, type AdmissionDenial, type IngressPlugin, type DataAuthenticationEvidence, type DataAuthenticationResult, type CredentialCarrier } from '@jeffusion/bungee-core/plugin';
import { DataAdmissionError } from '@jeffusion/bungee-core/plugin';

export interface AccessPolicy { routes: string[] | null; models: string[] | null }
export interface AccessCredential {
  id: string; domain: 'data'; name: string; prefix: string; digest: string;
  createdAt: number; expiresAt: number | null; revokedAt: number | null; credentialVersion: number;
}
export type CredentialExtractor =
  | { readonly kind: 'header'; readonly name: string; readonly format: 'raw' }
  | { readonly kind: 'header'; readonly name: string; readonly format: 'scheme'; readonly scheme: string }
  | { readonly kind: 'header'; readonly name: string; readonly format: 'prefix'; readonly prefix: string }
  | { readonly kind: 'query'; readonly name: string };

export interface RouteAuthPolicy {
  readonly extractors: readonly CredentialExtractor[];
  readonly stripMatched: boolean;
}

export const DEFAULT_ROUTE_AUTH_POLICY: RouteAuthPolicy = Object.freeze({
  extractors: Object.freeze([{ kind: 'header', name: 'authorization', format: 'scheme', scheme: 'Bearer' } as const]),
  stripMatched: true,
});
export const MAX_ROUTE_EXTRACTORS = 8;
export const MAX_GLOBAL_UNIQUE_EXTRACTORS = 32;
export const MAX_AUTH_MATCHES = 8;
export const MAX_AUTH_REJECTIONS = 8;

const FIELD_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const AUTH_SCHEME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,32}$/;
const GATEWAY_KEY = /^bng_data_[A-Za-z0-9_-]{43}$/;
const FORBIDDEN_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'cookie', 'set-cookie',
  'content-length', 'content-type', 'accept-encoding', 'x-bungee-next-authorization',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function exactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}
function invalidAuth(): never { throw new Error('invalid_auth_policy'); }
export function extractorId(ext: CredentialExtractor): string {
  if (ext.kind === 'query') return `q:${ext.name}`;
  if (ext.format === 'raw') return `h:${ext.name}:raw`;
  if (ext.format === 'scheme') return `h:${ext.name}:scheme:${ext.scheme.toLowerCase()}`;
  return `h:${ext.name}:prefix:${ext.prefix}`;
}
export function validateExtractor(value: unknown): CredentialExtractor {
  if (!isRecord(value) || typeof value.name !== 'string') return invalidAuth();
  if (value.kind === 'query') {
    if (!exactFields(value, ['kind', 'name']) || !value.name.length || value.name.length > 64
      || /[\s\p{Cc}&=#?]/u.test(value.name)) return invalidAuth();
    return {kind: 'query', name: value.name};
  }
  if (value.kind !== 'header' || !/^[\x21-\x7e]+$/.test(value.name)) return invalidAuth();
  const name = value.name.toLowerCase();
  if (!FIELD_NAME.test(name) || FORBIDDEN_HEADERS.has(name) || /^(x-bungee-internal-|x-forwarded-|sec-)/.test(name)) return invalidAuth();
  const base = ['kind', 'name', 'format'];
  if (value.format === 'raw' && exactFields(value, base)) return {kind: 'header', name, format: 'raw'};
  if (value.format === 'scheme' && exactFields(value, [...base, 'scheme'])
    && typeof value.scheme === 'string' && AUTH_SCHEME.test(value.scheme)) {
    return {kind: 'header', name, format: 'scheme', scheme: value.scheme};
  }
  if (value.format === 'prefix' && exactFields(value, [...base, 'prefix']) && typeof value.prefix === 'string'
    && value.prefix.length <= 32 && value.prefix.trim() && !/[\p{Cc},]/u.test(value.prefix)) {
    return {kind: 'header', name, format: 'prefix', prefix: value.prefix};
  }
  return invalidAuth();
}
export function validateRouteAuthPolicy(value: unknown): RouteAuthPolicy {
  if (!isRecord(value) || !exactFields(value, ['extractors', 'stripMatched']) || typeof value.stripMatched !== 'boolean'
    || !Array.isArray(value.extractors) || value.extractors.length < 1 || value.extractors.length > MAX_ROUTE_EXTRACTORS) return invalidAuth();
  const extractors = Array.from(value.extractors, validateExtractor);
  if (new Set(extractors.map(extractorId)).size !== extractors.length) return invalidAuth();
  return {extractors, stripMatched: value.stripMatched};
}

export interface AccessPublication {
  protectedRouteIds: string[];
  routeDispatchAllowlist?: Record<string, string[]>;
  defaultAuth?: RouteAuthPolicy;
  routeAuth?: Record<string, RouteAuthPolicy>;
  byKey: Record<string, AccessPolicy | null>;
  credentials: AccessCredential[];
}
export function effectiveRouteAuth(value: AccessPublication, routeId: string): RouteAuthPolicy {
  return value.routeAuth && Object.hasOwn(value.routeAuth, routeId) ? value.routeAuth[routeId]!
    : value.defaultAuth ?? DEFAULT_ROUTE_AUTH_POLICY;
}
export function validateRouteAuthId(routeId: unknown): boolean {
  return typeof routeId === 'string' && routeId.length > 0 && routeId.length <= 256 && !/[\s\p{Cc}]/u.test(routeId);
}
export function stringIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1000 || value.some(x => typeof x !== 'string' || !x.length || x.length > 256)
    || new Set(value).size !== value.length) throw new Error('invalid_policy');
  return [...value];
}
export function validatePolicy(value: unknown): AccessPolicy | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['routes', 'models'].includes(k))) throw new Error('invalid_policy');
  const p = value as AccessPolicy;
  return {routes: p.routes === null ? null : stringIds(p.routes), models: p.models === null ? null : stringIds(p.models)};
}
export function validatePublication(value: unknown): AccessPublication {
  const p = value as AccessPublication;
  if (!p || typeof p !== 'object' || !p.byKey || typeof p.byKey !== 'object' || Array.isArray(p.byKey)
    || !Array.isArray(p.credentials)) throw new Error('invalid_policy');
  const protectedRouteIds = stringIds(p.protectedRouteIds);
  for (const key of p.credentials) {
    if (!key || key.domain !== 'data' || typeof key.id !== 'string' || !key.id || !/^[a-f0-9]{64}$/.test(key.digest)
      || !Number.isSafeInteger(key.credentialVersion) || key.credentialVersion < 1
      || (key.expiresAt !== null && !Number.isSafeInteger(key.expiresAt))
      || (key.revokedAt !== null && !Number.isSafeInteger(key.revokedAt))) throw new Error('invalid_credentials');
  }
  const defaultAuth = Object.hasOwn(p, 'defaultAuth') ? validateRouteAuthPolicy(p.defaultAuth) : DEFAULT_ROUTE_AUTH_POLICY;
  const routes = Object.hasOwn(p, 'routeAuth') ? p.routeAuth : {};
  if (!isRecord(routes) || Object.keys(routes).length > 1000) return invalidAuth();
  const unique = new Set(defaultAuth.extractors.map(extractorId));
  const routeAuth = Object.fromEntries(Object.entries(routes).map(([id, policy]) => {
    if (!validateRouteAuthId(id)) return invalidAuth();
    const checked = validateRouteAuthPolicy(policy);
    for (const extractor of checked.extractors) unique.add(extractorId(extractor));
    if (unique.size > MAX_GLOBAL_UNIQUE_EXTRACTORS) return invalidAuth();
    return [id, checked];
  }));
  const rawAllowlist = Object.hasOwn(p, 'routeDispatchAllowlist') ? p.routeDispatchAllowlist : {};
  if (!isRecord(rawAllowlist) || Object.keys(rawAllowlist).length > 1000) throw new Error('invalid_policy');
  const entries: [string, string[]][] = [];
  for (const [id, raw] of Object.entries(rawAllowlist)) {
    const sources = stringIds(raw);
    if (!protectedRouteIds.includes(id) || !validateRouteAuthId(id) || sources.length > 256
      || sources.some(source => !validateRouteAuthId(source) || source === id)) throw new Error('invalid_policy');
    if (sources.length) entries.push([id, sources]);
  }
  const routeDispatchAllowlist = Object.fromEntries(entries);
  if (Buffer.byteLength(JSON.stringify(routeDispatchAllowlist)) > 128 * 1024) throw new Error('invalid_policy');
  return {...p, protectedRouteIds, defaultAuth, routeAuth, routeDispatchAllowlist};
}
export function validPrincipal(principal: DataPrincipal, value: AccessPublication, now: number): boolean {
  const key = value.credentials.find(key => key.id === principal.keyId);
  return principal.domain === 'data' && !!key && key.credentialVersion === principal.credentialVersion
    && key.revokedAt === null && (key.expiresAt === null || key.expiresAt > now);
}
/** Only * is special; every other character is literal. Match the entire model. */
function matchesModel(pattern: string, model: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === model;
  const first = parts[0]!, last = parts[parts.length - 1]!;
  if (!model.startsWith(first) || !model.endsWith(last)) return false;
  let cursor = first.length;
  const end = model.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const index = model.indexOf(part, cursor);
    if (index < 0) return false;
    cursor = index + part.length;
  }
  return cursor <= end;
}
function isInternalDispatchAllowed(target: AdmissionTarget, publication: AccessPublication): boolean {
  const entry = target.entryRouteId;
  return target.internalDispatch?.targetType === 'route' && !!entry && entry !== target.routeId
    && publication.protectedRouteIds.includes(target.routeId)
    && publication.routeDispatchAllowlist?.[target.routeId]?.includes(entry) === true;
}
function protectedScopes(target: AdmissionTarget, publication: AccessPublication): string[] {
  return [...new Set([target.entryRouteId,isInternalDispatchAllowed(target, publication) ? undefined : target.routeId].filter((id): id is string => !!id && publication.protectedRouteIds.includes(id)))];
}
function activeExtractors(p: AccessPublication): Map<string, CredentialExtractor> {
  const extractors = new Map<string, CredentialExtractor>();
  for (const routeId of p.protectedRouteIds) for (const ext of effectiveRouteAuth(p, routeId).extractors) {
    extractors.set(extractorId(ext), ext);
  }
  return extractors;
}

function extractorDigest(extractors: ReadonlyMap<string, CredentialExtractor>): string {
  return createHash('sha256').update(JSON.stringify([...extractors.keys()].sort())).digest('hex');
}

function authenticate(request: Request, p: AccessPublication, now: number): DataAuthenticationResult {
  const extractors = activeExtractors(p);
  const matches: DataAuthenticationEvidence['matches'][number][] = [];
  const rejections: NonNullable<DataAuthenticationEvidence['rejections']>[number][] = [];
  const credentialCache = new Map<string, AccessCredential | undefined>();
  const hopNames = new Set((request.headers.get('connection') ?? '').split(',').map(name => name.trim().toLowerCase()));
  let query: URLSearchParams | undefined;
  for (const [id, ext] of extractors) {
    const carrier: CredentialCarrier = {kind: ext.kind, name: ext.name};
    let token: string | undefined;
    let ambiguous = false;
    if (ext.kind === 'query') {
      query ??= new URL(request.url).searchParams;
      const values = query.getAll(ext.name);
      ambiguous = values.length > 1;
      token = values[0];
    } else {
      const value = request.headers.get(ext.name);
      if (value === null) continue;
      ambiguous = value.includes(',') || hopNames.has(ext.name);
      if (ext.format === 'raw') token = value;
      if (ext.format === 'prefix' && value.startsWith(ext.prefix)) token = value.slice(ext.prefix.length);
      if (ext.format === 'scheme') {
        const parts = /^([^ \t]+)[ \t]+([^ \t]+)$/.exec(value);
        if (parts?.[1]?.toLowerCase() === ext.scheme.toLowerCase()) token = parts[2];
      }
    }
    if (ambiguous) rejections.push({extractorId: id, carrier, reason: 'ambiguous'});
    else if (token && GATEWAY_KEY.test(token)) {
      if (!credentialCache.has(token)) {
        const digest = createHash('sha256').update(token).digest();
        credentialCache.set(token, p.credentials.find(key => timingSafeEqual(Buffer.from(key.digest, 'hex'), digest)));
      }
      const key = credentialCache.get(token);
      if (!key) rejections.push({extractorId: id, carrier, reason: 'invalid'});
      else if (key.revokedAt !== null) rejections.push({extractorId: id, carrier, reason: 'revoked'});
      else if (key.expiresAt !== null && key.expiresAt <= now) rejections.push({extractorId: id, carrier, reason: 'expired'});
      else matches.push({extractorId: id, carrier, principal: {domain: 'data', keyId: key.id, credentialVersion: key.credentialVersion}});
    }
    if (matches.length > MAX_AUTH_MATCHES || rejections.length > MAX_AUTH_REJECTIONS) {
      return {principal: ANONYMOUS_PRINCIPAL, authentication: {matches: [], rejections: [], overflow: true}};
    }
  }
  const first = matches[0]?.principal;
  return {
    principal: first && !rejections.length && matches.every(match => match.principal.keyId === first.keyId) ? first : ANONYMOUS_PRINCIPAL,
    authentication: {matches, policyDigest: extractorDigest(extractors), ...(rejections.length ? {rejections} : {})},
  };
}

function resolveCredential(target: AdmissionTarget, p: AccessPublication): {principal: DataPrincipal; stripCarriers: CredentialCarrier[]} {
  const authRouteId = protectedScopes(target, p)[0];
  if (!authRouteId) return {principal: ANONYMOUS_PRINCIPAL, stripCarriers: []};
  const evidence = target.authentication;
  const unauthorized = () => new DataAdmissionError(401, 'unauthorized');
  if (!evidence || evidence.overflow) throw unauthorized();
  if (evidence.policyDigest !== extractorDigest(activeExtractors(p))) throw new DataAdmissionError(409, 'admission_policy_changed');
  const policy = effectiveRouteAuth(p, authRouteId);
  const allowed = new Map(policy.extractors.map(ext => [extractorId(ext), ext]));
  if (evidence.rejections?.some(item => allowed.has(item.extractorId))) throw unauthorized();
  const matches = evidence.matches.filter(match => allowed.has(match.extractorId));
  const principal = matches[0]?.principal;
  if (!principal || !validPrincipal(principal, p, target.now)
    || matches.some(match => match.principal.domain !== principal.domain || match.principal.keyId !== principal.keyId
      || match.principal.credentialVersion !== principal.credentialVersion)) throw unauthorized();
  const carriers = new Map<string, CredentialCarrier>();
  for (const match of matches) {
    const ext = allowed.get(match.extractorId)!;
    if (match.carrier.kind !== ext.kind || match.carrier.name !== ext.name) throw unauthorized();
    if (policy.stripMatched) carriers.set(`${ext.kind}\0${ext.name}`, {kind: ext.kind, name: ext.name});
  }
  return {principal, stripCarriers: [...carriers.values()]};
}

function delegatedStripCarriers(target: AdmissionTarget, publication: AccessPublication): CredentialCarrier[] {
  const evidence = target.authentication;
  if (!isInternalDispatchAllowed(target, publication) || !evidence || evidence.overflow) return [];
  const policy = effectiveRouteAuth(publication, target.routeId);
  if (!policy.stripMatched) return [];
  const allowed = new Map(policy.extractors.map(extractor => [extractorId(extractor), extractor]));
  const carriers = new Map<string, CredentialCarrier>();
  for (const item of [...evidence.matches, ...(evidence.rejections ?? []).filter(item => item.reason !== 'ambiguous')]) {
    const carrier = allowed.get(item.extractorId);
    if (carrier?.kind === item.carrier.kind && carrier.name === item.carrier.name) {
      carriers.set(`${carrier.kind}\0${carrier.name}`, {kind: carrier.kind, name: carrier.name});
    }
  }
  return [...carriers.values()];
}

function check(target: AdmissionTarget, policy: AccessPolicy | null, scopes: string[] = [target.routeId]): AdmissionDenial | null {
  if (target.principal.domain === 'anonymous') return null;
  if (policy && ((policy.routes !== null && !scopes.every(id => policy.routes!.includes(id)))
    || (policy.models !== null && (!target.model || !policy.models.some(pattern => matchesModel(pattern, target.model!)))))) return {error: 'key-access.scope_denied', status: 403};
  return null;
}
function authorize(target: AdmissionTarget, value: unknown): AdmissionDenial | null {
  try {
    const publication = validatePublication(value);
    const scopes = protectedScopes(target, publication);
    if (scopes.length === 0) return null;
    if (target.principal.domain === 'anonymous') return {error:'unauthorized',status:401};
    return check(target, validatePolicy(publication.byKey[target.principal.keyId] ?? null), scopes);
  } catch { return {error:'key-access.policy_unavailable',status:503}; }
}
export function createIngress(): IngressPlugin { return {
  authorize,
  bodyRequirements(target, value) {
    const publication = validatePublication(value);
    if (protectedScopes(target,publication).length === 0 || target.principal.domain !== 'data') return { request: 'none' };
    const policy = validatePolicy(publication.byKey[target.principal.keyId] ?? null);
    const urlModel = /\/models\/([^/:]+):(?:streamGenerateContent|generateContent)$/.test(new URL(target.url).pathname);
    return { request: policy?.models !== null && policy?.models !== undefined && policy.models.length > 0 && !urlModel ? 'json-read' : 'none' };
  },
  authenticate(request, value, now) { return authenticate(request, validatePublication(value), now); },
  resolveIdentity(target, value) { return resolveCredential(target, validatePublication(value)).principal; },
  resolveStripCarriers(target, value) {
    const publication = validatePublication(value);
    const carriers = [...resolveCredential(target, publication).stripCarriers, ...delegatedStripCarriers(target, publication)];
    return [...new Map(carriers.map(carrier => [`${carrier.kind}\0${carrier.name}`, carrier])).values()];
  },
  allowsInternalAnonymous(target, value) {
    const publication = validatePublication(value);
    return isInternalDispatchAllowed(target, publication) && !publication.protectedRouteIds.includes(target.entryRouteId!);
  },
  plan(target, value) {
    try {
      const p = validatePublication(value);
      if (protectedScopes(target,p).length === 0) return {snapshot: null};
      const denial = authorize(target,p);
      if (denial) return {denial};
      const policy = validatePolicy(p.byKey[target.principal.keyId] ?? null);
      const scopes = protectedScopes(target,p);
      return {snapshot: {routeId: target.routeId, entryRouteId:target.entryRouteId ?? null, scopes, policy: policy as any}};
    } catch { return {denial: {error: 'key-access.policy_unavailable', status: 503}}; }
  },
  beforeAttempt(target, snapshot) {
    if (snapshot === null) return target.principal.domain === 'anonymous' ? null : {error: 'key-access.invalid_grant', status: 503};
    try {
      const s = snapshot as {routeId: string; entryRouteId?: string | null; scopes?: string[]; policy: AccessPolicy | null};
      if (!s || s.routeId !== target.routeId || (s.entryRouteId ?? null) !== (target.entryRouteId ?? null)) return {error: 'key-access.scope_denied', status: 403};
      return check(target, validatePolicy(s.policy),s.scopes ?? [target.routeId]);
    } catch { return {error: 'key-access.policy_unavailable', status: 503}; }
  },
}; }
