import type { LogEntry } from '../../../api/logs';

type MessageSource = { role?: string; streaming?: boolean };
type TextBlock = { type: 'text'; text: string };
type ReadingBlock = (TextBlock | { type: 'json'; value: unknown; label: string; metadata?: boolean }) & { source?: MessageSource };
type Direction = 'input' | 'output';
type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const cloudCode = /(?:^|\/)v1internal:(?:streamGenerateContent|generateContent)\/?$/;
const candidateIndex = (index: unknown): index is number =>
  typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < 64;
const envelopeFields = new Set(['role', 'type', 'status', 'id', 'object', 'model', 'stream', 'index', 'finishReason',
  'turnComplete', 'modelVersion', 'responseId', 'created_at', 'usage', 'usageMetadata', 'finish_reason']);

function sourceFor(value: unknown, key: string): MessageSource {
  if (key === 'system' || key === 'systemInstruction') return { role: 'system' };
  if (object(value) && typeof value.role === 'string' && value.role) return { role: value.role };
  return {};
}

// Only descend through protocol containers. A tool argument named `text` is not a message.
export function readingBlocks(value: unknown, direction: Direction, format: 'body' | 'ws' | 'sse', path = ''): ReadingBlock[] {
  const blocks: ReadingBlock[] = [];
  const streams = new Map<number | 'turn', MessageSource>();
  function json(value: unknown, label: string, metadata = false) {
    blocks.push({ type: 'json', value, label: object(value) && typeof value.type === 'string' ? value.type : label, metadata });
  }
  function visit(value: unknown, kind: 'root' | 'message' | 'part' | 'candidate' | 'turn', label: string) {
    if (typeof value === 'string') { blocks.push({ type: 'text', text: value }); return; }
    if (!object(value)) { json(value, label); return; }
    if (kind === 'part') {
      if (typeof value.text !== 'string' || value.thought === true ||
          (value.type !== undefined && !['input_text', 'output_text', 'text'].includes(String(value.type)))) {
        json(value, label);
      } else {
        const { text, type, ...attributes } = value;
        blocks.push({ type: 'text', text });
        if (Object.keys(attributes).length) json(attributes, 'JSON', Object.keys(attributes).length === 1
          && Array.isArray(attributes.annotations) && !attributes.annotations.length);
      }
      return;
    }
    if (kind === 'message' && value.type !== undefined && value.type !== 'message') { json(value, label); return; }
    const stream = format === 'ws' && label === 'serverContent' ? 'turn'
      : format === 'sse' && label === 'candidates' && candidateIndex(value.index) ? value.index
      : undefined;
    const chatTools = kind === 'message' && Array.isArray(value.tool_calls) && value.tool_calls.length > 0;
    const start = blocks.length;
    const extra: [string, unknown][] = [];
    function flush() {
      if (extra.length) {
        const metadata = extra.every(([key]) => envelopeFields.has(key));
        json(Object.fromEntries(extra.splice(0)), label, metadata);
      }
    }
    for (const [key, field] of Object.entries(value)) {
      if (chatTools && key === 'tool_calls' && Array.isArray(field)) {
        flush();
        for (const call of field) json(call, key);
        continue;
      }
      if (chatTools && key === 'content' && field === null) {
        flush();
        json({ content: null }, label, true);
        continue;
      }
      let child: Parameters<typeof visit>[1] | undefined;
      if (kind === 'root') {
        if (label === 'JSON' && cloudCode.test(path) && key === (direction === 'input' ? 'request' : 'response') && object(field)) {
          flush();
          visit(field, 'root', key);
          continue;
        }
        if (direction === 'input') {
          if (['instructions', 'system', 'systemInstruction', 'input', 'messages', 'contents'].includes(key)) child = key === 'system' ? 'part' : 'message';
          if (key === 'clientContent') child = 'turn';
        } else {
          if (key === 'output' || key === 'content') child = key === 'output' ? 'message' : 'part';
          if (key === 'choices' || key === 'candidates') child = 'candidate';
          if (key === 'serverContent') child = 'turn';
        }
      } else if (kind === 'turn' && ['turns', 'modelTurn'].includes(key)) child = 'message';
      else if (kind === 'candidate' && ['message', 'content'].includes(key)) child = 'message';
      else if (kind === 'message' && ['parts', 'content'].includes(key)) child = 'part';
      if (!child || (Array.isArray(field) && !field.length)) { extra.push([key, field]); continue; }
      flush();
      const shared = child === 'part' && kind === 'root' ? sourceFor(value, key) : undefined;
      for (const entry of Array.isArray(field) ? field : [field]) {
        const offset = blocks.length;
        visit(entry, child, key);
        // Each message gets its own identity, even for consecutive messages from the same role.
        let source = child === 'message' ? sourceFor(entry, key) : shared;
        if (source && stream !== undefined && (key === 'content' || key === 'modelTurn')) {
          const active = streams.get(stream);
          if (active && (!source.role || !active.role || active.role === source.role)) {
            active.role ??= source.role;
            source = active;
          } else {
            source.streaming = true;
            streams.set(stream, source);
          }
        }
        if (source) for (let i = offset; i < blocks.length; i++) blocks[i]!.source = source;
      }
    }
    flush();
    if (stream !== undefined && (value.finishReason || value.turnComplete || value.interrupted)) streams.delete(stream);
    if (blocks.length === start) json(value, label);
  }
  if (format === 'body') visit(value, 'root', 'JSON');
  else if (Array.isArray(value)) {
    // Keep event history available without mounting a JSON editor for every delta.
    const history: unknown[] = [];
    for (const frame of value) {
      const event = format === 'sse' ? frame.data : frame;
      const type = event.type ?? (format === 'sse' ? frame.event : undefined);
      if (type === 'response.completed' && object(event.response)) {
        const { response, ...metadata } = event;
        history.push(format === 'sse' ? { ...frame, data: metadata } : metadata);
        json(history.splice(0), 'response.completed', true);
        visit(response, 'root', 'response');
      } else if (typeof type === 'string' && type.startsWith('response.') && type !== 'response.create') {
        history.push(frame);
      } else {
        if (history.length) json(history.splice(0), 'JSON');
        if (format === 'sse') {
          const { data, ...envelope } = frame;
          json(envelope, frame.event, true);
        }
        visit(event, 'root', 'JSON');
      }
    }
    if (history.length) json(history, 'JSON');
  }
  if (blocks.length && blocks.every(block => block.type === 'json' && block.metadata)) {
    return [{ type: 'json', label: 'JSON', value }];
  }
  return blocks;
}

