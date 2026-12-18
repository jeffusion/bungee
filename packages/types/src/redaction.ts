import { RE2JS } from 're2js';
import type { RedactionAction, RedactionCatalog, RedactionHit, RedactionRule } from './types.js';

export type { RedactionAction, RedactionCatalog, RedactionHit, RedactionRule };

export const MAX_REDACTION_GROWTH_BUDGET = 1024 * 1024;
export const MAX_REDACTION_RULES = 32;
export const MAX_REDACTION_FIELD_LENGTH = 4096;
export const DEFAULT_REDACTION_REPLACEMENT = '[REDACTED]';
export const MAX_REDACTION_CATALOG_RULES = 1024;
export const MAX_REDACTION_RULE_NAME_LENGTH = 80;
export const MAX_REDACTION_PATH_LENGTH = 256;

export type CompiledReplacementPart = string | number;
export type CompiledRedactionRule = {
  id: string;
  matcher: RE2JS;
  replacement: string;
  parts: readonly CompiledReplacementPart[] | null;
};
type RuleError = 'invalidType' | 'invalidPattern' | 'invalidReplacement' | 'invalidRule';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const RULE_KEYS = ['id', 'name', 'type', 'pattern'];
const RESOLVED_RULE_KEYS = ['id', 'name', 'type', 'pattern', 'replacement'];
const ACTION_KEYS = ['ruleId', 'replacement'];

/** Rule ids are UUIDs; the UI and the host share this check. */
export function isRedactionRuleId(id: string): boolean {
  return UUID.test(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function appendLiteralPart(parts: CompiledReplacementPart[], text: string): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (typeof last === 'string') parts[parts.length - 1] = last + text;
  else parts.push(text);
}

function compileReplacementTemplate(replacement: string, groupCount: number, namedGroups: Record<string, number>):
  Pick<CompiledRedactionRule, 'replacement' | 'parts'> | 'invalidReplacement' {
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
        if (!Object.prototype.hasOwnProperty.call(namedGroups, name)) return 'invalidReplacement';
        group = namedGroups[name]!;
        cursor = close + 1;
      }
    } else {
      const first = replacement.charCodeAt(cursor) - 48;
      if (first >= 0 && first <= 9) {
        if (first < 1 || first > groupCount) return 'invalidReplacement';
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

function compileMatch(value: unknown, replacement: unknown, allowedKeys: readonly string[]):
  Omit<CompiledRedactionRule, 'id'> | RuleError {
  if (!isRecord(value) || Object.keys(value).some(key => !allowedKeys.includes(key))) return 'invalidRule';
  const { type, pattern } = value as Partial<RedactionRule>;
  if (type !== 'literal' && type !== 'regex') return 'invalidType';
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidPattern';
  if (typeof replacement !== 'string' || replacement.length > MAX_REDACTION_FIELD_LENGTH) return 'invalidReplacement';
  let matcher: RE2JS;
  try {
    matcher = RE2JS.compile(type === 'literal' ? RE2JS.quote(pattern) : pattern);
  } catch {
    return 'invalidPattern';
  }
  if (type === 'literal') return { matcher, replacement, parts: null };
  const compiled = compileReplacementTemplate(replacement, matcher.groupCount(), matcher.namedGroups());
  return compiled === 'invalidReplacement' ? compiled : { matcher, ...compiled };
}

/** Checks the matching part only; `id` and `name` are checked by validateRedactionCatalog. */
export function validateRedactionRule(value: unknown): RuleError | null {
  const result = compileMatch(value, DEFAULT_REDACTION_REPLACEMENT, RULE_KEYS);
  return typeof result === 'string' ? result : null;
}

export function validateRedactionCatalog(input: unknown): boolean {
  if (!isRecord(input) || Object.keys(input).some(key => !['rules', 'logRuleIds'].includes(key))) return false;
  const { rules, logRuleIds } = input as Partial<RedactionCatalog>;
  if (!Array.isArray(rules) || rules.length > MAX_REDACTION_CATALOG_RULES
    || !Array.isArray(logRuleIds) || logRuleIds.length > MAX_REDACTION_RULES) return false;
  const ids = new Set<string>();
  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule.id !== 'string' || !isRedactionRuleId(rule.id) || ids.has(rule.id)
      || typeof rule.name !== 'string' || rule.name.trim().length === 0 || rule.name.length > MAX_REDACTION_RULE_NAME_LENGTH
      || validateRedactionRule(rule) !== null) return false;
    ids.add(rule.id);
  }
  return new Set(logRuleIds).size === logRuleIds.length && logRuleIds.every(id => ids.has(id));
}

/** Follows the reference order for log rules; a repeated reference runs the rule again, a dangling one resolves to null. */
export function resolveRedactionRules(catalog: RedactionCatalog | undefined, ids: unknown): RedactionRule[] | null {
  if (!catalog || !Array.isArray(catalog.rules) || !Array.isArray(ids)
    || ids.length === 0 || ids.length > MAX_REDACTION_RULES) return null;
  const rules: RedactionRule[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !isRedactionRuleId(id)) return null;
    const rule = catalog.rules.find(rule => rule?.id === id);
    if (!rule) return null;
    rules.push(rule);
  }
  return rules;
}

