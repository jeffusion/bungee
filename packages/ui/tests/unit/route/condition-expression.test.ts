import { describe, expect, test } from 'bun:test';
import { buildConditionSuggestions, composeFieldExpression, countUnclosedParens, expectedSlotKind, findMatchingParenIndex, formatFieldTokenValue, parseConditionTokens, serializeConditionTokens, validateConditionExpression } from '../../../src/components/domain/route/condition-expression';

const roundTrip = (source: string) => serializeConditionTokens(parseConditionTokens(source));
describe('condition expression model', () => {
  test('preserves nested groups, plugin conditions, field operators, and arbitrary custom expressions', () => {
    const source = '(pluginCondition(\'token-budget\', \'free-openai-daily\') && body.model?.startsWith("gpt-4o")) || headers["x-tier"] === "vip" && length(body.messages) > 3';
    expect(roundTrip(source)).toBe(`{{ ${source} }}`);
    const tokens = parseConditionTokens(source);
    expect(tokens.filter(token => token.kind === 'paren')).toHaveLength(2);
    expect(tokens.find(token => token.kind === 'plugin')).toMatchObject({ plugin: 'token-budget', key: 'free-openai-daily' });
    expect(tokens.at(-1)).toMatchObject({ kind: 'raw', text: 'length(body.messages) > 3' });
  });
  test('preserves negation, quotes, existence checks, and nested boolean source', () => {
    for (const source of ['!pluginCondition("token-budget", "pool-a")', "pluginCondition('quota', 'team, west')", 'headers["x-tier"] !== "vip"', "env['BUNGEE_ENV'] != null", 'body.model?.includes("gpt 4")', 'stream === true', '!(body.model === "gpt" || stream === false)']) expect(roundTrip(source)).toBe(`{{ ${source} }}`);
  });
  test('checks Bungee expression syntax and conditional structure', () => {
    expect(validateConditionExpression('')).toMatchObject({ valid: true, empty: true });
    expect(validateConditionExpression('(body.model === "gpt" && stream === true)')).toMatchObject({ valid: true });
    expect(validateConditionExpression('process.exit(1)')).toMatchObject({ valid: false, code: 'invalid-syntax' });
    expect(validateConditionExpression('response.status === 200')).toMatchObject({ valid: false, code: 'invalid-syntax' });
    expect(validateConditionExpression('(body.model === "gpt"')).toMatchObject({ valid: false, code: 'unclosed-paren' });
    expect(validateConditionExpression('body.model === "gpt" &&')).toMatchObject({ valid: false, code: 'missing-operand' });
    expect(validateConditionExpression('body.model === "gpt" stream === true')).toMatchObject({ valid: false, code: 'missing-logic' });
  });
  test('builds context suggestions and field expressions', () => {
    const conditions = [{ plugin: 'quota', key: 'pool', label: 'Quota pool', expression: '{{ pluginCondition("quota", "pool") }}', enabled: true, status: 'active' }];
    expect(buildConditionSuggestions({ stage: 'condition', conditions }).map(item => item.value)).toContain('!pluginCondition("quota", "pool")');
    expect(buildConditionSuggestions({ stage: 'operator', field: 'stream' }).map(item => item.value)).toContain('=== true');
    expect(buildConditionSuggestions({ stage: 'value', field: 'body.model' }).map(item => item.value)).toContain('"gpt-4o"');
    const fields = buildConditionSuggestions({ stage: 'condition' });
    expect(fields.find(item => item.value === 'body.model')).toMatchObject({ descriptionKey: 'fieldModel' });
    expect(buildConditionSuggestions({ stage: 'logic', unclosedParens: 1 }).map(item => item.value)).toContain(')');
    expect(findMatchingParenIndex(parseConditionTokens('(stream === true)'), 0)).toBe(2);
    expect(findMatchingParenIndex(parseConditionTokens('(stream === true'), 0)).toBeNull();
    expect(findMatchingParenIndex(parseConditionTokens('stream === true'), 0)).toBeNull();
    expect(formatFieldTokenValue({ kind: 'field', field: 'body.model', op: 'startsWith', value: 'gpt-4o', negated: false, raw: 'body.model?.startsWith("gpt-4o")' })).toBe('"gpt-4o"');
    expect(formatFieldTokenValue({ kind: 'field', field: 'stream', op: '===', value: 'true', negated: false, raw: 'stream === true' })).toBe('true');
    expect(composeFieldExpression('body.model', 'startsWith', 'gpt-4o')).toBe('body.model?.startsWith("gpt-4o")');
    expect(composeFieldExpression('stream', '===', 'true')).toBe('stream === true');
    expect(composeFieldExpression('body.max_tokens', '===', '123')).toBe('body.max_tokens === 123');
    expect(composeFieldExpression('body.model', 'startsWith', '123')).toBe('body.model?.startsWith("123")');
    expect(countUnclosedParens(parseConditionTokens('(stream === true &&'))).toBe(1);
    expect(expectedSlotKind([])).toBe('condition');
  });
});
