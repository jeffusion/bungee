import { DataAdmissionError, protocolSSEOutput, type Plugin, type RawResponseCompletion, type StreamChunkContext } from '@jeffusion/bungee-core/plugin';
import { createProtocolSession, ResponsesCodecError } from '@jeffusion/bungee-llms/plugin-api';
import { AGY_THINKING_LEVELS, type AgyEffort } from './config';

const GEMINI = 'gemini_generate_content';
const skipThoughtSignature = btoa('skip_thought_signature_validator');
const geminiFields = new Set(['contents', 'systemInstruction', 'tools', 'toolConfig', 'generationConfig', 'safetySettings']);
const upstreamError = { code: 502, status: 'UNAVAILABLE', message: 'External model request failed' };
type RedactDiagnostic = (message: string) => string;

export type AgyTargetProtocol = 'chat_completions' | typeof GEMINI | 'responses';

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function upstreamMessage(error: unknown, redact?: RedactDiagnostic): string {
  const value = object(error)?.message;
  if (!redact || typeof value !== 'string' || value.length > 16_384) return upstreamError.message;
  let message = value;
  // Compatibility proxies may wrap a structured provider error in their own error message.
  const nested = /"error"\s*:\s*\{\s*"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(message)?.[1];
  if (nested) {
    try { message = JSON.parse(nested) as string; } catch { return upstreamError.message; }
  }
  const clean = redact(message)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/gi, '[REDACTED]')
    .replace(/\b(?:sk-[\w-]+|AIza[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[REDACTED]')
    .trim();
  if (!clean || clean === '[REDACTED]' || /[\p{Cc}\p{Cf}<>{}]|:\/\//u.test(clean) ||
      /\b(?:authorization|cookies?|api[ _-]*key|password|(?:access|refresh|id)[ _-]*token|client[ _-]*secret|credentials?|stack trace)\b/i.test(clean) ||
      /\b(?:auth|key|token|secret|request body|headers)[\s"']*[=:]/i.test(clean)) {
    return upstreamError.message;
  }
  return `${upstreamError.message}: ${clean.slice(0, 512)}`;
}

function isThoughtEvent(event: Record<string, unknown>): boolean {
  const candidate = Array.isArray(event.candidates) ? object(event.candidates[0]) : undefined;
  const parts = object(candidate?.content)?.parts;
  return Array.isArray(parts) && parts.length === 1 && object(parts[0])?.thought === true;
}

function diagnosticEventName(value: unknown, redact?: RedactDiagnostic): string {
  if (value === undefined) return '[MISSING]';
  if (typeof value !== 'string' || value.length > 96) return '[INVALID]';
  if (!redact || redact(value) !== value ||
      /\b(?:sk-[\w-]+|AIza[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/.test(value)) return '[REDACTED]';
  return value;
}

function convert<T>(status: 422 | 502, run: () => T, eventNames?: () => { event: string; type: string }): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ResponsesCodecError) {
      const source = status === 502 && (error.code.startsWith('unsupported_') || error.code.startsWith('unknown_'))
        ? 'response_plugin' : undefined;
      throw new DataAdmissionError(status, `agy_router_${error.code}`, undefined,
        { message: error.message, param: error.param, ...eventNames?.() }, source);
    }
    throw error;
  }
}

export function prepareExternalRequest(
  request: unknown,
  binding: { model: string; protocol: AgyTargetProtocol; contextWindow: number; effort?: AgyEffort },
  signal: AbortSignal,
): { body: Record<string, unknown>; adapter: Plugin } {
  signal.throwIfAborted();
  const input = object(request);
  if (!input || !Array.isArray(input.contents) || !input.contents.length) {
    throw new DataAdmissionError(422, 'agy_router_invalid_request');
  }
  const { labels: _labels, sessionId: _sessionId, ...body } = input;
  const protocol = binding.protocol;
  const gemini = protocol === GEMINI;
  const chat = protocol === 'chat_completions';
  if (!gemini) {
    body.contents = input.contents.map(content => {
      const turn = object(content);
      if (turn?.role !== 'model' || !Array.isArray(turn.parts)) return content;
      // AGY sends tool results as model turns. Cross-protocol conversion pairs them as user turns.
      if (turn.parts.length && turn.parts.every(part => object(object(part)?.functionResponse))) {
        return { ...turn, role: 'user' };
      }
      const parts = turn.parts.map(part => {
        const entry = object(part);
        if (entry?.thoughtSignature !== skipThoughtSignature || !object(entry.functionCall)) return part;
        // AGY inserts this marker when replaying an unsigned call across Orchestrator roles.
        const { thoughtSignature: _marker, ...call } = entry;
        return call;
      });
      return { ...turn, parts };
    });
  }
  if (gemini && Object.keys(body).some(key => !geminiFields.has(key))) {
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
  const effort = binding.effort;
  if (effort !== undefined) {
    if (body.generationConfig !== undefined && !generation) throw new DataAdmissionError(422, 'agy_router_invalid_request');
    const wireLevel = AGY_THINKING_LEVELS[effort].wire;
    if (generation?.thinkingConfig !== undefined &&
        (!thinking || thinking.thinkingLevel !== wireLevel ||
          (thinking.includeThoughts !== undefined && typeof thinking.includeThoughts !== 'boolean') ||
          Object.keys(thinking).some(key => key !== 'thinkingLevel' && key !== 'includeThoughts'))) {
      throw new DataAdmissionError(422, 'agy_router_unsupported_reasoning');
    }
    body.generationConfig = { ...generation, thinkingConfig: {
      ...thinking, thinkingLevel: gemini ? wireLevel : effort.toUpperCase(),
    } };
  } else if (!gemini && generation && thinking?.thinkingBudget === 0 && thinking.includeThoughts === false && Object.keys(thinking).length === 2) {
    // AGY sends this disabled config for a model selected without a thinking level.
    const { thinkingConfig: _thinking, ...generationConfig } = generation;
    body.generationConfig = generationConfig;
  }

  const newSession = () => createProtocolSession({
    sourceProtocol: GEMINI, targetProtocol: protocol, model: binding.model, streaming: true,
    ...(chat ? { allowLossyContinuation: true } : {}),
    ...(!gemini && effort !== undefined ? { capabilities: { reasoningEffort: true }, reasoningPolicy: { targetEffort: effort } } : {}),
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
  type ResponseDiagnostic = { redact?: RedactDiagnostic; signal: AbortSignal; deadline?: number; upstreamFailure?: RawResponseCompletion };
  const diagnostics = new Map<string, ResponseDiagnostic>();
  const forStream = (context: StreamChunkContext) => {
    const current = streams.get(context.streamState);
    if (current) return current;
    const session = newSession();
    convert(502, () => session.convertRequest(body));
    const state = { session, finished: false, promptBlocked: false };
    streams.set(context.streamState, state);
    return state;
  };
  const wrap = (events: Record<string, unknown>[], error = upstreamError) => protocolSSEOutput(events
    .filter(event => !chat || !isThoughtEvent(event))
    .map(response => ({ response: response.error === undefined ? response : { error } })), GEMINI);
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
      if (effort !== undefined) hooks.onValidateOutbound.tap('agy-router.target', outbound => {
        signal.throwIfAborted();
        const url = new URL(outbound.url);
        const suffix = gemini ? ':streamGenerateContent' : chat ? '/chat/completions' : '/responses';
        const convertedPath = chat ? outbound.annotations?.['llm.chatToResponsesPath'] : undefined;
        // A provider that converts Chat owns the reverse conversion as well.
        // A URL rewrite alone must not authorize a protocol change.
        const matches = convertedPath === undefined ? url.pathname.endsWith(suffix)
          : url.pathname === convertedPath && url.pathname.endsWith('/responses');
        if (!matches) {
          throw new DataAdmissionError(422, 'agy_router_target_protocol_mismatch');
        }
      });
      hooks.onRawResponse.tap('agy-router.protocol', (result, context) => {
        if (context.responseOrigin !== 'upstream') return result;
        const diagnostic: ResponseDiagnostic = { redact: context.redactDiagnostic, signal: context.signal, deadline: context.deadlineMonotonicMs };
        diagnostics.set(context.attemptId, diagnostic);
        context.signal.addEventListener('abort', () => diagnostics.delete(context.attemptId), { once: true });
        if (protocol !== 'responses' || !result.response.ok ||
            !/^text\/event-stream(?:\s*;|$)/i.test(result.response.headers.get('content-type') ?? '')) return result;
        return { ...result, completion: result.completion.then(outcome => {
          if (outcome.status === 'completed' || outcome.status === 'failed' && outcome.code === 'response_plugin_failed')
            return diagnostic.upstreamFailure ?? outcome;
          return outcome;
        }) };
      });
      hooks.onResponse.tapPromise('agy-router.protocol', async (response, context) => {
        signal.throwIfAborted();
        if (response.ok) throw new DataAdmissionError(502, 'agy_router_expected_sse');
        const status = response.status >= 400 ? response.status : 502;
        const body = context.bodyHandle;
        const diagnostic = body && context.responseOrigin === 'upstream' ? diagnostics.get(body.identity.attemptId) : undefined;
        let message = upstreamError.message;
        if (diagnostic?.redact && body && /^(?:application\/json|[^;\s]+\+json)(?:\s*;|$)/i.test(body.identity.contentType)) {
          // Leave time for the gateway to act on the status even if the diagnostic body never finishes.
          const remaining = diagnostic.deadline === undefined ? Infinity : diagnostic.deadline - performance.now();
          const budget = Math.min(300, Math.floor(remaining / 2));
          if (budget > 0) {
            const diagnosticSignal = AbortSignal.any([signal, diagnostic.signal, AbortSignal.timeout(budget)]);
            const payload = object(await body.json({ id: 'agy-router.upstream-error', mandatory: false, signal: diagnosticSignal }).catch(() => undefined));
            signal.throwIfAborted();
            diagnostic.signal.throwIfAborted();
            message = upstreamMessage(payload?.error ?? object(payload?.response)?.error, diagnostic.redact);
          }
        }
        return Response.json({ error: { ...upstreamError, code: status, message } }, { status });
      });
      hooks.onStreamChunk.tap('agy-router.protocol', (envelope, context) => {
        signal.throwIfAborted();
        const data = envelope.data.trim();
        if (!data) return [];
        const event = object(envelope.json);
        if (protocol === 'responses' && event?.type === 'keepalive') return [];
        const state = forStream(context);
        if (!gemini && data === '[DONE]') return finish(state);
        if (state.finished || !event) throw new DataAdmissionError(502, 'agy_router_invalid_stream');
        if (gemini) {
          const feedback = object(event.promptFeedback);
          const blockReason = feedback?.blockReason;
          if (typeof blockReason === 'string' && blockReason !== 'BLOCK_REASON_UNSPECIFIED') state.promptBlocked = true;
          if (!object(event.error) && !Array.isArray(event.candidates) && !feedback && !object(event.usageMetadata)) {
            throw new DataAdmissionError(502, 'agy_router_invalid_stream');
          }
        }
        const attemptId: unknown = context.request?.attemptId;
        const diagnostic = typeof attemptId === 'string' ? diagnostics.get(attemptId) : undefined;
        const redact = diagnostic?.redact;
        const error = protocol === 'responses'
          ? event.error ?? object(event.response)?.error ?? (event.type === 'error' ? event : undefined)
          : event.error;
        const overloaded = protocol === 'responses' && object(error)?.code === 'server_is_overloaded';
        if (diagnostic && protocol === 'responses' &&
            (event.type === 'error' || event.type === 'response.failed' || event.type === undefined && object(event.error))) {
          diagnostic.upstreamFailure = { status: 'failed', code: 'upstream_protocol_error', error: {
            source: 'upstream', message: upstreamError.message, ...(overloaded ? { code: 'server_is_overloaded' } : {}),
          } };
        }
        const eventNames = protocol === 'responses' ? () => ({
          event: diagnosticEventName(envelope.event, redact),
          type: diagnosticEventName(event.type, redact),
        }) : undefined;
        const code = overloaded ? 503 : upstreamError.code;
        return wrap(convert(502, () => state.session.push(event), eventNames), {
          ...upstreamError, code, message: upstreamMessage(error, redact),
        });
      });
      hooks.onFlushStream.tap('agy-router.protocol', (chunks, context) => [...chunks, ...finish(forStream(context))]);
    },
  };
  return { body: target, adapter };
}