/** Resolves ordered binding actions in reference order; repeats run again, invalid shapes, references or
 *  capture-group templates resolve to null. Omitted replacement keeps the default; an empty string stays empty. */
export function resolveRedactionActions(catalog: RedactionCatalog | undefined, actions: unknown):
  Array<RedactionRule & { replacement?: string }> | null {
  if (!catalog || !Array.isArray(catalog.rules) || !Array.isArray(actions)
    || actions.length === 0 || actions.length > MAX_REDACTION_RULES) return null;
  const resolved: Array<RedactionRule & { replacement?: string }> = [];
  for (const action of actions) {
    if (!isRecord(action) || Object.keys(action).some(key => !ACTION_KEYS.includes(key))) return null;
    const { ruleId } = action;
    if (typeof ruleId !== 'string' || !isRedactionRuleId(ruleId)) return null;
    const rule = catalog.rules.find(rule => rule?.id === ruleId);
    if (!rule) return null;
    const replacement = action.replacement;
    if (replacement !== undefined && (typeof replacement !== 'string' || replacement.length > MAX_REDACTION_FIELD_LENGTH)) return null;
    const match = compileMatch(rule, replacement === undefined ? DEFAULT_REDACTION_REPLACEMENT : replacement, RULE_KEYS);
    if (typeof match === 'string') return null;
    resolved.push(replacement === undefined ? { ...rule } : { ...rule, replacement });
  }
  return resolved;
}

export function compileRedactionRules(input: unknown): CompiledRedactionRule[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_REDACTION_RULES) return null;
  const rules: CompiledRedactionRule[] = [];
  for (const value of input) {
    // Hits identify rules by id, so unnamed drafts cannot be compiled for a request.
    if (!isRecord(value) || typeof value.id !== 'string' || !isRedactionRuleId(value.id)) return null;
    const match = compileMatch(value, value.replacement === undefined ? DEFAULT_REDACTION_REPLACEMENT : value.replacement, RESOLVED_RULE_KEYS);
    if (typeof match === 'string') return null;
    rules.push({ id: value.id, ...match });
  }
  return rules;
}

/** Counts matches of a rule or resolved action in one scalar with the real matcher; null when the rule or its
 *  replacement is invalid. */
export interface RedactionMatchSpan {
  readonly start: number;
  readonly end: number;
  readonly groups: readonly (string | null)[];
}

export interface RedactionMatchResult {
  readonly total: number;
  readonly truncated: boolean;
  readonly matches: readonly RedactionMatchSpan[];
}

export function testRedactionMatch(rule: unknown, text: string): number | null {
  if (typeof text !== 'string' || !isRecord(rule)) return null;
  const replacement = rule.replacement === undefined ? DEFAULT_REDACTION_REPLACEMENT : rule.replacement;
  const compiled = compileMatch(rule, replacement, RESOLVED_RULE_KEYS);
  if (typeof compiled === 'string') return null;
  const matcher = compiled.matcher.matcher(text);
  let matches = 0;
  while (matcher.find()) matches++;
  return matches;
}

/** Locates bounded matches (and capture groups for regex rules) in one scalar with the real matcher;
 *  null when the rule or its replacement is invalid. */
export function findRedactionMatches(rule: unknown, text: string, maxMatches = 64): RedactionMatchResult | null {
  if (typeof text !== 'string' || !isRecord(rule) || !Number.isSafeInteger(maxMatches) || maxMatches <= 0) return null;
  const replacement = rule.replacement === undefined ? DEFAULT_REDACTION_REPLACEMENT : rule.replacement;
  const compiled = compileMatch(rule, replacement, RESOLVED_RULE_KEYS);
  if (typeof compiled === 'string') return null;
  const matcher = compiled.matcher.matcher(text);
  const matches: RedactionMatchSpan[] = [];
  let total = 0;
  let truncated = false;
  while (matcher.find()) {
    total++;
    if (matches.length < maxMatches) {
      const groups: Array<string | null> = [];
      const groupCount = matcher.groupCount();
      for (let i = 1; i <= groupCount; i++) {
        const start = matcher.start(i);
        groups.push(start >= 0 ? text.slice(start, matcher.end(i)) : null);
      }
      matches.push({ start: matcher.start(), end: matcher.end(), groups });
    } else {
      truncated = true;
    }
  }
  return { total, truncated, matches };
}

