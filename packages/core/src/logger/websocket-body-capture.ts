import { bodyResources } from '../gateway/body-resources';
import type { ContentView, RequestLogContentContribution, RequestLogContentDirection, RequestLogProjection, RequestLogWebSocketBody } from '../gateway/request-log-contracts';
import type { WebSocketMessageView } from '../gateway/websocket-contracts';
import type { BodyStorageManager } from './body-storage';
import { trackBodyLogTask } from './body-capture';
import { CanonicalContentCapture, ContentArraySpool } from './content-capture';

/** Native evidence and canonical projections have independent bounded directional spools. */
export class WebSocketBodyCapture implements RequestLogWebSocketBody {
  private readonly native: Record<RequestLogContentDirection, ContentArraySpool>;
  private readonly canonical: Record<RequestLogContentDirection, CanonicalContentCapture>;
  private attached = false;
  private ended = false;
  private readonly frames = { input: 0, output: 0 };
  private completion?: Promise<{ input: Partial<ContentView>; output: Partial<ContentView> }>;

  constructor(message: WebSocketMessageView, private readonly maxBytes: number,
    // Wire capture lacks logical segment boundaries; only one complete frame is safe.
    private readonly framePolicy: 'attributed' | 'single-wire-frame' = 'attributed') {
    this.native = { input: new ContentArraySpool(maxBytes), output: new ContentArraySpool(maxBytes) };
    this.canonical = { input: new CanonicalContentCapture('input', maxBytes), output: new CanonicalContentCapture('output', maxBytes) };
    this.append('input', message);
  }

  append(direction: RequestLogContentDirection, message: WebSocketMessageView): void {
    if (this.ended) return;
    if (++this.frames[direction] > 1 && this.framePolicy === 'single-wire-frame') {
      this.discardNative(direction);
      return;
    }
    if (message.byteLength > this.maxBytes) { this.native[direction].abort('size_limit'); return; }
    if (message.byteLength > bodyResources.loggerMemoryBytes) { this.native[direction].abort('buffer_capacity'); return; }
    try {
      const value = message.json({ binary: true });
      if (value === undefined) this.native[direction].abort('decode_failed');
      else this.native[direction].append(value);
    } catch { this.native[direction].abort('decode_failed'); }
  }

  project(direction: RequestLogContentDirection, contributions: readonly RequestLogContentContribution[], projection: RequestLogProjection): void {
    if (!this.ended) this.canonical[direction].project(direction, contributions, projection);
  }

  discardNative(direction: RequestLogContentDirection, message?: WebSocketMessageView): void {
    this.native[direction].abort(message && message.byteLength > this.maxBytes ? 'size_limit'
      : message && message.byteLength > bodyResources.loggerMemoryBytes ? 'buffer_capacity' : 'capture_failed');
  }

  discardRequest(): void { this.native.input.abort('ambiguous'); this.canonical.input.abort('ambiguous'); }
  discardResponse(reason: 'size_limit' | 'ambiguous' = 'ambiguous'): void { this.native.output.abort(reason); this.canonical.output.abort(reason); }
  discard(): void {
    if (this.attached) return;
    this.ended = true;
    for (const direction of ['input', 'output'] as const) {
      this.native[direction].abort('cancelled');
      this.canonical[direction].abort('cancelled');
    }
  }

  attach(id: string, storage: Pick<BodyStorageManager, 'saveStream'>): boolean {
    if (this.attached || this.ended) return false;
    this.attached = true;
    for (const direction of ['input', 'output'] as const) {
      this.native[direction].attach(id, storage, direction === 'input' ? 'original-request' : 'response');
      this.canonical[direction].attach(id, storage);
    }
    return true;
  }

  finish(): Promise<{ input: Partial<ContentView>; output: Partial<ContentView> }> {
    if (this.completion) return this.completion;
    this.ended = true;
    const finish = async (direction: RequestLogContentDirection): Promise<Partial<ContentView>> => {
      const [nativeRef, canonical] = await Promise.all([this.native[direction].finish(), this.canonical[direction].finish()]);
      return { ...canonical, nativeRef, capture: nativeRef.state === 'available' || canonical.contentRef?.state === 'available'
        ? { state: 'available' } : nativeRef.state === 'unavailable' ? nativeRef : { state: 'empty' } };
    };
    this.completion = Promise.all([finish('input'), finish('output')]).then(([input, output]) => ({ input, output }));
    trackBodyLogTask(this.completion.then(() => undefined));
    return this.completion;
  }
}
