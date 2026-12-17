import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Parser } from 'stream-json';
import Stringer from 'stream-json/Stringer.js';
import type { RedactionHit } from '@jeffusion/bungee-types';
import { applyRedactionRulesInPlace, MAX_REDACTION_GROWTH_BUDGET, MAX_REDACTION_RULE_NAME_LENGTH,
  redactionChildPath, type CompiledRedactionRule } from '@jeffusion/bungee-types/redaction';
import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';

/** Bounded, content-free evidence stored beside a persisted body. The revision names the log rule configuration. */
export type LogRedactionEvidence = { hits: RedactionHit[]; truncated: boolean; revision?: number };
const MAX_HITS = 64;
/** One entry per rule and location. A match whose replacement equals the matched text is still a hit. */
export class RedactionHits {
  private readonly hits = new Map<string, RedactionHit>();
  private truncated = false;
  record(ruleId: string, path: string, matches: number, replacements: number): void {
    const key = `${ruleId}\n${path}`;
    const hit = this.hits.get(key);
    if (hit) { hit.matches += matches; hit.replacements += replacements; return; }
    if (this.hits.size >= MAX_HITS) this.truncated = true;
    else this.hits.set(key, { ruleId, path, matches, replacements });
  }
  /** `names` are the validated catalog names of the rules used for this capture; others keep their ID only. */
  snapshot(revision?: number, names?: ReadonlyMap<string, string>): LogRedactionEvidence {
    const hits = [...this.hits.values()].map(hit => {
      const ruleName = names?.get(hit.ruleId);
      return ruleName === undefined ? hit : { ...hit, ruleName };
    });
    return { hits, truncated: this.truncated, ...(revision === undefined ? {} : { revision }) };
  }
}

const RULE_NAME_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** A rule name may appear in evidence only when it is bounded and free of control characters;
 *  anything else leaves the hit with its ID alone. */
export function redactionRuleName(name: unknown): string | undefined {
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > MAX_REDACTION_RULE_NAME_LENGTH || RULE_NAME_CONTROL.test(name)) return undefined;
  return name;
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

/** Applies the ordered log rules to one complete scalar with the fixed mask; growth beyond the engine budget
 *  drops the body instead of storing a partially redacted value. */
function applyLogRules(text: string, rules: CompiledRedactionRule[], evidence: RedactionHits | undefined, path: string): string {
  const result = applyRedactionRulesInPlace(text, rules, hit => evidence?.record(hit.ruleId, path, hit.matches, hit.replacements));
  if (!result.ok) throw new BodyProcessingError(413, 'body_log_too_large');
  return result.body as string;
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

type ScalarRedaction = { evidence?: RedactionHits; path: string; rules?: CompiledRedactionRule[] };

class Scalar {
  private readonly lease = new BodyBufferLease(true, true);
  private readonly fragments: string[] = [];
  private length = 0;
  append(value: string): void {
    this.lease.add(value.length * 2 + 64);
    this.fragments.push(value);
    this.length += value.length;
  }
  complete(redact: boolean, escape: boolean, context?: ScalarRedaction): string {
    this.lease.add(this.length * 2 + 64);
    let value = this.fragments.join('');
    this.lease.release(this.length * 2 + this.fragments.length * 64);
    this.fragments.length = 0;
    if (redact && context?.rules?.length) {
      const length = value.length;
      // Rule growth stays within the engine budget; the original is released with the working copy.
      const working = length * 2 + MAX_REDACTION_GROWTH_BUDGET * 2 + 64;
      this.lease.add(working);
      try { value = applyLogRules(value, context.rules, context.evidence, context.path); }
      finally { this.lease.release(working + length * 2 + 64); }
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

export type StreamRedaction = { rules?: CompiledRedactionRule[]; evidence?: RedactionHits; canonical?: boolean };

async function* redactTokens(tokens: AsyncIterable<Token>, signal: AbortSignal, redaction?: StreamRedaction): AsyncIterable<Token> {
  const { rules, evidence, canonical } = redaction ?? {};
  let scalar: Scalar | undefined;
  let kind: 'keyValue' | 'stringValue' | 'numberValue' | undefined;
  let depth = 0;
  // Open containers: their hit location and, in a canonical envelope, whether they hold body content.
  const frames: { path: string; index: number; part: boolean; content: boolean }[] = [];
  let pendingKey: string | undefined;
  let path = '$';
  let content = true;
  // The next value sits at the pending member key or at the array's running index.
  const locate = () => {
    const frame = frames.at(-1);
    const key = pendingKey;
    pendingKey = undefined;
    return frame ? redactionChildPath(frame.path, key === undefined, key ?? String(frame.index++)) : '$';
  };
  try {
    for await (const token of tokens) {
      signal.throwIfAborted();
      const { name } = token;
      if (name === 'startObject' || name === 'startArray') {
        const parent = frames.at(-1);
        const key = pendingKey;
        const at = locate();
        // Reader control fields of a canonical envelope are not body content: only part text and part values are.
        frames.push(parent ? { path: at, index: 0, content: parent.content || parent.part && key === 'value',
          part: !parent.content && !parent.part && key === 'part' } : { path: at, index: 0, part: false, content: false });
        if (++depth > 1024) throw invalid();
      } else if (name === 'endObject' || name === 'endArray') {
        if (--depth < 0) throw invalid();
        frames.pop();
      } else if (name === 'startString' || name === 'startNumber' || name === 'trueValue' || name === 'falseValue' || name === 'nullValue') {
        const frame = frames.at(-1);
        const key = pendingKey;
        path = locate();
        content = !canonical || !!frame?.content || !!frame?.part && (key === 'text' || key === 'value');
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
        const string = kind === 'stringValue';
        // Reader control fields of a canonical envelope are not body content: rules never touch them.
        const value = scalar.complete(string, kind !== 'numberValue', string && content ? { evidence, path, ...(rules ? { rules } : {}) } : undefined);
        if (kind === 'keyValue') pendingKey = value;
        yield { name: kind, value };
        scalar.dispose();
        scalar = undefined;
        kind = undefined;
      } else if (['startObject', 'endObject', 'startArray', 'endArray', 'trueValue', 'falseValue', 'nullValue'].includes(name)) {
        yield token;
      } else throw invalid();
    }
    if (depth || scalar) throw invalid();
  } finally { scalar?.dispose(); }
}

export async function* redactBodyStream(chunks: AsyncIterable<string> | Iterable<string>, maxBytes: number,
  signal: AbortSignal, format?: 'text' | 'canonical', redaction?: StreamRedaction): AsyncIterable<string> {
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
      if (nonempty) yield scalar.complete(true, true, { evidence: redaction?.evidence, path: '$', rules: redaction?.rules });
    } finally { scalar.dispose(); }
    return;
  }
  const source = Readable.from(input(), { objectMode: false });
  const parser = new Parser({ packValues: false, streamValues: true });
  const stringer = new LogStringer({ useValues: true });
  const outputLease = new BodyBufferLease(true, true);
  stringer.setEncoding('utf8');
  const work = pipeline(source, parser, async function* (tokens) {
    yield* redactTokens(tokens as AsyncIterable<Token>, signal, redaction);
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