// Hit paths reach logs: only protocol field names and array indices are kept, every other key becomes <field>.
const SAFE_KEYS = new Set([
  'additionalProperties', 'allOf', 'annotations', 'anyOf', 'arguments', 'blob', 'budget_tokens', 'cache_control', 'choices',
  'const', 'content', 'contents', 'context', 'data', 'delta', 'description', 'detail', 'developer', 'effort',
  'encrypted_content', 'enum', 'file_data', 'file_id', 'file_uri', 'fileUri', 'filename', 'format', 'function',
  'function_call', 'functionCall', 'function_response', 'functionResponse', 'function_declarations', 'functionDeclarations',
  'functions', 'generation_config', 'generationConfig', 'group', 'id', 'image_url', 'inline_data', 'inlineData', 'input',
  'input_audio', 'instructions', 'items', 'json', 'json_schema', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
  'maxOutputTokens', 'media_type', 'mediaType', 'message', 'messages', 'metadata', 'mime_type', 'mimeType', 'mode', 'model',
  'name', 'nativeType', 'oneOf', 'output', 'parameters', 'part', 'parts', 'prefix', 'prompt', 'properties', 'ref', 'refusal',
  'required', 'response', 'response_format', 'role', 'schema', 'signature', 'source', 'stop', 'stop_sequences',
  'stopSequences', 'suffix', 'summary', 'system', 'system_instruction', 'systemInstruction', 'text', 'thinking', 'title',
  'tool', 'tool_choice', 'tool_calls', 'tools', 'type', 'url', 'user', 'value',
]);
const TRUNCATED = '.<truncated>';
const SAFE_PATH = new RegExp(`^\\$(?:\\[\\d+\\]|\\.(?:${[...SAFE_KEYS].join('|')}|<field>))*(?:\\.<truncated>)?$`);

export function isSafeRedactionPath(path: string): boolean {
  return path.length <= MAX_REDACTION_PATH_LENGTH && SAFE_PATH.test(path);
}

/** Extends `$` or a path this function returned; past the bound the path ends with `.<truncated>` and stays fixed. */
export function redactionChildPath(parent: string, array: boolean, key: string): string {
  if (parent.endsWith(TRUNCATED)) return parent;
  const next = `${parent}${array ? `[${key}]` : SAFE_KEYS.has(key) ? `.${key}` : '.<field>'}`;
  // Reserve room for the marker so a truncated path still fits the bound.
  return next.length + TRUNCATED.length <= MAX_REDACTION_PATH_LENGTH ? next : `${parent}${TRUNCATED}`;
}

export function applyRedactionRulesInPlace(body: unknown, rules: CompiledRedactionRule[], onHit?: (hit: RedactionHit) => void):
  { ok: true; body: unknown; replacements: number } | { ok: false; error: 'redaction_output_too_large' } {
  // Bound intermediate expansion even when the central final byte check has not run yet.
  let growthBudget = MAX_REDACTION_GROWTH_BUDGET;
  let replacements = 0;
  const redact = (text: string, path: string) => {
    for (const rule of rules) {
      const matches = rule.matcher.matcher(text);
      if (!matches.find()) continue;
      let result = '';
      let cursor = 0;
      let matched = 0;
      let changed = 0;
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
        matched++;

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
        // A replacement equal to the matched text is a hit but leaves the text unchanged.
        if (expanded.length !== end - start || !text.startsWith(expanded, start)) { changed++; replacements++; }
        result += text.slice(cursor, start) + expanded;
        cursor = end;
      } while (matches.find());
      text = result + text.slice(cursor);
      onHit?.({ ruleId: rule.id, path, matches: matched, replacements: changed });
    }
    return text;
  };

  if (typeof body === 'string') {
    const text = redact(body, '$');
    return text === null ? { ok: false, error: 'redaction_output_too_large' } : { ok: true, body: text, replacements };
  }
  if (body !== null && typeof body === 'object') {
    const pending: Array<[Record<string, unknown>, string]> = [[body as Record<string, unknown>, '$']];
    while (pending.length > 0) {
      const [object, path] = pending.pop()!;
      const array = Array.isArray(object);
      for (const key of Object.keys(object)) {
        const value = object[key];
        if (typeof value === 'string') {
          const text = redact(value, redactionChildPath(path, array, key));
          if (text === null) return { ok: false, error: 'redaction_output_too_large' };
          object[key] = text;
        } else if (value !== null && typeof value === 'object') {
          pending.push([value as Record<string, unknown>, redactionChildPath(path, array, key)]);
        }
      }
    }
  }
  return { ok: true, body, replacements };
}

/** Accepts resolved actions (rule plus optional per-binding replacement); unresolved actions are passed through
 *  compileRedactionRules and fail as invalid_rules. */
export function previewRedactionJson(rawJson: string, inputActions: unknown):
  { ok: true; output: string; replacements: number }
  | { ok: false; error: 'invalid_json' | 'invalid_rules' | 'redaction_output_too_large' } {
  let body: unknown;
  try {
    body = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  const rules = compileRedactionRules(inputActions);
  if (!rules) return { ok: false, error: 'invalid_rules' };
  const result = applyRedactionRulesInPlace(body, rules);
  return result.ok ? { ok: true, output: JSON.stringify(result.body, null, 2), replacements: result.replacements } : result;
}
