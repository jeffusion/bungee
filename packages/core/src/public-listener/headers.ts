import { ANONYMOUS_PRINCIPAL } from '../plugin-extensions';
import { AUTHENTICATION_OVERFLOW, MAX_DATA_IDENTITY_HEADER_BYTES } from '../data-admission/authentication';
import {
  INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER,
  INTERNAL_TRANSPORT_TOKEN_HEADER,
  INTERNAL_TRUSTED_PEER_HEADER,
  INTERNAL_TRUSTED_PEER_MAC_HEADER,
  INTERNAL_SERVING_TARGET_HEADER,
  INTERNAL_SERVING_TARGET_MAC_HEADER,
  signWorkerTransportPeer,
  signDataIdentity, INTERNAL_DATA_IDENTITY_HEADER, INTERNAL_DATA_IDENTITY_MAC_HEADER, type TrustedDataIdentity,
  serializeTrustedServingTarget, signServingTarget, type TrustedServingTarget,
} from '../config-worker/private-transport';

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authenticate',
  'proxy-authorization',
] as const;
const HTTP_FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function connectionTokens(headers: Headers): readonly string[] {
  return (headers.get('connection') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => HTTP_FIELD_NAME.test(value));
}

export function stripHopByHopHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of connectionTokens(source)) headers.delete(name);
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  return headers;
}

export function privateRequestHeaders(
  request: Request,
  transportSecret: string,
  trustedPeer?: string,
  identity?: TrustedDataIdentity,
  servingTarget?: TrustedServingTarget,
): Headers {
  const originalUrl = new URL(request.url);
  const headers = stripHopByHopHeaders(request.headers);
  const strippedHeaders: string[] = [];
  headers.forEach((_value, name) => {
    if (name.startsWith('x-bungee-internal-') || name === 'x-bungee-next-authorization') {
      strippedHeaders.push(name);
    }
  });
  for (const name of strippedHeaders) headers.delete(name);
  headers.set(INTERNAL_TRANSPORT_TOKEN_HEADER, transportSecret);
  headers.set(INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER, request.url);
  if (trustedPeer !== undefined) {
    headers.set(INTERNAL_TRUSTED_PEER_HEADER, trustedPeer);
    headers.set(INTERNAL_TRUSTED_PEER_MAC_HEADER, signWorkerTransportPeer(trustedPeer, request.method, request.url, transportSecret));
  }
  if (identity) {
    const encoded = JSON.stringify(identity).replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const wire = Buffer.byteLength(encoded) <= MAX_DATA_IDENTITY_HEADER_BYTES ? encoded
      : JSON.stringify({ ...identity, principal: ANONYMOUS_PRINCIPAL, authentication: AUTHENTICATION_OVERFLOW });
    headers.set(INTERNAL_DATA_IDENTITY_HEADER, wire);
    headers.set(INTERNAL_DATA_IDENTITY_MAC_HEADER, signDataIdentity(wire, request.method, request.url, transportSecret));
  }
  if (servingTarget !== undefined) {
    const wire = serializeTrustedServingTarget(servingTarget);
    headers.set(INTERNAL_SERVING_TARGET_HEADER, wire);
    headers.set(INTERNAL_SERVING_TARGET_MAC_HEADER, signServingTarget(wire, request.method, request.url, transportSecret));
  }
  headers.set('host', originalUrl.host);
  return headers;
}

export function publicResponseHeaders(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    if (name !== 'set-cookie') headers.append(name, value);
  });
  for (const cookie of source.getSetCookie()) headers.append('set-cookie', cookie);
  return stripHopByHopHeaders(headers);
}

export function requestsUpgrade(request: Request): boolean {
  return request.headers.has('upgrade') || connectionTokens(request.headers).includes('upgrade');
}
