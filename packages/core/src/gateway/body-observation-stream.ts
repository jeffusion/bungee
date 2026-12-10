import type { ByteObservation } from '../worker/response/attempt-observation';
import { cancelBodyReader } from './body-service';
import type { TransportOutcome } from '../logger/transport-outcome';

/** Install a tap without starting a pipe pump. Only the final reader advances wire bytes. */
export function observeBodyStream(source:ReadableStream<Uint8Array>,observer:ByteObservation):ReadableStream<Uint8Array> {
  // Reserve ownership immediately without reading. The cache owner must wait
  // for this decoration instead of acquiring its original output behind it.
  const input=source.getReader();
  const observed=observer.readable.getReader();const writer=observer.writable.getWriter();
  let ended=false;let cancellation:Promise<void>|undefined;
  const release=()=>{try{input.releaseLock();}catch{}try{observed.releaseLock();}catch{}try{writer.releaseLock();}catch{}};
  const cancel=(reason?:unknown):Promise<void>=>{
    if(cancellation)return cancellation;ended=true;observer.finish();
    cancellation=(async()=>{const physical=cancelBodyReader(input,reason);
      const settled=await Promise.allSettled([physical,observed.cancel(reason),writer.abort(reason)]);release();
      if(settled[0].status==='rejected')throw settled[0].reason;
    })();void cancellation.catch(()=>undefined);return cancellation;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller){if(ended)return;
      try{const part=await input.read();if(ended)return;
        if(part.done){await Promise.all([writer.close(),observed.read().then(result=>{if(!result.done)throw Error('body observer produced unexpected trailing bytes');})]);ended=true;release();controller.close();return;}
        const [result]=await Promise.all([observed.read(),writer.write(part.value)]);if(ended)return;
        if(result.done)throw Error('body observer closed before wire EOF');controller.enqueue(result.value);
      }catch(error){await cancel(error).catch(()=>undefined);try{controller.error(error);}catch{}}
    },cancel,
  },{highWaterMark:0});
}

export type BodySettlementOutcome =
  | { readonly clean: true }
  | { readonly clean: false; readonly error: unknown };

/**
 * Marks a settlement callback as owned by the gateway request pipeline, which
 * already waits for stream finalization and background settlements. Callers
 * must not wrap a response again once their own callback is claimed.
 */
const claimedSettlementCallbacks = new WeakSet<(outcome: BodySettlementOutcome) => void>();

export function claimBodySettlementOwnership(
  callback: ((outcome: BodySettlementOutcome) => void) | undefined,
): void {
  if (callback !== undefined) claimedSettlementCallbacks.add(callback);
}

export function isBodySettlementClaimed(
  callback: ((outcome: BodySettlementOutcome) => void) | undefined,
): boolean {
  return callback !== undefined && claimedSettlementCallbacks.has(callback);
}

/** No decoding, prefetching or protocol inference; preserves consumer backpressure. */
export function observeTransportResponse(
  response: Response,
  signal: AbortSignal,
  record: (outcome: TransportOutcome, code?: string, committedBodyBytes?: number) => void,
  failureCode: () => string | undefined = () => undefined,
  onBodySettled?: (outcome: BodySettlementOutcome) => void,
): Response {
  let settled = false;
  let bodySettled = false;
  const settleBody = (outcome: BodySettlementOutcome) => {
    if (bodySettled) return;
    bodySettled = true;
    try { onBodySettled?.(outcome); } catch { /* Settlement is independent of forwarding. */ }
  };
  let committedBodyBytes: number | undefined;
  const observedFailureCode = () => {
    try { return failureCode(); } catch { return undefined; }
  };
  const finish = (outcome: TransportOutcome, code?: string) => {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', onAbort);
    // Diagnostics must not change the response lifecycle.
    try { record(outcome, code, committedBodyBytes); } catch { /* log sink failure is independent */ }
  };
  const onAbort = () => {
    const code = observedFailureCode();
    finish(code ? 'failed' : 'cancelled', code ?? 'client_cancelled');
  };
  if (!response.body) {
    finish(signal.aborted ? 'cancelled' : 'completed', signal.aborted ? 'client_cancelled' : undefined);
    settleBody({ clean: true });
    return response;
  }
  const reader = response.body.getReader();
  const releaseLockAndSettle = (failure?: { error: unknown }) => {
    try { reader.releaseLock(); } catch (error) { failure ??= { error }; }
    settleBody(failure ? { clean: false, error: failure.error } : { clean: true });
  };
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  if (mediaType === 'text/event-stream' && (!contentEncoding || contentEncoding === 'identity')) committedBodyBytes = 0;
  let cancelling = false;
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (cancelling) return;
        if (part.done) {
          finish('completed');
          try { controller.close(); } finally { releaseLockAndSettle(); }
        }
        else {
          controller.enqueue(part.value);
          // Controller commitment does not imply a network ACK or client consumption.
          if (!settled && !signal.aborted && !cancelling && committedBodyBytes !== undefined) {
            committedBodyBytes += part.value.byteLength;
          }
        }
      } catch (error) {
        if (cancelling) return;
        const code = observedFailureCode();
        finish(signal.aborted && !code ? 'cancelled' : 'failed', code ?? (signal.aborted ? 'client_cancelled' : 'stream_read_failed'));
        try { controller.error(error); } finally { releaseLockAndSettle(); }
      }
    },
    async cancel(reason) {
      cancelling = true;
      const code = observedFailureCode();
      finish(code ? 'failed' : 'cancelled', code);
      let failure: { error: unknown } | undefined;
      try { await reader.cancel(reason); }
      catch (error) { failure = { error }; throw error; }
      finally { releaseLockAndSettle(failure); }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
