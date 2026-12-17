import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Parser } from 'stream-json';
import Stringer from 'stream-json/Stringer.js';
import type { RedactionHit } from '@jeffusion/bungee-types';
import { applyRedactionRulesInPlace, DEFAULT_REDACTION_REPLACEMENT as MASK, MAX_REDACTION_GROWTH_BUDGET,
  MAX_REDACTION_RULE_NAME_LENGTH, redactionChildPath, type CompiledRedactionRule } from '@jeffusion/bungee-types/redaction';
import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';

export const SECRET_KEY = /^(?:authorization|proxy[_-]?authorization|(?:set[_-]?)?cookie|(?:x[_-])?api[_-]?key|(?:access|refresh|id)[_-]?token|client[_-]?secret|password)$/i;
const SECRET_TEXT = /\b(Bearer|Basic)\s+[^\s,;"'<>]+|\b(?:bng_data_[\w-]+|sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi;
const SECRET_ASSIGNMENT = /((?:\b(?:x[_-])?api[_-]?key\b|["'](?:x[_-])?api[_-]?key["'])\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,}]+)/gi;

export type LogRedactionRules = CompiledRedactionRule[] | null;
/** Bounded, content-free evidence stored beside a persisted body. The revision names the log rule configuration. */
export type LogRedactionEvidence = { hits: RedactionHit[]; truncated: boolean; revision?: number };
export type HitRecorder = (ruleId: string, path: string, matches: number, replacements: number) => void;

const MAX_HITS = 64;
/** One entry per rule and location. A match whose replacement equals the matched text is still a hit. */
export class RedactionHits {
  private readonly hits = new Map<string, RedactionHit>();
  private truncated = false;
  /** Sensitive fields masked by serializeLogContent must not be counted again by the token pass. */
  constructor(readonly fieldsMasked = false) {}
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
/** A rule name may appear in evidence only when it is bounded, free of control characters and already
 *  masked by the built-in credential pass; anything else leaves the hit with its ID alone. */
export function redactionRuleName(name: unknown): string | undefined {
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > MAX_REDACTION_RULE_NAME_LENGTH || RULE_NAME_CONTROL.test(name)) return undefined;
  return redactLogText(name);
}

/** Replaces original[start, end) with text; edits are sorted and do not overlap. */
type Edit = { start: number; end: number; text: string };

function applyEdits(text: string, edits: readonly Edit[]): string {
  if (!edits.length) return text;
  let result = '';
  let cursor = 0;
  for (const edit of edits) {
    result += text.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return result + text.slice(cursor);
}

const categoryOf = (match: string, scheme: string | undefined): string => scheme ? 'builtin:authorization'
  // The patterns are case-insensitive, so the class follows the matched prefix the same way.
  : /^sk-/i.test(match) ? 'builtin:sk-key' : /^bng_data_/i.test(match) ? 'builtin:bungee-token' : 'builtin:jwt';

/** Counts built-in matches of one scalar; an unchanged match is an already masked value, not a new replacement. */
function hitCounter(onHit: HitRecorder | undefined, path: string) {
  let counts: Map<string, [number, number]> | undefined;
  return {
    add(ruleId: string, match: string, next: string) {
      if (!onHit) return;
      let entry = (counts ??= new Map<string, [number, number]>()).get(ruleId);
      if (!entry) counts.set(ruleId, entry = [0, 0]);
      entry[0]++;
      if (next !== match) entry[1]++;
    },
    flush() { if (onHit) for (const [ruleId, [matches, changed]] of counts ?? []) if (changed) onHit(ruleId, path, matches, changed); },
  };
}

export function redactLogText(value: string, onHit?: HitRecorder, path = '$'): string {
  const hits = hitCounter(onHit, path);
  const text = value.replace(SECRET_ASSIGNMENT, (match: string, prefix: string) => {
    const next = `${prefix}${MASK}`;
    hits.add('builtin:api-key', match, next);
    return next;
  }).replace(SECRET_TEXT, (match: string, scheme: string | undefined) => {
    const next = scheme ? `${scheme} ${MASK}` : MASK;
    hits.add(categoryOf(match, scheme), match, next);
    return next;
  });
  hits.flush();
  return text;
}

/** A credential or rule match on the original scalar. `maskedFrom` excludes the key or scheme prefix that stays
 *  visible; `affected` marks what masking can change the regex context of. */
type Span = { start: number; end: number; rule?: number; text?: string; maskedFrom?: number; affected?: boolean };

/** Adds [start, end) to sorted, non-overlapping ranges and tells whether they already covered it. */
function cover(ranges: [number, number][], start: number, end: number): boolean {
  let at = 0;
  while (at < ranges.length && ranges[at]![1] <= start) at++;
  const first = ranges[at];
  if (first && first[0] <= start && first[1] >= end) return true;
  let to = end;
  let last = at;
  while (last < ranges.length && ranges[last]![0] <= to) { to = Math.max(to, ranges[last]![1]); last++; }
  ranges.splice(at, last - at, [first && first[0] <= start ? first[0] : start, to]);
  return false;
}

/** Total matches handled in one scalar with log rules; beyond it the body is dropped instead of redacted. */
const MAX_SCALAR_SPANS = 4096;

/** Reserves each match against the scalar's span cap before it is stored. */
function spanSink(spans: Span[]): (span: Span) => void {
  return span => {
    if (spans.length >= MAX_SCALAR_SPANS) throw new BodyProcessingError(413, 'body_log_too_many_matches');
    spans.push(span);
  };
}

/** Built-in matches on the original text; an assignment keeps its key prefix, a scheme keeps its whitespace. */
function builtinSpans(text: string, hits: ReturnType<typeof hitCounter>, push: (span: Span) => void): void {
  for (const match of text.matchAll(SECRET_ASSIGNMENT)) {
    const start = match.index!;
    const prefix = match[1]!;
    const next = `${prefix}${MASK}`;
    // An unchanged match is already masked text, which the rules still see as it is.
    if (next !== match[0]) push({ start, end: start + match[0].length, text: next, maskedFrom: start + prefix.length });
    hits.add('builtin:api-key', match[0], next);
  }
  for (const match of text.matchAll(SECRET_TEXT)) {
    const start = match.index!;
    const scheme = match[1];
    let token = 0;
    if (scheme) {
      token = scheme.length;
      while (token < match[0].length && /\s/.test(match[0][token]!)) token++;
    }
    const next = scheme ? `${scheme} ${MASK}` : MASK;
    if (next !== match[0]) push({ start, end: start + match[0].length, text: next, maskedFrom: start + token });
    hits.add(categoryOf(match[0], scheme), match[0], next);
  }
}

/** Built-in masking first, then the ordered log rules on the masked text. A rule match on the original text
 *  that overlaps or merely touches a built-in match is masked over the group's span, because masking can change
 *  the regex context at that boundary; no tail of it stays visible. Touching rule matches chain nothing, and
 *  groups without a built-in match are left to the rules in their order. */
function redactScalarText(text: string, rules: CompiledRedactionRule[], evidence: RedactionHits | undefined, path: string): string {
  const record = evidence?.record.bind(evidence);
  const applyRules = (input: string): string => {
    const result = applyRedactionRulesInPlace(input, rules, hit => record?.(hit.ruleId, path, hit.matches, hit.replacements));
    if (!result.ok) throw new BodyProcessingError(413, 'body_log_too_large');
    return result.body as string;
  };
  const hits = hitCounter(record, path);
  const spans: Span[] = [];
  const push = spanSink(spans);
  builtinSpans(text, hits, push);
  if (!spans.length) return applyRules(text);
  for (const [rule, compiled] of rules.entries()) {
    const matches = compiled.matcher.matcher(text);
    let previous = -1;
    while (matches.find()) {
      const start = matches.start();
      const end = matches.end();
      if (end > start) push({ start, end, rule });
      else if (start === previous) break;
      previous = start;
    }
  }
  hits.flush();
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  // Masking a match can change the regex context of a match that only touches it. Rule matches reaching a
  // built-in match, directly or through touching rule matches, share its group; other touching rule
  // matches keep the rule order.
  for (let at = 0, built = 0; at < spans.length; at++) {
    const span = spans[at]!;
    if (span.rule === undefined) { span.affected = true; continue; }
    while (built < spans.length && (spans[built]!.rule !== undefined || spans[built]!.end < span.start)) built++;
    const previous = spans[at - 1];
    span.affected = (built < spans.length && spans[built]!.start <= span.end)
      || (previous?.affected === true && previous.end === span.start);
  }
  for (let at = spans.length - 2; at >= 0; at--) {
    if (!spans[at]!.affected && spans[at + 1]!.affected && spans[at]!.end === spans[at + 1]!.start) spans[at]!.affected = true;
  }
  const edits: Edit[] = [];
  const lost = new Map<number, [number, number]>();
  for (let index = 0; index < spans.length;) {
    const first = spans[index]!;
    let end = first.end;
    let next = index + 1;
    for (let growing = true; growing;) {
      growing = false;
      while (next < spans.length && spans[next]!.start < end) { end = Math.max(end, spans[next]!.end); next++; }
      const touching = spans[next];
      if (touching?.start !== end || !touching.affected) break;
      end = Math.max(end, touching.end);
      next++;
      growing = true;
    }
    // What built-in masking replaced in the group; kept key and scheme prefixes stay outside of it.
    let builtIn: Span | undefined;
    let builtIns = 0;
    const ranges: [number, number][] = [];
    for (let at = index; at < next; at++) {
      const span = spans[at]!;
      if (span.rule !== undefined) continue;
      builtIn ??= span;
      builtIns++;
      cover(ranges, span.maskedFrom!, span.end);
    }
    if (!builtIn) { index = next; continue; }
    // Attribution follows the rule order: a later rule sees what earlier rules already widened.
    let widening = false;
    for (let rule = 0; rule < rules.length; rule++) {
      for (let at = index; at < next; at++) {
        const span = spans[at]!;
        if (span.rule !== rule) continue;
        const hit = lost.get(rule) ?? [0, 0];
        hit[0]++;
        // A match inside what is masked already is a hit but not a second replacement.
        if (!cover(ranges, span.start, span.end)) { hit[1]++; widening = true; }
        lost.set(rule, hit);
      }
    }
    // One built-in match that no rule reaches beyond keeps its replacement text; anything shared is one mask.
    edits.push(!widening && builtIns === 1 ? { start: builtIn.start, end: builtIn.end, text: builtIn.text! }
      : { start: first.start, end, text: MASK });
    index = next;
  }
  for (const [rule, [matches, replacements]] of lost) record?.(rules[rule]!.id, path, matches, replacements);
  return applyRules(applyEdits(text, edits));
}

/** Serializes with sensitive fields masked. Credentials inside text are masked later, when each complete
 *  scalar is redacted, so that log rules still see the original text around them. */
export function serializeLogContent(value: unknown, onHit?: HitRecorder, rootPath = '$'): string {
  const scopes = new Map<object, string>();
  return JSON.stringify(value, function (this: object, key: string, value: unknown) {
    const path = onHit && key !== '' ? redactionChildPath(scopes.get(this) ?? rootPath, Array.isArray(this), key) : rootPath;
    if (SECRET_KEY.test(key)) {
      if (value !== MASK) onHit?.('builtin:sensitive-field', path, 1, 1);
      return MASK;
    }
    if (onHit && value !== null && typeof value === 'object') scopes.set(value, path);
    return value;
  });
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
    if (redact) {
      const length = value.length;
      const rules = context?.rules;
      // Rules also match the original text beside the masked copy; their growth stays within the engine budget.
      const extra = rules ? length * 6 + MAX_REDACTION_GROWTH_BUDGET * 2 : 0;
      this.lease.add(length * 6 + 64 + extra);
      try {
        value = rules ? redactScalarText(value, rules, context!.evidence, context!.path)
          : redactLogText(value, context?.evidence?.record.bind(context.evidence), context?.path);
      } finally { this.lease.release(length * 8 + 128 + extra); }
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
  let suppressNext = false;
  let suppressed: number | 'scalar' | undefined;
  // Open containers: their hit location and, in a canonical envelope, whether they hold body content.
  const frames: { path: string; index: number; part: boolean; content: boolean }[] = [];
  let pendingKey: string | undefined;
  let path = '$';
  let content = true;
  // The sensitive field whose value is being replaced, and whether that value already equals the mask.
  let field: string | undefined;
  let masked = false;
  let maskOffset = 0;
  const report = (replacements: number) => {
    if (field) { evidence?.record('builtin:sensitive-field', field, 1, replacements); field = undefined; }
  };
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
      if (suppressed !== undefined) {
        if (suppressed === 'scalar') {
          // A value that already equals the mask was masked by the first pass: no new replacement.
          if (name === 'stringChunk' && typeof token.value === 'string') {
            masked = masked && token.value === MASK.slice(maskOffset, maskOffset + token.value.length);
            maskOffset += token.value.length;
          }
          if (name === 'endString' || name === 'endNumber') { suppressed = undefined; report(masked && maskOffset === MASK.length ? 0 : 1); }
        } else {
          if (name === 'startObject' || name === 'startArray') suppressed++;
          if ((name === 'endObject' || name === 'endArray') && --suppressed === 0) suppressed = undefined;
        }
        continue;
      }
      if (suppressNext) {
        suppressNext = false;
        yield { name: 'stringValue', value: MASK };
        if (name === 'startObject' || name === 'startArray') suppressed = 1;
        else if (name === 'startString' || name === 'startNumber') { suppressed = 'scalar'; masked = name === 'startString'; maskOffset = 0; }
        else if (!['trueValue', 'falseValue', 'nullValue'].includes(name)) throw invalid();
        if (suppressed !== 'scalar') report(1);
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
        const string = kind === 'stringValue';
        const value = scalar.complete(string, kind !== 'numberValue',
          evidence || (string && content) ? { evidence, path, ...(rules && string && content ? { rules } : {}) } : undefined);
        if (kind === 'keyValue') {
          pendingKey = value;
          suppressNext = SECRET_KEY.test(value);
          if (suppressNext && !evidence?.fieldsMasked) field = redactionChildPath(frames.at(-1)!.path, false, value);
        }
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
