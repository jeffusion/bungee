import type { CredentialCarrier, DataAuthenticationEvidence, DataPrincipal } from '../plugin-extensions';

export const MAX_DATA_IDENTITY_HEADER_BYTES = 4096;
export const AUTHENTICATION_OVERFLOW: DataAuthenticationEvidence = Object.freeze({ matches: Object.freeze([]), overflow: true });
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/;
const QUERY_NAME = /^[^\s\p{Cc}&=#?]{1,64}$/u;
const REASONS = ['invalid', 'expired', 'revoked', 'ambiguous'];

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid authentication metadata');
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new Error('invalid authentication metadata fields');
}
function isExtractorId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value);
}
export function parseCredentialCarrier(value: unknown): CredentialCarrier {
  const carrier = record(value);
  exact(carrier, ['kind', 'name']);
  if (typeof carrier.name !== 'string' || (carrier.kind === 'header' ? !HEADER_NAME.test(carrier.name)
    : carrier.kind !== 'query' || !QUERY_NAME.test(carrier.name))) throw new Error('invalid credential carrier');
  if (carrier.kind !== 'header' && carrier.kind !== 'query') throw new Error('invalid credential carrier');
  return Object.freeze({ kind: carrier.kind, name: carrier.name });
}
export function parseDataPrincipal(value: unknown): DataPrincipal {
  const principal = record(value);
  exact(principal, ['domain', 'keyId', 'credentialVersion']);
  const { domain, keyId, credentialVersion } = principal;
  if (typeof domain !== 'string' || !domain || domain.length > 128 || typeof keyId !== 'string' || keyId.length > 128
      || typeof credentialVersion !== 'number' || !Number.isSafeInteger(credentialVersion)
      || (domain === 'anonymous' ? keyId !== '' || credentialVersion !== 0 : !keyId || credentialVersion < 1)) {
    throw new Error('invalid data principal');
  }
  return Object.freeze({ domain, keyId, credentialVersion });
}
export function parseAuthenticationEvidence(value: unknown): DataAuthenticationEvidence {
  const evidence = record(value);
  const { matches, rejections, overflow, policyDigest } = evidence;
  exact(evidence, ['matches', ...['rejections', 'overflow', 'policyDigest'].filter(key => Object.hasOwn(evidence, key))]);
  if ((policyDigest !== undefined && (typeof policyDigest !== 'string' || !/^[0-9a-f]{64}$/.test(policyDigest))) || !Array.isArray(matches) || matches.length > 8 || (rejections !== undefined && (!Array.isArray(rejections) || rejections.length > 8))
    || (overflow !== undefined && (overflow !== true || matches.length > 0 || (Array.isArray(rejections) && rejections.length > 0) || policyDigest !== undefined))) {
    throw new Error('invalid authentication evidence');
  }
  const verifiedMatches = matches.map(value => {
    const match = record(value);
    exact(match, ['principal', 'extractorId', 'carrier']);
    if (!isExtractorId(match.extractorId)) throw new Error('invalid credential extractor');
    const principal = parseDataPrincipal(match.principal);
    if (principal.domain === 'anonymous') throw new Error('credential match cannot be anonymous');
    return Object.freeze({ principal, extractorId: match.extractorId, carrier: parseCredentialCarrier(match.carrier) });
  });
  const verifiedRejections = (rejections as unknown[] | undefined)?.map(value => {
    const entry = record(value);
    exact(entry, ['extractorId', 'carrier', 'reason']);
    const { extractorId, reason } = entry;
    if (!isExtractorId(extractorId) || typeof reason !== 'string' || !REASONS.includes(reason)) throw new Error('invalid credential rejection');
    return Object.freeze({ extractorId, reason: reason as NonNullable<DataAuthenticationEvidence['rejections']>[number]['reason'], carrier: parseCredentialCarrier(entry.carrier) });
  });
  return Object.freeze({ matches: Object.freeze(verifiedMatches), ...(verifiedRejections && { rejections: Object.freeze(verifiedRejections) }),
    ...(overflow === true && { overflow }), ...(policyDigest !== undefined && { policyDigest }) });
}

export function credentialCarrierKey({ kind, name }: CredentialCarrier): string { return `${kind}\0${name}`; }
export function authenticationHeaderNames(evidence?: DataAuthenticationEvidence): string[] {
  return [...new Set([...(evidence?.matches ?? []), ...(evidence?.rejections ?? [])]
    .flatMap(({ carrier }) => carrier.kind === 'header' ? [carrier.name] : []))];
}

/** Remove only the request carriers selected by ingress before mutable request rules run. */
export function stripInboundCredentials(headers: Headers | Record<string, string>, url: URL,
  carriers: readonly CredentialCarrier[], strippedSecrets?: Set<string>): void {
  for (const {kind, name} of carriers) {
    if (kind === 'query') {
      if (!url.searchParams.has(name)) continue;
      for (const value of url.searchParams.getAll(name)) if (value) strippedSecrets?.add(value);
      url.searchParams.delete(name);
    } else if (headers instanceof Headers) {
      const value = headers.get(name);
      if (value) strippedSecrets?.add(value);
      headers.delete(name);
    } else {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === name) {
        const value = headers[key];
        if (value) strippedSecrets?.add(value);
        delete headers[key];
      }
    }
  }
}
