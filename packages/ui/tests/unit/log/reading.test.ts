import { expect, test } from 'bun:test';
import { readingBlocks, readingSections, readingState } from '../../../src/components/domain/log/reading';

const log = { transportType: 'http', result: { state: 'succeeded', basis: 'protocol' }, observation: 'complete' } as const;
const terminal = { event: 'response.completed', data: { response: { output: [] } } };

test('reads through large input and keeps tools, unknown values and text annotations in order', () => {
  const text = 'x'.repeat(70000) + 'end';
  const tool = { type: 'function_call', text: 'argument' };
  const image = { type: 'input_image', image_url: 'about:blank' };
  const body = { input: [text, tool, { content: [image, { type: 'input_text', text: 'tail', annotations: [] }] }], extra: false };
  expect(readingBlocks(body, 'input', 'body').map(b => b.type === 'text' ? b.text : b.value))
    .toEqual([text, tool, image, 'tail', { annotations: [] }, { extra: false }]);
});

test('keeps roles, mixed message parts and tool calls separate without inferring speakers', () => {
  const call = { type: 'function_call', name: 'read', arguments: '{"path":"src/app.ts"}' };
  const body = { input: [
    { role: 'user', content: ['a', { type: 'input_image' }, 'b'] },
    { role: 'user', content: 'c' }, call, { content: 'assistant: literal text' },
  ] };
  const { messages } = readingSections(readingBlocks(body, 'input', 'body'));
  expect(messages.map(m => [m.role, m.parts.length])).toEqual([['user', 3], ['user', 1], ['message', 1], ['message', 1]]);
  expect(messages[2]?.tool).toEqual({ name: 'read', file: 'app.ts', value: call });
});

test('uses the event name when type is omitted, without interpreting normal JSON as SSE', () => {
  expect(readingState(log, 'output', [terminal], 'text/event-stream')).toBe('sse');
  expect(readingState(log, 'output', [terminal], 'application/json')).toBe('body');
  expect(readingState(log, 'output', [{}, terminal], 'text/event-stream')).toBe('partial');
  expect(readingState(log, 'output', [{ event: 'response.created', data: {} }], 'text/event-stream')).toBe('partial');
  expect(readingState({ ...log, observation: 'lost' }, 'output', {})).toBe('partial');
  expect(readingState({ ...log, observation: 'active' }, 'output', [])).toBe('pending');
  const failed = { ...log, requireTerminal: true, result: { state: 'failed', basis: 'protocol' } } as const;
  const error = [{ event: 'response.failed', data: { type: 'response.failed', response: { status: 'failed' } } }];
  expect(readingState(failed, 'output', error)).toBe('partial');
  expect(readingState(failed, 'output', error, 'application/json')).toBe('body');
});

test('unwraps Cloud Code only at the matching endpoint, preserving the terminal frame', () => {
  const path = '/agy/v1internal:streamGenerateContent';
  const frames = [{ event: 'message', data: { response: { candidates: [
    { index: 0, content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' },
  ] } } }];
  expect(readingState(log, 'output', frames, 'text/event-stream')).toBe('partial');
  expect(readingState({ ...log, path }, 'output', frames, 'text/event-stream')).toBe('sse');
  const { messages, metadata } = readingSections(readingBlocks(frames, 'output', 'sse', path));
  expect(messages).toEqual([{ role: 'message', parts: [{ type: 'text', text: 'answer' }] }]);
  expect(metadata).toEqual([{ event: 'message' }, { index: 0 }, { finishReason: 'STOP' }]);
  expect(frames[0]?.data.response.candidates[0]?.finishReason).toBe('STOP');
});

test('assembles interleaved Gemini candidates and keeps completed Live turns separate', () => {
  const content = (text: string) => ({ role: 'model', parts: [{ text }] });
  const frames = ['hel', 'lo'].map((text, i) => ({ event: 'message', data: { candidates: [
    { index: 0, content: content(text), ...(i ? { finishReason: 'STOP' } : {}) },
    { index: 1, content: content(i ? 'b' : 'a'), ...(i ? { finishReason: 'STOP' } : {}) },
  ] } }));
  const { messages } = readingSections(readingBlocks(frames, 'output', 'sse'));
  expect(messages.map(m => m.parts)).toEqual([[{ type: 'text', text: 'hello' }], [{ type: 'text', text: 'ab' }]]);
  expect(readingState(log, 'output', frames, 'text/event-stream')).toBe('sse');
  const unindexed = ['a', 'b'].map(text => ({ event: 'message', data: { candidates: [{ content: content(text) }] } }));
  expect(readingState(log, 'output', [...unindexed, frames[1]], 'text/event-stream')).toBe('partial');
  expect(readingSections(readingBlocks(unindexed, 'output', 'sse')).messages).toHaveLength(2);
  const missingStop = { event: 'message', data: { candidates: [{ index: 1, finishReason: 'STOP' }] } };
  expect(readingState(log, 'output', [frames[0], missingStop], 'text/event-stream')).toBe('partial');
  const live = ['hel', 'lo', 'next'].map((text, i) => ({ serverContent: { modelTurn: content(text), turnComplete: i > 0 } }));
  expect(readingSections(readingBlocks(live, 'output', 'ws')).messages.map(m => m.parts))
    .toEqual([[{ type: 'text', text: 'hello' }], [{ type: 'text', text: 'next' }]]);
});

test('keeps each Chat tool call intact and never hides a metadata-only JSON body', () => {
  const calls = ['read', 'list'].map(name => ({ id: name, type: 'function', function: { name, arguments: '{}' } }));
  const chat = { choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }] };
  const { messages } = readingSections(readingBlocks(chat, 'output', 'body'));
  expect(messages.map(m => m.tool?.value)).toEqual(calls);
  const ordinary = { status: 'ok', model: 'x' };
  expect(readingSections(readingBlocks(ordinary, 'output', 'body')).messages[0]?.parts)
    .toEqual([{ type: 'json', label: 'JSON', value: ordinary }]);
  const policy = { systemInstruction: { role: 'user', parts: [{ text: 'policy' }] } };
  expect(readingSections(readingBlocks(policy, 'input', 'body')).messages[0]?.role).toBe('system');
});

test('WebSocket requires a terminal message without numbered gaps', () => {
  const ws = { ...log, transportType: 'websocket' } as const;
  const start = { type: 'response.created', sequence_number: 0 };
  const end = { ...terminal.data, type: terminal.event };
  expect(readingState(ws, 'output', [start, { ...end, sequence_number: 1 }])).toBe('ws');
  expect(readingState(ws, 'output', [start, { ...end, sequence_number: 2 }])).toBe('partial');
  expect(readingState(ws, 'output', [terminal])).toBe('partial');
});
