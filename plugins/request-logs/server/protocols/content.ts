import type { JsonValue, RequestLogContentSink, RequestLogContentDirection } from '@jeffusion/bungee-core/plugin';
import { object } from './contracts';

function index(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function responsesIncremental(value: unknown): boolean {
  const body = object(value);
  if (!body) return false;
  return (typeof body.type === 'string' && body.type.endsWith('.delta'))
    || Object.entries(body).some(([key, value]) => key === 'delta'
      || (Array.isArray(value) ? value.some(responsesIncremental) : responsesIncremental(value)));
}

function geminiFragment(value: unknown): boolean {
  const part = object(value);
  return !part || !Object.keys(part).every(key => ['inlineData', 'fileData'].includes(key));
}

export function geminiIncremental(value: unknown): boolean {
  const body = object(value);
  if (!body) return false;
  return Object.entries(body).some(([key, value]) => {
    if (key === 'toolResponse') return false;
    if (key === 'clientContent') {
      const content = object(value);
      return !content || Object.keys(content).some(key => !['turns', 'turnComplete'].includes(key))
        || (content.turns !== undefined && !Array.isArray(content.turns));
    }
    return (key === 'text' && typeof value === 'string')
      || (key === 'parts' && (!Array.isArray(value) || value.some(geminiFragment)))
      || key === 'toolCall' || key === 'realtimeInput'
      || (Array.isArray(value) ? value.some(geminiIncremental) : geminiIncremental(value));
  });
}

function emit(sink: RequestLogContentSink, direction: RequestLogContentDirection, value: unknown, group: string, mode: 'append' | 'replace', text?: string) {
  if (value === undefined) return;
  sink.project(direction, [{ mode, part: text === undefined
    ? { type: 'json', group, value: value as JsonValue }
    : { type: 'text', group, text } }], text === undefined ? 'partial' : 'complete');
}

function parts(sink: RequestLogContentSink, direction: RequestLogContentDirection, values: unknown, prefix: string, mode: 'append' | 'replace', gemini = false, incremental = false) {
  if (!Array.isArray(values)) {
    if (incremental) sink.project(direction, [], 'partial');
    else emit(sink, direction, values, prefix, mode);
    return;
  }
  values.forEach((value, index) => {
    const part = object(value);
    const text = part && typeof part.text === 'string' && (gemini ? part.thought !== true : part.type === 'output_text' || part.type === 'input_text' || part.type === 'text') ? part.text : undefined;
    if (incremental && text === undefined && geminiFragment(value)) { sink.project(direction, [], 'partial'); return; }
    emit(sink, direction, value, `${prefix}/part/${index}${gemini && part?.thought === true ? '/thought' : ''}`, mode, text);
  });
}

export function projectResponses(sink: RequestLogContentSink, direction: RequestLogContentDirection, value: unknown) {
  sink.project(direction, [], 'complete');
  const body = object(value);
  if (!body) { emit(sink, direction, value, 'response', 'replace'); return; }
  if (direction === 'input') {
    if (typeof body.instructions === 'string') emit(sink, direction, body.instructions, 'instructions', 'replace', body.instructions);
    if (typeof body.input === 'string') emit(sink, direction, body.input, 'input', 'replace', body.input);
    else if (Array.isArray(body.input)) body.input.forEach((value, index) => {
      const item = object(value);
      if (item && (item.type === undefined || item.type === 'message') && typeof item.content === 'string') emit(sink, direction, item.content, `input/${index}`, 'replace', item.content);
      else if (item && (item.type === undefined || item.type === 'message') && Array.isArray(item.content)) parts(sink, direction, item.content, `input/${index}`, 'replace');
      else emit(sink, direction, value, `input/${index}`, 'replace');
    });
    else emit(sink, direction, body, 'input', 'replace');
    return;
  }
  const type = body.type;
  const incremental = responsesIncremental(body);
  if (incremental && type !== 'response.output_text.delta') { sink.project(direction, [], 'partial'); return; }
  if ((type === 'response.content_part.done' || type === 'response.output_item.done')
    && (!index(body.output_index) || (type === 'response.content_part.done' && !index(body.content_index)))) {
    sink.project(direction, [], 'partial');
    return;
  }
  if (type === 'response.content_part.done') {
    const part = object(body.part);
    emit(sink, direction, body.part, `output/${body.output_index}/part/${body.content_index}`, 'replace', part?.type === 'output_text' && typeof part.text === 'string' ? part.text : undefined);
    return;
  }
  if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
    if (!index(body.output_index) || !index(body.content_index)) {
      sink.project(direction, [], 'partial');
      return;
    }
    const text = type.endsWith('.delta') ? body.delta : body.text;
    if (typeof text === 'string') emit(sink, direction, text, `output/${body.output_index}/part/${body.content_index}`, type.endsWith('.delta') ? 'append' : 'replace', text);
    else if (incremental) sink.project(direction, [], 'partial');
    return;
  }
  const response = object(body.response) ?? body;
  if (Array.isArray(response.output)) response.output.forEach((value, index) => {
    const item = object(value);
    if (item?.type === 'message') parts(sink, direction, item.content, `output/${index}`, 'replace');
    else emit(sink, direction, value, `output/${index}`, 'replace');
  });
  else if (type === 'response.output_item.done') {
    const item = object(body.item);
    if (item?.type === 'message') parts(sink, direction, item.content, `output/${body.output_index}`, 'replace');
    else emit(sink, direction, body.item, `output/${body.output_index}`, 'replace');
  } else if (typeof type !== 'string' || !['response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added', 'response.content_part.done'].includes(type)) emit(sink, direction, body, 'native-event', 'append');
}

