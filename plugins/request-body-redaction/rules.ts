import { RE2JS } from 're2js';

export const MAX_REDACTION_GROWTH_BUDGET = 1024 * 1024;
export const MAX_REDACTION_RULES = 32;
export const MAX_REDACTION_FIELD_LENGTH = 4096;
export const DEFAULT_REDACTION_REPLACEMENT = '[REDACTED]';

export type RedactionRule = { type: 'literal' | 'regex'; pattern: string; replacement?: string };
export type CompiledRedactionRule = { matcher: RE2JS; replacement: string };
type RuleError = 'invalidType' | 'invalidPattern' | 'invalidReplacement' | 'invalidRule';

function compileRule(value: unknown): CompiledRedactionRule | RuleError {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['type', 'pattern', 'replacement'].includes(key))) return 'invalidRule';
  const { type, pattern, replacement = DEFAULT_REDACTION_REPLACEMENT } = value as Partial<RedactionRule>;
  if (type !== 'literal' && type !== 'regex') return 'invalidType';
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidPattern';
  if (typeof replacement !== 'string' || replacement.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidReplacement';
  try {
    return { matcher: RE2JS.compile(type === 'literal' ? RE2JS.quote(pattern) : pattern), replacement };
  } catch {
    return 'invalidPattern';
  }
}

export function validateRedactionRule(value: unknown): RuleError | null {
  const result = compileRule(value);
  return typeof result === 'string' ? result : null;
}

export function compileRedactionRules(input: unknown): CompiledRedactionRule[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_REDACTION_RULES) return null;
  const rules: CompiledRedactionRule[] = [];
  for (const value of input) {
    const rule = compileRule(value);
    if (typeof rule === 'string') return null;
    rules.push(rule);
  }
  return rules;
}

export function applyRedactionRulesInPlace(body: unknown, rules: CompiledRedactionRule[]):
  { ok: true; body: unknown; replacements: number } | { ok: false; error: 'redaction_output_too_large' } {
  // Bound intermediate expansion even when the central final byte check has not run yet.
  let growthBudget = MAX_REDACTION_GROWTH_BUDGET;
  let replacements = 0;
  const redact = (text: string) => {
    for (const rule of rules) {
      const matches = rule.matcher.matcher(text);
      if (!matches.find()) continue;
      let result = '';
      let cursor = 0;
      do {
        const start = matches.start();
        const end = matches.end();
        growthBudget -= Math.max(0, rule.replacement.length - (end - start));
        if (growthBudget < 0) return null;
        if (rule.replacement.length !== end - start || !text.startsWith(rule.replacement, start)) replacements++;
        result += text.slice(cursor, start) + rule.replacement;
        cursor = end;
      } while (matches.find());
      text = result + text.slice(cursor);
    }
    return text;
  };

  if (typeof body === 'string') {
    const text = redact(body);
    return text === null ? { ok: false, error: 'redaction_output_too_large' } : { ok: true, body: text, replacements };
  }
  if (body !== null && typeof body === 'object') {
    const pending = [body as Record<string, unknown>];
    while (pending.length > 0) {
      const object = pending.pop()!;
      for (const key of Object.keys(object)) {
        const value = object[key];
        if (typeof value === 'string') {
          const text = redact(value);
          if (text === null) return { ok: false, error: 'redaction_output_too_large' };
          object[key] = text;
        } else if (value !== null && typeof value === 'object') pending.push(value as Record<string, unknown>);
      }
    }
  }
  return { ok: true, body, replacements };
}

export function previewRedactionJson(rawJson: string, inputRules: unknown):
  { ok: true; output: string; replacements: number }
  | { ok: false; error: 'invalid_json' | 'invalid_rules' | 'redaction_output_too_large' } {
  let body: unknown;
  try {
    body = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  const rules = compileRedactionRules(inputRules);
  if (!rules) return { ok: false, error: 'invalid_rules' };
  const result = applyRedactionRulesInPlace(body, rules);
  return result.ok ? { ok: true, output: JSON.stringify(result.body, null, 2), replacements: result.replacements } : result;
}
