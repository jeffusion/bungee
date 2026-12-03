import { DataAdmissionError, protocolSSEOutput, type Plugin, type StreamChunkContext } from '@jeffusion/bungee-core/plugin';
import { createProtocolSession, ResponsesCodecError } from '@jeffusion/bungee-llms/plugin-api';

const GEMINI = 'gemini_generate_content';
const geminiFields = new Set(['contents', 'systemInstruction', 'tools', 'toolConfig', 'generationConfig', 'safetySettings']);
const upstreamError = { code: 502, status: 'UNAVAILABLE', message: 'External model request failed' };

export type AgyTargetProtocol = 'chat_completions' | typeof GEMINI;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isThoughtEvent(event: Record<string, unknown>): boolean {
  const candidate = Array.isArray(event.candidates) ? object(event.candidates[0]) : undefined;
  const parts = object(candidate?.content)?.parts;
  return Array.isArray(parts) && parts.length === 1 && object(parts[0])?.thought === true;
}

function convert<T>(status: 422 | 502, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ResponsesCodecError) {
      throw new DataAdmissionError(status, `agy_router_${error.code}`, undefined, { message: error.message, param: error.param });
    }
    throw error;
  }
}

export function prepareExternalRequest(
  request: unknown,
  binding: { model: string; protocol: AgyTargetProtocol; contextWindow: number },
  signal: AbortSignal,
): { body: Record<string, unknown>; adapter: Plugin } {
  signal.throwIfAborted();
  const input = object(request);
  if (!input || !Array.isArray(input.contents) || !input.contents.length) {
    throw new DataAdmissionError(422, 'agy_router_invalid_request');
  }
  const { labels: _labels, sessionId: _sessionId, ...body } = input;
  const chat = binding.protocol === 'chat_completions';
  if (!chat && Object.keys(body).some(key => !geminiFields.has(key))) {
    throw new DataAdmissionError(422, 'agy_router_unsupported_request');
  }
  const instruction = object(body.systemInstruction);
  if (instruction?.role === 'user') {
    const { role: _role, ...systemInstruction } = instruction;
    body.systemInstruction = systemInstruction;
  }
  const generation = object(body.generationConfig);
  if (typeof generation?.maxOutputTokens === 'number' && generation.maxOutputTokens > binding.contextWindow) {
    throw new DataAdmissionError(422, 'agy_router_output_exceeds_context_window');
  }
  const thinking = object(generation?.thinkingConfig);
  // shortcut: agy's disabled default uses the Chat target's own reasoning policy, upgrade when bindings can declare a verified mapping.
  if (chat && generation && thinking?.thinkingBudget === 0 && thinking.includeThoughts === false && Object.keys(thinking).length === 2) {
    const { thinkingConfig: _thinking, ...generationConfig } = generation;
    body.generationConfig = generationConfig;
  }

  const newSession = () => createProtocolSession({
    sourceProtocol: GEMINI, targetProtocol: binding.protocol, model: binding.model, streaming: true,
  });
  const validation = newSession();
  let target: Record<string, unknown>;
  try {
    target = convert(422, () => validation.convertRequest(body).body);
  } finally {
    validation.dispose();
  }

  const streams = new WeakMap<StreamChunkContext['streamState'], {
    session: ReturnType<typeof newSession>; finished: boolean; promptBlocked: boolean;
  }>();
  const forStream = (context: StreamChunkContext) => {
    const current = streams.get(context.streamState);
    if (current) return current;
    const session = newSession();
    convert(502, () => session.convertRequest(body));
    const state = { session, finished: false, promptBlocked: false };
    streams.set(context.streamState, state);
    return state;
  };
  const wrap = (events: Record<string, unknown>[]) => protocolSSEOutput(events
    .filter(event => !chat || !isThoughtEvent(event))
    .map(response => ({ response: response.error === undefined ? response : { error: { ...upstreamError } } })), GEMINI);
  const finish = (state: ReturnType<typeof forStream>) => {
    signal.throwIfAborted();
    if (state.finished) return [];
    state.finished = true;
    try {
      return state.promptBlocked ? [] : wrap(convert(502, () => state.session.finish()));
    } finally {
      state.session.dispose();
    }
  };

  const adapter: Plugin = {
    handlesNonJsonSSE: true,
    bodyRequirements() { return { request: 'none', response: ['sse-json'] }; },
    register(hooks) {
      hooks.onResponse.tap('agy-router.protocol', response => {
        signal.throwIfAborted();
        if (response.ok) throw new DataAdmissionError(502, 'agy_router_expected_sse');
        const status = response.status >= 400 ? response.status : 502;
        return Response.json({ error: { ...upstreamError, code: status } }, { status });
      });
      hooks.onStreamChunk.tap('agy-router.protocol', (envelope, context) => {
        signal.throwIfAborted();
        const data = envelope.data.trim();
        if (!data) return [];
        const state = forStream(context);
        if (chat && data === '[DONE]') return finish(state);
        const event = object(envelope.json);
        if (state.finished || !event) throw new DataAdmissionError(502, 'agy_router_invalid_stream');
        if (!chat) {
          const feedback = object(event.promptFeedback);
          const blockReason = feedback?.blockReason;
          if (typeof blockReason === 'string' && blockReason !== 'BLOCK_REASON_UNSPECIFIED') state.promptBlocked = true;
          if (!object(event.error) && !Array.isArray(event.candidates) && !feedback && !object(event.usageMetadata)) {
            throw new DataAdmissionError(502, 'agy_router_invalid_stream');
          }
        }
        return wrap(convert(502, () => state.session.push(event)));
      });
      hooks.onFlushStream.tap('agy-router.protocol', (chunks, context) => [...chunks, ...finish(forStream(context))]);
    },
  };
  return { body: target, adapter };
}
