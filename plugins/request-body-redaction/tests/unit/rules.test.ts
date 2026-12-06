import { describe, expect, mock, test } from 'bun:test';
import { DataAdmissionError, type PluginHooks, type PluginInitContext } from '@jeffusion/bungee-core/plugin';
import RequestBodyRedactionPlugin from '../../server/index';
import { compileRedactionRules, MAX_REDACTION_FIELD_LENGTH, MAX_REDACTION_RULES, previewRedactionJson, validateRedactionRule } from '../../rules';
import { createStatsRecorder } from '../../server/stats';
import redactionControl, { createObservationAdapter } from '../../server/control';

type BeforeRequestHandler = (context: { method: string; body: unknown }) => Promise<unknown> | unknown;

function tapPlugin(options?: { rules?: unknown }) {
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

describe('request-body-redaction rules & plugin', () => {
  test('validates and compiles literal and regex rules with bounds', () => {
    expect(validateRedactionRule({ type: 'literal', pattern: 'secret' })).toBeNull();
    expect(validateRedactionRule({ type: 'regex', pattern: '(?i)acct-[0-9]+', replacement: '$1' })).toBeNull();
    expect(validateRedactionRule(null)).toBe('invalidRule');
    expect(validateRedactionRule([])).toBe('invalidRule');
    expect(validateRedactionRule({ type: 'literal', pattern: 'a', extra: true })).toBe('invalidRule');
    expect(validateRedactionRule({ type: 'glob', pattern: 'a' })).toBe('invalidType');
    expect(validateRedactionRule({ type: 'literal', pattern: '' })).toBe('invalidPattern');
    expect(validateRedactionRule({ type: 'literal', pattern: 'x'.repeat(MAX_REDACTION_FIELD_LENGTH + 1) })).toBe('invalidPattern');
    expect(validateRedactionRule({ type: 'regex', pattern: '(' })).toBe('invalidPattern');
    expect(validateRedactionRule({ type: 'literal', pattern: 'x', replacement: 123 })).toBe('invalidReplacement');
    expect(validateRedactionRule({ type: 'literal', pattern: 'x', replacement: 'r'.repeat(MAX_REDACTION_FIELD_LENGTH + 1) })).toBe('invalidReplacement');

    expect(compileRedactionRules([])).toBeNull();
    expect(compileRedactionRules('not-array')).toBeNull();
    expect(compileRedactionRules(Array.from({ length: MAX_REDACTION_RULES + 1 }, () => ({ type: 'literal', pattern: 'a' })))).toBeNull();
    expect(compileRedactionRules([{ type: 'literal', pattern: 'ok' }, { type: 'regex', pattern: '(' }])).toBeNull();
    expect(compileRedactionRules([{ type: 'literal', pattern: 'ok' }])).toHaveLength(1);
  });

  test('redacts nested strings including __proto__, preserves non-strings, and tracks replacements', async () => {
    const invocations: unknown[][] = [];
    const { plugin, handler } = tapPlugin({
      rules: [
        { type: 'literal', pattern: 'case.sensitive' },
        { type: 'regex', pattern: '(?i)acct-[0-9]+', replacement: '$1' },
        { type: 'literal', pattern: '[REDACTED] remove-me', replacement: '' },
      ],
    });
    await plugin.init({
      logger: { warn: mock() },
      storage: { invokeObservation: mock(async (_fn: string, args: unknown[]) => { invocations.push(args); }) },
    } as unknown as PluginInitContext);

    expect(plugin.bodyRequirements({ method: 'POST' } as never)).toEqual({ request: 'json-write' });
    expect(plugin.bodyRequirements({ method: 'GET' } as never)).toEqual({ request: 'none' });

    const body = JSON.parse(
      '{"model":"local-test","messages":[{"role":"user","content":"🔒 case.sensitive case.sensitive Acct-123 acct-456"}],"metadata":{"case.sensitive":[7,true,null,"case.sensitive remove-me","caseXsensitive","Case.sensitive"],"__proto__":"case.sensitive"}}',
    );
    const result = await handler({ method: 'POST', body }) as { body: Record<string, unknown> };
    expect(result.body).toEqual(JSON.parse(
      '{"model":"local-test","messages":[{"role":"user","content":"🔒 [REDACTED] [REDACTED] $1 $1"}],"metadata":{"case.sensitive":[7,true,null,"","caseXsensitive","Case.sensitive"],"__proto__":"[REDACTED]"}}',
    ));

    // Unmatched body counts as processed without counting as redacted, and GET/HEAD skip hooks.
    await handler({ method: 'POST', body: { text: 'public' } });
    expect(await handler({ method: 'GET', body: 'case.sensitive' })).toEqual({ method: 'GET', body: 'case.sensitive' });
    // String root body is also redacted.
    expect(await handler({ method: 'PUT', body: 'case.sensitive' })).toEqual({ method: 'PUT', body: '[REDACTED]' });

    await plugin.onDestroy();
    const totals = invocations.reduce(
      ([p, r, rep], [dp, dr, drep]) => [p + Number(dp), r + Number(dr), rep + Number(drep)],
      [0, 0, 0],
    );
    expect(totals).toEqual([3, 2, 8]);
  });

  test('enforces invalid rules 503, GET/HEAD skip even when invalid, and expansion budget 422', async () => {
    const invalid = tapPlugin({ rules: [{ type: 'regex', pattern: '(' }] });
    expect(invalid.plugin.bodyRequirements({ method: 'POST' } as never)).toEqual({ request: 'none' });
    expect(await invalid.handler({ method: 'HEAD', body: 'ok' })).toEqual({ method: 'HEAD', body: 'ok' });
    expect(() => invalid.handler({ method: 'POST', body: { text: 'a' } })).toThrow(DataAdmissionError);
    try {
      await invalid.handler({ method: 'POST', body: { text: 'a' } });
    } catch (error) {
      expect(error).toMatchObject({ status: 503, code: 'invalid_redaction_rules' });
    }

    const huge = tapPlugin({ rules: [{ type: 'literal', pattern: 'a', replacement: 'x'.repeat(2048) }] });
    try {
      await huge.handler({ method: 'POST', body: 'a'.repeat(600) });
      throw new Error('expected expansion cap failure');
    } catch (error) {
      expect(error).toMatchObject({ status: 422, code: 'redaction_output_too_large' });
    }
  });

  test('previews cascading rules on parsed JSON and reports failures without output', () => {
    const rules = [
      { type: 'literal', pattern: 'secret' },
      { type: 'regex', pattern: '(acct)-[0-9]+', replacement: '$1' },
      { type: 'literal', pattern: '[REDACTED] ', replacement: '' },
    ];
    expect(previewRedactionJson('{"secret":["secret acct-123",true]}', rules)).toEqual({
      ok: true, output: JSON.stringify({ secret: ['$1', true] }, null, 2), replacements: 3,
    });
    expect(previewRedactionJson('{', rules)).toEqual({ ok: false, error: 'invalid_json' });
    expect(previewRedactionJson('null', [{ type: 'regex', pattern: '(' }])).toEqual({ ok: false, error: 'invalid_rules' });
    expect(previewRedactionJson(JSON.stringify('a'.repeat(600)), [{ type: 'literal', pattern: 'a', replacement: 'x'.repeat(2048) }]))
      .toEqual({ ok: false, error: 'redaction_output_too_large' });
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