export function projectGemini(sink: RequestLogContentSink, direction: RequestLogContentDirection, value: unknown, streaming = false, prefix = '') {
  sink.project(direction, [], 'complete');
  const body = object(value);
  if (!body) {
    if (streaming) sink.project(direction, [], 'partial');
    else emit(sink, direction, value, `${prefix}gemini`, 'append');
    return;
  }
  if (direction === 'input') {
    const instruction = object(body.systemInstruction);
    if (instruction) parts(sink, direction, instruction.parts, `${prefix}system-instruction`, 'replace', true);
    const realtime = object(body.realtimeInput);
    if (realtime) {
      if (typeof realtime.text === 'string') emit(sink, direction, realtime.text, 'realtime/text', 'append', realtime.text);
      else sink.project(direction, [], 'partial');
      const { text: _text, ...metadata } = realtime;
      if (Object.keys(metadata).length) {
        if (Object.keys(metadata).some(key => key !== 'audioStreamEnd') || typeof metadata.audioStreamEnd !== 'boolean') sink.project(direction, [], 'partial');
        else emit(sink, direction, metadata, `${prefix}realtime`, 'append');
      }
      return;
    }
    const content = object(body.clientContent) ?? body;
    const turns = content.turns ?? content.contents;
    if (Array.isArray(turns)) turns.forEach((value, index) => {
      const turn = object(value);
      if (turn) parts(sink, direction, turn.parts, `${prefix}turn/${index}`, 'replace', true);
      else emit(sink, direction, value, `${prefix}turn/${index}`, 'replace');
    });
    else if (object(body.toolResponse)) emit(sink, direction, body.toolResponse, `${prefix}tool-response`, 'append');
    else if (body.clientContent !== undefined || streaming || geminiIncremental(body)) sink.project(direction, [], 'partial');
    else emit(sink, direction, body, `${prefix}input`, 'append');
    return;
  }
  const server = object(body.serverContent);
  const modelTurn = object(server?.modelTurn);
  if (modelTurn) {
    parts(sink, direction, modelTurn.parts, 'model', 'append', true, true);
    const { modelTurn: _modelTurn, ...metadata } = server!;
    if (Object.keys(metadata).some(key => !['turnComplete', 'generationComplete', 'interrupted'].includes(key))) {
      if (geminiIncremental(metadata)) sink.project(direction, [], 'partial');
      else emit(sink, direction, metadata, 'server-metadata', 'append');
    }
  }
  else if (Array.isArray(body.candidates)) body.candidates.forEach((value, position) => {
    const candidate = object(value);
    const index = candidate?.index ?? (streaming ? undefined : position);
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 64) {
      if (streaming && geminiIncremental(value)) sink.project(direction, [], 'partial');
      else emit(sink, direction, value, 'unattributed', 'append');
      return;
    }
    const content = object(candidate?.content);
    if (content) parts(sink, direction, content.parts, `candidate/${index}`, streaming ? 'append' : 'replace', true, streaming);
    else if (streaming && geminiIncremental(value)) sink.project(direction, [], 'partial');
    else emit(sink, direction, value, `candidate/${index}`, 'append');
  });
  else if (!server || Object.keys(server).some(key => !['turnComplete', 'generationComplete', 'interrupted'].includes(key))) {
    if (streaming && geminiIncremental(body)) sink.project(direction, [], 'partial');
    else emit(sink, direction, body, 'native-event', 'append');
  }
}
