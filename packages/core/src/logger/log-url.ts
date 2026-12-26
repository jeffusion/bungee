import { redactDataKeys } from './sensitive-headers';

export function urlForLog(value: string): string {
  return redactDataKeys(value.split(/[?#]/, 1)[0]!);
}

export function messageForLog(value: string): string {
  // Upstream diagnostics can quote absolute, relative or query-only request targets.
  return redactDataKeys(value.replace(/\?[^\s"'<>]+/g, '').replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, urlForLog));
}
