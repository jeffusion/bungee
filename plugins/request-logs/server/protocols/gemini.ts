import type { RequestLogObserver, RequestLogRecords, RequestLogWebSocketBody, WebSocketMessageView } from '@jeffusion/bungee-core/plugin';
import { object, type JsonObject, type LogProtocol, type Result } from './contracts';
import { geminiIncremental, projectGemini } from './content';

function candidates(body: JsonObject): JsonObject[] {
  if (!Array.isArray(body.candidates)) return [];
  return body.candidates.map(object).filter((candidate): candidate is JsonObject => candidate !== undefined);
}

function finishReason(value: unknown): Result | undefined {
  if (typeof value !== 'string' || !/^[A-Z][A-Z_]{1,63}$/.test(value) || value === 'FINISH_REASON_UNSPECIFIED') return;
  if (value === 'STOP') return { state: 'succeeded' };
  return { state: value === 'MAX_TOKENS' ? 'incomplete' : 'failed', code: value };
}

function live(): RequestLogObserver {
  const operation = { protocol: 'gemini', operation: 'bidiGenerateContent', requireTerminal: true };
  let setup = false;
  let confirmed = false;
  type Turn = { startedAt: number; requestToken?: object; id?: string; started: boolean; interrupted: boolean; capture?: RequestLogWebSocketBody; inputs: number };
  let current: Turn | undefined;
  const beginTurn = (turn: Turn) => {
    if (turn.started) return;
    turn.started = true;
    return async (records: RequestLogRecords) => {
      turn.id = await records.start({ ...operation, startedAt: turn.startedAt, body: turn.capture, requestToken: turn.requestToken });
      if (!turn.id) turn.capture?.discard();
    };
  };
  return {
    observe() {},
    prepareWebSocket(event, bodies) {
      const message: WebSocketMessageView = event.message;
      if (event.settled) return;
      if (event.oversized) {
        if (event.direction === 'client') current?.capture?.discardRequest();
        else current?.capture?.discardResponse('size_limit');
        return;
      }
      if (!setup && event.direction !== 'client') return;
      if (event.direction === 'client') {
        if ((setup ? message.mayContainJsonString?.('clientContent', 'realtimeInput', 'toolResponse') : message.mayContainJsonString?.('setup')) === false) return;
        const body = object(message.json());
        if (!setup) {
          const model = object(body?.setup)?.model;
          setup = typeof model === 'string' && model.startsWith('models/') && model.length > 7;
        } else if (confirmed) {
          const content = object(body?.clientContent);
          if (content || object(body?.realtimeInput) || (current && object(body?.toolResponse))) {
            const incremental = geminiIncremental(body);
            if (!incremental) current?.capture?.append('input', message);
            current ??= { startedAt: event.timestamp, requestToken: event.requestToken, started: false, interrupted: false, capture: bodies?.start(message), inputs: 0 };
            if (incremental) current.capture?.discardNative('input', message);
            if (current.capture) projectGemini(current.capture, 'input', body, false, `message/${current.inputs}/`);
            if (current.inputs < Number.MAX_SAFE_INTEGER) current.inputs++;
            if (content?.turnComplete === true) return beginTurn(current);
          }
        }
        return;
      }
      if ((confirmed ? message.mayContainJsonString?.('serverContent', 'toolCall', 'toolCallCancellation', 'error') : message.mayContainJsonString?.('setupComplete')) === false) return;
      const body = object(message.json({ binary: true }));
      if (!confirmed) {
        confirmed = object(body?.setupComplete) !== undefined;
        return;
      }
      const content = object(body?.serverContent);
      const turn = current;
      if (!turn || !body) return;
      if (geminiIncremental(body)) turn.capture?.discardNative('output', message);
      else turn.capture?.append('output', message);
      if (turn.capture) projectGemini(turn.capture, 'output', body, true);
      if (!content) return;
      turn.interrupted ||= content.interrupted === true;
      const complete = content.turnComplete === true;
      const started = !!object(content.modelTurn) || content.generationComplete === true || turn.interrupted;
      const begin = started || complete ? beginTurn(turn) : undefined;
      if (!complete) return begin;
      current = undefined;
      return async records => {
        await begin?.(records);
        if (turn.id) records.finish(turn.id, { state: turn.interrupted ? 'cancelled' : 'succeeded' });
      };
    },
  };
}

export const gemini: LogProtocol = {
  name: 'gemini',
  http(context, streaming) {
    const endpoint = /:(?:streamGenerateContent|generateContent)\/?$/.test(context.path);
    const outcomes = new Map<number, Result | undefined>();
    let unattributed = false;
    let unattributedResult: Result | undefined;
    return {
      operation: streaming ? 'streamGenerateContent' : 'generateContent',
      matches(body, _event, confirmed) {
        const metadata = typeof body.modelVersion === 'string' || typeof body.responseId === 'string';
        const feedback = object(body.promptFeedback);
        const error = object(body.error);
        const matched = ((endpoint || metadata || confirmed) && (
          candidates(body).some(candidate => object(candidate.content)?.role === 'model' || finishReason(candidate.finishReason))
          || typeof feedback?.blockReason === 'string'
        )) || ((endpoint || confirmed) && typeof error?.status === 'string' && typeof error.code === 'number');
        return matched ? 'accepted' : 'invalid';
      },
      observe(body) {
        if (object(body.error)) return { state: 'failed', code: 'upstream_protocol_error' };
        const block = object(body.promptFeedback)?.blockReason;
        if (typeof block === 'string' && block !== 'BLOCK_REASON_UNSPECIFIED') return { state: 'failed', code: block };
        for (const [position, candidate] of candidates(body).entries()) {
          const result = finishReason(candidate.finishReason);
          const index = candidate.index ?? (streaming ? undefined : position);
          if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 64) {
            unattributed = true;
            if (result?.state === 'failed' || (result?.state === 'incomplete' && unattributedResult?.state !== 'failed')) unattributedResult = result;
            continue;
          }
          if (result || !outcomes.has(index)) outcomes.set(index, result);
        }
      },
      end() {
        const results = [...outcomes.values(), unattributedResult];
        return results.find(result => result?.state === 'failed')
          ?? results.find(result => result?.state === 'incomplete')
          ?? (unattributed || [...outcomes.values()].some(result => !result) ? undefined : outcomes.values().next().value);
      },
    };
  },
  websocket(context) { if (!context.webSocketMode) return live(); },
};
