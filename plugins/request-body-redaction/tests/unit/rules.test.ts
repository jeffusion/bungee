import { describe, expect, mock, test } from 'bun:test';
import { DataAdmissionError, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import type { RedactionAction, RedactionCatalog, RedactionHit, RedactionRule } from '@jeffusion/bungee-types';
import {
  applyRedactionRulesInPlace, compileRedactionRules, findRedactionMatches, isRedactionRuleId, isSafeRedactionPath, MAX_REDACTION_CATALOG_RULES,
  MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULE_NAME_LENGTH, MAX_REDACTION_RULES, previewRedactionJson, redactionChildPath,
  resolveRedactionActions, resolveRedactionRules, testRedactionMatch, validateRedactionCatalog, validateRedactionRule,
} from '@jeffusion/bungee-types/redaction';
import RequestBodyRedactionPlugin from '../../server/index';
import { createStatsRecorder } from '../../server/stats';
import redactionControl, { createObservationAdapter } from '../../server/control';

const id = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const rule = (n: number, fields: Partial<RedactionRule> = {}): RedactionRule => ({ id: id(n), name: `rule ${n}`, type: 'literal', pattern: 'a', ...fields });
const resolved = (base: RedactionRule, replacement?: string) => replacement === undefined ? base : { ...base, replacement };
const catalog = (rules: unknown[], logRuleIds: unknown[] = []) => ({ rules, logRuleIds }) as unknown as RedactionCatalog;

type BeforeRequestContext = { method: string; body: unknown };
type BeforeRequestHandler = (context: BeforeRequestContext) => Promise<BeforeRequestContext> | BeforeRequestContext;

function tapPlugin(options?: { actions?: unknown }) {
  const plugin = new RequestBodyRedactionPlugin(options);
  let handler: BeforeRequestHandler | undefined;
  const hooks = {
    onBeforeRequest: {
      tap: (_meta: unknown, fn: BeforeRequestHandler) => {
        handler = fn;
      },
    },
  } as unknown as PluginHooks;
  plugin.register(hooks);
  if (!handler) throw new Error('request-body-redaction did not register onBeforeRequest');
  return { plugin, handler };
}

async function initPlugin(plugin: InstanceType<typeof RequestBodyRedactionPlugin>, redactionCatalog?: RedactionCatalog,
  invocations: unknown[][] = [], recordRedaction?: (hit?: RedactionHit) => void) {
  await plugin.init({
    logger: { warn: mock() },
    storage: { invokeObservation: mock(async (_fn: string, args: unknown[]) => { invocations.push(args); }) },
    redactionCatalog, recordRedaction,
  } as unknown as PluginInitContext);
}

describe('request-body-redaction rules & plugin', () => {
  test('validates and compiles rules and resolved actions with bounds and real match counts', () => {
    expect(validateRedactionRule({ type: 'literal', pattern: 'secret' })).toBeNull();
    expect(validateRedactionRule({ ...rule(1), type: 'regex', pattern: '(?i)acct-[0-9]+' })).toBeNull();
    expect(validateRedactionRule(null)).toBe('invalidRule');
    expect(validateRedactionRule([])).toBe('invalidRule');
    expect(validateRedactionRule({ type: 'literal', pattern: 'a', extra: true })).toBe('invalidRule');
    expect(validateRedactionRule({ type: 'literal', pattern: 'a', replacement: 'x' })).toBe('invalidRule');
    expect(validateRedactionRule({ type: 'glob', pattern: 'a' })).toBe('invalidType');
    expect(validateRedactionRule({ type: 'literal', pattern: '' })).toBe('invalidPattern');
    expect(validateRedactionRule({ type: 'literal', pattern: 'x'.repeat(MAX_REDACTION_FIELD_LENGTH + 1) })).toBe('invalidPattern');
    expect(validateRedactionRule({ type: 'regex', pattern: '(' })).toBe('invalidPattern');

    expect(compileRedactionRules([])).toBeNull();
    expect(compileRedactionRules('not-array')).toBeNull();
    // Rules without a UUID id cannot be reported, so they cannot run.
    expect(compileRedactionRules([{ type: 'literal', pattern: 'a' }])).toBeNull();
    expect(compileRedactionRules([undefined])).toBeNull();
    expect(compileRedactionRules([{ ...rule(1), id: 'rule-1' }])).toBeNull();
    expect(compileRedactionRules([{ ...rule(1), extra: true }])).toBeNull();
    expect(compileRedactionRules(Array.from({ length: MAX_REDACTION_RULES + 1 }, (_, index) => rule(index + 1)))).toBeNull();
    expect(compileRedactionRules([rule(1), rule(2, { type: 'regex', pattern: '(' })])).toBeNull();
    expect(compileRedactionRules([rule(1)])?.map(item => item.id)).toEqual([id(1)]);
    expect(compileRedactionRules([rule(1)])?.[0]?.replacement).toBe('[REDACTED]');
    expect(compileRedactionRules([resolved(rule(1), '')])?.[0]?.replacement).toBe('');
    expect(compileRedactionRules([resolved(rule(1, { type: 'regex', pattern: '(acct)-[0-9]+' }), '$1')])).not.toBeNull();
    expect(compileRedactionRules([resolved(rule(1, { pattern: 'a' }), '$1')])).not.toBeNull();
    // Explicit references to missing capture groups are invalid in the new format.
    expect(compileRedactionRules([resolved(rule(1, { type: 'regex', pattern: 'acct-[0-9]+' }), '$1')])).toBeNull();
    expect(compileRedactionRules([resolved(rule(1, { type: 'regex', pattern: '(a)' }), '$2')])).toBeNull();
    expect(compileRedactionRules([resolved(rule(1, { type: 'regex', pattern: '(?<prefix>a)' }), '$<missing>')])).toBeNull();
    expect(compileRedactionRules([resolved(rule(1), 'r'.repeat(MAX_REDACTION_FIELD_LENGTH + 1))])).toBeNull();

    expect(testRedactionMatch(rule(1, { pattern: 'secret' }), 'secret secret')).toBe(2);
    expect(testRedactionMatch(rule(1, { pattern: 'secret' }), 'public')).toBe(0);
    expect(testRedactionMatch(rule(1, { type: 'regex', pattern: '(acct)-[0-9]+' }), 'acct-1 acct-2')).toBe(2);
    expect(testRedactionMatch(resolved(rule(1, { type: 'regex', pattern: '(acct)-[0-9]+' }), '$1'), 'acct-1')).toBe(1);
    expect(testRedactionMatch(resolved(rule(1, { type: 'regex', pattern: 'acct-[0-9]+' }), '$1'), 'acct-1')).toBeNull();
    expect(testRedactionMatch(rule(1, { type: 'regex', pattern: '(' }), 'a')).toBeNull();

    expect(findRedactionMatches(rule(1, { pattern: 'secret' }), 'xsecret-secret')).toEqual({
      total: 2, truncated: false,
      matches: [{ start: 1, end: 7, groups: [] }, { start: 8, end: 14, groups: [] }],
    });
    expect(findRedactionMatches(rule(1, { type: 'regex', pattern: '(acct)-(?:[0-9]+)(-x)?' }), 'acct-42')).toEqual({
      total: 1, truncated: false,
      matches: [{ start: 0, end: 7, groups: ['acct', null] }],
    });
    expect(findRedactionMatches(rule(1, { pattern: 'a' }), 'aaaa', 2)).toEqual({
      total: 4, truncated: true,
      matches: [{ start: 0, end: 1, groups: [] }, { start: 1, end: 2, groups: [] }],
    });
    expect(findRedactionMatches(rule(1, { pattern: 'a' }), 'a', 0)).toBeNull();
    expect(findRedactionMatches(rule(1, { type: 'regex', pattern: '(' }), 'a')).toBeNull();
  });

  test('validates the catalog and resolves ordered rules and actions without dangling or invalid references', () => {
    const secret = rule(1, { pattern: 'secret' });
    const account = rule(2, { type: 'regex', pattern: 'acct-[0-9]+' });
    const grouped = rule(3, { type: 'regex', pattern: '(acct)-[0-9]+' });
    expect(validateRedactionCatalog(catalog([]))).toBe(true);
    expect(validateRedactionCatalog(catalog([secret, account], [id(2), id(1)]))).toBe(true);
    const full = Array.from({ length: MAX_REDACTION_CATALOG_RULES }, (_, index) => rule(index + 1));
    expect(validateRedactionCatalog(catalog(full))).toBe(true);
    expect(validateRedactionCatalog(catalog([...full, rule(MAX_REDACTION_CATALOG_RULES + 1)]))).toBe(false);

    expect(validateRedactionCatalog(null)).toBe(false);
    expect(validateRedactionCatalog({ rules: [] })).toBe(false);
    expect(validateRedactionCatalog({ ...catalog([]), extra: true })).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, id: 'rule-1' }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([secret, { ...account, id: secret.id }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, name: '' }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, name: ' \t ' }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, name: 'n'.repeat(MAX_REDACTION_RULE_NAME_LENGTH + 1) }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, extra: true }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, replacement: 'x' }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([{ ...secret, type: 'regex', pattern: '(' }]))).toBe(false);
    expect(validateRedactionCatalog(catalog([secret], [id(1), id(1)]))).toBe(false);
    expect(validateRedactionCatalog(catalog([secret], [id(2)]))).toBe(false);
    expect(validateRedactionCatalog(catalog(full.slice(0, MAX_REDACTION_RULES + 1), full.slice(0, MAX_REDACTION_RULES + 1).map(item => item.id)))).toBe(false);

    expect(resolveRedactionRules(catalog([secret, account]), [id(2), id(1), id(2)])?.map(item => item.id)).toEqual([id(2), id(1), id(2)]);
    expect(resolveRedactionRules(undefined, [id(1)])).toBeNull();
    for (const ids of [[], [id(1), id(2)], [id(1), 2], Array.from({ length: MAX_REDACTION_RULES + 1 }, () => id(1))]) {
      expect(resolveRedactionRules(catalog([secret]), ids)).toBeNull();
    }
    expect(compileRedactionRules(resolveRedactionRules(catalog([secret, { ...account, id: 'rule-2' }]), [id(1), id(1)]))?.map(item => item.id))
      .toEqual([id(1), id(1)]);
    expect(resolveRedactionRules(catalog([{ ...account, id: 'rule-2' }]), ['rule-2'])).toBeNull();

    const actions: RedactionAction[] = [
      { ruleId: grouped.id, replacement: '$1' },
      { ruleId: id(1) },
      { ruleId: grouped.id, replacement: '$1' },
      { ruleId: id(1), replacement: '' },
    ];
    expect(resolveRedactionActions(catalog([secret, account, grouped]), actions)).toEqual([
      resolved(grouped, '$1'), secret, resolved(grouped, '$1'), resolved(secret, ''),
    ]);
    expect(resolveRedactionActions(catalog([secret]), [{ ruleId: id(1) }])?.[0]).not.toHaveProperty('replacement');
    const resolvedDefault = compileRedactionRules(resolveRedactionActions(catalog([secret]), [{ ruleId: id(1) }]));
    const resolvedEmpty = compileRedactionRules(resolveRedactionActions(catalog([secret]), [{ ruleId: id(1), replacement: '' }]));
    expect(resolvedDefault?.[0]?.replacement).toBe('[REDACTED]');
    expect(resolvedEmpty?.[0]?.replacement).toBe('');
    expect(resolveRedactionActions(catalog([secret]), [{ ruleId: id(1), replacement: '$1' }])).toEqual([resolved(secret, '$1')]);
    expect(resolveRedactionActions(catalog([grouped]), [{ ruleId: grouped.id, replacement: '$1' }])).toEqual([resolved(grouped, '$1')]);
    // Changing the match so $1 no longer exists invalidates the action.
    expect(resolveRedactionActions(catalog([{ ...grouped, pattern: 'acct-[0-9]+' }]), [{ ruleId: grouped.id, replacement: '$1' }])).toBeNull();
    for (const bad of [
      undefined, null, {}, [], Array.from({ length: MAX_REDACTION_RULES + 1 }, () => ({ ruleId: id(1) })),
      [null], [undefined], [[id(1)]], [{ ruleId: id(1), extra: true }], [{ ruleId: 'rule-1' }],
      [{ ruleId: id(2) }], [{ ruleId: id(1), replacement: 123 }],
      [{ ruleId: id(1), replacement: 'r'.repeat(MAX_REDACTION_FIELD_LENGTH + 1) }],
    ]) {
      expect(resolveRedactionActions(catalog([secret]), bad)).toBeNull();
    }
    expect(resolveRedactionActions(catalog([account]), [{ ruleId: account.id, replacement: '$1' }])).toBeNull();
    expect(resolveRedactionActions(undefined, [{ ruleId: id(1) }])).toBeNull();
    expect(resolveRedactionActions(catalog([rule(4, { type: 'regex', pattern: '(?<prefix>a)' })]), [{ ruleId: id(4), replacement: '$<missing>' }])).toBeNull();
    expect(isRedactionRuleId(id(1))).toBe(true);
    expect(isRedactionRuleId('CB4EACC4-06C6-43E0-AD86-F445EE29D0CC')).toBe(true);
    expect(isRedactionRuleId('rule-1')).toBe(false);
  });

  test('reports hits with bounded structural paths and counts an equal replacement as a match only', () => {
    const [keepRule, secretRule] = compileRedactionRules([resolved(rule(1, { pattern: 'keep' }), 'keep'), rule(2, { pattern: 'secret' })])!;
    const hits: RedactionHit[] = [];
    const body = JSON.parse(
      '{"messages":[{"role":"user","content":"keep secret secret"}],"metadata":{"13800138000":"secret","messages":"secret"},"items":["secret",{"keep":"keep"}]}',
    );
    const result = applyRedactionRulesInPlace(body, [keepRule, secretRule], hit => hits.push(hit));
    expect(result).toEqual({
      ok: true, replacements: 5,
      body: JSON.parse('{"messages":[{"role":"user","content":"keep [REDACTED] [REDACTED]"}],"metadata":{"13800138000":"[REDACTED]","messages":"[REDACTED]"},"items":["[REDACTED]",{"keep":"keep"}]}'),
    });
    // Hits follow the traversal order; numeric object keys are not indices, only real arrays keep their position.
    expect(hits).toEqual([
      { ruleId: id(2), path: '$.items[0]', matches: 1, replacements: 1 },
      { ruleId: id(1), path: '$.items[1].<field>', matches: 1, replacements: 0 },
      { ruleId: id(2), path: '$.metadata.<field>', matches: 1, replacements: 1 },
      { ruleId: id(2), path: '$.metadata.messages', matches: 1, replacements: 1 },
      { ruleId: id(1), path: '$.messages[0].content', matches: 1, replacements: 0 },
      { ruleId: id(2), path: '$.messages[0].content', matches: 2, replacements: 2 },
    ]);
    expect(hits.every(hit => isSafeRedactionPath(hit.path))).toBe(true);

    const rootHits: RedactionHit[] = [];
    expect(applyRedactionRulesInPlace('secret', [secretRule], hit => rootHits.push(hit)))
      .toEqual({ ok: true, body: '[REDACTED]', replacements: 1 });
    expect(rootHits).toEqual([{ ruleId: id(2), path: '$', matches: 1, replacements: 1 }]);

    let deep: unknown = 'secret';
    for (let index = 0; index < 100; index++) deep = { x: deep };
    const deepHits: RedactionHit[] = [];
    // Past the bound the path is marked once and never extended again.
    applyRedactionRulesInPlace({ deep }, [secretRule], hit => deepHits.push(hit));
    expect(deepHits).toEqual([{ ruleId: id(2), path: `$${'.<field>'.repeat(30)}.<truncated>`, matches: 1, replacements: 1 }]);
    expect(isSafeRedactionPath(deepHits[0]!.path)).toBe(true);
    expect(redactionChildPath(deepHits[0]!.path, false, 'name')).toBe(deepHits[0]!.path);
    expect(redactionChildPath('$.messages', true, '3')).toBe('$.messages[3]');
    expect(redactionChildPath('$', false, 'keep')).toBe('$.<field>');

    for (const path of ['$', '$[0]', '$.messages[0].content', '$.<field>', '$.metadata.<field>[12].text', '$.items[1][2].name',
      '$.choices[0].delta', '$.parts[0].group', '$.blob.mediaType', '$.mode', '$.part', '$.value', '$.json', '$.nativeType', '$.ref',
      '$.messages[0].content.<truncated>']) {
      expect(isSafeRedactionPath(path)).toBe(true);
    }
    for (const path of ['', '$.', '$..content', '$.content.', '$.Messages', '$.sk-live-abc123', '$.messages[-1]', '$.messages[a]',
      '$.<field>x', '$.messages[0]x', '$.content\n', '$.secret value',
      '$.<truncated>.content', '$.messages.<truncated>[0]', '$.messages.<truncated>.<truncated>', `$${'.name'.repeat(60)}`]) {
      expect(isSafeRedactionPath(path)).toBe(false);
    }
  });

  test('redacts nested strings including __proto__, reports hits without values, and tracks replacements', async () => {
    const invocations: unknown[][] = [];
    const recorded: unknown[][] = [];
    const record = (...args: RedactionHit[]) => { recorded.push(args); };
    const rules = [
      rule(1, { pattern: 'case.sensitive' }),
      rule(2, { type: 'regex', pattern: '(?i)acct-[0-9]+' }),
      rule(3, { pattern: '[REDACTED] remove-me' }),
    ];
    const { plugin, handler } = tapPlugin({ actions: [
      { ruleId: id(1) },
      { ruleId: id(2), replacement: '[ACCT]' },
      { ruleId: id(3), replacement: '' },
    ] });
    await initPlugin(plugin, catalog(rules), invocations, record);

    expect(plugin.bodyRequirements({ method: 'POST' } as never)).toEqual({ request: 'json-write' });
    expect(plugin.bodyRequirements({ method: 'GET' } as never)).toEqual({ request: 'none' });

    const body = JSON.parse(
      '{"model":"local-test","messages":[{"role":"user","content":"🔒 case.sensitive case.sensitive Acct-123 acct-456"}],"metadata":{"case.sensitive":[7,true,null,"case.sensitive remove-me","caseXsensitive","Case.sensitive"],"__proto__":"case.sensitive"}}',
    );
    const result = await handler({ method: 'POST', body }) as BeforeRequestContext;
    expect(result.body).toEqual(JSON.parse(
      '{"model":"local-test","messages":[{"role":"user","content":"🔒 [REDACTED] [REDACTED] [ACCT] [ACCT]"}],"metadata":{"case.sensitive":[7,true,null,"","caseXsensitive","Case.sensitive"],"__proto__":"[REDACTED]"}}',
    ));

    // Unmatched body counts as processed without counting as redacted, and GET/HEAD skip hooks.
    await handler({ method: 'POST', body: { text: 'public' } });
    expect((await handler({ method: 'GET', body: 'case.sensitive' })).body).toBe('case.sensitive');
    // String root body is also redacted. A function supplied on the request context is not the host channel.
    const decoy: unknown[][] = [];
    expect((await handler({ method: 'PUT', body: 'case.sensitive', recordRedaction: (...args: unknown[]) => { decoy.push(args); } } as BeforeRequestContext)).body)
      .toBe('[REDACTED]');

    await plugin.onDestroy();
    const totals = invocations.reduce(
      ([p, r, rep], [dp, dr, drep]) => [p + Number(dp), r + Number(dr), rep + Number(drep)],
      [0, 0, 0],
    );
    expect(totals).toEqual([3, 2, 8]);

    // Every run is marked before its hits, an unmatched run is the mark alone, and skipped methods record nothing.
    expect(recorded).toEqual([
      [],
      [{ ruleId: id(1), path: '$.metadata.<field>', matches: 1, replacements: 1 }],
      [{ ruleId: id(1), path: '$.metadata.<field>[3]', matches: 1, replacements: 1 }],
      [{ ruleId: id(3), path: '$.metadata.<field>[3]', matches: 1, replacements: 1 }],
      [{ ruleId: id(1), path: '$.messages[0].content', matches: 2, replacements: 2 }],
      [{ ruleId: id(2), path: '$.messages[0].content', matches: 2, replacements: 2 }],
      [],
      [],
      [{ ruleId: id(1), path: '$', matches: 1, replacements: 1 }],
    ]);
    for (const [hit] of recorded.filter(call => call.length === 1)) {
      expect(Object.keys(hit as object).sort()).toEqual(['matches', 'path', 'replacements', 'ruleId']);
    }
    expect(JSON.stringify(recorded)).not.toContain('case.sensitive');
    expect(JSON.stringify(recorded)).not.toContain('Acct');
    expect(decoy).toEqual([]);
  });

  test('fails closed with 503 on unresolvable references and 422 on expansion budget', async () => {
    const secret = rule(1, { pattern: 'a' });
    const recorded: unknown[][] = [];
    const record = (...args: unknown[]) => { recorded.push(args); };
    const dangling = tapPlugin({ actions: [{ ruleId: id(2) }] });
    await initPlugin(dangling.plugin, catalog([secret]), [], record);
    const uncatalogued = tapPlugin({ actions: [{ ruleId: id(1) }] });
    await initPlugin(uncatalogued.plugin, undefined, [], record);
    const malformed = tapPlugin({ actions: [{ ruleId: 'rule-1' }] });
    await initPlugin(malformed.plugin, catalog([{ ...secret, id: 'rule-1' }]), [], record);
    const extra = tapPlugin({ actions: [{ ruleId: id(1), extra: true }] });
    await initPlugin(extra.plugin, catalog([secret]), [], record);
    // Clearing every action must leave the binding disabled or removed; an enabled empty one fails closed.
    const empty = tapPlugin({ actions: [] });
    await initPlugin(empty.plugin, catalog([secret]), [], record);
    const brokenCapture = tapPlugin({ actions: [{ ruleId: id(1), replacement: '$1' }] });
    await initPlugin(brokenCapture.plugin, catalog([rule(1, { type: 'regex', pattern: 'a' })]), [], record);

    expect(dangling.plugin.bodyRequirements({ method: 'POST' } as never)).toEqual({ request: 'none' });
    expect((await dangling.handler({ method: 'HEAD', body: 'ok' })).body).toBe('ok');
    for (const { handler } of [dangling, uncatalogued, malformed, extra, empty, brokenCapture]) {
      expect(() => handler({ method: 'POST', body: { text: 'a' } })).toThrow(DataAdmissionError);
      try {
        await handler({ method: 'POST', body: { text: 'a' } });
      } catch (error) {
        expect(error).toMatchObject({ status: 503, code: 'invalid_redaction_rules' });
      }
    }
    // A rejected request never ran, so it leaves no execution mark.
    expect(recorded).toEqual([]);

    const huge = tapPlugin({ actions: [{ ruleId: id(1), replacement: 'x'.repeat(2048) }] });
    await initPlugin(huge.plugin, catalog([rule(1)]));
    try {
      await huge.handler({ method: 'POST', body: 'a'.repeat(600) });
      throw new Error('expected expansion cap failure');
    } catch (error) {
      expect(error).toMatchObject({ status: 422, code: 'redaction_output_too_large' });
    }
  });

  test('binding actions stay isolated and distinguish omitted from empty replacement', async () => {
    const shared = rule(1, { pattern: 'secret' });
    const catalogRules = [shared];
    const first = tapPlugin({ actions: [{ ruleId: shared.id, replacement: 'first' }] });
    const second = tapPlugin({ actions: [{ ruleId: shared.id, replacement: 'second' }] });
    const defaulted = tapPlugin({ actions: [{ ruleId: shared.id }] });
    const emptied = tapPlugin({ actions: [{ ruleId: shared.id, replacement: '' }] });
    await initPlugin(first.plugin, catalog(catalogRules));
    await initPlugin(second.plugin, catalog(catalogRules));
    await initPlugin(defaulted.plugin, catalog(catalogRules));
    await initPlugin(emptied.plugin, catalog(catalogRules));
    expect((await first.handler({ method: 'POST', body: 'secret' })).body).toBe('first');
    expect((await second.handler({ method: 'POST', body: 'secret' })).body).toBe('second');
    expect((await defaulted.handler({ method: 'POST', body: 'secret' })).body).toBe('[REDACTED]');
    expect((await emptied.handler({ method: 'POST', body: 'secret' })).body).toBe('');
    // Resolving actions must not rewrite the shared catalog rule.
    expect(shared).toEqual({ id: id(1), name: 'rule 1', type: 'literal', pattern: 'secret' });
    for (const plugin of [first.plugin, second.plugin, defaulted.plugin, emptied.plugin]) await plugin.onDestroy();
  });

  test('previews cascading resolved actions on parsed JSON and reports failures without output', () => {
    const actions = [
      rule(1, { pattern: 'secret' }),
      resolved(rule(2, { type: 'regex', pattern: '(acct)-[0-9]+' }), '$1'),
      resolved(rule(3, { pattern: '[REDACTED] ' }), ''),
    ];
    expect(previewRedactionJson('{"secret":["secret acct-123",true]}', actions)).toEqual({
      ok: true, output: JSON.stringify({ secret: ['acct', true] }, null, 2), replacements: 3,
    });
    expect(previewRedactionJson('{', actions)).toEqual({ ok: false, error: 'invalid_json' });
    expect(previewRedactionJson('null', [rule(1, { type: 'regex', pattern: '(' })])).toEqual({ ok: false, error: 'invalid_rules' });
    expect(previewRedactionJson('null', [undefined])).toEqual({ ok: false, error: 'invalid_rules' });
    expect(previewRedactionJson('null', [resolved(rule(1, { type: 'regex', pattern: 'a' }), '$1')]))
      .toEqual({ ok: false, error: 'invalid_rules' });
    expect(previewRedactionJson(JSON.stringify('a'.repeat(600)), [resolved(rule(1), 'x'.repeat(2048))]))
      .toEqual({ ok: false, error: 'redaction_output_too_large' });
  });

  test.each([
    ['phone prefix and suffix', '(\\d{3})\\d{4}(\\d{4})', '$1****$2', '13812345678', '138****5678'],
    ['case-insensitive matching', '(?i)(api_key=)\\S+', '$1[REDACTED]', 'API_KEY=example', 'API_KEY=[REDACTED]'],
    ['longest valid group', '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)(l)', '$10/$123', 'abcdefghijkl', 'j/l3'],
    ['group followed by a digit', '(a)', '$10', 'a', 'a0'],
    ['optional group did not match', '(a)(b)?', '$1[$2]', 'a', 'a[]'],
    ['named group and whole match', '(?<prefix>acct-)[0-9]+', '$<prefix>[$&]', 'acct-123', 'acct-[acct-123]'],
    ['RE2 named group', '(?P<prefix>acct-)[0-9]+', '$<prefix>[REDACTED]', 'acct-123', 'acct-[REDACTED]'],
    ['unrecognized dollar forms stay literal', '(?<prefix>a)', "$`|$'|$x|$", 'left a right', "left $`|$'|$x|$ right"],
    ['unclosed name before a reference', '(?<prefix>a)', '$<prefix $1', 'a', '$<prefix a'],
    ['escaped dollars and groups', '(?<prefix>a)', '$$|$$1|$$$1|$$&|$$<prefix>', 'a', '$|$1|$a|$&|$<prefix>'],
    ['escaped dollars without group references', '(a)', '$$1', 'a', '$1'],
    ['UTF-16 capture boundaries', '(🔒)\\([^)]*\\)(🎉)', '$2[REDACTED]$1', '中文🔒(secret)🎉', '中文🎉[REDACTED]🔒'],
  ])('expands regex replacements: %s', (_case, pattern, replacement, input, output) => {
    expect(previewRedactionJson(JSON.stringify(input), [resolved(rule(1, { type: 'regex', pattern }), replacement)]))
      .toEqual({ ok: true, output: JSON.stringify(output), replacements: 1 });
  });

  test('rejects explicit invalid capture references instead of treating them literally', () => {
    for (const [pattern, replacement] of [
      ['acct-[0-9]+', '$1'], ['(a)', '$2'], ['(?<prefix>a)', '$<missing>'],
      ['(?<prefix>a)', '$<toString>'], ['(a)', '$0'], ['(a)', '$01'],
    ]) {
      expect(previewRedactionJson('"a"', [resolved(rule(1, { type: 'regex', pattern }), replacement)]))
        .toEqual({ ok: false, error: 'invalid_rules' });
    }
  });

  test('leaves literal replacements unchanged and does not count identical expansions', () => {
    const replacement = '$1|$$|$&|$<prefix>';
    expect(previewRedactionJson('"secret"', [resolved(rule(1, { type: 'literal', pattern: 'secret' }), replacement)]))
      .toEqual({ ok: true, output: JSON.stringify(replacement), replacements: 1 });
    expect(previewRedactionJson('"acct-123"', [resolved(rule(1, { type: 'regex', pattern: '(acct)-([0-9]+)' }), '$1-$2')]))
      .toEqual({ ok: true, output: '"acct-123"', replacements: 0 });
  });

  test('rejects growth from repeated captures in preview and before forwarding', async () => {
    const actions = [resolved(rule(1, { type: 'regex', pattern: '(.+)' }), '$1'.repeat(1026))];
    const body = 'a'.repeat(1024);
    expect(previewRedactionJson(JSON.stringify(body), actions))
      .toEqual({ ok: false, error: 'redaction_output_too_large' });
    const { plugin, handler } = tapPlugin({ actions: [{ ruleId: id(1), replacement: '$1'.repeat(1026) }] });
    await initPlugin(plugin, catalog([rule(1, { type: 'regex', pattern: '(.+)' })]));
    expect(() => handler({ method: 'POST', body })).toThrow(
      expect.objectContaining({ status: 422, code: 'redaction_output_too_large' }),
    );
  });

  test('stats recorder marks incomplete on failed observation write and control returns 503 when unavailable', async () => {
    let fail = true;
    const batches: unknown[][] = [];
    const warn = mock();
    const recorder = createStatsRecorder({
      logger: { warn },
      storage: {
        invokeObservation: mock(async (_method: string, args: unknown[]) => {
          if (fail) throw new Error('rpc failed');
          batches.push(args);
        }),
      },
    } as unknown as PluginInitContext);

    recorder.record(2);
    await recorder.close();
    expect(warn).toHaveBeenCalledTimes(1);

    fail = false;
    recorder.record(0);
    await recorder.close();
    expect(batches).toEqual([[1, 0, 0, true]]);

    const adapter = createObservationAdapter({
      withDatabase: () => { throw new Error('db missing'); },
    } as never);
    await expect(adapter.record(-1, 0, 0, false)).rejects.toThrow('invalid_redaction_stats');

    const ctrl = redactionControl.createControl({
      signal: new AbortController().signal,
      storage: {},
    } as never);
    const res = await ctrl.api![0]!.invoke({
      signal: new AbortController().signal,
      requestSignal: new AbortController().signal,
    } as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'redaction_stats_unavailable' });
  });
});
