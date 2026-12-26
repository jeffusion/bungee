import type { CreatedKey } from '../../../packages/ui/src/api/keys';
import { ApiError } from '../../../packages/ui/src/api/client';

export type CredentialExtractor =
  | { readonly kind: 'header'; readonly name: string; readonly format: 'raw' }
  | { readonly kind: 'header'; readonly name: string; readonly format: 'scheme'; readonly scheme: string }
  | { readonly kind: 'header'; readonly name: string; readonly format: 'prefix'; readonly prefix: string }
  | { readonly kind: 'query'; readonly name: string };

export interface RouteAuthPolicy {
  readonly extractors: readonly CredentialExtractor[];
  readonly stripMatched: boolean;
}

export const MAX_ROUTE_EXTRACTORS = 8;

export const AUTH_PRESETS: readonly { id: string; titleKey: string; code: string; extractor: CredentialExtractor }[] = [
  { id: 'bearer', titleKey: 'ui.presetBearer', code: 'Authorization: Bearer', extractor: { kind: 'header', name: 'authorization', format: 'scheme', scheme: 'Bearer' } },
  { id: 'google', titleKey: 'ui.presetGoogle', code: 'x-goog-api-key', extractor: { kind: 'header', name: 'x-goog-api-key', format: 'raw' } },
  { id: 'anthropic', titleKey: 'ui.presetAnthropic', code: 'x-api-key', extractor: { kind: 'header', name: 'x-api-key', format: 'raw' } },
  { id: 'azure', titleKey: 'ui.presetAzure', code: 'api-key', extractor: { kind: 'header', name: 'api-key', format: 'raw' } },
  { id: 'query-key', titleKey: 'ui.presetQueryKey', code: '?key=', extractor: { kind: 'query', name: 'key' } },
];

export const DEFAULT_ROUTE_AUTH_POLICY: RouteAuthPolicy = {
  extractors: [AUTH_PRESETS[0]!.extractor],
  stripMatched: true,
};

export function extractorId(ext: CredentialExtractor): string {
  if (ext.kind === 'query') return `q:${ext.name}`;
  if (ext.format === 'raw') return `h:${ext.name}:raw`;
  if (ext.format === 'scheme') return `h:${ext.name}:scheme:${ext.scheme.toLowerCase()}`;
  return `h:${ext.name}:prefix:${ext.prefix}`;
}

export function sameExtractor(a: CredentialExtractor, b: CredentialExtractor): boolean {
  return extractorId(a) === extractorId(b);
}

export function formatExtractor(ext: CredentialExtractor): string {
  if (ext.kind === 'query') return `?${ext.name}=`;
  if (ext.format === 'scheme') return `${ext.name}: ${ext.scheme}`;
  if (ext.format === 'prefix') return `${ext.name}: ${ext.prefix}…`;
  return ext.name;
}

export function extractorPreview(ext: CredentialExtractor): string {
  if (ext.kind === 'query') return `?${ext.name}=<key>`;
  const prefix = ext.format === 'scheme' ? `${ext.scheme} ` : ext.format === 'prefix' ? ext.prefix : '';
  return `${ext.name}: ${prefix}<key>`;
}

export function authSummary(policy: RouteAuthPolicy, translate: (key: string) => string): string {
  return policy.extractors.map(formatExtractor).join(' + ') || translate('ui.authNone');
}

export function switchExtractorKind(ext: CredentialExtractor, kind: CredentialExtractor['kind']): CredentialExtractor {
  if (ext.kind === kind) return ext;
  return kind === 'query' ? { kind, name: ext.name } : { kind, name: ext.name.toLowerCase(), format: 'raw' };
}

export function switchHeaderFormat(ext: CredentialExtractor, format: 'raw' | 'scheme' | 'prefix'): CredentialExtractor {
  const base = { kind: 'header' as const, name: ext.name };
  if (format === 'scheme') return { ...base, format, scheme: ext.kind === 'header' && ext.format === format ? ext.scheme : 'Bearer' };
  if (format === 'prefix') return { ...base, format, prefix: ext.kind === 'header' && ext.format === format ? ext.prefix : '' };
  return { ...base, format };
}

export function prepareExtractor(ext: CredentialExtractor): CredentialExtractor {
  const name = ext.name.trim();
  if (ext.kind === 'query') return { kind: 'query', name };
  const base = { kind: 'header' as const, name: name.toLowerCase() };
  if (ext.format === 'scheme') return { ...base, format: 'scheme', scheme: ext.scheme.trim() };
  if (ext.format === 'prefix') return { ...base, format: 'prefix', prefix: ext.prefix };
  return { ...base, format: 'raw' };
}

export function prepareAuthPolicy(extractors: readonly CredentialExtractor[], stripMatched: boolean): RouteAuthPolicy {
  return { extractors: extractors.map(prepareExtractor), stripMatched };
}

export function validateAuthDraft(extractors: readonly CredentialExtractor[]): string | null {
  if (!extractors.length) return 'ui.authEmptyError';
  if (extractors.length > MAX_ROUTE_EXTRACTORS) return 'ui.authRuleLimit';
  const normalized = extractors.map(prepareExtractor);
  if (normalized.some(ext => !ext.name || (ext.kind === 'header' && (
    (ext.format === 'scheme' && !ext.scheme) || (ext.format === 'prefix' && !ext.prefix.trim())
  )))) return 'ui.authIncompleteRule';
  if (new Set(normalized.map(extractorId)).size !== normalized.length) return 'ui.authDuplicateRule';
  return null;
}

export function sameAuthPolicy(a: RouteAuthPolicy, b: RouteAuthPolicy): boolean {
  const ids = (policy: RouteAuthPolicy) => [...new Set(policy.extractors.map(ext => extractorId(prepareExtractor(ext))))];
  const left = ids(a), right = ids(b);
  return a.stripMatched === b.stripMatched && left.length === right.length && left.every((id, i) => id === right[i]);
}

export function createdCredential(error: unknown): CreatedKey | null {
  if (!(error instanceof ApiError) || typeof error.body !== 'object' || error.body === null) return null;
  const body = error.body as Partial<CreatedKey>;
  return body.key && typeof body.token === 'string' ? body as CreatedKey : null;
}
export function publicationMessage(result: {ready?:boolean;published?:boolean}): string {
  return result.ready === false || result.published === false ? 'ui.publicationPending' : 'ui.publicationComplete';
}

export function keyApplied(routeId: string, keyId: string, unrestrictedKeyIds: readonly string[],
  routeKeyBindings: Readonly<Record<string, readonly { id: string }[]>>): boolean {
  return unrestrictedKeyIds.includes(keyId) || !!routeKeyBindings[routeId]?.some(key => key.id === keyId);
}

export type Message = { key: string; values?: Record<string, string | number | string[] | Message>; append?: Message };
export function renderMessage(value: Message | null, language: string | null | undefined,
  translate: (key: string, values: Record<string, string | number>) => string): string {
  if (!value) return '';
  const values = Object.fromEntries(Object.entries(value.values ?? {}).map(([key, item]) =>
    [key, Array.isArray(item) ? new Intl.ListFormat(language ?? undefined).format(item)
      : typeof item === 'object' ? renderMessage(item, language, translate) : item]));
  return [translate(value.key, values), value.append ? renderMessage(value.append, language, translate) : ''].filter(Boolean).join(' ');
}
