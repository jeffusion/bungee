import { MAX_DATA_IDENTITY_HEADER_BYTES, parseAuthenticationEvidence, parseDataPrincipal } from '../data-admission/authentication';
import type { DataPrincipal, DataAuthenticationEvidence } from '../plugin-extensions';
import type { Sha256Digest } from '@jeffusion/bungee-types';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { validateDigest } from '../config-storage/repository-validation';
import { isLowercaseUuid } from '../config-storage/validation';

export const INTERNAL_TRANSPORT_TOKEN_HEADER = 'x-bungee-internal-transport-token';
export const INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER = 'x-bungee-internal-original-url';
export const INTERNAL_TRUSTED_PEER_HEADER = 'x-bungee-internal-trusted-peer';
export const INTERNAL_TRUSTED_PEER_MAC_HEADER = 'x-bungee-internal-trusted-peer-mac';
export const INTERNAL_SERVING_TARGET_HEADER = 'x-bungee-internal-serving-target';
export const INTERNAL_SERVING_TARGET_MAC_HEADER = 'x-bungee-internal-serving-target-mac';
export const MAX_SERVING_TARGET_HEADER_BYTES = 1024;

const CANONICAL_SECRET = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const MAX_ORIGINAL_URL_LENGTH = 65_536;

export type WorkerTransportRestoreResult =
  | { readonly ok: true; readonly request: Request }
  | { readonly ok: false; readonly status: 400 | 403 };

const trustedPeers = new WeakMap<Request, string>();
export interface TrustedDataIdentity {
  readonly principal: DataPrincipal;
  readonly authentication?: DataAuthenticationEvidence;
  readonly requestId: string;
  requestLog?: { readonly ownerId: string; readonly observationOwnerId: string };
}
const dataIdentities = new WeakMap<Request, TrustedDataIdentity>();
export const INTERNAL_DATA_IDENTITY_HEADER = 'x-bungee-internal-data-identity';
export const INTERNAL_DATA_IDENTITY_MAC_HEADER = 'x-bungee-internal-data-identity-mac';
export function getTrustedDataIdentity(request: Request): TrustedDataIdentity | null { return dataIdentities.get(request) ?? null; }
/** Core-only derivation: external headers cannot mint a logical generation identity. */
export function deriveWorkerRequestIdentity(source: Request, derived: Request, requestId: string, principal?: DataPrincipal): void {
  const identity = dataIdentities.get(source);
  if (identity) dataIdentities.set(derived, Object.freeze({principal:principal ?? identity.principal,requestId,
    ...(identity.requestLog ? {requestLog:identity.requestLog} : {}),
    ...(identity.authentication ? {authentication:identity.authentication} : {})}));
  const peer = trustedPeers.get(source);
  if (peer) trustedPeers.set(derived,peer);
  const servingTarget = servingTargets.get(source);
  if (servingTarget) servingTargets.set(derived, servingTarget);
}
export function signDataIdentity(identity: string, method: string, url: string, secret: string): string {
  return createHmac('sha256', Buffer.from(parseWorkerTransportSecret(secret), 'base64url'))
    .update(JSON.stringify(['bungee-worker-transport/v1/principal',identity,method.toUpperCase(),url])).digest('hex');
}

/** Serving version and exact process identity the ingress admitted for this request. */
export interface TrustedServingTarget {
  readonly master_generation: string;
  readonly worker_instance_id: string;
  readonly boot_nonce: string;
  readonly worker_slot: number;
  readonly revision: number;
  readonly content_hash: Sha256Digest;
  readonly plugin_catalog_hash: Sha256Digest;
  readonly admission_sequence?: number;
  readonly ingress_boot_nonce?: string;
}

const SERVING_TARGET_REQUIRED = new Set(['master_generation', 'worker_instance_id', 'boot_nonce', 'worker_slot',
  'revision', 'content_hash', 'plugin_catalog_hash']);
const SERVING_TARGET_OPTIONAL = new Set(['admission_sequence', 'ingress_boot_nonce']);
const servingTargets = new WeakMap<Request, TrustedServingTarget>();

export function getTrustedServingTarget(request: Request): TrustedServingTarget | null {
  return servingTargets.get(request) ?? null;
}

