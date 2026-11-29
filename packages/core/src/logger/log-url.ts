export function urlForLog(value: string): string {
  return value.split(/[?#]/, 1)[0]!;
}

export function messageForLog(value: string): string {
  // Upstream diagnostics can quote absolute, relative or query-only request targets.
  return value.replace(/\?[^\s"'<>]+/g, '').replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, urlForLog);
}
