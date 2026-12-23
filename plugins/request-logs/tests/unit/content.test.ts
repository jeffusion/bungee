import { describe, expect, test } from 'bun:test';
import type { RequestLogContentContribution, RequestLogContentSink, RequestLogRecords, RequestLogWebSocketBodies, WebSocketMessageView } from '@jeffusion/bungee-core/plugin';
import { geminiIncremental, projectResponses, projectGemini } from '../../server/protocols/content';
import { responses } from '../../server/protocols/responses';
import { gemini } from '../../server/protocols/gemini';
import { json } from '../../server/body-parsers';
import { streamBodyParser } from '../../server/protocols';

describe('规范内容贡献', () => {
  test('Responses 仅跳过已确认归属后的无冲突异 ID 完整终态，其他 mismatch 拒绝 native', async () => {
    const opening = { type: 'response.created', response: { object: 'response', id: 'A', status: 'in_progress' } };
    const foreign = { type: 'response.completed', response: { object: 'response', id: 'B', status: 'completed' } };
    const terminal = { type: 'response.failed', response: { object: 'response', id: 'A', status: 'failed' } };
    for (const [value, event, classification] of [
      [foreign, undefined, 'foreign-terminal'],
      [{ ...foreign, response_id: 'C' }, undefined, 'invalid'],
      [foreign, 'response.failed', 'invalid'],
      [{ ...foreign, delta: '片段' }, undefined, 'invalid'],
      [{ ...foreign, response: { ...foreign.response, status: 'failed' } }, undefined, 'invalid'],
      [{ ...foreign, response: { object: 'response', id: 'B' } }, undefined, 'invalid'],
      [{ ...foreign, response_id: 'B', response: { object: 'response', status: 'completed' } }, undefined, 'invalid'],
    ] as const) {
      const context = { transportType: 'http' as const, method: 'POST', path: '/codex/aliased' };
      const decoder = responses.http(context, true);
      expect(decoder.matches(foreign, undefined, false)).toBe('accepted');
      const owned = responses.http(context, true);
      expect(owned.matches(opening, undefined, false)).toBe('accepted');
      expect(owned.matches(value, event, true)).toBe(classification);
      expect(owned.matches(terminal, undefined, true)).toBe('accepted');
      expect(owned.observe(terminal, undefined)).toEqual({ state: 'failed', code: 'upstream_protocol_error' });
      const parser = streamBodyParser({ ...context, stage: 'client-response', contentType: 'text/event-stream' })!;
      const parts: RequestLogContentContribution[] = [];
      let discarded = false;
      let native = '';
      for await (const chunk of parser.stream({
        projectionByteLimit: 65536,
        discardNative() { discarded = true; },
        project(_direction, contributions) { parts.push(...contributions); },
        async *textChunks() {},
        async *events() {
          yield { json: opening, data: JSON.stringify(opening) };
          yield { json: value, event, data: JSON.stringify(value) };
          yield { json: terminal, data: JSON.stringify(terminal) };
        },
      })) native += chunk;
      expect(discarded).toBe(classification === 'invalid');
      expect(JSON.parse(native)).toEqual([
        { event: 'message', data: opening }, { event: 'message', data: terminal },
      ]);
      expect(JSON.stringify(parts)).not.toContain('"id":"B"');
    }
  });

  test('SSE 在首个增量输出前拒绝原生，后续 canonical 与终态继续投影', async () => {
    for (const [path, frames] of [
      ['/responses', [
        { type: 'response.created', response: { object: 'response', id: 'r', status: 'in_progress' } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '你' },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '好' },
        { type: 'response.completed', response: { object: 'response', id: 'r', status: 'completed' } },
      ]],
      ['/models/test:streamGenerateContent', [
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '你' }] } }] },
        { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '好' }] } }] },
        { candidates: [{ index: 0, finishReason: 'STOP' }] },
      ]],
    ] as const) {
      for (const unknown of [false, true]) {
      const parser = streamBodyParser({ transportType: 'http', method: 'POST', path, stage: 'client-response', contentType: 'text/event-stream' })!;
      const parts: RequestLogContentContribution[] = [];
      let discarded = false;
      for await (const chunk of parser.stream({
        projectionByteLimit: 65536,
        discardNative() { discarded = true; },
        project(_direction, contributions) { parts.push(...contributions); },
        async *textChunks() {},
        async *events() {
          if (unknown) yield { json: { unknown: {} }, data: '{"unknown":{}}' };
          for (const value of frames) yield { json: value, data: JSON.stringify(value) };
          yield { data: '{"incomplete":', truncated: true };
          yield { data: 'malformed' };
        },
      })) {
        if (unknown) expect(discarded).toBe(true);
        expect(chunk).not.toContain('"unknown"');
        if (chunk.includes('delta') || chunk.includes('"parts"')) expect(discarded).toBe(true);
      }
      expect(parts.map(value => value.part).filter(part => part.type === 'text').map(part => part.text)).toEqual(['你', '好']);
      }
    }
  });

  test.each(['completed', 'interrupted'] as const)('托管 Responses 保留终态候选直到 settled（%s）', async terminal => {
    const observer = responses.websocket({ transportType: 'websocket', method: 'GET', path: '/responses', webSocketMode: 'responses' })!;
    const finished: Array<Parameters<RequestLogRecords['finish']>> = [];
    const records: RequestLogRecords = { async start() { return 'operation'; }, finish(...args) { finished.push(args); } };
    const deliver = async (direction: 'client' | 'upstream', value: unknown, extra = {}) => {
      const message: WebSocketMessageView = { kind: 'text', byteLength: JSON.stringify(value).length, json() { return value; } };
      await observer.prepareWebSocket?.({ kind: 'websocket', direction, message, timestamp: 1, relatedOperationId: 'hosted', ...extra })?.(records);
    };
    await deliver('client', { type: 'response.create', input: 'hello' });
    const status = terminal === 'interrupted' ? 'incomplete' : terminal;
    await deliver('upstream', { type: `response.${status}`, response: { object: 'response', id: 'response', status,
      ...(terminal === 'interrupted' && { incomplete_details: { reason: terminal } }) } });
    const expected = [['operation', terminal === 'interrupted' ? { state: 'cancelled', code: terminal } : { state: 'succeeded' }]];
    expect(finished).toEqual(expected);
    await deliver('upstream', { type: 'error' }, { hostedErrorOutcome: 'failed' });
    await deliver('client', { type: 'response.cancel' });
    await deliver('upstream', { type: 'error' }, { hostedErrorOutcome: 'cancelled' });
    expect(finished).toEqual(expected);
    await deliver('upstream', {}, { settled: true });
    expect(finished.at(-1)).toEqual(['operation', undefined]);
  });

  test('HTTP 协议投影使用宿主 UTF-8 预算，超限与零预算不截断原生', async () => {
    const native = '{"input":"你好"}';
    const bytes = Buffer.byteLength(native, 'utf8');
    for (const limit of [0, bytes - 1, bytes]) {
      const parts: RequestLogContentContribution[] = [];
      const projections: string[] = [];
      const parser = json({ transportType: 'http', method: 'POST', path: '/responses', stage: 'original-request', contentType: 'application/json' });
      let raw = '';
      for await (const part of parser.stream({
        projectionByteLimit: limit,
        discardNative() {},
        project(_direction, contributions, projection) { parts.push(...contributions); projections.push(projection); },
        async *textChunks() { yield '{"input":"'; yield '你好'; yield '"}'; },
        async *events() {},
      })) raw += part;
      expect(raw).toBe(native);
      if (limit < bytes) {
        expect(parts).toEqual([]);
        expect(projections).toEqual(['partial']);
      } else {
        expect(parts.map(value => value.part)).toEqual([{ type: 'text', group: 'input', text: '你好' }]);
        expect(projections).not.toContain('partial');
      }
    }
  });

  test('普通大 JSON 原生流逐块输出，不依赖完整对象解析', async () => {
    const parser = json({ transportType: 'http', method: 'POST', path: '/ordinary', stage: 'client-response', contentType: 'application/json' });
    let read = 0;
    const stream = parser.stream({
      projectionByteLimit: 0,
      discardNative() {},
      project() {},
      async *textChunks() {
        read++;
        yield '{"text":"';
        for (let index = 0; index < 576; index++) { read++; yield 'x'.repeat(65536); }
        read++;
        yield '"}';
      },
      async *events() {},
    });
    const first = await stream.next();
    expect(first.value).toBe('{"text":"');
    expect(read).toBe(1);
    let bytes = first.value!.length;
    for await (const part of stream) bytes += part.length;
    expect(bytes).toBe(36 * 1024 * 1024 + 11);
  });

  test('Gemini systemInstruction 与用户 turn 独立分组', () => {
    const parts: RequestLogContentContribution[] = [];
    projectGemini({ project(_direction, contributions) { parts.push(...contributions); } }, 'input', {
      systemInstruction: { parts: [{ text: '系统指令' }] },
      contents: [{ parts: [{ text: '用户问题' }] }],
    });
    expect(parts.map(value => value.part)).toEqual([
      { type: 'text', group: 'system-instruction/part/0', text: '系统指令' },
      { type: 'text', group: 'turn/0/part/0', text: '用户问题' },
    ]);
  });

  test('Live metadata 不重复携带 realtime text 或 modelTurn，工具增量不走 JSON fallback', () => {
    const parts: RequestLogContentContribution[] = [];
    const projections: string[] = [];
    const sink: RequestLogContentSink = { project(_direction, contributions, projection) { parts.push(...contributions); projections.push(projection); } };
    projectGemini(sink, 'input', { realtimeInput: { text: '输入片段', audioStreamEnd: true } });
    projectGemini(sink, 'output', {
      serverContent: { modelTurn: { parts: [{ text: '输出片段' }, { functionCall: { args: { value: '片段' } } }] }, usage: { count: 1 } },
    }, true);
    projectGemini(sink, 'output', { toolCall: { functionCalls: [{ args: { value: '片段' } }] } }, true);
    expect(parts.map(value => value.part)).toEqual([
      { type: 'text', group: 'realtime/text', text: '输入片段' },
      { type: 'json', group: 'realtime', value: { audioStreamEnd: true } },
      { type: 'text', group: 'model/part/0', text: '输出片段' },
      { type: 'json', group: 'server-metadata', value: { usage: { count: 1 } } },
    ]);
    expect(projections.filter(value => value === 'partial')).toHaveLength(4);
  });

  test('Live 未知输入不落 raw fallback，完整 turns 与 toolResponse 保留证据', () => {
    const parts: RequestLogContentContribution[] = [];
    const projections: string[] = [];
    const sink: RequestLogContentSink = { project(_direction, contributions, projection) { parts.push(...contributions); projections.push(projection); } };
    for (const value of [
      { realtimeInput: {} },
      { realtimeInput: { nested: { delta: '片段' } } },
      { realtimeInput: { parts: [] } },
      { clientContent: { parts: [] } },
      { unknown: { text: '片段' } },
      null,
    ]) {
      const before = projections.length;
      projectGemini(sink, 'input', value, true);
      expect(projections.slice(before)).toContain('partial');
      expect(parts).toEqual([]);
    }
    const turns = { clientContent: { turns: [{ parts: [{ text: '完整输入' }] }], turnComplete: true } };
    const tools = { toolResponse: { functionResponses: [{ id: 'call', response: { text: '完整结果' } }] } };
    expect(geminiIncremental(turns)).toBe(false);
    expect(geminiIncremental(tools)).toBe(false);
    projectGemini(sink, 'input', turns, true);
    projectGemini(sink, 'input', tools, true);
    expect(parts.map(value => value.part)).toEqual([
      { type: 'text', group: 'turn/0/part/0', text: '完整输入' },
      { type: 'json', group: 'tool-response', value: tools.toolResponse },
    ]);
  });

  test('Responses 负索引与工具增量不通过 JSON fallback 保存', () => {
    const parts: RequestLogContentContribution[] = [];
    const projections: string[] = [];
    const sink: RequestLogContentSink = { project(_direction, contributions, projection) { parts.push(...contributions); projections.push(projection); } };
    for (const value of [
      { type: 'response.output_text.delta', output_index: -1, content_index: 0, delta: 'x' },
      { type: 'response.content_part.done', output_index: 0, content_index: -1, part: { type: 'output_text', text: 'x' } },
      { type: 'response.output_item.done', output_index: -1, item: { type: 'message', content: [] } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"secret":' },
      { type: 'response.extension', payload: { delta: 'secret' } },
    ]) projectResponses(sink, 'output', value);
    expect(parts).toEqual([]);
    expect(projections.filter(value => value === 'partial')).toHaveLength(5);
  });

  test('Live 原生输入首帧不重复，增量不进入追加队列，规范内容按轮归属', async () => {
    const observer = gemini.websocket({ transportType: 'websocket', method: 'GET', path: '/bidiGenerateContent' })!;
    const native: Array<[string, unknown]> = [];
    const rejected: Array<[string, unknown]> = [];
    const captures: RequestLogContentContribution[][] = [];
    const bodies: RequestLogWebSocketBodies = { start(message) {
      native.push(['input', message.json()]);
      const contributions: RequestLogContentContribution[] = [];
      captures.push(contributions);
      return {
        append(direction, next) { native.push([direction, next.json()]); },
        project(_direction, parts) { contributions.push(...parts); },
        discardNative(direction, frame) { rejected.push([direction, frame?.json()]); }, discardRequest() {}, discardResponse() {}, discard() {},
      };
    } };
    const records: RequestLogRecords = { async start() { return 'turn'; }, finish() {} };
    const deliver = async (direction: 'client' | 'upstream', value: unknown) => {
      const message: WebSocketMessageView = { kind: 'text', byteLength: JSON.stringify(value).length, json() { return value; } };
      await observer.prepareWebSocket?.({ kind: 'websocket', direction, message, timestamp: 1 }, bodies)?.(records);
    };
    await deliver('client', { setup: { model: 'models/test' } });
    await deliver('upstream', { setupComplete: {} });
    const first = { clientContent: { turns: [{ parts: [{ text: '你' }] }] } };
    const second = { clientContent: { turns: [{ parts: [{ text: '好' }] }], turnComplete: true } };
    const output = { serverContent: { modelTurn: { parts: [{ text: '回答' }] }, turnComplete: true } };
    await deliver('client', first);
    await deliver('client', second);
    const realtimeFirst = { realtimeInput: { text: 'Bearer ' } };
    const realtimeSecond = { realtimeInput: { text: 'secret' } };
    await deliver('client', realtimeFirst);
    await deliver('client', realtimeSecond);
    await deliver('upstream', output);
    await deliver('upstream', { serverContent: { modelTurn: { parts: [{ text: '迟到' }] } } });
    expect(native).toEqual([['input', first], ['input', second]]);
    expect(rejected).toEqual([['input', realtimeFirst], ['input', realtimeSecond], ['output', output]]);
    expect(captures[0]!.slice(0, 2).map(value => value.part.group)).toEqual([
      'message/0/turn/0/part/0', 'message/1/turn/0/part/0',
    ]);
    await deliver('client', { realtimeInput: { text: '下一' } });
    await deliver('client', { realtimeInput: { text: '轮' } });
    const toolResponse = { functionResponses: [{ id: 'call', response: { text: '完整结果' } }] };
    await deliver('client', { toolResponse });
    await deliver('upstream', output);
    expect(captures).toHaveLength(2);
    expect(captures[1]).toContainEqual({
      mode: 'append', part: { type: 'json', group: 'message/2/tool-response', value: toolResponse },
    });
    expect(captures.map(parts => parts.filter(value => value.part.group === 'realtime/text'))).toEqual([
      [
        { mode: 'append', part: { type: 'text', group: 'realtime/text', text: 'Bearer ' } },
        { mode: 'append', part: { type: 'text', group: 'realtime/text', text: 'secret' } },
      ],
      [
        { mode: 'append', part: { type: 'text', group: 'realtime/text', text: '下一' } },
        { mode: 'append', part: { type: 'text', group: 'realtime/text', text: '轮' } },
      ],
    ]);
  });

  test('Live 不采集正文仍等待 turnComplete，interrupted 不变成成功', async () => {
    const observer = gemini.websocket({ transportType: 'websocket', method: 'GET', path: '/bidiGenerateContent' })!;
    const finished: Array<Parameters<RequestLogRecords['finish']>> = [];
    const records: RequestLogRecords = { async start() { return 'turn'; }, finish(...args) { finished.push(args); } };
    const deliver = async (direction: 'client' | 'upstream', value: unknown) => {
      const message: WebSocketMessageView = { kind: 'text', byteLength: JSON.stringify(value).length, json() { return value; } };
      await observer.prepareWebSocket?.({ kind: 'websocket', direction, message, timestamp: 1 })?.(records);
    };
    await deliver('client', { setup: { model: 'models/test' } });
    await deliver('upstream', { setupComplete: {} });
    await deliver('client', { clientContent: { turnComplete: true } });
    await deliver('upstream', { serverContent: { generationComplete: true } });
    expect(finished).toEqual([]);
    await deliver('upstream', { serverContent: { turnComplete: true } });
    expect(finished).toEqual([['turn', { state: 'succeeded' }]]);
    await deliver('client', { clientContent: { turnComplete: true } });
    await deliver('upstream', { serverContent: { interrupted: true } });
    expect(finished).toHaveLength(1);
    await deliver('upstream', { serverContent: { turnComplete: true } });
    expect(finished.at(-1)).toEqual(['turn', { state: 'cancelled' }]);
  });

  test('Gemini 单候选流可省略索引，归属不明时保留明确失败与部分完成', () => {
    const context = { transportType: 'http' as const, method: 'POST', path: '/models/test:streamGenerateContent' };
    const cloudCode = { ...context, path: '/agy/v1internal:streamGenerateContent' };
    const content = { candidates: [{ content: { role: 'model' } }] };
    const stop = { candidates: [{ finishReason: 'STOP' }] };
    for (const [generationConfig, conflictingFrame, expected] of [
      [undefined, undefined, { state: 'succeeded' }],
      [{ candidateCount: 1 }, undefined, { state: 'succeeded' }],
      [{ candidateCount: 2 }, undefined, undefined],
      [{ candidateCount: 1 }, { candidates: [{ index: 1, finishReason: 'STOP' }] }, undefined],
    ] as const) {
      const observer = gemini.http(cloudCode, true, { request: { contents: [], generationConfig } });
      observer.observe({ response: content }, undefined);
      expect(observer.end?.()).toBeUndefined();
      observer.observe({ response: stop }, undefined);
      if (conflictingFrame) observer.observe({ response: conflictingFrame }, undefined);
      expect(observer.end?.()).toEqual(expected);
    }
    const unknown = gemini.http(context, true);
    unknown.observe(stop, undefined);
    expect(unknown.end?.()).toBeUndefined();
    const incomplete = gemini.http(context, true);
    incomplete.observe({ candidates: [{ index: 0, content: { role: 'model' } }, { index: 1, finishReason: 'MAX_TOKENS' }] }, undefined);
    expect(incomplete.end?.()).toEqual({ state: 'incomplete', code: 'MAX_TOKENS' });
    const failed = gemini.http(context, true);
    failed.observe({ candidates: [{ finishReason: 'SAFETY' }, { index: 0, finishReason: 'STOP' }] }, undefined);
    expect(failed.end?.()).toEqual({ state: 'failed', code: 'SAFETY' });
  });

  test('Responses delta 与最终快照指向同组，输出项不混合', () => {
    const parts: RequestLogContentContribution[] = [];
    const sink: RequestLogContentSink = { project(_direction, contributions) { parts.push(...contributions); } };
    projectResponses(sink, 'output', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '你' });
    projectResponses(sink, 'output', { type: 'response.output_text.done', output_index: 0, content_index: 0, text: '你好' });
    projectResponses(sink, 'output', { output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }, { type: 'message', content: [{ type: 'output_text', text: '另一项' }] }] });
    expect(parts.map(part => [part.mode, part.part.group])).toEqual([
      ['append', 'output/0/part/0'], ['replace', 'output/0/part/0'], ['replace', 'output/0/part/0'], ['replace', 'output/1/part/0'],
    ]);
  });

  test('Gemini 增量仅投影可靠文本和独立多模态，不保留思考与未知归属 JSON', () => {
    const parts: RequestLogContentContribution[] = [];
    const projections: string[] = [];
    const sink: RequestLogContentSink = { project(_direction, contributions, projection) { parts.push(...contributions); projections.push(projection); } };
    projectGemini(sink, 'output', { candidates: [
      { index: 0, content: { parts: [{ text: '答案' }, { text: '推理', thought: true }] } },
      { index: 1, content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] } },
    ] }, true);
    expect(parts.map(part => [part.part.type, part.part.group])).toEqual([
      ['text', 'candidate/0/part/0'], ['json', 'candidate/1/part/0'],
    ]);
    expect(projections).toEqual(['complete', 'complete', 'partial', 'partial']);

    const unattributed = { content: { parts: [{ text: '未知归属' }] } };
    projectGemini(sink, 'output', { candidates: [
      { index: 1, content: { parts: [{ text: '另一候选' }] } }, unattributed,
    ] }, true);
    expect(parts.at(-1)?.part).toMatchObject({ type: 'text', group: 'candidate/1/part/0', text: '另一候选' });
    expect(parts).toHaveLength(3);
    expect(projections.at(-1)).toBe('partial');
  });

  test('Responses 只接受协议显式终态，成功不使用 completed 主状态', () => {
    const decoder = responses.http({ transportType: 'http', method: 'POST', path: '/responses' }, false);
    expect(decoder.observe({ object: 'response', status: 'completed' }, undefined)).toEqual({ state: 'succeeded' });
    expect(decoder.observe({ object: 'response', status: 'in_progress' }, undefined)).toBeUndefined();
    const streaming = responses.http({ transportType: 'http', method: 'POST', path: '/responses' }, true);
    expect(streaming.observe({ type: 'response.completed', response: { status: 'completed' } }, undefined)).toEqual({ state: 'succeeded' });
    expect(streaming.observe({ type: 'response.failed', response: { status: 'failed' } }, undefined)).toEqual({ state: 'failed', code: 'upstream_protocol_error' });
    for (const reason of [undefined, 'max_output_tokens', 'interrupted']) {
      const response = { object: 'response', id: 'response', status: 'incomplete', ...(reason && { incomplete_details: { reason } }) };
      const expected = reason === 'interrupted' ? { state: 'cancelled', code: reason } : { state: 'incomplete', code: 'incomplete' };
      expect(decoder.observe(response, undefined)).toEqual(expected);
      expect(streaming.observe({ type: 'response.incomplete', response }, undefined)).toEqual(expected);
    }
  });
});
