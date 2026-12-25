import { analyzeExpressionDependencies, parseDynamicExpression } from '../../../../../core/src/utils/expression-dependencies';
import type { RoutingConditionItem } from '$api/routing-conditions';

export type FieldOperator = '===' | '!==' | 'startsWith' | 'includes' | 'exists';
export interface PluginConditionToken { kind: 'plugin'; plugin: string; key: string; negated: boolean; raw: string }
export interface FieldConditionToken { kind: 'field'; field: string; key?: string; op: FieldOperator; value: string; negated: boolean; raw: string }
export interface LogicToken { kind: 'logic'; op: '&&' | '||' }
export interface ParenToken { kind: 'paren'; value: '(' | ')'; depth: number }
export interface RawToken { kind: 'raw'; text: string }
export type ConditionToken = PluginConditionToken | FieldConditionToken | LogicToken | ParenToken | RawToken;
export type ConditionStage = 'condition' | 'operator' | 'value' | 'logic';
export interface ConditionSuggestion { kind: 'plugin' | 'field' | 'operator' | 'value' | 'logic' | 'paren'; label: string; labelKey?: string; descriptionKey?: string; searchText?: string; value: string; status?: string; enabled?: boolean; plugin?: string; key?: string; negated?: boolean }
export interface ConditionValidationResult { valid: boolean; empty?: boolean; code?: 'unclosed-paren' | 'unexpected-paren' | 'missing-operand' | 'missing-logic' | 'invalid-syntax' }

export function unwrapTemplateExpression(source: string): string {
  const trimmed = source.trim();
  return trimmed.startsWith('{{') && trimmed.endsWith('}}') ? trimmed.slice(2, -2).trim() : trimmed;
}
export function wrapTemplateExpression(inner: string): string {
  const value = unwrapTemplateExpression(inner);
  return value ? `{{ ${value} }}` : '';
}

