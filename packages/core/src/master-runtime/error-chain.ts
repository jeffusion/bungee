import { redactDataKeys } from '../logger/sensitive-headers';

const MAX_DEPTH = 5;
const MAX_ERRORS = 8;
const MAX_TEXT = 512;
const SENSITIVE_KEYS = '(?:access_token|refresh_token|accessToken|refreshToken|id_token|idToken|authorization|proxy-authorization|api_key|apiKey|api-key|x-api-key|x-goog-api-key|password|cookie|set-cookie|shutdown_secret|shutdownSecret|secret)';
const SENSITIVE_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_-])(?:["']${SENSITIVE_KEYS}["']|${SENSITIVE_KEYS})\\s*[:=]\\s*)` +
  `("(?:\\\\.|[^"\\\\])*(?:"|$)|'(?:\\\\.|[^'\\\\])*(?:'|$)|[^\\s&,;}]+)`,
  'gi',
);

function safeString(value: unknown, fallback = '[unserializable]'): string {
  if (typeof value === 'string') return value;
  try { return String(value); } catch { return fallback; }
}
function safeRead<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

export type SafeErrorChain = {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
  readonly cause?: SafeErrorChain;
  readonly errors?: readonly SafeErrorChain[];
};

function redact(value: string): string {
  return redactDataKeys(value.slice(0, 16_384))
    .replace(/\b(Bearer|Basic)\s+[^\s"'&,;}]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)+|eyJ[A-Za-z0-9_-]{16,})/g, '[REDACTED]')
    .replace(SENSITIVE_ASSIGNMENT, (_match, prefix: string, rawValue: string) => {
      const quote = rawValue[0] === '"' || rawValue[0] === "'" ? rawValue[0] : '';
      return `${prefix}${quote}[REDACTED]${quote}`;
    })
    .slice(0, MAX_TEXT);
}

function safeCode(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z0-9_.-]{1,64}$/i.test(value)) return undefined;
  return value;
}

function serialize(value: unknown, depth: number, seen: Set<unknown>): SafeErrorChain {
  const trackable = (typeof value === 'object' && value !== null) || typeof value === 'function';
  if (depth >= MAX_DEPTH || (trackable && seen.has(value))) return { name: 'Error', message: '[truncated]' };
  if (trackable) seen.add(value);
  if (value instanceof Error) {
    const name = safeRead(() => value.name);
    const message = safeRead(() => value.message);
    const result: { name: string; message: string; code?: string; stack?: string; cause?: SafeErrorChain; errors?: readonly SafeErrorChain[] } = {
      name: redact(typeof name === 'string' && name ? name : 'Error'),
      message: redact(message === undefined ? '' : safeString(message)),
    };
    const code = safeCode(safeRead(() => (value as Error & { readonly code?: unknown }).code));
    if (code !== undefined) result.code = code;
    const stack = safeRead(() => value.stack);
    if (typeof stack === 'string') result.stack = redact(stack);
    const cause = safeRead(() => (value as Error & { readonly cause?: unknown }).cause);
    if (cause !== undefined) result.cause = serialize(cause, depth + 1, seen);
    if (value instanceof AggregateError) {
      const errors = safeRead(() => value.errors);
      if (Array.isArray(errors)) result.errors = errors.slice(0, MAX_ERRORS).map((error) => serialize(error, depth + 1, seen));
    }
    return result;
  }
  return { name: 'Error', message: redact(safeString(value)) };
}

export function serializeErrorChain(value: unknown): SafeErrorChain {
  return serialize(value, 0, new Set());
}
