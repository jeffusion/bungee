import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Parser } from 'stream-json';
import Stringer from 'stream-json/Stringer.js';
import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';

export const SECRET_KEY = /^(?:authorization|proxy[_-]?authorization|(?:set[_-]?)?cookie|(?:x[_-])?api[_-]?key|(?:access|refresh|id)[_-]?token|client[_-]?secret|password)$/i;
const SECRET_TEXT = /\b(Bearer|Basic)\s+[^\s,;"'<>]+|\b(?:bng_data_[\w-]+|sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi;
const SECRET_ASSIGNMENT = /((?:\b(?:x[_-])?api[_-]?key\b|["'](?:x[_-])?api[_-]?key["'])\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,}]+)/gi;

export function redactLogText(value: string): string {
  return value.replace(SECRET_ASSIGNMENT, '$1[REDACTED]')
    .replace(SECRET_TEXT, (_, scheme: string | undefined) => scheme ? `${scheme} [REDACTED]` : '[REDACTED]');
}

export function serializeLogContent(value: unknown): string {
  return JSON.stringify(value, (key, value: unknown) => SECRET_KEY.test(key) ? '[REDACTED]'
    : typeof value === 'string' ? redactLogText(value) : value);
}

export function retainedLogContentSize(value: unknown, limit: number): number {
  let size = 0;
  const visit = (value: unknown, depth: number) => {
    if ((typeof value === 'number' && !Number.isFinite(value)) || !['object', 'string', 'number', 'boolean'].includes(typeof value)) throw new TypeError('Invalid log JSON value');
    size += typeof value === 'string' ? value.length * 12 + 64 : 64;
    if (size > limit || depth > 1024) throw new BodyProcessingError(503, 'body_buffer_capacity');
    if (value && typeof value === 'object') {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        size += key.length * 12 + 64;
        if (size > limit) throw new BodyProcessingError(503, 'body_buffer_capacity');
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  };
  visit(value, 0);
  return size;
}

function invalid(): BodyProcessingError {
  return new BodyProcessingError(422, 'body_log_redaction_failed');
}

// Include the escaped scalar that Stringer (or the text envelope writer) allocates.
function escapedSize(value: string): number {
  let length = value.length + 2;
  for (const match of value.matchAll(/["\\\u0000-\u001f\u007f-\u009f\ud800-\udfff]/gu)) {
    const code = match[0].charCodeAt(0);
    length += code === 34 || code === 92 || [8, 9, 10, 12, 13].includes(code) ? 1 : 5;
  }
  return length * 2 + 64;
}

class LogStringer extends Stringer {
  override push(chunk: unknown, encoding?: BufferEncoding): boolean {
    // Stringer's sanitizer leaves lone surrogates raw; escape before UTF-8 replaces them.
    return super.push(typeof chunk === 'string'
      ? chunk.replace(/[\ud800-\udfff]/gu, value => `\\u${value.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : chunk, encoding);
  }
}

class Scalar {
  private readonly lease = new BodyBufferLease(true, true);
  private readonly fragments: string[] = [];
  private length = 0;
  append(value: string): void {
    this.lease.add(value.length * 2 + 64);
    this.fragments.push(value);
    this.length += value.length;
  }
  complete(redact: boolean, escape: boolean): string {
    this.lease.add(this.length * 2 + 64);
    let value = this.fragments.join('');
    this.lease.release(this.length * 2 + this.fragments.length * 64);
    this.fragments.length = 0;
    if (redact) {
      const length = value.length;
      this.lease.add(value.length * 6 + 64);
      value = redactLogText(value);
      this.lease.release(length * 8 + 128);
      this.lease.add(value.length * 2 + 64);
    }
    if (escape) this.lease.add(escapedSize(value));
    return value;
  }
  dispose(): void { this.fragments.length = 0; this.lease.dispose(); }
}

type Token = { name: string; value?: string };

async function* transportChunks(chunks: AsyncIterable<string> | Iterable<string>, maxBytes: number,
  signal: AbortSignal, json: boolean): AsyncIterable<string> {
  let bytes = 0;
  let high = '';
  let inString = false;
  let escaped = false;
  const check = (text: string) => {
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new BodyProcessingError(413, 'body_log_too_large');
    if (!json) return;
    let escapedIndex = escaped ? 0 : -1;
    for (const match of text.matchAll(/["\\\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/gu)) {
      if (match.index === escapedIndex) continue;
      if (inString && match[0] === '\\') escapedIndex = match.index + 1;
      else if (match[0] === '"') inString = !inString;
      else if (!inString) throw invalid();
    }
    escaped = escapedIndex === text.length;
  };
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    if (typeof chunk !== 'string') throw invalid();
    let text = high ? high + chunk : chunk;
    high = '';
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) { high = text.slice(-1); text = text.slice(0, -1); }
    for (let offset = 0; offset < text.length;) {
      // Transport slicing bounds token bursts without limiting logical scalar size.
      let end = Math.min(offset + 16 * 1024, text.length);
      const tail = text.charCodeAt(end - 1);
      if (end < text.length && tail >= 0xd800 && tail <= 0xdbff) end--;
      const part = text.slice(offset, end);
      check(part);
      const lease = new BodyBufferLease(true, true);
      lease.add(part.length * 2 + 64);
      try { yield part; } finally { lease.dispose(); }
      offset = end;
    }
  }
  if (high) {
    check(high);
    yield high;
  }
}

export async function isLogJson(value: string): Promise<boolean> {
  const source = Readable.from(transportChunks([value], Number.MAX_SAFE_INTEGER, new AbortController().signal, true), { objectMode: false });
  const parser = new Parser({ packValues: false, streamValues: true });
  const work = pipeline(source, parser).then(() => undefined, (error: unknown) => error);
  let depth = 0;
  try {
    for await (const token of parser) {
      if (token.name === 'startObject' || token.name === 'startArray') {
        if (++depth > 1024) throw invalid();
      } else if (token.name === 'endObject' || token.name === 'endArray') depth--;
    }
    return !(await work);
  } catch (error) {
    if (error instanceof BodyProcessingError) throw error;
    return false;
  } finally { source.destroy(); parser.destroy(); await work; }
}

async function* redactTokens(tokens: AsyncIterable<Token>, signal: AbortSignal): AsyncIterable<Token> {
  let scalar: Scalar | undefined;
  let kind: 'keyValue' | 'stringValue' | 'numberValue' | undefined;
  let depth = 0;
  let suppressNext = false;
  let suppressed: number | 'scalar' | undefined;
  try {
    for await (const token of tokens) {
      signal.throwIfAborted();
      const { name } = token;
      if (name === 'startObject' || name === 'startArray') {
        if (++depth > 1024) throw invalid();
      } else if (name === 'endObject' || name === 'endArray') {
        if (--depth < 0) throw invalid();
      }
      if (suppressed !== undefined) {
        if (suppressed === 'scalar') {
          if (name === 'endString' || name === 'endNumber') suppressed = undefined;
        } else {
          if (name === 'startObject' || name === 'startArray') suppressed++;
          if ((name === 'endObject' || name === 'endArray') && --suppressed === 0) suppressed = undefined;
        }
        continue;
      }
      if (suppressNext) {
        suppressNext = false;
        yield { name: 'stringValue', value: '[REDACTED]' };
        if (name === 'startObject' || name === 'startArray') suppressed = 1;
        else if (name === 'startString' || name === 'startNumber') suppressed = 'scalar';
        else if (!['trueValue', 'falseValue', 'nullValue'].includes(name)) throw invalid();
        continue;
      }
      if (name === 'startKey' || name === 'startString' || name === 'startNumber') {
        if (scalar) throw invalid();
        scalar = new Scalar();
        kind = name === 'startKey' ? 'keyValue' : name === 'startString' ? 'stringValue' : 'numberValue';
      } else if (name === 'stringChunk' || name === 'numberChunk') {
        if (!scalar || typeof token.value !== 'string') throw invalid();
        scalar.append(token.value);
      } else if (name === 'endKey' || name === 'endString' || name === 'endNumber') {
        if (!scalar || !kind || name !== (kind === 'keyValue' ? 'endKey' : kind === 'stringValue' ? 'endString' : 'endNumber')) throw invalid();
        const value = scalar.complete(kind === 'stringValue', kind !== 'numberValue');
        if (kind === 'keyValue') suppressNext = SECRET_KEY.test(value);
        yield { name: kind, value };
        scalar.dispose();
        scalar = undefined;
        kind = undefined;
      } else if (['startObject', 'endObject', 'startArray', 'endArray', 'trueValue', 'falseValue', 'nullValue'].includes(name)) {
        yield token;
      } else throw invalid();
    }
    if (depth || scalar || suppressNext || suppressed !== undefined) throw invalid();
  } finally { scalar?.dispose(); }
}

export async function* redactBodyStream(chunks: AsyncIterable<string> | Iterable<string>, maxBytes: number,
  signal: AbortSignal, format?: 'text'): AsyncIterable<string> {
  let nonempty = false;
  let ended = false;
  async function* input(): AsyncIterable<string> {
    for await (const text of transportChunks(chunks, maxBytes, signal, format !== 'text')) {
      nonempty = true;
      yield text;
    }
    ended = true;
  }
  if (format === 'text') {
    const scalar = new Scalar();
    try {
      for await (const chunk of input()) scalar.append(chunk);
      if (nonempty) yield scalar.complete(true, true);
    } finally { scalar.dispose(); }
    return;
  }
  const source = Readable.from(input(), { objectMode: false });
  const parser = new Parser({ packValues: false, streamValues: true });
  const stringer = new LogStringer({ useValues: true });
  const outputLease = new BodyBufferLease(true, true);
  stringer.setEncoding('utf8');
  const work = pipeline(source, parser, async function* (tokens) {
    yield* redactTokens(tokens as AsyncIterable<Token>, signal);
  }, stringer, { signal }).then(() => undefined, (error: unknown) => error);
  try {
    for await (const chunk of stringer) {
      signal.throwIfAborted();
      const text = String(chunk);
      const retained = text.length * 4 + 128;
      outputLease.add(retained);
      try { yield text; } finally { outputLease.release(retained); }
    }
    const error = await work;
    if (error) throw error;
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof BodyProcessingError) throw error;
    if (nonempty || !ended) throw invalid();
  } finally {
    source.destroy();
    parser.destroy();
    stringer.destroy();
    await work;
    outputLease.dispose();
  }
}