function decodeLiteral(source: string): string {
  const value = source.trim();
  if (value.startsWith('"')) { try { return String(JSON.parse(value)); } catch { return value; } }
  if (value.startsWith("'")) return value.slice(1, -1).replace(/\\(['\\])/g, '$1');
  if (value.startsWith('`') && value.endsWith('`')) return value.slice(1, -1);
  return value;
}
function encodeLiteral(value: string, stringOnly = false): string {
  if (!stringOnly && /^(?:true|false|null|undefined|-?\d+(?:\.\d+)?)$/.test(value.trim())) return value.trim();
  if (/^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)$/.test(value.trim())) return value.trim();
  return JSON.stringify(value);
}

function parseAtom(source: string): ConditionToken {
  const raw = source.trim();
  const negated = raw.startsWith('!') && !raw.startsWith('!=');
  const expr = negated ? raw.slice(1).trim() : raw;
  const plugin = expr.match(/^pluginCondition\(\s*(['"])(.*?)\1\s*,\s*(['"])(.*?)\3\s*\)$/s);
  if (plugin) return { kind: 'plugin', plugin: plugin[2]!, key: plugin[4]!, negated, raw };
  const field = expr.match(/^([\w$]+(?:\.(?:[\w$]+|\d+))*|[\w$]+\[(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d+)\])\s*(?:\?\.|\.)(startsWith|includes)\((.*)\)$/s);
  if (field) return { kind: 'field', field: field[1]!, op: field[2] as FieldOperator, value: decodeLiteral(field[3]!), negated, raw };
  const existence = expr.match(/^(.+?)\s*(?:!=\s*null|!==\s*(?:null|undefined))$/);
  if (existence) return { kind: 'field', field: existence[1]!.trim(), op: 'exists', value: '', negated, raw };
  const comparison = expr.match(/^(.+?)\s*(===|!==)\s*(true|false|null|undefined|-?\d+(?:\.\d+)?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/s);
  if (comparison) return { kind: 'field', field: comparison[1]!.trim(), op: comparison[2] as FieldOperator, value: decodeLiteral(comparison[3]!), negated, raw };
  return { kind: 'raw', text: raw };
}

export function parseConditionTokens(source: string): ConditionToken[] {
  const text = unwrapTemplateExpression(source);
  const tokens: ConditionToken[] = [];
  let start = 0, atomDepth = 0, bracketDepth = 0, quote = '', escaped = false, parenDepth = 0;
  const pushAtom = (end: number) => { const value = text.slice(start, end).trim(); if (value) tokens.push(parseAtom(value)); };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '[') { bracketDepth++; continue; }
    if (char === ']') { bracketDepth = Math.max(0, bracketDepth - 1); continue; }
    if (bracketDepth > 0) continue;
    if (char === '(') {
      const prefix = text.slice(start, i).trim();
      if (atomDepth === 0 && !prefix) { tokens.push({ kind: 'paren', value: '(', depth: parenDepth }); parenDepth++; start = i + 1; }
      else atomDepth++;
      continue;
    }
    if (char === ')') {
      if (atomDepth > 0) atomDepth--;
      else { pushAtom(i); parenDepth = Math.max(0, parenDepth - 1); tokens.push({ kind: 'paren', value: ')', depth: parenDepth }); start = i + 1; }
      continue;
    }
    if (atomDepth === 0 && (text.startsWith('&&', i) || text.startsWith('||', i))) {
      pushAtom(i); tokens.push({ kind: 'logic', op: text.slice(i, i + 2) as '&&' | '||' }); i++; start = i + 1;
    }
  }
  pushAtom(text.length);
  return tokens;
}

export function tokenToExpression(token: ConditionToken): string {
  if ('raw' in token) return token.raw;
  if (token.kind === 'raw') return token.text;
  return token.kind === 'logic' ? token.op : token.value;
}
export function serializeConditionTokens(tokens: readonly ConditionToken[]): string {
  let result = '';
  for (const token of tokens) {
    if (token.kind === 'logic') result = result.trimEnd() + ` ${token.op} `;
    else if (token.kind === 'paren') {
      if (token.value === '(') { if (result && !/[ (]$/.test(result)) result += ' '; result += '('; }
      else result = result.trimEnd() + ')';
    } else { if (result && !/[ (]$/.test(result)) result += ' '; result += tokenToExpression(token); }
  }
  return wrapTemplateExpression(result);
}
export function formatFieldTokenValue(token: FieldConditionToken): string {
  if (token.op === 'exists') return '';
  return encodeLiteral(token.value, token.op === 'startsWith' || token.op === 'includes');
}

export function findMatchingParenIndex(tokens: readonly ConditionToken[], index: number): number | null {
  const target = tokens[index];
  if (!target || target.kind !== 'paren') return null;
  const direction = target.value === '(' ? 1 : -1;
  let depth = 0;
  for (let cursor = index; cursor >= 0 && cursor < tokens.length; cursor += direction) {
    const token = tokens[cursor];
    if (token?.kind !== 'paren') continue;
    depth += token.value === target.value ? 1 : -1;
    if (depth === 0) return cursor;
  }
  return null;
}

export function countUnclosedParens(tokens: readonly ConditionToken[]): number {
  let count = 0;
  for (const token of tokens) if (token.kind === 'paren') count += token.value === '(' ? 1 : -1;
  return Math.max(0, count);
}
export function expectedSlotKind(tokens: readonly ConditionToken[]): ConditionStage {
  if (!tokens.length) return 'condition';
  const last = tokens.at(-1)!;
  return last.kind === 'logic' || (last.kind === 'paren' && last.value === '(') ? 'condition' : 'logic';
}
export function validateConditionExpression(source: string): ConditionValidationResult {
  const inner = unwrapTemplateExpression(source);
  if (!inner) return { valid: true, empty: true };
  try {
    parseDynamicExpression(inner);
    analyzeExpressionDependencies(wrapTemplateExpression(inner), 'request');
    return { valid: true };
  } catch { /* Classify incomplete fragments for the editor. */ }
  const tokens = parseConditionTokens(inner);
  let depth = 0, expectingOperand = true, previousParen = false;
  for (const token of tokens) {
    if (token.kind === 'logic') {
      if (expectingOperand) return { valid: false, code: 'missing-operand' };
      expectingOperand = true; previousParen = false;
    } else if (token.kind === 'paren' && token.value === '(') {
      if (!expectingOperand) return { valid: false, code: 'missing-logic' };
      depth++; expectingOperand = true; previousParen = true;
    } else if (token.kind === 'paren') {
      if (depth === 0 || expectingOperand || previousParen) return { valid: false, code: 'unexpected-paren' };
      depth--; expectingOperand = false; previousParen = false;
    } else {
      if (!expectingOperand) return { valid: false, code: 'missing-logic' };
      expectingOperand = false; previousParen = false;
    }
  }
  if (depth > 0) return { valid: false, code: 'unclosed-paren' };
  if (expectingOperand) return { valid: false, code: 'missing-operand' };
  if (/(?:===|!==)\s*(?:true|false|null|undefined|-?\d+(?:\.\d+)?|["'][^"']*["'])\s+(?:body|headers|url|method|stream|request|response|env)\b/.test(inner)) return { valid: false, code: 'missing-logic' };
  return { valid: false, code: 'invalid-syntax' };
}
export function composeFieldExpression(field: string, op: FieldOperator, input: string): string {
  if (op === 'exists') return `${field} != null`;
  return `${field}${op === 'startsWith' || op === 'includes' ? `?.${op}(${encodeLiteral(input, true)})` : ` ${op} ${encodeLiteral(input)}`}`;
}
export function buildConditionSuggestions({ stage, query = '', field = '', conditions = [], unclosedParens = 0 }: {
  stage: ConditionStage; query?: string; field?: string; conditions?: readonly RoutingConditionItem[]; unclosedParens?: number;
}): ConditionSuggestion[] {
  let candidates: ConditionSuggestion[];
  if (stage === 'condition') {
    candidates = [
      ...conditions.flatMap(item => [
        { kind: 'plugin' as const, label: item.label, value: item.expression, plugin: item.plugin, key: item.key, status: item.status, enabled: item.enabled },
        { kind: 'plugin' as const, label: `! ${item.label}`, value: `!${unwrapTemplateExpression(item.expression)}`, plugin: item.plugin, key: item.key, status: item.status, enabled: item.enabled, negated: true },
      ]),
      ...[
        ['body.model', 'fieldModel'], ['headers["x-tier"]', 'fieldHeaderTier'], ['headers["x-api-key"]', 'fieldHeaderKey'],
        ['url.pathname', 'fieldPath'], ['method', 'fieldMethod'], ['stream', 'fieldStream'], ['env["BUNGEE_ENV"]', 'fieldEnv'],
      ].map(([value, descriptionKey]) => ({ kind: 'field' as const, label: value, value, descriptionKey, searchText: descriptionKey })),
      { kind: 'paren', label: '', labelKey: 'groupStart', searchText: 'open group 开始分组', value: '(' },
    ];
  } else if (stage === 'operator') {
    candidates = field === 'stream'
      ? [{ kind: 'operator', label: '', labelKey: 'opTrue', searchText: 'true 为真', value: '=== true' }, { kind: 'operator', label: '', labelKey: 'opFalse', searchText: 'false 为假', value: '=== false' }]
      : [
        { kind: 'operator', label: '', labelKey: 'opEqual', searchText: 'equal 等于', value: '===' }, { kind: 'operator', label: '', labelKey: 'opNotEqual', searchText: 'not equal 不等于', value: '!==' },
        { kind: 'operator', label: '', labelKey: 'opPrefix', searchText: 'starts with 前缀匹配', value: 'startsWith' }, { kind: 'operator', label: '', labelKey: 'opIncludes', searchText: 'contains 包含', value: 'includes' },
        { kind: 'operator', label: '', labelKey: 'opExists', searchText: 'exists 存在', value: '!= null' },
      ];
  } else if (stage === 'value') {
    const values = field.startsWith('body.') ? ['"gpt-4o"', '"claude-3-7-sonnet"', '"gemini-2.5-pro"']
      : field.startsWith('headers[') ? ['"vip"', '"internal"'] : field === 'method' ? ['"POST"', '"GET"']
        : field === 'url.pathname' ? ['"/v1/chat/completions"', '"/v1/messages"'] : ['"production"', '"staging"'];
    candidates = values.map(value => ({ kind: 'value', label: value, value }));
  } else candidates = [
    { kind: 'logic', label: '', labelKey: 'logicAnd', searchText: 'and 且', value: '&&' }, { kind: 'logic', label: '', labelKey: 'logicOr', searchText: 'or 或', value: '||' },
    ...(unclosedParens > 0 ? [{ kind: 'paren' as const, label: '', labelKey: 'groupEnd', searchText: 'close group 结束分组', value: ')' }] : []),
  ];
  const needle = query.trim().toLowerCase();
  return needle ? candidates.filter(item => `${item.label} ${item.searchText ?? ''} ${item.value} ${item.plugin ?? ''} ${item.key ?? ''}`.toLowerCase().includes(needle)) : candidates;
}
