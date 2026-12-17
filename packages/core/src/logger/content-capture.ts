import { BodyBufferLease, BodyProcessingError } from '../gateway/body-service';
import { bodyResources } from '../gateway/body-resources';
import type { ContentAvailability, ContentView, RequestLogContentContribution, RequestLogContentDirection, RequestLogContentSink, RequestLogProjection } from '../gateway/request-log-contracts';
import type { BodyStorageManager } from './body-storage';
import { redactionChildPath } from '@jeffusion/bungee-types/redaction';
import { redactLogText, retainedLogContentSize as retainedSize, serializeLogContent, RedactionHits, type HitRecorder } from './body-log-redaction';

let active = 0;
type Storage = Pick<BodyStorageManager, 'saveStream'>;
type Chunk = { text: string; retained: number };
type TextPart = { type: 'text'; group?: string; text: string };

/** A bounded JSON array spool. Copies outliving append() have their sensitive fields masked; text credentials are masked when persisted. */
export class ContentArraySpool {
  private readonly lease = new BodyBufferLease(true, true);
  private readonly controller = new AbortController();
  private readonly queue: Chunk[] = [];
  private wake?: () => void;
  private bytes = 1;
  private queuedBytes = 0;
  private count = 0;
  private ended = false;
  private reason?: string;
  private saved?: Promise<string | null>;
  private slot = false;
  /** Every element is serialized with its sensitive fields masked before it is retained. */
  readonly hits = new RedactionHits(true);

  constructor(private readonly maxBytes: number, private readonly values?: () => Iterable<unknown>, private readonly canonical = false) {}

  /** Element indices are final when an element is serialized, so each hit carries its place in the saved array. */
  private serialize(value: unknown): string {
    return serializeLogContent(value, this.hits.record.bind(this.hits), redactionChildPath('$', true, String(this.count)));
  }

  append(value: unknown): void {
    if (this.ended || this.reason) return;
    try {
      if (this.queue.length >= bodyResources.observerBacklogEvents) throw new BodyProcessingError(503, 'body_buffer_capacity');
      const retained = retainedSize(value, Math.min(bodyResources.loggerMemoryBytes, bodyResources.observerBacklogBytes - this.queuedBytes));
      this.lease.add(retained);
      let text: string;
      try {
        text = (this.count ? ',' : '[') + this.serialize(value);
        if (this.bytes + Buffer.byteLength(text) > this.maxBytes) throw new BodyProcessingError(413, 'body_log_too_large');
      } catch (error) { this.lease.release(retained); throw error; }
      this.bytes += Buffer.byteLength(text);
      this.count++;
      this.queue.push({ text, retained });
      this.queuedBytes += retained;
      this.wake?.();
    } catch (error) {
      this.abort(error instanceof BodyProcessingError ? error.status === 413 ? 'size_limit' : 'buffer_capacity' : 'capture_failed');
    }
  }

  attach(id: string, storage: Storage, type: 'original-request' | 'response'): void {
    if (this.saved || this.reason) return;
    if (active >= bodyResources.loggerConsumers) { this.abort('buffer_capacity'); return; }
    active++;
    this.slot = true;
    this.saved = Promise.resolve().then(() => storage.saveStream(id, this.chunks(), type, this.maxBytes, Promise.resolve(), this.controller.signal,
      this.canonical ? 'canonical' : undefined, this.hits))
      .catch(error => { this.abort(error instanceof BodyProcessingError && error.status === 413 ? 'size_limit' : 'storage_failed'); return null; })
      .finally(() => { if (this.slot) { this.slot = false; active--; } this.lease.dispose(); });
  }

  abort(reason: string): void {
    if (this.reason) return;
    this.reason = reason;
    this.controller.abort();
    for (const chunk of this.queue) this.lease.release(chunk.retained);
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.wake?.();
  }

  async finish(): Promise<ContentAvailability> {
    this.ended = true;
    this.wake?.();
    let timer: Timer | undefined;
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { this.abort('parser_timeout'); resolve(null); }, bodyResources.optionalDecodeMs);
      timer.unref();
    });
    try {
      const ref = await Promise.race([this.saved ?? Promise.resolve(null), deadline]);
      if (this.reason) return { state: 'unavailable', reason: this.reason };
      if (!this.count) return { state: 'empty' };
      if (!ref) this.abort('storage_failed');
      return ref ? { state: 'available', ref } : { state: 'unavailable', reason: 'storage_failed' };
    } finally { clearTimeout(timer); if (!this.saved) this.lease.dispose(); }
  }

  private async *chunks(): AsyncIterable<string> {
    if (this.values) {
      while (!this.ended && !this.controller.signal.aborted) {
        await new Promise<void>(resolve => { this.wake = resolve; });
        this.wake = undefined;
      }
      if (this.controller.signal.aborted) return;
      try {
        for (const value of this.values()) {
          if (this.controller.signal.aborted) return;
          const retained = retainedSize(value, bodyResources.loggerMemoryBytes);
          this.lease.add(retained);
          try {
            const text = (this.count ? ',' : '[') + this.serialize(value);
            this.bytes += Buffer.byteLength(text);
            if (this.bytes > this.maxBytes) throw new BodyProcessingError(413, 'body_log_too_large');
            this.count++;
            yield text;
          } finally { this.lease.release(retained); }
        }
        if (this.count) yield ']';
      } catch (error) {
        this.abort(error instanceof BodyProcessingError ? error.status === 413 ? 'size_limit' : 'buffer_capacity' : 'capture_failed');
      }
      return;
    }
    while (!this.controller.signal.aborted) {
      const chunk = this.queue.shift();
      if (chunk) {
        try { yield chunk.text; }
        finally { this.lease.release(chunk.retained); this.queuedBytes = Math.max(0, this.queuedBytes - chunk.retained); }
      } else if (this.ended) {
        if (this.count) yield ']';
        return;
      } else {
        await new Promise<void>(resolve => { this.wake = resolve; });
        this.wake = undefined;
      }
    }
  }
}