/** Validates the exact field set and returns a frozen canonical target; throws on any deviation. */
export function parseTrustedServingTarget(input: unknown): TrustedServingTarget {
  if (typeof input !== 'object' || input === null || Array.isArray(input)
    || Object.getPrototypeOf(input) !== Object.prototype) throw new Error('serving target must be a plain object');
  const value = input as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!SERVING_TARGET_REQUIRED.has(key) && !SERVING_TARGET_OPTIONAL.has(key)) throw new Error('serving target has unknown fields');
  }
  for (const key of SERVING_TARGET_REQUIRED) {
    if (!(key in value)) throw new Error('serving target is missing required fields');
  }
  if (typeof value.master_generation !== 'string' || !isLowercaseUuid(value.master_generation)
    || typeof value.worker_instance_id !== 'string' || !isLowercaseUuid(value.worker_instance_id)
    || typeof value.boot_nonce !== 'string' || !isLowercaseUuid(value.boot_nonce)) {
    throw new Error('serving target identity must be lowercase UUIDs');
  }
  if (!Number.isSafeInteger(value.worker_slot) || (value.worker_slot as number) < 0) throw new Error('serving target slot is invalid');
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) throw new Error('serving target revision is invalid');
  if (typeof value.content_hash !== 'string' || !validateDigest(value.content_hash)
    || typeof value.plugin_catalog_hash !== 'string' || !validateDigest(value.plugin_catalog_hash)) {
    throw new Error('serving target hashes must be sha256 digests');
  }
  if (value.admission_sequence !== undefined && (!Number.isSafeInteger(value.admission_sequence)
    || (value.admission_sequence as number) < 1)) throw new Error('serving target admission sequence is invalid');
  if (value.ingress_boot_nonce !== undefined
    && (typeof value.ingress_boot_nonce !== 'string' || !isLowercaseUuid(value.ingress_boot_nonce))) {
    throw new Error('serving target ingress boot nonce is invalid');
  }
  return Object.freeze({
    master_generation: value.master_generation as string,
    worker_instance_id: value.worker_instance_id as string,
    boot_nonce: value.boot_nonce as string,
    worker_slot: value.worker_slot as number,
    revision: value.revision as number,
    content_hash: value.content_hash as Sha256Digest,
    plugin_catalog_hash: value.plugin_catalog_hash as Sha256Digest,
    ...(value.admission_sequence === undefined ? {} : { admission_sequence: value.admission_sequence as number }),
    ...(value.ingress_boot_nonce === undefined ? {} : { ingress_boot_nonce: value.ingress_boot_nonce as string }),
  });
}

export function serializeTrustedServingTarget(target: TrustedServingTarget): string {
  const canonical = parseTrustedServingTarget(target);
  const wire = JSON.stringify(canonical);
  if (Buffer.byteLength(wire, 'utf8') > MAX_SERVING_TARGET_HEADER_BYTES) throw new Error('serving target header is too large');
  return wire;
}

export function signServingTarget(targetWire: string, method: string, originalUrl: string, secret: string): string {
  return createHmac('sha256', Buffer.from(parseWorkerTransportSecret(secret), 'base64url'))
    .update(JSON.stringify(['bungee-worker-transport/v1/serving-target', targetWire, method.toUpperCase(), originalUrl]), 'utf8')
    .digest('hex');
}


export function generateWorkerTransportSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function parseWorkerTransportSecret(value: unknown): string {
  if (typeof value !== 'string' || !CANONICAL_SECRET.test(value)) {
    throw new Error('transport secret must be canonical 32-byte base64url');
  }
  return value;
}

function hasValidToken(value: string | null, expected: string): boolean {
  if (value === null) return false;
  let provided: string;
  try {
    provided = parseWorkerTransportSecret(value);
  } catch {
    return false;
  }
  const providedBytes = Buffer.from(provided, 'base64url');
  const expectedBytes = Buffer.from(expected, 'base64url');
  return providedBytes.byteLength === expectedBytes.byteLength
    && timingSafeEqual(providedBytes, expectedBytes);
}

function peerMac(peer: string, method: string, originalUrl: string, secret: string): string {
  return `hmac-sha256:${createHmac('sha256', Buffer.from(secret, 'base64url'))
    .update(JSON.stringify(['bungee-worker-transport/v1/peer', peer, method.toUpperCase(), originalUrl]), 'utf8').digest('hex')}`;
}

export function signWorkerTransportPeer(peer: string, method: string, originalUrl: string, secret: string): string {
  if (isIP(peer) === 0) throw new Error('trusted peer must be an IP address');
  return peerMac(peer, method, originalUrl, parseWorkerTransportSecret(secret));
}