function toolInfo(value: unknown) {
  if (!object(value)) return;
  const call = value.type === 'function' && object(value.function) ? value.function :
    object(value.functionCall) ? value.functionCall :
    value.type === 'function_call' || value.type === 'tool_use' ? value : undefined;
  if (!call || typeof call.name !== 'string') return;
  let args = call.arguments ?? call.args ?? call.input;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* The original value remains available in the disclosure. */ }
  }
  const path = object(args) ? args.path ?? args.filePath : undefined;
  return { name: call.name, file: typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined, value };
}

export function readingSections(blocks: ReadingBlock[]) {
  type Message = { role: string; parts: ReadingBlock[]; tool?: ReturnType<typeof toolInfo> };
  const messages: Message[] = [];
  const bySource = new Map<MessageSource, Message>();
  const metadata: unknown[] = [];
  for (const block of blocks) {
    if (block.type === 'json' && block.metadata) {
      metadata.push(block.value);
      continue;
    }
    const tool = block.type === 'json' ? toolInfo(block.value) : undefined;
    const source = block.source;
    let message = source && bySource.get(source);
    if (tool || !message) {
      message = { role: source?.role ?? 'message', parts: [], tool };
      messages.push(message);
      if (source) {
        if (tool) bySource.delete(source);
        else bySource.set(source, message);
      }
    }
    const last = message.parts.at(-1);
    if (source?.streaming && last?.type === 'text' && block.type === 'text') {
      last.text += block.text;
    } else {
      message.parts.push(block.type === 'text' ? { type: 'text', text: block.text } : block);
    }
  }
  return { messages, metadata };
}

type Evidence = Pick<LogEntry, 'result' | 'observation' | 'transportType' | 'requireTerminal'> & { path?: string };

export function readingState(log: Evidence, direction: Direction, value: unknown, mediaType = '') {
  const { result, observation, transportType } = log;
  if (result.state === 'running' || observation === 'active') return 'pending';
  const ws = transportType === 'websocket';
  if (!ws && transportType !== 'http') return 'partial';
  if (direction === 'input' && !ws) return 'body';
  if (observation === 'lost') return 'partial';
  if (direction === 'output') {
    if (result.state === 'unconfirmed' || result.state === 'cancelled' || result.state === 'incomplete'
      || result.basis === 'transport' || (log.requireTerminal && result.basis !== 'protocol')) return 'partial';
  }
  const mime = mediaType.split(';')[0]?.trim().toLowerCase();
  const sse = !ws && (mime === 'text/event-stream' || (!mime && Array.isArray(value)
    && (log.requireTerminal || value.some(frame => object(frame) && 'event' in frame && 'data' in frame))));
  if (!ws && !sse) return 'body';
  if (observation !== 'complete' || !Array.isArray(value) || !value.length || !value.every(object)) return 'partial';
  if (direction === 'input') return 'ws';
  if (result.state !== 'succeeded' || result.basis !== 'protocol') return 'partial';
  let sequence: number | undefined;
  const unfinished = new Set<number>();
  for (const frame of value) {
    if (sse && (typeof frame.event !== 'string' || !object(frame.data))) return 'partial';
    const event = sse ? frame.data : frame;
    if (!object(event)) return 'partial';
    if (sse && frame.event !== 'message' && event.type !== undefined && frame.event !== event.type) return 'partial';
    if (sse) {
      const data = cloudCode.test(log.path ?? '') && object(event.response) ? event.response : event;
      if (Array.isArray(data.candidates)) {
        for (const candidate of data.candidates) {
          if (!object(candidate) || !candidateIndex(candidate.index)) return 'partial';
          if (candidate.finishReason === 'STOP') unfinished.delete(candidate.index);
          else if (candidate.finishReason) return 'partial';
          else unfinished.add(candidate.index);
        }
      }
    }
    const n = event.sequence_number;
    if (n !== undefined || sequence !== undefined) {
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n !== (sequence === undefined ? 0 : sequence + 1)) return 'partial';
      sequence = n;
    }
  }
  const last = value[value.length - 1]!;
  const end = sse ? last.data : last;
  if (!object(end)) return 'partial';
  const type = end.type ?? (sse ? last.event : undefined);
  const completed = type === 'response.completed' && object(end.response)
    && (end.response.status === undefined || end.response.status === 'completed') && Array.isArray(end.response.output);
  const turnComplete = object(end.serverContent) && end.serverContent.turnComplete === true;
  const gemini = sse && cloudCode.test(log.path ?? '') && object(end.response) ? end.response : end;
  const finished = Array.isArray(gemini.candidates) && gemini.candidates.length > 0
    && gemini.candidates.every(c => object(c) && c.finishReason === 'STOP');
  if (unfinished.size || (!completed && !turnComplete && !finished)) return 'partial';
  return sse ? 'sse' : 'ws';
}