export class CanonicalContentCapture implements RequestLogContentSink {
  private readonly spool: ContentArraySpool;
  private readonly lease = new BodyBufferLease(true, true);
  private readonly pending: RequestLogContentContribution[] = [];
  private readonly groups = new Map<string | undefined, TextPart>();
  private readonly fragments = new Map<TextPart, string[]>();
  private retained = 0;
  private unattachedEvents = 0;
  private attached = false;
  private failed = false;
  private projection: RequestLogProjection = 'complete';
  private observed = false;
  private ended = false;
  private completion?: Promise<Partial<ContentView>>;
  constructor(private readonly direction: RequestLogContentDirection, maxBytes: number) { this.spool = new ContentArraySpool(maxBytes, () => this.pending, true); }
  project(direction: RequestLogContentDirection, contributions: readonly RequestLogContentContribution[], projection: RequestLogProjection): void {
    if (direction !== this.direction || this.ended || this.failed) return;
    this.observed = true;
    try {
      if (projection !== 'complete' && projection !== 'partial') throw new TypeError('Invalid projection');
      if (projection === 'partial') this.projection = 'partial';
      for (const contribution of contributions) {
        const part = contribution.part;
        if ((contribution.mode !== 'append' && contribution.mode !== 'replace') || !part
          || (part.group !== undefined && typeof part.group !== 'string')
          || (part.type === 'text' ? typeof part.text !== 'string'
            : part.type === 'json' ? !Object.hasOwn(part, 'value') || (part.nativeType !== undefined && typeof part.nativeType !== 'string')
              : part.type === 'blob' ? typeof part.ref !== 'string' || typeof part.mediaType !== 'string' : true)) throw new TypeError('Invalid content contribution');
        const group = part.group === undefined ? {} : { group: part.group };
        const copiedPart = part.type === 'text' ? { type: part.type, ...group, text: part.text }
          : part.type === 'blob' ? { type: part.type, ...group, ref: part.ref, mediaType: part.mediaType }
            : { type: part.type, ...group, value: part.value, ...(part.nativeType === undefined ? {} : { nativeType: part.nativeType }) };
        if (!this.attached && ++this.unattachedEvents > bodyResources.observerBacklogEvents) throw new BodyProcessingError(503, 'body_buffer_capacity');
        const copied = { mode: contribution.mode, part: copiedPart };
        const retained = retainedSize(copied, Math.min(bodyResources.loggerMemoryBytes, bodyResources.observerBacklogBytes - this.retained));
        this.lease.add(retained);
        this.retained += retained;
        // Pending indices are final: a new contribution becomes the next element of the saved array.
        const rootPath = redactionChildPath('$', true, String(this.pending.length));
        const groupPath = redactionChildPath(redactionChildPath(rootPath, false, 'part'), false, 'group');
        const record: HitRecorder = this.spool.hits.record.bind(this.spool.hits);
        // Match the reader's group identity, including collisions introduced by redaction.
        const groupHits: [ruleId: string, matches: number, replacements: number][] = [];
        if (copiedPart.group !== undefined) copiedPart.group = redactLogText(copiedPart.group,
          (ruleId, _path, matches, replacements) => groupHits.push([ruleId, matches, replacements]), groupPath);
        const recordGroup = () => { for (const [ruleId, matches, replacements] of groupHits) record(ruleId, groupPath, matches, replacements); };
        if (copiedPart.type === 'text') {
          const previous = this.groups.get(copiedPart.group);
          if (contribution.mode === 'append' && previous) {
            // The text joins a part that already carries the evidence of this group.
            this.fragments.get(previous)!.push(copiedPart.text);
          } else {
            recordGroup();
            this.fragments.set(copiedPart, [copiedPart.text]);
            this.groups.set(copiedPart.group, copiedPart);
            this.pending.push(copied as RequestLogContentContribution);
          }
        } else {
          // Snapshot structured values while the caller still owns them.
          recordGroup();
          this.pending.push(JSON.parse(serializeLogContent(copied, record, rootPath)));
        }
      }
    } catch (error) { this.abort(error instanceof BodyProcessingError ? 'buffer_capacity' : 'capture_failed'); }
  }
  attach(id: string, storage: Storage): void {
    this.attached = true;
    this.spool.attach(`${id}-canonical-${this.direction}`, storage, this.direction === 'input' ? 'original-request' : 'response');
  }
  abort(reason: string): void {
    this.failed = true;
    this.pending.length = 0;
    this.groups.clear();
    this.fragments.clear();
    this.retained = 0;
    this.lease.dispose();
    this.spool.abort(reason);
  }
  finish(): Promise<Partial<ContentView>> {
    if (this.completion) return this.completion;
    this.ended = true;
    try {
      // No text reaches the spool until every append in its group/replace segment is known.
      for (const [part, fragments] of this.fragments) part.text = fragments.join('');
    } catch { this.abort('capture_failed'); }
    finally { this.groups.clear(); this.fragments.clear(); }
    this.completion = this.spool.finish().then(contentRef => ({ projection: this.projection,
      contentRef: contentRef.state === 'unavailable' ? contentRef : !this.observed || (this.projection === 'partial' && contentRef.state === 'empty')
        ? { state: 'unavailable' as const, reason: this.observed ? 'projection_budget' : 'unsupported' } : contentRef }))
      .finally(() => { this.pending.length = 0; this.retained = 0; this.lease.dispose(); });
    return this.completion;
  }
}
