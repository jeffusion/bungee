export const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'api-key', 'x-api-key', 'x-goog-api-key',
]);
const DATA_KEY = /bng_data_[A-Za-z0-9_-]{43}/g;
export function redactDataKeys(value: string): string { return value.replace(DATA_KEY, '[REDACTED]'); }
export function redactHeaderRecord(headers: Record<string, string>, extra: readonly string[] = []): Record<string, string> {
  const names = new Set(extra.map(name => name.toLowerCase()));
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name,
    SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) || names.has(name.toLowerCase()) || redactDataKeys(value) !== value ? '[REDACTED]' : value,
  ]));
}
