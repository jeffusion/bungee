import { RE2JS } from 're2js';

export const MAX_REDACTION_GROWTH_BUDGET = 1024 * 1024;
export const MAX_REDACTION_RULES = 32;
export const MAX_REDACTION_FIELD_LENGTH = 4096;
export const DEFAULT_REDACTION_REPLACEMENT = '[REDACTED]';

export type RedactionRule = { type: 'literal' | 'regex'; pattern: string; replacement?: string };
export type CompiledReplacementPart = string | number;
export type CompiledRedactionRule = {
  matcher: RE2JS;
  replacement: string;
  parts: readonly CompiledReplacementPart[] | null;
};
type RuleError = 'invalidType' | 'invalidPattern' | 'invalidReplacement' | 'invalidRule';

function appendLiteralPart(parts: CompiledReplacementPart[], text: string): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (typeof last === 'string') parts[parts.length - 1] = last + text;
  else parts.push(text);
}

function compileReplacementTemplate(replacement: string, groupCount: number, namedGroups: Record<string, number>):
  Pick<CompiledRedactionRule, 'replacement' | 'parts'> {
  if (!replacement.includes('$')) return { replacement, parts: null };
  const parts: CompiledReplacementPart[] = [];
  let hasGroup = false;
  let cursor = 0;
  for (let dollar = replacement.indexOf('$'); dollar !== -1; dollar = replacement.indexOf('$', cursor)) {
    appendLiteralPart(parts, replacement.slice(cursor, dollar));
    cursor = dollar + 1;
    const next = replacement[cursor];
    let group: number | undefined;
    if (next === '$') {
      appendLiteralPart(parts, '$');
      cursor++;
      continue;
    }
    if (next === '&') {
      group = 0;
      cursor++;
    } else if (next === '<') {
      const close = replacement.indexOf('>', cursor + 1);
      if (close > cursor + 1) {
        const name = replacement.slice(cursor + 1, close);
        if (Object.hasOwn(namedGroups, name)) {
          group = namedGroups[name]!;
          cursor = close + 1;
        }
      }
    } else {
      const first = replacement.charCodeAt(cursor) - 48;
      if (first >= 1 && first <= 9 && first <= groupCount) {
        group = first;
        cursor++;
        while (cursor < replacement.length) {
          const digit = replacement.charCodeAt(cursor) - 48;
          const candidate: number = group * 10 + digit;
          if (digit < 0 || digit > 9 || candidate > groupCount) break;
          group = candidate;
          cursor++;
        }
      }
    }
    if (group === undefined) appendLiteralPart(parts, '$');
    else {
      parts.push(group);
      hasGroup = true;
    }
  }
  appendLiteralPart(parts, replacement.slice(cursor));
  return hasGroup ? { replacement, parts }
    : { replacement: typeof parts[0] === 'string' ? parts[0] : '', parts: null };
}

function compileRule(value: unknown): CompiledRedactionRule | RuleError {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['type', 'pattern', 'replacement'].includes(key))) return 'invalidRule';
  const { type, pattern, replacement = DEFAULT_REDACTION_REPLACEMENT } = value as Partial<RedactionRule>;
  if (type !== 'literal' && type !== 'regex') return 'invalidType';
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidPattern';
  if (typeof replacement !== 'string' || replacement.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidReplacement';
  let matcher: RE2JS;
  try {
    matcher = RE2JS.compile(type === 'literal' ? RE2JS.quote(pattern) : pattern);
  } catch {
    return 'invalidPattern';
  }
  return type === 'literal' ? { matcher, replacement, parts: null }
    : { matcher, ...compileReplacementTemplate(replacement, matcher.groupCount(), matcher.namedGroups()) };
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
        const parts = rule.parts;
        let expandedLength = rule.replacement.length;
        if (parts) {
          // Check the budget before copying captures into the replacement.
          expandedLength = 0;
          for (const part of parts) {
            if (typeof part === 'string') expandedLength += part.length;
            else {
              const groupStart = matches.start(part);
              if (groupStart >= 0) expandedLength += matches.end(part) - groupStart;
            }
          }
        }
        growthBudget -= Math.max(0, expandedLength - (end - start));
        if (growthBudget < 0) return null;

        let expanded = rule.replacement;
        if (parts) {
          expanded = '';
          for (const part of parts) {
            if (typeof part === 'string') expanded += part;
            else {
              const groupStart = matches.start(part);
              if (groupStart >= 0) expanded += text.slice(groupStart, matches.end(part));
            }
          }
        }
        if (expanded.length !== end - start || !text.startsWith(expanded, start)) replacements++;
        result += text.slice(cursor, start) + expanded;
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