function trustedPeer(request: Request, originalUrl: string, secret: string): string | null | false {
  const peer = request.headers.get(INTERNAL_TRUSTED_PEER_HEADER);
  const mac = request.headers.get(INTERNAL_TRUSTED_PEER_MAC_HEADER);
  if (peer === null && mac === null) return null;
  if (peer === null || mac === null || isIP(peer) === 0) return false;
  const expected = peerMac(peer, request.method, originalUrl, secret);
  const provided = Buffer.from(mac, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return provided.byteLength === expectedBytes.byteLength && timingSafeEqual(provided, expectedBytes) ? peer : false;
}

export function getTrustedWorkerPeer(request: Request): string | null {
  return trustedPeers.get(request) ?? null;
}

function parseOriginalUrl(value: string | null): URL | null {
  if (value === null || value.length > MAX_ORIGINAL_URL_LENGTH || /[\r\n]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  return url;
}

export function restoreWorkerTransportRequest(
  request: Request,
  transportSecret: string,
): WorkerTransportRestoreResult {
  const token = request.headers.get(INTERNAL_TRANSPORT_TOKEN_HEADER);
  const originalUrlValue = request.headers.get(INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER);
  if (!hasValidToken(token, transportSecret)) return { ok: false, status: 403 };
  const originalUrl = parseOriginalUrl(originalUrlValue);
  if (originalUrl === null) return { ok: false, status: 400 };
  const peer = trustedPeer(request, originalUrlValue!, transportSecret);
  if (peer === false) return { ok: false, status: 403 };

  let identity: TrustedDataIdentity | null = null;
  const identityWire = request.headers.get(INTERNAL_DATA_IDENTITY_HEADER);
  const identityMac = request.headers.get(INTERNAL_DATA_IDENTITY_MAC_HEADER);
  if (identityWire !== null || identityMac !== null) {
    if (!identityWire || Buffer.byteLength(identityWire) > MAX_DATA_IDENTITY_HEADER_BYTES || !identityMac) return { ok: false, status: 403 };
    const expected = Buffer.from(signDataIdentity(identityWire, request.method, originalUrlValue!, transportSecret), 'hex');
    const provided = Buffer.from(identityMac, 'hex');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return { ok: false, status: 403 };
    try {
      const parsed = JSON.parse(identityWire);
      const fields = Object.keys(parsed).filter(key => key !== 'authentication').sort().join();
      const log = parsed.requestLog;
      const owner = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      if ((fields !== 'principal,requestId' && fields !== 'principal,requestId,requestLog')
        || (log !== undefined && (Object.keys(log).sort().join() !== 'observationOwnerId,ownerId'
          || typeof log.ownerId !== 'string' || !owner.test(log.ownerId)
          || typeof log.observationOwnerId !== 'string' || !owner.test(log.observationOwnerId)))
        || typeof parsed.requestId !== 'string' || !/^[0-9a-f-]{36}$/.test(parsed.requestId)) return { ok: false, status: 403 };
      identity = Object.freeze({ requestId: parsed.requestId, principal: parseDataPrincipal(parsed.principal),
        ...(Object.hasOwn(parsed, 'authentication') ? { authentication: parseAuthenticationEvidence(parsed.authentication) } : {}),
        ...(log === undefined ? {} : { requestLog: Object.freeze(log) }) });
    } catch { return { ok: false, status: 403 }; }
  }
  let servingTarget: TrustedServingTarget | null = null;
  const targetWire = request.headers.get(INTERNAL_SERVING_TARGET_HEADER);
  const targetMac = request.headers.get(INTERNAL_SERVING_TARGET_MAC_HEADER);
  if (targetWire !== null || targetMac !== null) {
    if (!targetWire || !targetMac || Buffer.byteLength(targetWire, 'utf8') > MAX_SERVING_TARGET_HEADER_BYTES
      || !/^[0-9a-f]{64}$/.test(targetMac)) return { ok: false, status: 403 };
    const expected = Buffer.from(signServingTarget(targetWire, request.method, originalUrlValue!, transportSecret), 'hex');
    const provided = Buffer.from(targetMac, 'hex');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return { ok: false, status: 403 };
    try {
      servingTarget = parseTrustedServingTarget(JSON.parse(targetWire));
    } catch { return { ok: false, status: 403 }; }
  }
  const headers = new Headers(request.headers);
  const strippedHeaders: string[] = [];
  headers.forEach((_value, name) => {
    if (name.startsWith('x-bungee-internal-') || name === 'x-bungee-next-authorization') {
      strippedHeaders.push(name);
    }
  });
  for (const name of strippedHeaders) headers.delete(name);
  const method = request.method.toUpperCase();
  try {
    const restored = new Request(originalUrl, {
      method: request.method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? null : request.body,
      signal: request.signal,
    });
    if (peer !== null) trustedPeers.set(restored, peer);
    if (identity) dataIdentities.set(restored, identity);
    if (servingTarget !== null) servingTargets.set(restored, servingTarget);
    return { ok: true, request: restored };
  } catch {
    return { ok: false, status: 400 };
  }
}
